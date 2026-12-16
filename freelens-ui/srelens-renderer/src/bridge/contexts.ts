import { invokeCapability } from "./backend";
import { clusterIdForContextKey } from "./cluster-id";
import { reportBridgeError } from "./error-banner";
import { getSyncedKubeconfigFiles } from "./kubeconfig-sync";
import { applyClusterTlsOverrides } from "./tls-override";

/** Subset of srelens k8s.listContexts' ContextDto the bridge uses. */
export interface ContextDto {
  name: string;
  stableId: string;
  key: string;
  pinnedId?: string;
  cluster: string;
  server: string;
  namespace: string;
  isCurrent: boolean;
  isLocal: boolean;
  provider?: string;
  distribution?: string;
  sourceFile: string;
  authKind: string;
}

interface ListContextsOut {
  contexts: ContextDto[];
  error?: string;
}

let cache: ListContextsOut | undefined;
let inflight: { generation: number; promise: Promise<ListContextsOut> } | undefined;
let generation = 0;

export async function listContexts(refresh = false): Promise<ContextDto[]> {
  if (refresh) {
    cache = undefined;
    generation += 1;
    inflight = undefined;
  }
  if (cache) return cache.contexts;

  if (!inflight || inflight.generation !== generation) {
    const current = generation;
    const promise = (async () => {
      const syncFiles = await getSyncedKubeconfigFiles(refresh);

      return invokeCapability<ListContextsOut>("k8s.listContexts", { paths: syncFiles });
    })();

    inflight = { generation: current, promise };
    promise
      .then((result) => {
        if (current === generation) cache = result;
      })
      .catch(() => {});
  }

  try {
    const result = await inflight.promise;

    // Make sure Rust knows which contexts opted out of TLS verification
    // before the caller sends any cluster request.
    await applyClusterTlsOverrides(result.contexts);
    return result.contexts;
  } catch (error) {
    console.warn("[bridge] k8s.listContexts failed", error);
    reportBridgeError(
      "Kubeconfig discovery failed",
      error instanceof Error ? error.message : typeof error === "string" ? error : JSON.stringify(error),
    );
    return [];
  }
}

export function invalidateContexts(): void {
  cache = undefined;
}

/**
 * The identifier srelens's backend resolves a context by: the pinned id when
 * the host supplies one (a context name can collide across kubeconfig files),
 * otherwise the name.
 */
export function backendContext(ctx: ContextDto): string {
  return ctx.pinnedId ?? ctx.name;
}

export async function contextForClusterId(clusterId: string): Promise<ContextDto | undefined> {
  const find = (contexts: ContextDto[]) => contexts.find((ctx) => clusterIdForContextKey(ctx.key) === clusterId);
  const cached = find(await listContexts());
  if (cached) return cached;
  return find(await listContexts(true));
}

export function clusterIdOf(ctx: ContextDto): string {
  return clusterIdForContextKey(ctx.key);
}
