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

function installMock() {
  const calls: Array<{ id?: string; command: string }> = [];
  (globalThis as any).__SRELENS_BRIDGE_MOCK__ = {
    async invoke(command: string, args?: Record<string, any>) {
      calls.push({ command, id: args?.id });
      if (command === "invoke_capability") {
        if (args?.id === "k8s.listContexts") return { contexts };
        if (args?.id === "k8s.listApiKinds") {
          return {
            kinds: [
              { group: "", version: "v1", kind: "Pod", plural: "pods", namespaced: true },
              { group: "apps", version: "v1", kind: "Deployment", plural: "deployments", namespaced: true },
            ],
          };
        }
      }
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

    expect(items.mock.calls[0][0]).toEqual([
      expect.objectContaining({
        apiVersion: "entity.k8slens.dev/v1alpha1",
        kind: "KubernetesCluster",
        metadata: expect.objectContaining({ uid: id, name: "demo" }),
        spec: expect.objectContaining({ kubeconfigContext: "demo", kubeconfigPath: "/home/user/.kube/config" }),
        status: { phase: "disconnected" },
      }),
    ]);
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
});
