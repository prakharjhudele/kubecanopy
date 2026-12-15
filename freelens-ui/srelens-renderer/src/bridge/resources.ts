// Kubernetes API path parsing and resource-kind discovery for the write
// bridge. Freelens' KubeApi sends REST calls; srelens capabilities want the
// resource's kind (and, for custom resources, group/version/plural). The
// cluster's discovery list from k8s.listApiKinds supplies that mapping.

import { invokeCapability } from "./backend";
import { backendContext, clusterIdOf, type ContextDto } from "./contexts";

export interface ApiKind {
  group: string;
  version: string;
  kind: string;
  plural: string;
  namespaced: boolean;
}

const kindsByCluster = new Map<string, Promise<ApiKind[]>>();

export async function listApiKinds(ctx: ContextDto): Promise<ApiKind[]> {
  const clusterId = clusterIdOf(ctx);
  let pending = kindsByCluster.get(clusterId);
  if (!pending) {
    pending = invokeCapability<{ kinds: ApiKind[] }>("k8s.listApiKinds", {
      context: backendContext(ctx),
    }).then((out) => (Array.isArray(out?.kinds) ? out.kinds : []));
    kindsByCluster.set(clusterId, pending);
    pending.catch(() => kindsByCluster.delete(clusterId));
  }
  return pending;
}

export function forgetApiKinds(clusterId?: string): void {
  if (clusterId) kindsByCluster.delete(clusterId);
  else kindsByCluster.clear();
}

export interface ParsedKubePath {
  group: string;
  version: string;
  apiVersion: string;
  namespace?: string;
  plural: string;
  name?: string;
  subresource?: string;
}

/** Parses /api/<v>/... and /apis/<group>/<v>/... collection/object paths. */
export function parseKubePath(pathname: string): ParsedKubePath | undefined {
  const clean = pathname.split("?")[0];
  const rawParts = clean.split("/").filter(Boolean);
  let parts: string[];
  try {
    parts = rawParts.map((part) => decodeURIComponent(part));
  } catch {
    return undefined;
  }

  let group = "";
  let version = "";
  let index = 0;

  if (parts[0] === "api" && parts.length >= 3) {
    version = parts[1];
    index = 2;
  } else if (parts[0] === "apis" && parts.length >= 4) {
    group = parts[1];
    version = parts[2];
    index = 3;
  } else {
    return undefined;
  }

  let namespace: string | undefined;
  if (parts[index] === "namespaces") {
    const rest = parts.length - index;
    if (rest <= 2) {
      // /api/v1/namespaces (the list) or /api/v1/namespaces/<name> (the Namespace object).
      return {
        group,
        version,
        apiVersion: group ? group + "/" + version : version,
        plural: "namespaces",
        name: rest === 2 ? parts[index + 1] : undefined,
      };
    }
    namespace = parts[index + 1];
    index += 2;
  }

  const plural = parts[index];
  if (!plural) return undefined;
  const name = parts[index + 1];
  const subresource = parts[index + 2];

  return {
    group,
    version,
    apiVersion: group ? group + "/" + version : version,
    namespace,
    plural,
    name,
    subresource,
  };
}

export function collectionPathOf(parsed: ParsedKubePath): string {
  const prefix = parsed.group ? "/apis/" + parsed.group + "/" + parsed.version : "/api/" + parsed.version;
  const namespace = parsed.namespace ? "/namespaces/" + encodeURIComponent(parsed.namespace) : "";
  return prefix + namespace + "/" + parsed.plural;
}

export function objectPathOf(parsed: ParsedKubePath, name: string, namespace?: string): string {
  const ns = namespace ?? parsed.namespace;
  const prefix = parsed.group ? "/apis/" + parsed.group + "/" + parsed.version : "/api/" + parsed.version;
  const namespacePart = ns ? "/namespaces/" + encodeURIComponent(ns) : "";
  return prefix + namespacePart + "/" + parsed.plural + "/" + encodeURIComponent(name);
}

export interface ResolvedKind {
  kind: string;
  namespaced: boolean;
  group: string;
  version: string;
  plural: string;
}

export async function resolveKind(ctx: ContextDto, parsed: ParsedKubePath): Promise<ResolvedKind | undefined> {
  const kinds = await listApiKinds(ctx);
  const exact = kinds.find(
    (kind) => kind.plural === parsed.plural && kind.group === parsed.group && kind.version === parsed.version,
  );
  const sameGroup = exact ?? kinds.find((kind) => kind.plural === parsed.plural && kind.group === parsed.group);
  const found = sameGroup ?? kinds.find((kind) => kind.plural === parsed.plural);
  if (!found) return undefined;
  return {
    kind: found.kind,
    namespaced: found.namespaced,
    group: parsed.group,
    version: parsed.version,
    plural: parsed.plural,
  };
}
