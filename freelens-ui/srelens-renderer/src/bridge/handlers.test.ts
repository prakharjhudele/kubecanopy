import { beforeEach, describe, expect, it, vi } from "vitest";

const contexts = [
  {
    name: "demo",
    stableId: "/home/user/.kube/config#demo",
    key: "/home/user/.kube/config#demo",
    pinnedId: "pinned-demo",
    cluster: "demo",
    server: "https://demo.example",
    namespace: "default",
    isCurrent: true,
    isLocal: true,
    provider: "kind",
    distribution: "kind",
    sourceFile: "/home/user/.kube/config",
    authKind: "client certificate",
  },
];

const syncedContext = {
  name: "synced",
  stableId: "/tmp/kube/config#synced",
  key: "/tmp/kube/config#synced",
  pinnedId: "pinned-synced",
  cluster: "synced",
  server: "https://synced.example",
  namespace: "default",
  isCurrent: false,
  isLocal: false,
  sourceFile: "/tmp/kube/config",
  authKind: "client certificate",
};

function installMock() {
  const calls: Array<{ id?: string; command: string; args?: Record<string, any> }> = [];
  (globalThis as any).__SRELENS_BRIDGE_MOCK__ = {
    async invoke(command: string, args?: Record<string, any>) {
      calls.push({ command, id: args?.id, args });
      if (command === "invoke_capability") {
        if (args?.id === "k8s.listContexts") {
          const paths = args?.input?.paths;

          return {
            contexts: Array.isArray(paths) && paths.includes("/tmp/kube/config") ? [...contexts, syncedContext] : contexts,
          };
        }
        if (args?.id === "k8s.listApiKinds") {
          return {
            kinds: [
              { group: "", version: "v1", kind: "Pod", plural: "pods", namespaced: true },
              { group: "apps", version: "v1", kind: "Deployment", plural: "deployments", namespaced: true },
            ],
          };
        }
      }
      if (command === "freelens_user_directories") return { home: "/home/user", kube: "/home/user/.kube" };
      if (command === "freelens_pick_paths") return ["/tmp/kube"];
      if (command === "freelens_expand_kubeconfig_paths") {
        return ((args?.paths as string[] | undefined) ?? []).flatMap((path) => {
          if (path === "/tmp/kube") return ["/tmp/kube/config"];
          if (path === "/home/user/.kube") return ["/home/user/.kube/winps.kfg"];

          return [];
        });
      }
      if (command === "save_pasted_kubeconfig") return "/home/user/.config/KubeCanopy/kubeconfigs/pasted-1.yaml";
      return null;
    },
    async listen() {
      return () => {};
    },
  };
  return calls;
}

async function loadBridge() {
  vi.resetModules();
  const ipc = await import("./ipc");
  const handlers = await import("./handlers");
  const clusterId = await import("./cluster-id");
  handlers.registerBridgeHandlers();
  return { ipc, clusterId };
}

describe("bridge handlers", () => {
  beforeEach(() => {
    localStorage.clear();
    document.body.innerHTML = "";
    installMock();
  });

  it("turns srelens kubeconfig contexts into Freelens clusters", async () => {
    const { ipc, clusterId } = await loadBridge();
    const result = await ipc.ipcRenderer.invoke("core-persistent-storage-state", "lens-cluster-store");

    expect(result.callWasSuccessful).toBe(true);
    expect(result.response.clusters).toHaveLength(1);
    expect(result.response.clusters[0]).toMatchObject({
      id: clusterId.clusterIdForContextKey(contexts[0].key),
      contextName: "demo",
      kubeConfigPath: "/home/user/.kube/config",
      preferences: { clusterName: "demo" },
      metadata: { distribution: "kind" },
    });
  });

  it("publishes catalog items when the catalog asks for them", async () => {
    const { ipc, clusterId } = await loadBridge();
    const items = vi.fn();
    ipc.ipcRenderer.on("catalog:items", (_event: unknown, value: unknown) => items(value));

    ipc.ipcRenderer.send("catalog:init");
    await vi.waitFor(() => expect(items).toHaveBeenCalled());

    const id = clusterId.clusterIdForContextKey(contexts[0].key);
    const published = items.mock.calls[0][0] as any[];

    expect(published).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          apiVersion: "entity.k8slens.dev/v1alpha1",
          kind: "KubernetesCluster",
          metadata: expect.objectContaining({
            uid: id,
            name: "demo",
            labels: expect.objectContaining({ distro: "kind", file: "~/.kube/config" }),
          }),
          spec: expect.objectContaining({ kubeconfigContext: "demo", kubeconfigPath: "/home/user/.kube/config" }),
          status: { phase: "disconnected" },
        }),
        // Freelens main syncs General entities too; the hotbar's default
        // Welcome/Catalog buttons need these in the entity registry to run.
        expect.objectContaining({
          kind: "General",
          metadata: expect.objectContaining({ uid: "welcome-page-entity", name: "Welcome Page" }),
          spec: expect.objectContaining({ path: "/welcome" }),
        }),
        expect.objectContaining({
          kind: "General",
          metadata: expect.objectContaining({ uid: "catalog-entity", name: "Catalog" }),
          spec: expect.objectContaining({ path: "/catalog" }),
        }),
      ]),
    );
  });

  it("compacts home prefixes in kubeconfig file labels and leaves other paths alone", async () => {
    await loadBridge();
    const { compactHomePath } = await import("./handlers");

    expect(compactHomePath("/home/user/.kube/config", "/home/user")).toBe("~/.kube/config");
    expect(compactHomePath("/tmp/kube/config", "/home/user")).toBe("/tmp/kube/config");
    expect(compactHomePath("C:\\Users\\admin\\.kube\\config", "C:\\Users\\admin")).toBe("~\\.kube\\config");
    expect(compactHomePath("D:\\clusters\\prod.yaml", "C:\\Users\\admin")).toBe("D:\\clusters\\prod.yaml");
  });

  it("forwards renderer broadcasts (entity Settings navigation) to frame listeners", async () => {
    const { ipc } = await loadBridge();
    const navigations: unknown[] = [];
    ipc.ipcRenderer.on("renderer:navigate", (_event: unknown, url: unknown) => navigations.push(url));

    await ipc.ipcRenderer.invoke("ipc:broadcast-main", "renderer:navigate", "/entity/ctx-demo/settings");

    expect(navigations).toEqual(["/entity/ctx-demo/settings"]);
  });

  it("relays core store changes to the other frames (Add to Hotbar in a cluster frame)", async () => {
    const { ipc } = await loadBridge();
    const updates: unknown[] = [];
    ipc.ipcRenderer.on("store-sync-renderer:core:lens-hotbar-store", (_event: unknown, model: unknown) => {
      updates.push(model);
    });

    const model = { hotbars: [{ id: "h1", name: "Default", items: [] }], activeHotbarId: "h1" };
    ipc.ipcRenderer.send("store-sync-main:core:lens-hotbar-store", model);

    expect(updates).toEqual([model]);
    expect(JSON.parse(localStorage.getItem("srelens-freelens:store:lens-hotbar-store") ?? "null")).toEqual(model);
  });

  it("reuses successful cluster discovery until the cache is invalidated", async () => {
    const calls = installMock();
    const { ipc, clusterId } = await loadBridge();
    const id = clusterId.clusterIdForContextKey(contexts[0].key);
    const discoveryCalls = () =>
      calls.filter((call) => call.command === "invoke_capability" && call.id === "k8s.listApiKinds").length;

    await ipc.ipcRenderer.invoke("activate-cluster", { clusterId: id });
    await ipc.ipcRenderer.invoke("deactivate-cluster", id);
    await ipc.ipcRenderer.invoke("activate-cluster", { clusterId: id });

    expect(discoveryCalls()).toBe(1);
  });

  it("activates a cluster with resource discovery and syncs its state", async () => {
    const { ipc, clusterId } = await loadBridge();
    const id = clusterId.clusterIdForContextKey(contexts[0].key);
    const states: unknown[] = [];
    ipc.ipcRenderer.on("cluster-state-sync", (_event: unknown, value: unknown) => states.push(value));

    await ipc.ipcRenderer.invoke("activate-cluster", { clusterId: id });

    expect(states).toHaveLength(1);
    expect(states[0]).toMatchObject({ clusterId: id, state: { ready: true, online: true, disconnected: false } });
    expect((states[0] as any).state.knownResources).toHaveLength(2);
    expect((states[0] as any).state.resourcesToShow).toEqual(["pods", "apps/deployments"]);

    const initial = await ipc.ipcRenderer.invoke("initial-cluster-state-sync");
    expect(initial).toEqual([{ clusterId: id, state: expect.objectContaining({ ready: true, disconnected: false }) }]);

    await ipc.ipcRenderer.invoke("deactivate-cluster", id);
    expect(states[1]).toMatchObject({ clusterId: id, state: { disconnected: true, ready: false } });
    await expect(ipc.ipcRenderer.invoke("activate-cluster", { clusterId: "ctxmissing" })).rejects.toThrow("Unknown cluster");
  });

  it("falls back to built-in resources when discovery fails or times out", async () => {
    const { ipc, clusterId } = await loadBridge();
    const id = clusterId.clusterIdForContextKey(contexts[0].key);
    const mock = (globalThis as any).__SRELENS_BRIDGE_MOCK__;
    const invoke = mock.invoke;

    mock.invoke = async (command: string, args?: Record<string, any>) => {
      if (command === "invoke_capability" && args?.id === "k8s.listApiKinds") {
        throw new Error("API discovery timed out");
      }
      return invoke(command, args);
    };

    const states: any[] = [];
    ipc.ipcRenderer.on("cluster-state-sync", (_event: unknown, value: unknown) => states.push(value));
    await ipc.ipcRenderer.invoke("activate-cluster", { clusterId: id });

    expect(states[0]?.state.ready).toBe(true);
    expect(states[0]?.state.resourcesToShow).toEqual(
      expect.arrayContaining(["pods", "nodes", "namespaces", "events", "apps/deployments"]),
    );
    expect(document.querySelector('[data-testid="bridge-error-banner"]')?.textContent).toContain(
      "Cluster discovery failed",
    );
  });

  it("answers the app-level channels the shell asks for while booting", async () => {
    const { ipc } = await loadBridge();

    expect(await ipc.ipcRenderer.invoke("app-paths")).toMatchObject({ home: "/home/user" });
    expect(await ipc.ipcRenderer.invoke("user-directory-paths")).toEqual({
      home: "/home/user",
      kube: "/home/user/.kube",
    });
    expect(await ipc.ipcRenderer.invoke("initial-imported-themes")).toEqual({ themes: [], invalidFiles: [] });
    expect(await ipc.ipcRenderer.invoke("extension-loader:main:state")).toEqual([]);
    expect(typeof (await ipc.ipcRenderer.invoke("installation-id"))).toBe("string");
  });

  it("parses pasted kubeconfig contexts and saves a valid config", async () => {
    const calls = installMock();
    const { ipc } = await loadBridge();
    const valid = [
      "apiVersion: v1",
      "kind: Config",
      "clusters:",
      "- name: demo2",
      "  cluster:",
      "    server: https://demo2.example",
      "contexts:",
      "- name: demo2",
      "  context:",
      "    cluster: demo2",
      "    user: u",
      "users:",
      "- name: u",
      "  user: {}",
      "current-context: demo2",
    ].join("\n");

    await expect(ipc.ipcRenderer.invoke("parse-pasted-kubeconfig", valid)).resolves.toEqual({
      contexts: [{ name: "demo2" }],
    });

    await expect(ipc.ipcRenderer.invoke("parse-pasted-kubeconfig", "contexts: nope")).resolves.toMatchObject({
      contexts: [],
      error: expect.stringContaining("array"),
    });
    await expect(ipc.ipcRenderer.invoke("parse-pasted-kubeconfig", "clusters: []\ncontexts:\n- name: broken\n  context:\n    cluster: nope\n    user: u\nusers:\n- name: u\n")).resolves.toMatchObject({
      contexts: [{ name: "broken", error: expect.stringContaining("cluster") }],
    });

    await expect(ipc.ipcRenderer.invoke("add-pasted-kubeconfig", valid)).resolves.toEqual({ callWasSuccessful: true });
    expect(calls.find((call) => call.command === "save_pasted_kubeconfig")?.args).toMatchObject({
      content: valid,
      name: null,
    });
    await vi.waitFor(() =>
      expect(calls.some((call) => call.command === "invoke_capability" && call.id === "k8s.listContexts")).toBe(true),
    );
  });

  it("opens the native path picker and passes synced kubeconfig entries to listContexts", async () => {
    const calls = installMock();
    const { ipc } = await loadBridge();

    await expect(
      ipc.ipcRenderer.invoke("open-path-picking-dialog", {
        properties: ["openDirectory", "multiSelections"],
        message: "Sync folder(s)",
        defaultPath: "/home/user/.kube",
      }),
    ).resolves.toEqual({ canceled: false, paths: ["/tmp/kube"] });
    expect(calls.find((call) => call.command === "freelens_pick_paths")?.args).toMatchObject({
      directories: true,
      files: false,
      multiple: true,
      defaultPath: "/home/user/.kube",
      title: "Sync folder(s)",
    });

    const clusterStores: any[] = [];
    const catalogItems: any[] = [];

    ipc.ipcRenderer.on("store-sync-renderer:core:lens-cluster-store", (_event: unknown, model: unknown) =>
      clusterStores.push(model),
    );
    ipc.ipcRenderer.on("catalog:items", (_event: unknown, items: unknown) => catalogItems.push(items));

    ipc.ipcRenderer.send("store-sync-main:core:lens-user-store", {
      preferences: { syncKubeconfigEntries: [{ filePath: "/tmp/kube" }] },
    });

    await vi.waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.command === "invoke_capability" &&
            call.id === "k8s.listContexts" &&
            call.args?.input?.paths?.includes("/tmp/kube/config"),
        ),
      ).toBe(true),
    );
    expect(calls.some((call) => call.command === "freelens_expand_kubeconfig_paths")).toBe(true);

    // The cluster store must receive the synced cluster too; otherwise the
    // catalog lists it but opening its frame fails with "unknown clusterId".
    await vi.waitFor(() =>
      expect(
        clusterStores.some((model) =>
          model?.clusters?.some((cluster: any) => cluster.contextName === "synced"),
        ),
      ).toBe(true),
    );
    expect(catalogItems.flat().some((item: any) => item.metadata?.name === "synced")).toBe(true);
  });

  it("syncs the default ~/.kube folder unless an explicit empty sync list is stored", async () => {
    const calls = installMock();
    const { ipc } = await loadBridge();

    ipc.ipcRenderer.send("catalog:init");

    // No stored syncKubeconfigEntries preference: Freelens's production
    // default is the whole ~/.kube folder, resolved from the host.
    await vi.waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.command === "freelens_expand_kubeconfig_paths" &&
            JSON.stringify(call.args?.paths) === JSON.stringify(["/home/user/.kube"]),
        ),
      ).toBe(true),
    );
    await vi.waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.command === "invoke_capability" &&
            call.id === "k8s.listContexts" &&
            call.args?.input?.paths?.includes("/home/user/.kube/winps.kfg"),
        ),
      ).toBe(true),
    );

    // Removing every entry in Preferences stores [], which means sync nothing
    // (not "fall back to the default").
    const before = calls.length;

    ipc.ipcRenderer.send("store-sync-main:core:lens-user-store", {
      preferences: { syncKubeconfigEntries: [] },
    });

    await vi.waitFor(() =>
      expect(
        calls.slice(before).some(
          (call) =>
            call.command === "freelens_expand_kubeconfig_paths" &&
            JSON.stringify(call.args?.paths) === JSON.stringify([]),
        ),
      ).toBe(true),
    );
    await vi.waitFor(() => {
      const lastList = calls
        .filter((call) => call.command === "invoke_capability" && call.id === "k8s.listContexts")
        .at(-1);

      expect(lastList?.args?.input?.paths ?? []).not.toContain("/home/user/.kube/winps.kfg");
    });
  });

  it("forwards window actions and the hamburger app menu to the host", async () => {
    const calls = installMock();
    const { ipc } = await loadBridge();

    await ipc.ipcRenderer.invoke("window:window-action", "minimize");
    await ipc.ipcRenderer.invoke("window:window-action", "toggle-maximize");
    ipc.ipcRenderer.send("window:open-app-context-menu");

    expect(
      calls
        .filter((call) => call.command === "freelens_window_action")
        .map((call) => call.args?.action),
    ).toEqual(["minimize", "toggle-maximize"]);
    await vi.waitFor(() =>
      expect(calls.some((call) => call.command === "freelens_open_app_menu")).toBe(true),
    );
  });
});
