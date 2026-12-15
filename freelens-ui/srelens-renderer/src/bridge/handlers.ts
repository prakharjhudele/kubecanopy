// The "main-process shim": handlers for the Electron IPC channels Freelens's
// renderer uses, implemented in TypeScript on top of the srelens Rust backend
// (or browser storage for settings). Each section names the Freelens main
// feature it replaces.

import { invokeCapability } from "./backend";
import { clusterIdForContextKey, currentFrameClusterId } from "./cluster-id";
import {
  backendContext,
  clusterIdOf,
  contextForClusterId,
  listContexts,
  type ContextDto,
} from "./contexts";
import { registerHelmBridgeHandlers } from "./helm-ipc";
import { emitFromHost, handleMessage, handleMessagePrefix, handleRequest } from "./ipc";

/* ------------------------------------------------------------------ */
/* Small persistent store (per-origin localStorage)                    */
/* ------------------------------------------------------------------ */

const STORE_PREFIX = "srelens-freelens:store:";

function readStored(name: string): any {
  try {
    const raw = localStorage.getItem(STORE_PREFIX + name);
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    return undefined;
  }
}

function writeStored(name: string, model: unknown): void {
  try {
    if (model === undefined) localStorage.removeItem(STORE_PREFIX + name);
    else localStorage.setItem(STORE_PREFIX + name, JSON.stringify(model));
  } catch {
    // Storage can be unavailable (quota, private mode); the bridge keeps working in memory only.
  }
}

/* ------------------------------------------------------------------ */
/* Cluster identity and state                                          */
/* ------------------------------------------------------------------ */

interface KubeApiResource {
  kind: string;
  group: string;
  version: string;
  apiName: string;
  namespaced: boolean;
}

interface ClusterState {
  online: boolean;
  disconnected: boolean;
  accessible: boolean;
  ready: boolean;
  isAdmin: boolean;
  allowedNamespaces: string[];
  resourcesToShow: string[];
  knownResources: KubeApiResource[];
  isGlobalWatchEnabled: boolean;
}

interface ApiKind {
  group: string;
  version: string;
  kind: string;
  plural: string;
  namespaced: boolean;
}

const CLUSTER_STATE_PREFIX = "srelens-freelens:cluster-state:";

function formatKubeApiResource(desc: { apiName: string; group: string }): string {
  return desc.group ? desc.group + "/" + desc.apiName : desc.apiName;
}

function disconnectedClusterState(): ClusterState {
  return {
    online: false,
    disconnected: true,
    accessible: false,
    ready: false,
    isAdmin: false,
    allowedNamespaces: [],
    resourcesToShow: [],
    knownResources: [],
    isGlobalWatchEnabled: false,
  };
}

function readClusterState(clusterId: string): ClusterState {
  try {
    const raw = localStorage.getItem(CLUSTER_STATE_PREFIX + clusterId);
    if (raw) return { ...disconnectedClusterState(), ...JSON.parse(raw) };
  } catch {
    // fall through to the default
  }
  return disconnectedClusterState();
}

function writeClusterState(clusterId: string, state: ClusterState): void {
  try {
    localStorage.setItem(CLUSTER_STATE_PREFIX + clusterId, JSON.stringify(state));
  } catch {
    // ignore
  }
}

async function buildConnectedClusterState(ctx: ContextDto): Promise<ClusterState> {
  let knownResources: KubeApiResource[] = [];
  let resourcesToShow: string[] = [];

  try {
    const out = await invokeCapability<{ kinds: ApiKind[] }>("k8s.listApiKinds", {
      context: backendContext(ctx),
    });

    knownResources = out.kinds.map((kind) => ({
      kind: kind.kind,
      group: kind.group,
      version: kind.version,
      apiName: kind.plural,
      namespaced: kind.namespaced,
    }));
    resourcesToShow = knownResources.map(formatKubeApiResource);
  } catch (error) {
    console.warn("[bridge] k8s.listApiKinds failed; cluster connected without resource discovery", error);
  }

  return {
    online: true,
    disconnected: false,
    accessible: true,
    ready: true,
    isAdmin: true,
    allowedNamespaces: [],
    resourcesToShow,
    knownResources,
    isGlobalWatchEnabled: true,
  };
}

/* ------------------------------------------------------------------ */
/* lens-cluster-store: kubeconfig contexts become Freelens clusters    */
/* ------------------------------------------------------------------ */

interface ClusterModelLike {
  id: string;
  contextName: string;
  kubeConfigPath: string;
  preferences?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  accessibleNamespaces?: string[];
  labels?: Record<string, string>;
}

function clusterModelFor(ctx: ContextDto, existing: ClusterModelLike | undefined): ClusterModelLike {
  const metadata: Record<string, unknown> = { ...(existing?.metadata ?? {}) };
  const labels: Record<string, string> = { ...(existing?.labels ?? {}) };

  if (ctx.distribution) {
    metadata.distribution = ctx.distribution;
    labels.distro = ctx.distribution;
  }
  if (ctx.isLocal && ctx.provider) {
    labels.provider = ctx.provider;
  }

  return {
    id: clusterIdOf(ctx),
    contextName: ctx.name,
    kubeConfigPath: ctx.sourceFile,
    preferences: { clusterName: ctx.name, ...(existing?.preferences ?? {}) },
    metadata,
    labels,
    accessibleNamespaces: existing?.accessibleNamespaces ?? [],
  };
}

async function clusterStoreModel(): Promise<{ clusters: ClusterModelLike[] }> {
  const contexts = await listContexts();
  const stored = readStored("lens-cluster-store");
  const storedClusters: ClusterModelLike[] = Array.isArray(stored?.clusters) ? stored.clusters : [];
  const byId = new Map(storedClusters.map((cluster) => [cluster.id, cluster]));

  return {
    clusters: contexts.map((ctx) => clusterModelFor(ctx, byId.get(clusterIdOf(ctx)))),
  };
}

function isClusterDisconnected(clusterId: string): boolean {
  return readClusterState(clusterId).disconnected;
}

/* ------------------------------------------------------------------ */
/* Catalog entity feed (catalog:init -> catalog:items)                 */
/* ------------------------------------------------------------------ */

function catalogItemFor(ctx: ContextDto): Record<string, unknown> {
  const id = clusterIdOf(ctx);
  const disconnected = isClusterDisconnected(id);

  return {
    apiVersion: "entity.k8slens.dev/v1alpha1",
    kind: "KubernetesCluster",
    metadata: {
      uid: id,
      name: ctx.name,
      source: "local",
      labels: ctx.distribution ? { distro: ctx.distribution } : {},
      distro: ctx.distribution,
    },
    spec: {
      kubeconfigPath: ctx.sourceFile,
      kubeconfigContext: ctx.name,
      accessibleNamespaces: [],
    },
    status: {
      phase: disconnected ? "disconnected" : "connected",
    },
  };
}

async function publishCatalogItems(refresh = true): Promise<void> {
  try {
    const contexts = await listContexts(refresh);
    emitFromHost("catalog:items", contexts.map(catalogItemFor));
  } catch (error) {
    console.warn("[bridge] could not publish catalog items", error);
  }
}

/* ------------------------------------------------------------------ */
/* Registration                                                        */
/* ------------------------------------------------------------------ */

let registered = false;

export function registerBridgeHandlers(): void {
  if (registered) return;
  registered = true;

  registerHelmBridgeHandlers();

  /* --- persistent storage (features/persistent-storage) --- */

  handleRequest("core-persistent-storage-state", async (configName: string) => {
    if (typeof configName !== "string") {
      return { callWasSuccessful: false, error: "The name of a store must be a string" };
    }
    try {
      if (configName === "lens-cluster-store") {
        return { callWasSuccessful: true, response: await clusterStoreModel() };
      }
      return { callWasSuccessful: true, response: readStored(configName) ?? {} };
    } catch (error) {
      return { callWasSuccessful: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // Renderer sends its updated model to "main" on store-sync-main:core:<name>.
  handleMessagePrefix("store-sync-main:core:", (channel, model) => {
    const configName = channel.slice("store-sync-main:core:".length);
    if (!configName || configName === "lens-cluster-store") return;
    writeStored(configName, model);
  });

  // sync-box channels (features using syncBox): they carry per-window ephemeral state.
  handleMessage("sync-box-channel", () => {});
  handleRequest("sync-box-initial-value-channel", () => []);

  /* --- catalog --- */

  handleMessage("catalog:init", () => {
    void publishCatalogItems(true);
  });

  /* --- cluster activation / state sync --- */

  handleRequest("initial-cluster-state-sync", async () => {
    const contexts = await listContexts();
    return contexts.map((ctx) => {
      const id = clusterIdOf(ctx);
      return {
        clusterId: id,
        state: readClusterState(id),
      };
    });
  });

  handleMessage("cluster-state-sync", () => {});

  handleRequest("activate-cluster", async (request: { clusterId: string; force?: boolean }) => {
    const clusterId = request?.clusterId;
    const ctx = clusterId ? await contextForClusterId(clusterId) : undefined;

    if (!ctx) {
      throw new Error("Unknown cluster: " + String(clusterId));
    }

    const state = await buildConnectedClusterState(ctx);
    writeClusterState(clusterId, state);
    emitFromHost("cluster-state-sync", { clusterId, state });

    // The catalog entity's status follows the connection state.
    void publishCatalogItems(false);
  });

  handleRequest("deactivate-cluster", async (clusterId: string) => {
    if (typeof clusterId !== "string") return;
    const state = disconnectedClusterState();
    writeClusterState(clusterId, state);
    emitFromHost("cluster-state-sync", { clusterId, state });
    void publishCatalogItems(false);
  });

  handleRequest("get-all-clusters", () => []);
  handleRequest("get-cluster-by-id", () => undefined);
  handleRequest("cluster:set-frame-id", () => undefined);
  handleMessage("cluster:visibility", () => {});

  handleRequest("cluster-api-url", async (clusterId: string) => {
    const ctx = await contextForClusterId(clusterId);
    return ctx?.server ?? "";
  });

  handleRequest("cluster-kubeconfig-contexts", async (clusterId: string) => {
    const ctx = await contextForClusterId(clusterId);
    return ctx ? [{ name: ctx.name, cluster: ctx.cluster, namespace: ctx.namespace, isCurrent: ctx.isCurrent }] : [];
  });

  /* --- app paths and user directories --- */

  handleRequest("app-paths", () => {
    const home = "/home/user";
    const userData = home + "/.config/KubeCanopy";
    const app = "/opt/kubecanopy";
    return {
      currentApp: app,
      home,
      appData: home + "/.config",
      userData,
      sessionData: userData,
      temp: "/tmp",
      exe: app + "/kubecanopy",
      module: app + "/resources",
      desktop: home + "/Desktop",
      documents: home + "/Documents",
      downloads: home + "/Downloads",
      music: home + "/Music",
      pictures: home + "/Pictures",
      videos: home + "/Videos",
      logs: userData + "/logs",
      crashDumps: userData + "/crashDumps",
      recent: home + "/Recent",
    };
  });

  handleRequest("user-directory-paths", () => ({
    home: "/home/user",
    kube: "/home/user/.kube",
  }));

  /* --- extensions (not yet supported: report "none installed, loading done") --- */

  handleRequest("extension-loader:main:state", () => []);
  handleRequest("extension-loader:main:load-failures", () => []);
  handleRequest("extension-discovery:state", () => ({ isLoaded: true }));
  handleMessage("extension-loader:bundled-extensions-loaded", () => {});
  handleRequest("extensions.list", () => []);
  handleRequest("extensions.catalog", () => []);

  /* --- window actions --- */

  handleRequest("window:window-action", () => undefined);
  handleMessage("window:open-app-context-menu", () => {});

  /* --- frame communication admin channel (messaging-for-renderer) --- */

  handleMessage("frame-communication-admin-channel", () => {});
  handleMessage("computed-channel-administration-channel", () => {});

  /* --- misc requests the shell makes while rendering preferences --- */

  handleRequest("get-latest-version-channel", () => null);
  // No HTTP proxy sits in front of the bridge: answer "connect directly".
  handleRequest("resolve-system-proxy-channel", async () => "");
  handleRequest("request-freelens-proxy-certificate", () => ({
    cert: "",
    key: "",
  }));
  handleRequest("read-frame-local-storage", () => null);
  handleRequest("write-frame-local-storage", () => undefined);
  handleMessage("renderer:loaded", () => {});
  handleMessage("renderer:navigate", () => {});
  handleMessage("renderer:navigate-in-cluster", () => {});
  handleMessage("ipc-file-logger-channel", () => {});
  handleMessage("current-visible-cluster", () => {});

  handleRequest("initial-imported-themes", () => ({ themes: [], invalidFiles: [] }));
  handleRequest("initial-system-theme-type", () => {
    try {
      return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    } catch {
      return "dark";
    }
  });
  handleRequest("build-version", () => "2.2.0-0");
  handleRequest("installation-id", () => {
    let id = readStored("installation-id");
    if (typeof id !== "string") {
      id = "00000000-0000-4000-8000-" + Math.random().toString(16).slice(2, 14).padEnd(12, "0");
      writeStored("installation-id", id);
    }
    return id;
  });
}

export function activeClusterIdForCurrentFrame(): string | undefined {
  return currentFrameClusterId();
}

export function clusterIdFromKey(key: string): string {
  return clusterIdForContextKey(key);
}
