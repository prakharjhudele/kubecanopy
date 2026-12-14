import { invokeCapability } from "./backend";
import { clusterIdForContextKey } from "./cluster-id";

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
let inflight: Promise<ListContextsOut> | undefined;

export async function listContexts(refresh = false): Promise<ContextDto[]> {
  if (refresh) {
    cache = undefined;
  }
  if (!cache) {
    if (!inflight) {
      inflight = invokeCapability<ListContextsOut>("k8s.listContexts", {}).finally(() => {
        inflight = undefined;
      });
    }
    try {
      cache = await inflight;
    } catch (error) {
      console.warn("[bridge] k8s.listContexts failed", error);
      return [];
    }
  }
  return cache.contexts;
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
