// The non-Kubernetes "freelens-proxy" routes Freelens calls on the cluster's
// synthetic proxy origin (https://<clusterId>.renderer.freelens.app/api/...):
//
//   /api/pods/port-forward/...  -> srelens start/list/stop_port_forward
//   /api/metrics, /api/metrics/providers -> srelens prometheusDiscover + range query
//   /api/v2/releases/...        -> k8s.helmInstall/Upgrade/Rollback/Uninstall
//                                  and k8s.getHelmRelease (values/history)
//   /api/v2/charts/...          -> local helm CLI via the bridge (repo charts/show)
//
// As with kube reads, every response is shaped the way Freelens' existing
// renderer expects, so no Freelens component is changed.

import { getHelmLikeQueryFor } from "@freelens-prometheus/helm-provider.injectable";
import { invokeCapability } from "./backend";
import { backendContext, type ContextDto } from "./contexts";
import {
  capabilityErrorResponse,
  errorText,
  jsonResponse,
  reasonForStatus,
  statusFailure,
  statusForCapabilityError,
  textResponse,
} from "./responses";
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
    return text;
  }
}

function decodeSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

/* ------------------------------------------------------------------ */
/* Port-forward routes                                                 */
/* ------------------------------------------------------------------ */

interface ForwardEntry {
  id: number;
  context: string;
  namespace: string;
  kind: string;
  name: string;
  remotePort: number;
  localPort: number;
  ended?: boolean;
}

const localForwards = new Map<string, ForwardEntry>();

function forwardKey(entry: Pick<ForwardEntry, "context" | "namespace" | "kind" | "name" | "remotePort">): string {
  return [entry.context, entry.namespace, entry.kind.toLowerCase(), entry.name, entry.remotePort].join("|");
}

function normalizeForwardKind(value: string): "Pod" | "Service" | undefined {
  const lower = value.toLowerCase();
  if (lower === "pod" || lower === "pods") return "Pod";
  if (lower === "service" || lower === "services") return "Service";
  return undefined;
}

async function listForwards(): Promise<ForwardEntry[]> {
  let listed: ForwardEntry[] = [];
  try {
    const out = await invokeCommand<{ forwards?: ForwardEntry[] } | ForwardEntry[] | null>("list_forwards", {});
    if (Array.isArray(out)) listed = out;
    else if (out && Array.isArray(out.forwards)) listed = out.forwards;
  } catch (error) {
    // list_forwards is only a lookup aid; the local map still knows what this frame started.
    console.warn("[bridge] list_forwards failed", error);
  }
  const byId = new Map<number, ForwardEntry>();
  for (const entry of [...localForwards.values(), ...listed]) {
    if (entry && typeof entry.id === "number") byId.set(entry.id, entry);
  }
  return [...byId.values()];
}

async function findForward(
  ctx: ContextDto,
  namespace: string,
  kind: string,
  name: string,
  remotePort: number,
): Promise<ForwardEntry | undefined> {
  const wanted = { context: backendContext(ctx), namespace, kind, name, remotePort };
  const key = forwardKey(wanted);
  const forwards = await listForwards();
  return forwards.find((entry) => !entry.ended && forwardKey(entry) === key);
}

async function portForwardRequest(
  ctx: ContextDto,
  method: string,
  namespace: string,
  kindParam: string,
  name: string,
  url: URL,
): Promise<Response> {
  const kind = normalizeForwardKind(kindParam);
  if (!kind) {
    return statusFailure(400, "port-forward supports Pod and Service targets, not " + kindParam, "BadRequest");
  }
  const port = Number(url.searchParams.get("port"));
  const forwardPortRaw = url.searchParams.get("forwardPort");
  const forwardPort = forwardPortRaw === null || forwardPortRaw === "" ? 0 : Number(forwardPortRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return statusFailure(400, "port-forward needs a remote port between 1 and 65535", "BadRequest");
  }
  if (!Number.isInteger(forwardPort) || forwardPort < 0 || forwardPort > 65535) {
    return statusFailure(400, "port-forward forwardPort must be between 0 and 65535", "BadRequest");
  }

  if (method === "GET") {
    const existing = await findForward(ctx, namespace, kind, name, port);
    return jsonResponse(200, { port: existing?.localPort ?? null });
  }

  if (method === "POST") {
    const existing = await findForward(ctx, namespace, kind, name, port);
    if (existing) {
      return jsonResponse(200, { port: existing.localPort });
    }

    try {
      // Rust's ForwardInfo serialises camelCase: { id, localPort, startedAt }.
      // Accept the snake_case spelling too, defensively (older bridge builds).
      const info = await invokeCommand<
        { id: number; localPort?: number; local_port?: number; startedAt?: number } | null
      >("start_port_forward", {
        context: backendContext(ctx),
        namespace,
        kind,
        name,
        remotePort: port,
        localPort: forwardPort > 0 ? forwardPort : null,
      });
      const boundPort = info?.localPort ?? info?.local_port;
      if (!info || typeof info.id !== "number" || typeof boundPort !== "number") {
        return statusFailure(502, "port-forward did not start", "BadGateway");
      }
      const entry: ForwardEntry = {
        id: info.id,
        context: backendContext(ctx),
        namespace,
        kind,
        name,
        remotePort: port,
        localPort: boundPort,
      };
      localForwards.set(forwardKey(entry), entry);
      return jsonResponse(200, { port: boundPort });
    } catch (error) {
      return statusFailure(502, "Failed to forward port " + port + ": " + errorText(error), "BadGateway");
    }
  }

  if (method === "DELETE") {
    const existing = await findForward(ctx, namespace, kind, name, port);
    if (existing) {
      try {
        await invokeCommand("stop_port_forward", { id: existing.id });
      } catch (error) {
        return statusFailure(502, "error stopping port-forward: " + errorText(error), "BadGateway");
      }
      localForwards.delete(forwardKey(existing));
    }
    return jsonResponse(200, { status: true });
  }

  return statusFailure(405, "method " + method + " is not allowed on port-forward routes", "MethodNotAllowed");
}

/* ------------------------------------------------------------------ */
/* Metrics routes                                                      */
/* ------------------------------------------------------------------ */

interface PrometheusCandidate {
  namespace: string;
  service: string;
  port: number;
  flavour?: string;
}

const discoveryCache = new Map<string, { expires: number; candidate: Promise<PrometheusCandidate | undefined> }>();
const DISCOVERY_TTL_MS = 60_000;
const initialFilesystemMountpoints = "/|/local";
const helmPrometheusQuery = getHelmLikeQueryFor({ rateAccuracy: "5m" });

async function discoverPrometheus(clusterKey: string, ctx: ContextDto): Promise<PrometheusCandidate | undefined> {
  const now = Date.now();
  const cached = discoveryCache.get(clusterKey);
  if (cached && cached.expires > now) return cached.candidate;

  const candidate = invokeCapability<{ candidates?: PrometheusCandidate[] }>("k8s.prometheusDiscover", {
    context: backendContext(ctx),
  })
    .then((out) => (Array.isArray(out?.candidates) && out.candidates.length > 0 ? out.candidates[0] : undefined))
    .catch((error) => {
      console.warn("[bridge] k8s.prometheusDiscover failed", error);
      discoveryCache.delete(clusterKey);
      return undefined;
    });

  discoveryCache.set(clusterKey, { expires: now + DISCOVERY_TTL_MS, candidate });
  return candidate;
}

function emptyMetricResult(): unknown {
  return { status: "success", data: { resultType: "matrix", result: [] } };
}

async function runRangeQuery(
  ctx: ContextDto,
  candidate: PrometheusCandidate,
  query: string,
  start: string,
  end: string,
  step: string,
): Promise<unknown> {
  const result = await invokeCommand<{ status: number; body: unknown }>("freelens_prometheus_range", {
    context: backendContext(ctx),
    namespace: candidate.namespace,
    service: candidate.service,
    port: candidate.port,
    query,
    start,
    end,
    step,
  });
  if (!result || result.status !== 200) {
    const status = result?.status ?? 502;
    const body = asRecord(result?.body);
    throw new Error(body?.message ? String(body.message) : "metrics backend answered HTTP " + status);
  }
  const body = asRecord(result.body);
  if (body?.status === "error") {
    const kind = asString(body.errorType) ?? "error";
    const detail = asString(body.error) ?? "query failed";
    throw new Error(kind + ": " + detail);
  }
  return result.body;
}

async function metricsRequest(ctx: ContextDto, clusterKey: string, url: URL, init: BridgeFetchInit): Promise<Response> {
  const payload = await readJsonBody(init);
  const start = url.searchParams.get("start") ?? "";
  const end = url.searchParams.get("end") ?? "";
  const step = url.searchParams.get("step") ?? "";
  if (!start || !end || !step) {
    return statusFailure(400, "metrics queries require start, end and step", "BadRequest");
  }

  const candidate = await discoverPrometheus(clusterKey, ctx);
  if (!candidate) {
    // Freelens' own route answers {} when the cluster has no metrics backend.
    return jsonResponse(200, {});
  }

  const range = (promql: string) => runRangeQuery(ctx, candidate, promql, start, end, step);

  if (typeof payload === "string") {
    try {
      return jsonResponse(200, await range(payload));
    } catch (error) {
      console.warn("[bridge] metrics query failed", error);
      return jsonResponse(200, {});
    }
  }

  if (Array.isArray(payload)) {
    try {
      return jsonResponse(200, await Promise.all(payload.map((promql) => range(String(promql)))));
    } catch (error) {
      console.warn("[bridge] metrics queries failed", error);
      return jsonResponse(200, {});
    }
  }

  const queries = asRecord(payload);
  if (!queries) return jsonResponse(200, {});

  const entries = Object.entries(queries).map(([metricName, rawOpts]) => {
    const opts = asRecord(rawOpts) ?? {};
    const mountpoints = asString(opts.mountpoints) ?? initialFilesystemMountpoints;
    let promql: string | undefined;
    try {
      promql = helmPrometheusQuery({ ...opts, mountpoints }, metricName);
    } catch (error) {
      console.warn("[bridge] unknown metrics query", metricName, error);
    }
    return { metricName, promql };
  });

  const attempted = entries.filter((entry): entry is { metricName: string; promql: string } => !!entry.promql);
  const settled = await Promise.allSettled(attempted.map((entry) => range(entry.promql)));
  const failures = settled.filter((result) => result.status === "rejected").length;

  // Like Freelens' route: only when every query fails is Prometheus treated as unavailable.
  if (attempted.length > 0 && failures === attempted.length) {
    console.warn("[bridge] all metrics queries failed");
    return jsonResponse(200, {});
  }

  const byQuery = new Map<string, unknown>();
  attempted.forEach((entry, index) => {
    const result = settled[index];
    byQuery.set(entry.metricName, result.status === "fulfilled" ? result.value : emptyMetricResult());
  });

  const response: Record<string, unknown> = {};
  for (const { metricName, promql } of entries) {
    response[metricName] = promql ? (byQuery.get(metricName) ?? emptyMetricResult()) : emptyMetricResult();
  }
  return jsonResponse(200, response);
}

/* ------------------------------------------------------------------ */
/* Helm routes                                                         */
/* ------------------------------------------------------------------ */

interface HelmReleaseDetail {
  name: string;
  namespace: string;
  revision: number;
  status: string;
  chart: string;
  chartVersion: string;
  appVersion: string;
  updated: string;
  valuesYaml: string;
  chartValuesYaml?: string;
  computedValuesYaml?: string;
  manifest: string;
  notes: string;
  history: Array<{
    revision: number;
    status: string;
    updated: string;
    chartVersion: string;
    description: string;
  }>;
}

interface RawChart {
  apiVersion: string;
  name: string;
  version: string;
  repo: string;
  created: string;
  appVersion?: string;
  description?: string;
  [key: string]: unknown;
}

function compareChartVersions(a: string, b: string): number {
  const clean = (version: string) => version.replace(/^v/i, "").split(/[.+-]/);
  const left = clean(a);
  const right = clean(b);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const l = left[i] ?? "0";
    const r = right[i] ?? "0";
    const ln = Number(l);
    const rn = Number(r);
    if (Number.isFinite(ln) && Number.isFinite(rn)) {
      if (ln !== rn) return rn - ln;
    } else if (l !== r) {
      return r.localeCompare(l);
    }
  }
  return 0;
}

async function helmChartGroups(): Promise<Record<string, Record<string, RawChart[]>>> {
  const groups = await invokeCommand<Record<string, Record<string, RawChart[]>> | null>("freelens_helm_repo_charts", {});
  const result: Record<string, Record<string, RawChart[]>> = {};
  for (const [repo, charts] of Object.entries(groups ?? {})) {
    if (!charts || typeof charts !== "object") continue;
    result[repo] = {};
    for (const [chart, versions] of Object.entries(charts)) {
      if (!Array.isArray(versions)) continue;
      result[repo][chart] = [...versions].sort((a, b) => compareChartVersions(a.version, b.version));
    }
  }
  return result;
}

async function helmDetail(ctx: ContextDto, namespace: string, name: string): Promise<HelmReleaseDetail> {
  return invokeCapability<HelmReleaseDetail>("k8s.getHelmRelease", {
    context: backendContext(ctx),
    namespace,
    name,
  });
}

async function helmReleasesRoute(
  ctx: ContextDto,
  method: string,
  namespace: string,
  name: string,
  suffix: string | undefined,
  url: URL,
  init: BridgeFetchInit,
): Promise<Response> {
  if (method === "GET" && (suffix === "values" || !suffix)) {
    // /api/v2/releases/:ns/:name/values (and the older /api/v2/release/... typo route)
    if (!suffix) {
      return statusFailure(404, "unknown Helm release route", "NotFound");
    }
    try {
      const detail = await helmDetail(ctx, namespace, name);
      const all = url.searchParams.get("all") === "true" || url.searchParams.get("all") === "1";
      return textResponse(200, all ? detail.computedValuesYaml ?? detail.chartValuesYaml ?? "" : detail.valuesYaml ?? "");
    } catch (error) {
      return capabilityErrorResponse(error);
    }
  }

  if (method === "GET" && suffix === "history") {
    try {
      const detail = await helmDetail(ctx, namespace, name);
      const chartLabel = detail.chart
        ? detail.chartVersion
          ? detail.chart + "-" + detail.chartVersion
          : detail.chart
        : "";
      const history = (detail.history ?? []).map((entry) => ({
        revision: entry.revision,
        updated: entry.updated,
        status: entry.status,
        chart: entry.chartVersion ? (detail.chart ? detail.chart + "-" + entry.chartVersion : entry.chartVersion) : chartLabel,
        app_version: detail.appVersion ?? "",
        description: entry.description ?? "",
      }));
      return jsonResponse(200, history);
    } catch (error) {
      return capabilityErrorResponse(error);
    }
  }

  if (method === "PUT" && suffix === "rollback") {
    const payload = asRecord(await readJsonBody(init));
    const revision = Number(payload?.revision);
    if (!Number.isInteger(revision) || revision < 1) {
      return statusFailure(400, "rollback requires an integer revision >= 1", "BadRequest");
    }
    try {
      await invokeCapability("k8s.helmRollback", {
        context: backendContext(ctx),
        name,
        namespace,
        revision,
      });
      return jsonResponse(200, {});
    } catch (error) {
      return capabilityErrorResponse(error);
    }
  }

  if (method === "PUT" && !suffix) {
    const payload = asRecord(await readJsonBody(init));
    if (!payload) return statusFailure(400, "upgrade requires a JSON payload", "BadRequest");
    try {
      const out = await invokeCapability<{ output?: string }>("k8s.helmUpgrade", {
        context: backendContext(ctx),
        name,
        namespace,
        chart: String(payload.chart ?? ""),
        version: asString(payload.version) ?? null,
        values: typeof payload.values === "string" ? payload.values : "",
      });
      return jsonResponse(200, { log: out?.output ?? "" });
    } catch (error) {
      return capabilityErrorResponse(error);
    }
  }

  if (method === "DELETE" && !suffix) {
    try {
      const out = await invokeCapability<{ output?: string }>("k8s.helmUninstall", {
        context: backendContext(ctx),
        name,
        namespace,
      });
      return jsonResponse(200, { status: true, log: out?.output ?? "" });
    } catch (error) {
      return capabilityErrorResponse(error);
    }
  }

  return statusFailure(405, "method " + method + " is not supported on this Helm release route", "MethodNotAllowed");
}

async function helmInstallRoute(ctx: ContextDto, init: BridgeFetchInit): Promise<Response> {
  const payload = asRecord(await readJsonBody(init));
  if (!payload) return statusFailure(400, "install requires a JSON payload", "BadRequest");
  const chart = String(payload.chart ?? "");
  const namespace = asString(payload.namespace) ?? "default";
  const version = asString(payload.version) ?? null;
  const values = typeof payload.values === "string" ? payload.values : "";
  // srelens' helmInstall capability always names the release; Freelens allows
  // leaving the name empty (helm --generate-name). Generate one in that case.
  const chartBase = chart.split("/").pop()?.replace(/[^a-zA-Z0-9-]/g, "") || "release";
  const suffix = Math.floor(Date.now() / 1000).toString(36) + Math.random().toString(36).slice(2, 5);
  const name = asString(payload.name) ?? (chartBase + "-" + suffix).slice(0, 63);

  try {
    const out = await invokeCapability<{ output?: string }>("k8s.helmInstall", {
      context: backendContext(ctx),
      name,
      chart,
      namespace,
      values,
      version,
    });
    const output = out?.output ?? "";
    let releaseName = name;
    try {
      const parsed = JSON.parse(output);
      if (parsed && typeof parsed.name === "string" && parsed.name) releaseName = parsed.name;
    } catch {
      // helm may print a plain success line; generated/requested name stands.
    }
    return jsonResponse(201, {
      log: output,
      release: { name: releaseName, namespace },
    });
  } catch (error) {
    return capabilityErrorResponse(error);
  }
}

/* ------------------------------------------------------------------ */
/* Router                                                              */
/* ------------------------------------------------------------------ */

export async function proxyApiRequest(
  clusterId: string,
  ctx: ContextDto,
  url: URL,
  init: BridgeFetchInit | undefined,
): Promise<Response> {
  const method = (init?.method ?? "GET").toUpperCase();
  const pathname = url.pathname;

  // ---- port-forward ----
  const pf = /^\/api\/pods\/port-forward\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(pathname);
  if (pf) {
    const namespace = decodeSegment(pf[1]);
    const kind = decodeSegment(pf[2]);
    const name = decodeSegment(pf[3]);
    if (!namespace || !kind || !name) {
      return statusFailure(400, "invalid port-forward path", "BadRequest");
    }
    return portForwardRequest(ctx, method, namespace, kind, name, url);
  }

  // ---- metrics ----
  if (pathname === "/api/metrics/providers" && method === "GET") {
    // Our metrics route auto-discovers Prometheus through srelens regardless
    // of which provider id the cluster settings hold, so one honest entry.
    return jsonResponse(200, [
      { name: "Prometheus (auto-detected by srelens)", id: "srelens", isConfigurable: true },
    ]);
  }
  if (pathname === "/api/metrics" && method === "POST") {
    return metricsRequest(ctx, clusterId, url, init ?? {});
  }

  // ---- Helm charts ----
  if (pathname === "/api/v2/charts" && method === "GET") {
    try {
      return jsonResponse(200, await helmChartGroups());
    } catch (error) {
      return statusFailure(502, "Failed to list Helm charts: " + errorText(error), "BadGateway");
    }
  }

  const chartRoute = /^\/api\/v2\/charts\/([^/]+)\/([^/]+)\/(versions|values|readme)$/.exec(pathname);
  if (chartRoute && method === "GET") {
    const repo = decodeSegment(chartRoute[1]);
    const chart = decodeSegment(chartRoute[2]);
    const action = chartRoute[3];
    if (!repo || !chart) return statusFailure(400, "invalid chart path", "BadRequest");
    if (action === "versions") {
      try {
        const groups = await helmChartGroups();
        return jsonResponse(200, groups[repo]?.[chart] ?? []);
      } catch (error) {
        return statusFailure(502, "Failed to list chart versions: " + errorText(error), "BadGateway");
      }
    }
    try {
      const version = url.searchParams.get("version") || null;
      const output = await invokeCommand<string>("freelens_helm_show", {
        kind: action,
        chart: repo + "/" + chart,
        version,
      });
      return textResponse(200, output ?? "");
    } catch (error) {
      const message = "helm show " + action + " failed: " + errorText(error);
      const status = statusForCapabilityError(message, 502);
      return statusFailure(status, message, reasonForStatus(status));
    }
  }

  // ---- Helm releases ----
  if (pathname === "/api/v2/releases" && method === "POST") {
    return helmInstallRoute(ctx, init ?? {});
  }

  const releaseRoute = /^\/api\/v2\/releases\/([^/]+)\/([^/]+)(?:\/(values|history|rollback))?$/.exec(pathname);
  if (releaseRoute) {
    const namespace = decodeSegment(releaseRoute[1]);
    const name = decodeSegment(releaseRoute[2]);
    if (!namespace || !name) return statusFailure(400, "invalid Helm release path", "BadRequest");
    return helmReleasesRoute(ctx, method, namespace, name, releaseRoute[3], url, init ?? {});
  }

  // Older Freelens code asked for /v2/release/... (singular) values.
  const legacyValuesRoute = /^\/api\/v2\/release\/([^/]+)\/([^/]+)\/values$/.exec(pathname);
  if (legacyValuesRoute && method === "GET") {
    const namespace = decodeSegment(legacyValuesRoute[1]);
    const name = decodeSegment(legacyValuesRoute[2]);
    if (!namespace || !name) return statusFailure(400, "invalid Helm release path", "BadRequest");
    return helmReleasesRoute(ctx, method, namespace, name, "values", url, init ?? {});
  }

  return statusFailure(
    501,
    "srelens-freelens: " + method + " " + pathname + " is not bridged yet",
    "NotImplemented",
  );
}
