// The fetch implementation Freelens' DI uses instead of the browser's
// (overriding fetchImplementationInjectionToken). KubeJsonApi/JsonApi issue
// every cluster request against https://<clusterId>.renderer.freelens.app/api-kube/...
// which, in Freelens, freelens-proxy served in Electron's main process. Here
// the URL is parsed and answered by the srelens Rust backend:
//
//   GET list/object  -> freelens_kube_get   (kube-rs Client::request, read-only)
//   GET ?watch=...   -> freelens_kube_watch (kube-rs Api::watch from the list's resourceVersion, raw NDJSON frames)
//   GET .../log      -> freelens_pod_logs (text) / freelens_kube_logs (follow stream)
//   DELETE/POST/PUT/PATCH -> srelens capabilities (see mutations.ts)
//
// Requests on /api/... on the same proxy origin are answered by proxy-api.ts
// (port-forward, metrics, Helm). Everything else passes through to the browser's
// fetch (external HTTPS).

import { invokeCapability } from "./backend";
import { backendContext, contextForClusterId, type ContextDto } from "./contexts";
import { reportBridgeError } from "./error-banner";
import { autoSkipTlsForCluster, tlsErrorAction } from "./tls-override";
import { kubeMutationRequest } from "./mutations";
import { proxyApiRequest } from "./proxy-api";
import { errorText, jsonTextResponse, parseJsonText, statusFailure } from "./responses";
import { invokeCommand, openStream } from "./transport";

interface BridgeFetchInit {
  method?: string;
  headers?: unknown;
  body?: unknown;
  signal?: AbortSignal | null;
}

const PROXY_SUFFIX = ".renderer.freelens.app";

// Set globalThis.__SRELENS_BRIDGE_DEBUG__ = true (harness/tests) to log every bridged request.
function debugLog(...args: unknown[]): void {
  if ((globalThis as { __SRELENS_BRIDGE_DEBUG__?: boolean }).__SRELENS_BRIDGE_DEBUG__) {
    console.info("[bridge-fetch]", ...args);
  }
}

export interface KubeProxyTarget {
  clusterId: string;
  /** Path below /api-kube, with its query string: /api/v1/namespaces/default/pods?... */
  apiPath: string;
}

export function clusterIdFromProxyHost(url: URL): string | undefined {
  const host = url.hostname.toLowerCase();
  if (!host.endsWith(PROXY_SUFFIX)) return undefined;
  const clusterId = host.slice(0, -PROXY_SUFFIX.length).replace(/\.renderer$/, "");
  if (!clusterId || clusterId.includes(".")) return undefined;
  return clusterId;
}

export function parseKubeProxyUrl(url: URL): KubeProxyTarget | undefined {
  const clusterId = clusterIdFromProxyHost(url);
  if (!clusterId) return undefined;
  if (!url.pathname.startsWith("/api-kube/")) return undefined;
  return { clusterId, apiPath: url.pathname.slice("/api-kube".length) + url.search };
}

interface PodLogsTarget {
  namespace: string;
  pod: string;
}

export function parsePodLogPath(pathname: string): PodLogsTarget | undefined {
  const match = /^\/api\/v1\/namespaces\/([^/]+)\/pods\/([^/]+)\/log$/.exec(pathname);
  if (!match) return undefined;
  return { namespace: decodeURIComponent(match[1]), pod: decodeURIComponent(match[2]) };
}

interface PodLogsAnswer {
  status: number;
  text: string;
}

async function logsRequest(
  ctx: ContextDto,
  url: URL,
  target: PodLogsTarget,
  follow: boolean,
): Promise<Response> {
  const params = url.searchParams;
  const container = params.get("container") ?? undefined;
  const previous = params.get("previous") === "true" || params.get("previous") === "1";
  const timestamps = params.get("timestamps") === "true" || params.get("timestamps") === "1";
  const tailRaw = params.get("tailLines");
  const tailLines = tailRaw !== null && tailRaw !== "" ? Number(tailRaw) : undefined;
  const sinceRaw = params.get("sinceSeconds");
  const sinceSeconds = sinceRaw !== null && sinceRaw !== "" ? Number(sinceRaw) : undefined;
  const sinceTime = params.get("sinceTime") ?? undefined;

  const logArgs = {
    context: backendContext(ctx),
    namespace: target.namespace,
    pod: target.pod,
    container: container ?? null,
    previous,
    timestamps,
    tailLines: tailLines !== undefined && Number.isFinite(tailLines) ? tailLines : null,
    sinceSeconds: sinceSeconds !== undefined && Number.isFinite(sinceSeconds) ? sinceSeconds : null,
    sinceTime: sinceTime ?? null,
  };

  if (!follow) {
    const readOnce = () => invokeCommand<PodLogsAnswer>("freelens_pod_logs", logArgs);
    let answer: PodLogsAnswer;

    try {
      answer = await readOnce();
    } catch (error) {
      if (await autoSkipTlsForCluster(ctx, serverPrefix(ctx.server) + errorText(error))) {
        try {
          answer = await readOnce();
        } catch (retryError) {
          return statusFailure(502, errorText(retryError));
        }
      } else {
        return statusFailure(502, errorText(error));
      }
    }

    if (answer.status !== 200) {
      const detail = serverPrefix(ctx.server) + (answer.text || "pod logs request failed");
      reportBridgeError(
        "GET " + url.pathname + " failed (HTTP " + answer.status + ")",
        detail,
        tlsErrorAction(ctx, detail),
      );
      return statusFailure(answer.status, answer.text || "pod logs request failed");
    }
    return new Response(answer.text ?? "", {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }

  const encoder = new TextEncoder();
  let close = () => {};
  let finished = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const finish = () => {
        finished = true;
        close();
      };
      const handle = openStream(
        "freelens_kube_logs",
        logArgs,
        (rawFrame) => {
          const frame = rawFrame as { kind: string; text?: string; message?: string };
          if (finished) return;
          if (frame.kind === "chunk") {
            controller.enqueue(encoder.encode(frame.text ?? ""));
          } else if (frame.kind === "end") {
            finish();
            try {
              controller.close();
            } catch {
              // already closed
            }
          } else if (frame.kind === "error") {
            finish();
            try {
              controller.error(new Error(frame.message || "log stream failed"));
            } catch {
              // already errored
            }
          }
        },
        { stopCommand: "freelens_kube_logs_stop" },
      );
      close = () => handle.close();
      handle.opened.catch((error) => {
        if (finished) return;
        finished = true;
        try {
          controller.error(new Error(errorText(error)));
        } catch {
          // already closed
        }
      });
    },
    cancel() {
      finished = true;
      close();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

function watchRequest(ctx: ContextDto, apiPath: string, init?: BridgeFetchInit): Response {
  const encoder = new TextEncoder();
  let close = () => {};
  let finished = false;
  const onAbort = () => {
    finished = true;
    close();
  };
  init?.signal?.addEventListener("abort", onAbort);

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const finishWithError = (message: string) => {
        if (finished) return;
        finished = true;
        close();
        const detail = serverPrefix(ctx.server) + message;
        void autoSkipTlsForCluster(ctx, detail)
          .then((applied) => {
            if (!applied) reportBridgeError("WATCH " + apiPath + " failed", detail, tlsErrorAction(ctx, detail));
          })
          .catch(() => reportBridgeError("WATCH " + apiPath + " failed", detail, tlsErrorAction(ctx, detail)));
        try {
          controller.error(new Error(message));
        } catch {
          // already closed
        }
      };
      const finishCleanly = () => {
        if (finished) return;
        finished = true;
        close();
        try {
          controller.close();
        } catch {
          // already closed
        }
      };
      const handle = openStream(
        "freelens_kube_watch",
        {
          context: backendContext(ctx),
          path: apiPath,
        },
        (rawFrame) => {
          if (finished) return;

          // The Rust watch command streams raw NDJSON lines (prefix "D"),
          // terminal stream errors ("E...") and clean ends ("C"), so watch
          // events skip a JS object parse + stringify on every frame.
          if (typeof rawFrame === "string") {
            if (rawFrame === "C") {
              finishCleanly();
              return;
            }
            if (rawFrame.startsWith("E")) {
              finishWithError(rawFrame.slice(1) || "watch failed");
              return;
            }
            const line = rawFrame.startsWith("D") ? rawFrame.slice(1) : rawFrame;
            if (line) {
              controller.enqueue(encoder.encode(line + "\n"));
            }
            return;
          }

          // Legacy/object frames from mocks or older commands.
          const frame = rawFrame as { type?: string; object?: unknown; message?: string };
          if (frame.type === "ERROR") {
            finishWithError(frame.message || "watch failed");
            return;
          }
          if (!frame.type) return;
          controller.enqueue(encoder.encode(JSON.stringify({ type: frame.type, object: frame.object }) + "\n"));
        },
        { stopCommand: "freelens_kube_watch_stop" },
      );
      close = () => {
        init?.signal?.removeEventListener("abort", onAbort);
        handle.close();
      };
      handle.opened.catch((error) => finishWithError(errorText(error)));
    },
    cancel() {
      finished = true;
      close();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function serverPrefix(server: string | undefined): string {
  return server ? "Server " + server + " — " : "";
}

function kubeFailureDetail(body: unknown, fallback: string): string {
  const parsed = parseJsonText(body);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const record = parsed as { message?: unknown; reason?: unknown };
    const message = typeof record.message === "string" ? record.message : undefined;
    const reason = typeof record.reason === "string" ? record.reason : undefined;
    if (message && reason && !message.toLowerCase().includes(reason.toLowerCase())) {
      return reason + ": " + message;
    }
    if (message) return message;
    if (reason) return reason;
  }
  return fallback;
}

/** Raw JSON text for a Response: Rust returns text for GETs, older mocks return objects. */
function jsonBodyText(body: unknown): string {
  if (typeof body === "string") return body;
  if (body === undefined) return "";
  return JSON.stringify(body);
}

async function kubeRequest(target: KubeProxyTarget, url: URL, init?: BridgeFetchInit): Promise<Response> {
  const method = (init?.method ?? "GET").toUpperCase();
  debugLog(method, url.pathname + url.search);

  const ctx = await contextForClusterId(target.clusterId);
  if (!ctx) {
    const detail =
      "The kubeconfig context for cluster " + target.clusterId + " is not in the current context list.";
    reportBridgeError(method + " " + target.apiPath + " failed", detail);
    return statusFailure(404, "Unknown cluster: " + target.clusterId);
  }

  if (method !== "GET") {
    // Writes go through srelens capabilities (audited, confirmation-gated),
    // never through a raw proxy. See mutations.ts for the supported routes.
    return kubeMutationRequest(ctx, url, init);
  }

  // url.pathname still carries the /api-kube prefix; the Kubernetes path starts after it.
  const kubePathname = url.pathname.slice("/api-kube".length);
  const logTarget = parsePodLogPath(kubePathname);
  if (logTarget) {
    const follow = url.searchParams.get("follow") === "true" || url.searchParams.get("follow") === "1";
    return logsRequest(ctx, url, logTarget, follow);
  }

  const watch = url.searchParams.get("watch");
  if (watch !== null && watch !== "false" && watch !== "0") {
    return watchRequest(ctx, target.apiPath, init);
  }

  const getOnce = () =>
    invokeCommand<{ status: number; body: unknown }>("freelens_kube_get", {
      context: backendContext(ctx),
      path: target.apiPath,
    });
  const respond = (result: { status: number; body: unknown }) => {
    if (result.status >= 400) {
      const detail = serverPrefix(ctx.server) + kubeFailureDetail(result.body, "HTTP " + result.status);
      reportBridgeError(
        method + " " + kubePathname + " failed (HTTP " + result.status + ")",
        detail,
        tlsErrorAction(ctx, detail),
      );
    }
    return jsonTextResponse(result.status, jsonBodyText(result.body));
  };

  try {
    return respond(await getOnce());
  } catch (error) {
    const detail = serverPrefix(ctx.server) + errorText(error);
    if (await autoSkipTlsForCluster(ctx, detail)) {
      try {
        return respond(await getOnce());
      } catch (retryError) {
        const retryDetail = serverPrefix(ctx.server) + errorText(retryError);
        reportBridgeError(method + " " + kubePathname + " failed", retryDetail, tlsErrorAction(ctx, retryDetail));
        return statusFailure(502, errorText(retryError));
      }
    }
    reportBridgeError(method + " " + kubePathname + " failed", detail, tlsErrorAction(ctx, detail));
    return statusFailure(502, errorText(error));
  }
}

export async function forkFetch(input: string | URL, init?: BridgeFetchInit): Promise<Response> {
  const raw = typeof input === "string" ? input : input.toString();
  let url: URL;
  try {
    url = new URL(raw, typeof location !== "undefined" ? location.href : undefined);
  } catch {
    return statusFailure(400, "Invalid URL: " + raw);
  }

  const target = parseKubeProxyUrl(url);
  if (target) {
    return kubeRequest(target, url, init);
  }

  const proxyClusterId = clusterIdFromProxyHost(url);
  if (proxyClusterId) {
    if (url.pathname.startsWith("/api/")) {
      const ctx = await contextForClusterId(proxyClusterId);
      if (!ctx) {
        reportBridgeError(
          (init?.method ?? "GET").toUpperCase() + " " + url.pathname + " failed",
          "The kubeconfig context for cluster " + proxyClusterId + " is not in the current context list.",
        );
        return statusFailure(404, "Unknown cluster: " + proxyClusterId);
      }
      debugLog((init?.method ?? "GET").toUpperCase(), url.pathname + url.search);
      return proxyApiRequest(proxyClusterId, ctx, url, init);
    }
    console.warn("[bridge] unbridged proxy request", url.href);
    return statusFailure(501, "srelens-freelens: " + url.pathname + " is not bridged yet");
  }

  return globalThis.fetch(url.toString(), init as RequestInit);
}
