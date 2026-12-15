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

const detail = {
  name: "web",
  namespace: "default",
  revision: 2,
  status: "deployed",
  chart: "nginx",
  chartVersion: "15.0.0",
  appVersion: "1.25.0",
  updated: "2026-12-01T10:00:00Z",
  valuesYaml: "replicaCount: 2\nservice:\n  type: ClusterIP\n",
  chartValuesYaml: "replicaCount: 1\n",
  computedValuesYaml: "replicaCount: 2\n",
  manifest:
    "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n  namespace: default\n---\napiVersion: v1\nkind: List\nitems:\n  - apiVersion: v1\n    kind: Service\n    metadata:\n      name: web\n",
  notes: "visit web",
  history: [
    { revision: 2, status: "deployed", updated: "2026-12-01T10:00:00Z", chartVersion: "15.0.0", description: "Upgrade complete" },
    { revision: 1, status: "superseded", updated: "2026-11-01T10:00:00Z", chartVersion: "14.0.0", description: "Install complete" },
  ],
};

type Call = { command: string; args?: Record<string, any> };

let calls: Call[];

function installMock() {
  calls = [];
  (globalThis as any).__SRELENS_BRIDGE_MOCK__ = {
    async invoke(command: string, args?: Record<string, any>) {
      calls.push({ command, args });
      if (command === "invoke_capability") {
        if (args?.id === "k8s.listContexts") return { contexts };
        if (args?.id === "k8s.listApiKinds") return { kinds: [] };
        if (args?.id === "k8s.listHelmReleases") {
          return {
            releases: [
              {
                name: "web",
                namespace: "default",
                revision: 2,
                status: "deployed",
                chart: "nginx",
                chartVersion: "15.0.0",
                appVersion: "1.25.0",
                updated: "2026-12-01T10:00:00Z",
              },
            ],
          };
        }
        if (args?.id === "k8s.getHelmRelease") return detail;
        if (args?.id === "k8s.helmRepoAdd") return { output: "\"bitnami\" has been added" };
      }
      if (command === "freelens_helm_repo_list") {
        return [{ name: "bitnami", url: "https://charts.bitnami.com/bitnami" }];
      }
      if (command === "freelens_helm_repo_remove") return "\"bitnami\" has been removed";
      return null;
    },
    async listen() {
      return () => {};
    },
  };
}

async function loadBridge() {
  vi.resetModules();
  const ipc = await import("./ipc");
  const handlers = await import("./handlers");
  const clusterId = await import("./cluster-id");
  handlers.registerBridgeHandlers();
  return { ipc, clusterId };
}

describe("Helm IPC handlers", () => {
  beforeEach(() => {
    localStorage.clear();
    installMock();
  });

  it("lists releases from k8s.listHelmReleases in Freelens' ListedHelmRelease shape", async () => {
    const { ipc, clusterId } = await loadBridge();
    const id = clusterId.clusterIdForContextKey(contexts[0].key);

    const result = await ipc.ipcRenderer.invoke("list-helm-releases", { clusterId: id, namespace: "default" });

    expect(result).toEqual({
      callWasSuccessful: true,
      response: [
        {
          name: "web",
          namespace: "default",
          revision: "2",
          updated: "2026-12-01T10:00:00Z",
          status: "deployed",
          chart: "nginx-15.0.0",
          app_version: "1.25.0",
        },
      ],
    });
    const call = calls.find((item) => item.args?.id === "k8s.listHelmReleases");
    expect(call?.args?.input).toEqual({ context: "pinned-demo", namespace: "default" });
  });

  it("maps k8s.getHelmRelease detail into the get-helm-release response", async () => {
    const { ipc, clusterId } = await loadBridge();
    const id = clusterId.clusterIdForContextKey(contexts[0].key);

    const result = await ipc.ipcRenderer.invoke("get-helm-release", {
      clusterId: id,
      releaseName: "web",
      namespace: "default",
    });

    expect(result.callWasSuccessful).toBe(true);
    expect(result.response).toMatchObject({
      name: "web",
      namespace: "default",
      version: 2,
      config: { replicaCount: 2, service: { type: "ClusterIP" } },
      info: {
        first_deployed: "2026-11-01T10:00:00Z",
        last_deployed: "2026-12-01T10:00:00Z",
        description: "Upgrade complete",
        status: "deployed",
        notes: "visit web",
      },
      listed: {
        name: "web",
        revision: "2",
        chart: "nginx-15.0.0",
        app_version: "1.25.0",
        status: "deployed",
      },
    });
    // The List document's items are flattened alongside standalone documents.
    expect(result.response.resources).toHaveLength(2);
    expect(result.response.resources.map((item: any) => item.kind)).toEqual(["Deployment", "Service"]);
  });

  it("reports unknown clusters instead of throwing", async () => {
    const { ipc } = await loadBridge();

    await expect(ipc.ipcRenderer.invoke("list-helm-releases", { clusterId: "ctxmissing" })).resolves.toEqual({
      callWasSuccessful: false,
      error: 'Cluster with id "ctxmissing" not found',
    });
    await expect(
      ipc.ipcRenderer.invoke("get-helm-release", { clusterId: "ctxmissing", releaseName: "x", namespace: "default" }),
    ).resolves.toEqual({ callWasSuccessful: false, error: 'Cluster with id "ctxmissing" not found' });
  });

  it("lists, adds (via k8s.helmRepoAdd) and removes Helm repositories", async () => {
    const { ipc } = await loadBridge();
    const changed = vi.fn();
    ipc.ipcRenderer.on("helm-repositories-changed", changed);

    const listed = await ipc.ipcRenderer.invoke("get-helm-active-list-repositories");
    expect(listed).toEqual({
      callWasSuccessful: true,
      response: [
        {
          name: "bitnami",
          url: "https://charts.bitnami.com/bitnami",
          caFile: "",
          certFile: "",
          insecureSkipTlsVerify: false,
          keyFile: "",
          username: "",
          password: "",
          cacheFilePath: "",
        },
      ],
    });

    const added = await ipc.ipcRenderer.invoke("add-helm-repository-channel", {
      name: "bitnami",
      url: "https://charts.bitnami.com/bitnami",
    });
    expect(added).toEqual({ callWasSuccessful: true });
    expect(calls.find((call) => call.args?.id === "k8s.helmRepoAdd")?.args?.input).toEqual({
      context: "pinned-demo",
      name: "bitnami",
      url: "https://charts.bitnami.com/bitnami",
    });
    expect(changed).toHaveBeenCalledTimes(1);

    const unsupported = await ipc.ipcRenderer.invoke("add-helm-repository-channel", {
      name: "private",
      url: "https://charts.example",
      username: "u",
      password: "p",
    });
    expect(unsupported).toMatchObject({ callWasSuccessful: false, error: expect.stringContaining("username, password") });

    const removed = await ipc.ipcRenderer.invoke("remove-helm-repository-channel", { name: "bitnami" });
    expect(removed).toEqual({ callWasSuccessful: true });
    expect(calls.find((call) => call.command === "freelens_helm_repo_remove")?.args).toEqual({ name: "bitnami" });
    expect(changed).toHaveBeenCalledTimes(2);
  });
});
