// The "main-process shim": handlers for the Electron IPC channels Freelens's
// renderer uses, implemented in TypeScript on top of the srelens Rust backend
// (or browser storage for settings). Each section names the Freelens main
// feature it replaces.

import * as yaml from "js-yaml";
import { invokeCapability } from "./backend";
import { clusterIdForContextKey, currentFrameClusterId } from "./cluster-id";
import {
  backendContext,
  clusterIdOf,
  contextForClusterId,
  invalidateContexts,
  listContexts,
  type ContextDto,
} from "./contexts";
import { reportBridgeError } from "./error-banner";
import { registerHelmBridgeHandlers } from "./helm-ipc";
import { autoSkipTlsForCluster, tlsErrorAction } from "./tls-override";
import {
  broadcastFromAnyFrame,
  emitFromAnyFrame,
  emitFromHost,
  handleMessage,
  handleMessagePrefix,
  handleRequest,
} from "./ipc";
import { syncEntriesFromModel } from "./kubeconfig-sync";
import { invokeCommand, listenEvent } from "./transport";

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

function bridgeErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : String(error);
}

/* ------------------------------------------------------------------ */
/* Add Clusters from Kubeconfig (features/add-cluster)                 */
/* ------------------------------------------------------------------ */

interface PastedKubeconfigContext {
  name: string;
  error?: string;
}

interface PastedKubeconfig {
  contexts: PastedKubeconfigContext[];
  error?: string;
}

function invalidContextReason(
  name: string,
  part: "context" | "cluster" | "server" | "user",
): string {
  const noun =
    part === "server" ? "cluster server" : part === "context" ? "context object" : part + " object";
  return `No valid ${noun} provided in kubeconfig for context '${name}'`;
}

/**
 * Validate pasted kubeconfig YAML for the Add Clusters page. The real save
 * happens in Rust (save_pasted_kubeconfig), which repeats validation before
 * writing into the managed kubeconfigs folder.
 */
export function parsePastedKubeconfig(content: string): PastedKubeconfig {
  let doc: unknown;

  try {
    doc = content.trim() ? yaml.load(content) : undefined;
  } catch (error) {
    return { contexts: [], error: bridgeErrorMessage(error) };
  }

  if (doc === undefined || doc === null) {
    return { contexts: [], error: "The kubeconfig is empty." };
  }
  if (typeof doc !== "object" || Array.isArray(doc)) {
    return { contexts: [], error: "The kubeconfig must be a YAML mapping." };
  }

  const record = doc as Record<string, unknown>;

  for (const field of ["contexts", "clusters", "users"] as const) {
    if (record[field] !== undefined && !Array.isArray(record[field])) {
      return { contexts: [], error: `"${field}" must be an array.` };
    }
  }

  const clusters = new Map<string, { server?: unknown }>();
  for (const entry of Array.isArray(record.clusters) ? record.clusters : []) {
    const candidate = entry as { name?: unknown; cluster?: { server?: unknown } } | null;
    if (typeof candidate?.name === "string" && candidate.name && candidate.cluster) {
      clusters.set(candidate.name, candidate.cluster);
    }
  }

  const users = new Set<string>();
  for (const entry of Array.isArray(record.users) ? record.users : []) {
    const name = (entry as { name?: unknown } | null)?.name;
    if (typeof name === "string" && name) users.add(name);
  }

  const rawContexts = Array.isArray(record.contexts) ? record.contexts : [];
  const contexts: PastedKubeconfigContext[] = rawContexts.map((entry, index) => {
    const raw = entry as { name?: unknown; context?: unknown } | null;
    const name = typeof raw?.name === "string" ? raw.name : "";

    if (!name) return { name: `context #${index + 1}`, error: `Context #${index + 1} has no name.` };

    const ctx = raw?.context;
    if (!ctx || typeof ctx !== "object" || Array.isArray(ctx)) {
      return { name, error: invalidContextReason(name, "context") };
    }

    const context = ctx as { cluster?: unknown; user?: unknown };
    if (typeof context.cluster !== "string" || !clusters.has(context.cluster)) {
      return { name, error: invalidContextReason(name, "cluster") };
    }

    const cluster = clusters.get(context.cluster);
    if (typeof cluster?.server !== "string" || !cluster.server.trim()) {
      return { name, error: invalidContextReason(name, "server") };
    }

    if (typeof context.user !== "string" || !users.has(context.user)) {
      return { name, error: invalidContextReason(name, "user") };
    }

    return { name };
  });

  return { contexts };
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

/**
 * Built-in resources shown when API discovery fails or times out. Without
 * this the cluster frame has no enabled routes or sidebar items and looks
 * blank even when individual list requests would work.
 */
const FALLBACK_API_KINDS: ApiKind[] = [
  { group: "", version: "v1", kind: "Pod", plural: "pods", namespaced: true },
  { group: "", version: "v1", kind: "Node", plural: "nodes", namespaced: false },
  { group: "", version: "v1", kind: "Namespace", plural: "namespaces", namespaced: false },
  { group: "", version: "v1", kind: "Service", plural: "services", namespaced: true },
  { group: "", version: "v1", kind: "ConfigMap", plural: "configmaps", namespaced: true },
  { group: "", version: "v1", kind: "Secret", plural: "secrets", namespaced: true },
  { group: "", version: "v1", kind: "Event", plural: "events", namespaced: true },
  { group: "", version: "v1", kind: "PersistentVolumeClaim", plural: "persistentvolumeclaims", namespaced: true },
  { group: "", version: "v1", kind: "ServiceAccount", plural: "serviceaccounts", namespaced: true },
  { group: "apps", version: "v1", kind: "Deployment", plural: "deployments", namespaced: true },
  { group: "apps", version: "v1", kind: "DaemonSet", plural: "daemonsets", namespaced: true },
  { group: "apps", version: "v1", kind: "ReplicaSet", plural: "replicasets", namespaced: true },
  { group: "apps", version: "v1", kind: "StatefulSet", plural: "statefulsets", namespaced: true },
  { group: "batch", version: "v1", kind: "Job", plural: "jobs", namespaced: true },
  { group: "batch", version: "v1", kind: "CronJob", plural: "cronjobs", namespaced: true },
  { group: "networking.k8s.io", version: "v1", kind: "Ingress", plural: "ingresses", namespaced: true },
  { group: "rbac.authorization.k8s.io", version: "v1", kind: "Role", plural: "roles", namespaced: true },
  { group: "rbac.authorization.k8s.io", version: "v1", kind: "RoleBinding", plural: "rolebindings", namespaced: true },
  { group: "rbac.authorization.k8s.io", version: "v1", kind: "ClusterRole", plural: "clusterroles", namespaced: false },
  { group: "rbac.authorization.k8s.io", version: "v1", kind: "ClusterRoleBinding", plural: "clusterrolebindings", namespaced: false },
  { group: "apiextensions.k8s.io", version: "v1", kind: "CustomResourceDefinition", plural: "customresourcedefinitions", namespaced: false },
];

function apiKindsToResources(kinds: ApiKind[]): KubeApiResource[] {
  return kinds.map((kind) => ({
    kind: kind.kind,
    group: kind.group,
    version: kind.version,
    apiName: kind.plural,
    namespaced: kind.namespaced,
  }));
}

/** Successful API discovery results, reused for a while when a cluster reopens. */
const DISCOVERY_CACHE_TTL_MS = 5 * 60 * 1000;
const discoveryByCluster = new Map<string, { kinds: ApiKind[]; expiresAt: number }>();

function cachedApiKinds(clusterId: string): ApiKind[] | undefined {
  const cached = discoveryByCluster.get(clusterId);
  if (!cached) return undefined;
  if (cached.expiresAt <= Date.now()) {
    discoveryByCluster.delete(clusterId);
    return undefined;
  }
  return cached.kinds;
}

async function buildConnectedClusterState(ctx: ContextDto): Promise<ClusterState> {
  const clusterId = clusterIdOf(ctx);
  let kinds = cachedApiKinds(clusterId);
  let discoveryError: unknown;

  if (!kinds) {
    const discover = async (): Promise<ApiKind[]> => {
      const out = await invokeCapability<{ kinds: ApiKind[] }>("k8s.listApiKinds", {
        context: backendContext(ctx),
      });
      const discovered = Array.isArray(out.kinds) ? out.kinds : [];
      if (discovered.length === 0) {
        throw new Error("API discovery returned no resource kinds");
      }
      return discovered;
    };

    try {
      kinds = await discover();
    } catch (error) {
      // Certificate checks fail before the cluster answers: retry once with
      // TLS verification skipped for this context (remembered in localStorage)
      // instead of making the user click the banner button first.
      if (await autoSkipTlsForCluster(ctx, bridgeErrorMessage(error))) {
        try {
          kinds = await discover();
        } catch (retryError) {
          discoveryError = retryError;
        }
      } else {
        discoveryError = error;
      }
    }

    if (kinds) {
      discoveryByCluster.set(clusterId, {
        kinds,
        expiresAt: Date.now() + DISCOVERY_CACHE_TTL_MS,
      });
    }
  }

  let knownResources: KubeApiResource[];
  if (kinds) {
    knownResources = apiKindsToResources(kinds);
  } else {
    console.warn("[bridge] k8s.listApiKinds failed; showing the built-in resource fallback", discoveryError);
    const detail =
      (ctx.server ? "Server " + ctx.server + " — " : "") +
      "k8s.listApiKinds: " +
      bridgeErrorMessage(discoveryError);
    reportBridgeError("Cluster discovery failed", detail, tlsErrorAction(ctx, detail));
    knownResources = apiKindsToResources(FALLBACK_API_KINDS);
  }

  return {
    online: true,
    disconnected: false,
    accessible: true,
    ready: true,
    isAdmin: true,
    allowedNamespaces: [],
    resourcesToShow: knownResources.map(formatKubeApiResource),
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

export interface GeneralCatalogItem {
  apiVersion: string;
  kind: string;
  metadata: Record<string, unknown> & {
    uid: string;
    name: string;
    source?: string;
    labels?: Record<string, string>;
  };
  spec: Record<string, unknown>;
  status: Record<string, unknown>;
}

/**
 * Freelens main syncs its DI-registered General entities into the catalog.
 * Used when the DI entities are unavailable (unit tests, unusual startup).
 */
const FALLBACK_GENERAL_CATALOG_ITEMS: GeneralCatalogItem[] = [
  {
    apiVersion: "entity.k8slens.dev/v1alpha1",
    kind: "General",
    metadata: { uid: "welcome-page-entity", name: "Welcome Page", source: "app", labels: {} },
    spec: { path: "/welcome", icon: { material: "home", background: "var(--primary)" } },
    status: { phase: "active" },
  },
  {
    apiVersion: "entity.k8slens.dev/v1alpha1",
    kind: "General",
    metadata: { uid: "catalog-entity", name: "Catalog", source: "app", labels: {} },
    spec: { path: "/catalog", icon: { material: "view_list", background: "var(--primary)" } },
    status: { phase: "active" },
  },
  {
    apiVersion: "entity.k8slens.dev/v1alpha1",
    kind: "General",
    metadata: { uid: "terminal-page-entity", name: "Terminal", source: "app", labels: {} },
    spec: { path: "/terminal", icon: { material: "terminal", background: "var(--primary)" } },
    status: { phase: "active" },
  },
  {
    apiVersion: "entity.k8slens.dev/v1alpha1",
    kind: "General",
    metadata: { uid: "extensions-page-entity", name: "Extensions", source: "app", labels: {} },
    spec: { path: "/extensions", icon: { material: "extension", background: "var(--primary)" } },
    status: { phase: "active" },
  },
  {
    apiVersion: "entity.k8slens.dev/v1alpha1",
    kind: "General",
    metadata: { uid: "preferences-entity", name: "Preferences", source: "app", labels: {} },
    spec: { path: "/preferences", icon: { material: "settings", background: "var(--primary)" } },
    status: { phase: "active" },
  },
];

let generalCatalogItems: GeneralCatalogItem[] = FALLBACK_GENERAL_CATALOG_ITEMS;

function cloneCatalogItem<T>(item: T): T {
  // Catalog items cross frame boundaries via postMessage; give every frame and
  // publish a data-only copy so MobX-wrapped metadata never leaks.
  return JSON.parse(JSON.stringify(item)) as T;
}

let homeDirectoryPromise: Promise<string | undefined> | undefined;

function homeDirectory(): Promise<string | undefined> {
  homeDirectoryPromise ??= invokeCommand<{ home?: unknown }>("freelens_user_directories", {})
    .then((directories) => (typeof directories?.home === "string" && directories.home ? directories.home : undefined))
    .catch(() => undefined);
  return homeDirectoryPromise;
}

/** Compress the user's home prefix to ~ like Freelens's labels.file does. */
export function compactHomePath(filePath: string, home: string | undefined): string {
  if (!home) return filePath;
  const prefix = home.replace(/[\\/]+$/, "");
  if (!prefix) return filePath;
  if (filePath === prefix) return "~";
  if (filePath.toLowerCase().startsWith((prefix + "\\").toLowerCase())) {
    return "~" + filePath.slice(prefix.length);
  }
  if (filePath.startsWith(prefix + "/")) return "~" + filePath.slice(prefix.length);
  return filePath;
}

function catalogItemFor(ctx: ContextDto, home?: string): Record<string, unknown> {
  const id = clusterIdOf(ctx);
  const disconnected = isClusterDisconnected(id);
  const labels: Record<string, string> = {};

  if (ctx.distribution) labels.distro = ctx.distribution;
  // Freelens's kubeconfig catalog source labels each entity with the
  // kubeconfig file it came from (~-abbreviated), shown in the Labels column.
  if (ctx.sourceFile) labels.file = compactHomePath(ctx.sourceFile, home);

  return {
    apiVersion: "entity.k8slens.dev/v1alpha1",
    kind: "KubernetesCluster",
    metadata: {
      uid: id,
      name: ctx.name,
      source: "local",
      labels,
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
    const [contexts, home] = await Promise.all([listContexts(refresh), homeDirectory()]);
    const items = [
      ...generalCatalogItems.map((item) => cloneCatalogItem(item)),
      ...contexts.map((ctx) => catalogItemFor(ctx, home)),
    ];
    emitFromHost("catalog:items", items);
  } catch (error) {
    console.warn("[bridge] could not publish catalog items", error);
  }
}

/**
 * Push the current kubeconfig contexts into Freelens's lens-cluster-store.
 * The catalog can list an added/synced cluster from catalog:items, but opening
 * its cluster frame calls getClusterById on the cluster store; without this
 * update the root store lacks the new cluster ("unknown clusterId", blank view).
 */
async function publishClusterStore(): Promise<void> {
  try {
    const model = await clusterStoreModel();
    emitFromHost("store-sync-renderer:core:lens-cluster-store", model);
  } catch (error) {
    console.warn("[bridge] could not publish the cluster store", error);
  }
}

/* ------------------------------------------------------------------ */
/* Registration                                                        */
/* ------------------------------------------------------------------ */

let registered = false;

export interface RegisterBridgeHandlersOptions {
  /** App-level catalog entities (Welcome Page, Catalog, ...) from the DI container. */
  generalCatalogEntities?: GeneralCatalogItem[];
}

export function registerBridgeHandlers(options: RegisterBridgeHandlersOptions = {}): void {
  if (registered) return;
  registered = true;

  if (options.generalCatalogEntities && options.generalCatalogEntities.length > 0) {
    generalCatalogItems = options.generalCatalogEntities.map((item) => cloneCatalogItem(item));
  }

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

    if (configName === "lens-user-store") {
      const syncChanged = syncEntriesFromModel(model);
      writeStored(configName, model);

      if (syncChanged) {
        invalidateContexts();
        discoveryByCluster.clear();
        void publishCatalogItems(true);
        void publishClusterStore();
      }
    } else {
      writeStored(configName, model);
    }

    // Freelens main persists a core store and then pushes the new model to
    // every renderer. Each KubeCanopy frame has its own store instance, so
    // relay the update across frames: otherwise "Add to Hotbar" in a cluster
    // frame never reaches the root frame's hotbar and vice versa.
    emitFromAnyFrame("store-sync-renderer:core:" + configName, model);
  });

  // sync-box channels (features using syncBox): they carry per-window ephemeral state.
  handleMessage("sync-box-channel", () => {});
  handleRequest("sync-box-initial-value-channel", () => []);

  /* --- catalog --- */

  handleMessage("catalog:init", () => {
    void publishCatalogItems(true);
  });

  /* --- add cluster from pasted kubeconfig (features/add-cluster) --- */

  handleRequest("parse-pasted-kubeconfig", async (content: unknown) =>
    parsePastedKubeconfig(typeof content === "string" ? content : ""),
  );

  handleRequest("add-pasted-kubeconfig", async (content: unknown) => {
    if (typeof content !== "string" || !content.trim()) {
      return { callWasSuccessful: false, error: "The kubeconfig is empty." };
    }

    try {
      await invokeCommand<string>("save_pasted_kubeconfig", { content, name: null });
      invalidateContexts();
      discoveryByCluster.clear();
      await publishCatalogItems(true);
      await publishClusterStore();

      return { callWasSuccessful: true };
    } catch (error) {
      return { callWasSuccessful: false, error: bridgeErrorMessage(error) };
    }
  });

  // The Rust watcher emits this when kubeconfig files change (a pasted config
  // or a synced folder's files); refresh the catalog without a restart.
  void listenEvent("kubeconfig-changed", () => {
    invalidateContexts();
    discoveryByCluster.clear();
    void publishCatalogItems(true);
    void publishClusterStore();
  }).catch((error) => console.warn("[bridge] could not listen for kubeconfig changes", error));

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

  handleRequest("user-directory-paths", async () => {
    try {
      const directories = await invokeCommand<{ home?: unknown; kube?: unknown }>(
        "freelens_user_directories",
        {},
      );

      if (typeof directories?.home === "string" && typeof directories?.kube === "string") {
        return { home: directories.home, kube: directories.kube };
      }
    } catch {
      // fall through to the placeholder paths
    }

    return { home: "/home/user", kube: "/home/user/.kube" };
  });

  // Native file/folder picker for the Freelens path-picking dialog (used by
  // Sync kubeconfig folder(s)/file(s), binary settings and other path fields).
  handleRequest("open-path-picking-dialog", async (dialogOptions: any = {}) => {
    const properties: string[] = Array.isArray(dialogOptions?.properties)
      ? dialogOptions.properties
      : [];
    const directories = properties.includes("openDirectory");
    const files = properties.includes("openFile");
    const multiple = properties.includes("multiSelections");
    const title =
      typeof dialogOptions?.title === "string"
        ? dialogOptions.title
        : typeof dialogOptions?.message === "string"
          ? dialogOptions.message
          : typeof dialogOptions?.buttonLabel === "string"
            ? dialogOptions.buttonLabel
            : undefined;
    const defaultPath =
      typeof dialogOptions?.defaultPath === "string" ? dialogOptions.defaultPath : undefined;

    try {
      const paths = await invokeCommand<string[]>("freelens_pick_paths", {
        directories,
        files,
        multiple,
        defaultPath,
        title,
      });

      if (!Array.isArray(paths) || paths.length === 0) return { canceled: true };

      return { canceled: false, paths };
    } catch (error) {
      console.warn("[bridge] path picking dialog failed", error);
      return { canceled: true };
    }
  });

  /* --- extensions (not yet supported: report "none installed, loading done") --- */

  handleRequest("extension-loader:main:state", () => []);
  handleRequest("extension-loader:main:load-failures", () => []);
  handleRequest("extension-discovery:state", () => ({ isLoaded: true }));
  handleMessage("extension-loader:bundled-extensions-loaded", () => {});
  handleRequest("extensions.list", () => []);
  handleRequest("extensions.catalog", () => []);

  /* --- window actions --- */

  handleRequest("window:window-action", async (action: unknown) => {
    if (typeof action !== "string" || !action) return;

    try {
      await invokeCommand("freelens_window_action", { action });
    } catch (error) {
      console.warn("[bridge] window action failed", error);
    }
  });

  handleMessage("window:open-app-context-menu", () => {
    void invokeCommand("freelens_open_app_menu", {}).catch((error) => {
      console.warn("[bridge] could not open the application menu", error);
    });
  });

  /* --- renderer broadcast (Freelens ipcMainHandle(broadcast-main)) --- */

  // broadcastMessage(channel, ...args) invokes this. Main normally forwards it
  // to every WebContents; Context-menu "Settings" and "Disconnect" rely on it
  // for renderer:navigate.
  handleRequest("ipc:broadcast-main", async (channel: unknown, ...args: unknown[]) => {
    if (typeof channel !== "string" || !channel) return;
    broadcastFromAnyFrame(channel, ...args);
  });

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
