// Mutating Kubernetes requests from the Freelens renderer, translated into
// srelens capabilities. The raw Kube API write is never proxied: every
// mutation goes through a registered capability, so invoke_capability's audit
// trail applies. Freelens' own confirmation dialogs are the confirmation gate
// in front of these calls.
//
// Supported today:
//   DELETE object                       -> k8s.deleteResource
//   POST   .../pods/<name>/eviction     -> k8s.evictPod
//   PATCH  .../<resource>/<name>/scale  -> k8s.scale
//   PATCH  workload restart annotation  -> k8s.rolloutRestart
//   PATCH  node spec.unschedulable      -> k8s.cordonNode
//   POST collection / PUT object        -> k8s.applyManifest (create or edit YAML)
//
// Other partial patches are refused (HTTP 501): a partial merge patch is not
// a complete manifest and must not be applied through server-side apply.

import * as yaml from "js-yaml";
import { invokeCapability } from "./backend";
import { backendContext, type ContextDto } from "./contexts";
import {
  capabilityErrorResponse,
  errorText,
  jsonResponse,
  parseJsonText,
  reasonForStatus,
  statusFailure,
  statusForCapabilityError,
} from "./responses";
import { objectPathOf, parseKubePath, resolveKind, type ParsedKubePath } from "./resources";
import { invokeCommand } from "./transport";

interface BridgeFetchInit {
  method?: string;
  headers?: unknown;
  body?: unknown;
  signal?: AbortSignal | null;
}

type JsonRecord = Record<string, any>;

function asRecord(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

async function readBodyText(body: unknown): Promise<string | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return body;
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) return body.toString();
  if (typeof Blob !== "undefined" && body instanceof Blob) return body.text();
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(body);
  if (ArrayBuffer.isView(body)) return new TextDecoder().decode(body);
  return JSON.stringify(body);
}

async function readJsonBody(init: BridgeFetchInit | undefined): Promise<unknown> {
  const text = await readBodyText(init?.body);
  if (!text || !text.trim()) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    // A YAML or plain string body (for example the "Create from YAML" flow)
    // is passed through as a string; YAML apply accepts it.
    return text;
  }
}

/** The exact strategic-merge patch Freelens' deployment/statefulset/daemonset restart() sends. */
export function isRestartPatch(body: unknown): boolean {
  const root = asRecord(body);
  if (!root || Object.keys(root).length !== 1 || !root.spec) return false;
  const spec = asRecord(root.spec);
  if (!spec || Object.keys(spec).length !== 1 || !spec.template) return false;
  const template = asRecord(spec.template);
  if (!template || Object.keys(template).length !== 1 || !template.metadata) return false;
  const metadata = asRecord(template.metadata);
  if (!metadata || Object.keys(metadata).length !== 1 || !metadata.annotations) return false;
  const annotations = asRecord(metadata.annotations);
  return (
    !!annotations &&
    Object.keys(annotations).length === 1 &&
    typeof annotations["kubectl.kubernetes.io/restartedAt"] === "string"
  );
}

/** Freelens' node cordon/uncordon patch: { spec: { unschedulable: boolean } }. */
export function cordonPatchValue(body: unknown): boolean | undefined {
  const root = asRecord(body);
  if (!root || Object.keys(root).length !== 1 || !root.spec) return undefined;
  const spec = asRecord(root.spec);
  if (!spec || Object.keys(spec).length !== 1 || typeof spec.unschedulable !== "boolean") return undefined;
  return spec.unschedulable;
}

interface ApplyDoc {
  kind: string;
  name: string;
  applied: boolean;
  conflict?: { managers?: string[]; fields?: string[]; message?: string } | null;
  error?: string | null;
}

interface ApplyOut {
  documents: ApplyDoc[];
  applied: boolean;
}

async function fetchObject(ctx: ContextDto, path: string): Promise<unknown | undefined> {
  try {
    const result = await invokeCommand<{ status: number; body: unknown }>("freelens_kube_get", {
      context: backendContext(ctx),
      path,
    });
    if (result && result.status === 200) return parseJsonText(result.body);
  } catch (error) {
    console.warn("[bridge] could not fetch object after mutation", error);
  }
  return undefined;
}

async function applyManifest(
  ctx: ContextDto,
  parsed: ParsedKubePath,
  body: unknown,
  method: string,
): Promise<Response> {
  const manifest = asRecord(body);
  if (!manifest) {
    return statusFailure(400, "manifest apply expects a Kubernetes object", "BadRequest");
  }

  // A full object is expected; fill metadata.name/namespace from the URL when
  // the caller omitted them (KubeApi.update sends metadata, but be tolerant).
  const metadata: JsonRecord = { ...(asRecord(manifest.metadata) ?? {}) };
  if (!asString(metadata.name) && parsed.name) metadata.name = parsed.name;
  if (!asString(metadata.namespace) && parsed.namespace) metadata.namespace = parsed.namespace;
  const document = { ...manifest, metadata };

  let yamlText: string;
  try {
    yamlText = yaml.dump(document, { lineWidth: -1, noRefs: true });
  } catch (error) {
    return statusFailure(400, "could not serialize manifest: " + String(error), "BadRequest");
  }

  try {
    const out = await invokeCapability<ApplyOut>("k8s.applyManifest", {
      context: backendContext(ctx),
      yaml: yamlText,
      namespace: parsed.namespace ?? null,
      force: false,
    });

    if (!out || !out.applied) {
      const doc = out?.documents?.[0];
      if (doc?.conflict) {
        const message = doc.conflict.message || "field conflict applying the manifest";
        return statusFailure(409, message, "Conflict");
      }
      const message = doc?.error || "the manifest was not applied";
      const status = statusForCapabilityError(message);
      return statusFailure(status, message, reasonForStatus(status));
    }

    const name = asString(metadata.name) ?? out.documents?.[0]?.name;
    if (name) {
      const namespace = asString(metadata.namespace) ?? parsed.namespace;
      const objectPath = objectPathOf(parsed, name, namespace);
      const updated = await fetchObject(ctx, objectPath);
      if (updated !== undefined) return jsonResponse(200, updated);
    }
    return jsonResponse(200, document);
  } catch (error) {
    return capabilityErrorResponse(error);
  }
}

function decodeJsonPointer(path: string): string[] {
  if (path === "") return [];
  if (!path.startsWith("/")) throw new Error("invalid JSON patch path: " + path);
  return path
    .slice(1)
    .split("/")
    .map((token) => token.replace(/~1/g, "/").replace(/~0/g, "~"));
}

function readAtPointer(root: unknown, tokens: string[]): unknown {
  let current: any = root;
  for (const token of tokens) {
    if (current === null || typeof current !== "object") throw new Error("path does not exist");
    if (Array.isArray(current)) {
      const index = Number(token);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) throw new Error("array index out of range");
      current = current[index];
    } else {
      if (!(token in current)) throw new Error("path does not exist: " + token);
      current = current[token];
    }
  }
  return current;
}

/** Applies one RFC 6902 JSON Patch operation, mutating doc in place or returning a replacement root. */
function applyJsonPatchOperation(doc: unknown, operation: JsonRecord): unknown {
  const op = String(operation.op ?? "");
  const tokens = decodeJsonPointer(String(operation.path ?? ""));
  const parentTokens = tokens.slice(0, -1);
  const last = tokens[tokens.length - 1];

  const addValue = (value: unknown) => {
    const copy = value === undefined ? undefined : structuredClone(value);
    if (tokens.length === 0) return copy;
    const parent = readAtPointer(doc, parentTokens) as any;
    if (Array.isArray(parent)) {
      if (last === "-") {
        parent.push(copy);
      } else {
        const index = Number(last);
        if (!Number.isInteger(index) || index < 0 || index > parent.length) {
          throw new Error("array index out of range");
        }
        parent.splice(index, 0, copy);
      }
    } else if (parent !== null && typeof parent === "object") {
      parent[last] = copy;
    } else {
      throw new Error("parent path does not exist");
    }
    return doc;
  };

  switch (op) {
    case "add":
      return addValue(operation.value);
    case "replace": {
      if (tokens.length === 0) return structuredClone(operation.value);
      const parent = readAtPointer(doc, parentTokens) as any;
      if (Array.isArray(parent)) {
        const index = Number(last);
        if (!Number.isInteger(index) || index < 0 || index >= parent.length) {
          throw new Error("array index out of range");
        }
        parent[index] = structuredClone(operation.value);
      } else if (parent !== null && typeof parent === "object") {
        if (!(last in parent)) throw new Error("path does not exist: " + operation.path);
        parent[last] = structuredClone(operation.value);
      } else {
        throw new Error("parent path does not exist");
      }
      return doc;
    }
    case "remove": {
      const parent = readAtPointer(doc, parentTokens) as any;
      if (Array.isArray(parent)) {
        const index = Number(last);
        if (!Number.isInteger(index) || index < 0 || index >= parent.length) {
          throw new Error("array index out of range");
        }
        parent.splice(index, 1);
      } else if (parent !== null && typeof parent === "object") {
        if (!(last in parent)) throw new Error("path does not exist: " + operation.path);
        delete parent[last];
      } else {
        throw new Error("parent path does not exist");
      }
      return doc;
    }
    case "copy": {
      const source = readAtPointer(doc, decodeJsonPointer(String(operation.from ?? "")));
      return addValue(source);
    }
    case "move": {
      const source = readAtPointer(doc, decodeJsonPointer(String(operation.from ?? "")));
      const copy = structuredClone(source);
      const without = applyJsonPatchOperation(doc, { op: "remove", path: operation.from });
      return applyJsonPatchOperation(without, { op: "add", path: operation.path, value: copy });
    }
    case "test": {
      const actual = readAtPointer(doc, tokens);
      if (JSON.stringify(actual) !== JSON.stringify(operation.value)) {
        throw new Error("test operation failed at " + operation.path);
      }
      return doc;
    }
    default:
      throw new Error("unsupported JSON patch op: " + op);
  }
}

/**
 * Freelens' YAML editor does not PUT the whole object: it computes an RFC 6902
 * JSON Patch from the first draft to the edited YAML and PATCHes that. To keep
 * using k8s.applyManifest (server-side apply, audited), fetch the live object,
 * apply the patch locally, and apply the resulting complete manifest.
 */
async function applyJsonPatch(ctx: ContextDto, parsed: ParsedKubePath, operations: unknown[]): Promise<Response> {
  if (!parsed.name) return statusFailure(400, "patch requires a resource name", "BadRequest");
  const objectPath = objectPathOf(parsed, parsed.name);
  const current = asRecord(await fetchObject(ctx, objectPath));
  if (!current) {
    return statusFailure(404, "resource " + parsed.name + " was not found", "NotFound");
  }
  if (operations.length === 0) {
    return jsonResponse(200, current);
  }

  let patched: unknown = structuredClone(current);
  try {
    for (const raw of operations) {
      const operation = asRecord(raw);
      if (!operation) throw new Error("each JSON patch operation must be an object");
      patched = applyJsonPatchOperation(patched, operation);
    }
  } catch (error) {
    return statusFailure(422, "could not apply JSON patch: " + errorText(error), "Invalid");
  }

  const manifest = asRecord(patched);
  if (!manifest) {
    return statusFailure(422, "the edited manifest is not an object", "Invalid");
  }
  return applyManifest(ctx, parsed, manifest, "PATCH");
}

async function deleteResource(ctx: ContextDto, parsed: ParsedKubePath, url: URL): Promise<Response> {
  if (!parsed.name) return statusFailure(400, "delete requires a resource name", "BadRequest");
  const resolved = await resolveKind(ctx, parsed);
  if (!resolved) {
    return statusFailure(404, "unknown resource " + parsed.plural + " in " + parsed.apiVersion, "NotFound");
  }

  try {
    await invokeCapability("k8s.deleteResource", {
      context: backendContext(ctx),
      kind: resolved.kind,
      namespace: parsed.namespace ?? "",
      name: parsed.name,
      group: resolved.group,
      version: resolved.version,
      plural: resolved.plural,
    });
  } catch (error) {
    return capabilityErrorResponse(error);
  }

  return jsonResponse(200, {
    kind: "Status",
    apiVersion: "v1",
    metadata: {},
    status: "Success",
    details: { name: parsed.name, group: resolved.group, kind: resolved.kind, uid: "" },
    code: 200,
  });
}

async function scaleResource(ctx: ContextDto, parsed: ParsedKubePath, body: unknown): Promise<Response> {
  if (!parsed.name) return statusFailure(400, "scale requires a resource name", "BadRequest");
  const spec = asRecord(asRecord(body)?.spec);
  const replicas = spec?.replicas ?? asRecord(body)?.replicas;
  if (typeof replicas !== "number" || !Number.isInteger(replicas) || replicas < 0) {
    return statusFailure(400, "scale patch must carry an integer spec.replicas", "BadRequest");
  }
  const resolved = await resolveKind(ctx, parsed);
  if (!resolved) {
    return statusFailure(404, "unknown resource " + parsed.plural + " in " + parsed.apiVersion, "NotFound");
  }

  try {
    await invokeCapability("k8s.scale", {
      context: backendContext(ctx),
      kind: resolved.kind,
      namespace: parsed.namespace ?? "",
      name: parsed.name,
      replicas,
    });
  } catch (error) {
    return capabilityErrorResponse(error);
  }

  return jsonResponse(200, {
    kind: "Scale",
    apiVersion: "autoscaling/v1",
    metadata: { name: parsed.name, namespace: parsed.namespace ?? "" },
    spec: { replicas },
    status: { replicas },
  });
}

async function restartWorkload(ctx: ContextDto, parsed: ParsedKubePath): Promise<Response> {
  if (!parsed.name) return statusFailure(400, "restart requires a resource name", "BadRequest");
  const resolved = await resolveKind(ctx, parsed);
  if (!resolved) {
    return statusFailure(404, "unknown resource " + parsed.plural + " in " + parsed.apiVersion, "NotFound");
  }

  try {
    await invokeCapability("k8s.rolloutRestart", {
      context: backendContext(ctx),
      kind: resolved.kind,
      namespace: parsed.namespace ?? "",
      name: parsed.name,
    });
  } catch (error) {
    return capabilityErrorResponse(error);
  }

  const updated = await fetchObject(ctx, objectPathOf(parsed, parsed.name));
  if (updated !== undefined) return jsonResponse(200, updated);

  return jsonResponse(200, {
    apiVersion: parsed.apiVersion,
    kind: resolved.kind,
    metadata: { name: parsed.name, namespace: parsed.namespace },
  });
}

async function cordonNode(ctx: ContextDto, parsed: ParsedKubePath, unschedulable: boolean): Promise<Response> {
  if (!parsed.name) return statusFailure(400, "cordon requires a node name", "BadRequest");
  try {
    await invokeCapability("k8s.cordonNode", {
      context: backendContext(ctx),
      name: parsed.name,
      unschedulable,
    });
  } catch (error) {
    return capabilityErrorResponse(error);
  }
  const updated = await fetchObject(ctx, objectPathOf(parsed, parsed.name));
  if (updated !== undefined) return jsonResponse(200, updated);
  return jsonResponse(200, {
    apiVersion: parsed.apiVersion,
    kind: "Node",
    metadata: { name: parsed.name },
    spec: { unschedulable },
  });
}

async function evictPod(ctx: ContextDto, parsed: ParsedKubePath): Promise<Response> {
  if (!parsed.name || !parsed.namespace) {
    return statusFailure(400, "pod eviction requires namespace and name", "BadRequest");
  }
  try {
    await invokeCapability("k8s.evictPod", {
      context: backendContext(ctx),
      namespace: parsed.namespace,
      pod: parsed.name,
    });
  } catch (error) {
    return capabilityErrorResponse(error);
  }
  return jsonResponse(200, {
    kind: "Status",
    apiVersion: "v1",
    metadata: {},
    status: "Success",
    code: 200,
  });
}

/** Answers a non-GET request below /api-kube by calling the matching srelens capability. */
export async function kubeMutationRequest(
  ctx: ContextDto,
  url: URL,
  init: BridgeFetchInit | undefined,
): Promise<Response> {
  const method = (init?.method ?? "GET").toUpperCase();
  const pathname = url.pathname.slice("/api-kube".length);
  const parsed = parseKubePath(pathname);
  if (!parsed) {
    return statusFailure(400, "not a Kubernetes API path: " + pathname, "BadRequest");
  }

  debugLog(method, pathname + url.search);

  if (method === "DELETE") {
    return deleteResource(ctx, parsed, url);
  }

  const body = await readJsonBody(init);

  if (method === "POST") {
    if (parsed.subresource === "eviction" && parsed.plural === "pods") {
      return evictPod(ctx, parsed);
    }
    if (!parsed.name && !parsed.subresource) {
      return applyManifest(ctx, parsed, body, method);
    }
    return statusFailure(501, "srelens-freelens: POST " + pathname + " is not bridged yet", "NotImplemented");
  }

  if (method === "PUT") {
    if (parsed.name && !parsed.subresource) {
      return applyManifest(ctx, parsed, body, method);
    }
    return statusFailure(501, "srelens-freelens: PUT " + pathname + " is not bridged yet", "NotImplemented");
  }

  if (method === "PATCH") {
    if (parsed.name && parsed.subresource === "scale") {
      return scaleResource(ctx, parsed, body);
    }
    if (parsed.name && !parsed.subresource) {
      if (Array.isArray(body)) {
        // Freelens' YAML editor sends an RFC 6902 JSON Patch (createPatch()).
        return applyJsonPatch(ctx, parsed, body);
      }
      if (isRestartPatch(body)) return restartWorkload(ctx, parsed);
      const unschedulable = parsed.plural === "nodes" ? cordonPatchValue(body) : undefined;
      if (unschedulable !== undefined) return cordonNode(ctx, parsed, unschedulable);
    }
    return statusFailure(
      501,
      "srelens-freelens: PATCH " + pathname + " is not bridged yet (JSON patch, scale, rollout restart and node cordon are)",
      "NotImplemented",
    );
  }

  return statusFailure(501, "srelens-freelens: " + method + " " + pathname + " is not bridged yet", "NotImplemented");
}

function debugLog(...args: unknown[]): void {
  if ((globalThis as { __SRELENS_BRIDGE_DEBUG__?: boolean }).__SRELENS_BRIDGE_DEBUG__) {
    console.info("[bridge-mutation]", ...args);
  }
}
