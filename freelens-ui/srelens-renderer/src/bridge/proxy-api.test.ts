import { beforeEach, describe, expect, it, vi } from "vitest";
import { clusterIdForContextKey } from "./cluster-id";

const context = {
  name: "demo",
  stableId: "/home/user/.kube/config#demo",
  key: "/home/user/.kube/config#demo",
  pinnedId: "pinned-demo",
  cluster: "demo",
  server: "https://demo.example",
  namespace: "default",
  isCurrent: true,
  isLocal: false,
  sourceFile: "/home/user/.kube/config",
  authKind: "client certificate",
};

const helmDetail = {
  name: "web",
  namespace: "default",
  revision: 3,
  status: "deployed",
  chart: "nginx",
  chartVersion: "15.0.0",
  appVersion: "1.25.0",
  updated: "2026-12-01T10:00:00Z",
  valuesYaml: "replicaCount: 2\n",
  chartValuesYaml: "replicaCount: 1\n",
  computedValuesYaml: "replicaCount: 2\n",
  manifest: "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n---\napiVersion: v1\nkind: Service\nmetadata:\n  name: web\n",
  notes: "hello",
  history: [
    { revision: 3, status: "deployed", updated: "2026-12-01T10:00:00Z", chartVersion: "15.0.0", description: "Upgrade complete" },
    { revision: 2, status: "superseded", updated: "2026-11-01T10:00:00Z", chartVersion: "14.0.0", description: "Upgrade complete" },
  ],
};

const chartGroups = {
  bitnami: {
    nginx: [
      { apiVersion: "v2", name: "nginx", version: "14.0.0", repo: "bitnami", created: "" },
      { apiVersion: "v2", name: "nginx", version: "15.0.0", repo: "bitnami", created: "" },
    ],
  },
};

type Call = { command: string; args?: Record<string, any> };
type Handler = (command: string, args?: Record<string, any>) => unknown;

let calls: Call[];
let handler: Handler;
let forwards: any[];

function proxyUrl(path: string): string {
  return "https://" + clusterIdForContextKey(context.key) + ".renderer.freelens.app/api" + path;
}

function capabilityCalls(id: string): any[] {
  return calls.filter((call) => call.command === "invoke_capability" && call.args?.id === id).map((call) => call.args?.input);
}

function commandCalls(name: string): any[] {
  return calls.filter((call) => call.command === name).map((call) => call.args);
}

beforeEach(() => {
  vi.resetModules();
  calls = [];
  forwards = [];
  handler = (command, args) => {
    if (command === "invoke_capability") {
      if (args?.id === "k8s.listContexts") return { contexts: [context] };
      if (args?.id === "k8s.listApiKinds") {
        return { kinds: [{ group: "", version: "v1", kind: "Pod", plural: "pods", namespaced: true }] };
      }
    }
    if (command === "list_forwards") return { forwards };
    return null;
  };
  (globalThis as any).__SRELENS_BRIDGE_MOCK__ = {
    invoke: (command: string, args?: Record<string, any>) => {
      calls.push({ command, args });
      return Promise.resolve(handler(command, args));
    },
    listen: async () => () => {},
  };
});

describe("port-forward bridge routes", () => {
  it("starts, finds and stops a pod forward through the Rust commands", async () => {
    handler = (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts: [context] };
      if (command === "list_forwards") return { forwards };
      if (command === "start_port_forward") return { id: 7, localPort: 54321, startedAt: 123 };
      if (command === "stop_port_forward") {
        forwards = [];
        return null;
      }
      return null;
    };
    const { forkFetch } = await import("./fetch");

    const start = await forkFetch(proxyUrl("/pods/port-forward/default/pod/web-1?port=8080&forwardPort=0&address=localhost"), {
      method: "POST",
    });
    expect(start.status).toBe(200);
    await expect(start.json()).resolves.toEqual({ port: 54321 });
    expect(commandCalls("start_port_forward")[0]).toEqual({
      context: "pinned-demo",
      namespace: "default",
      kind: "Pod",
      name: "web-1",
      remotePort: 8080,
      localPort: null,
    });

    // Starting the same target again returns the existing forward without spawning another one.
    const again = await forkFetch(proxyUrl("/pods/port-forward/default/pod/web-1?port=8080&forwardPort=0"), {
      method: "POST",
    });
    await expect(again.json()).resolves.toEqual({ port: 54321 });
    expect(commandCalls("start_port_forward")).toHaveLength(1);

    // GET reports the active local port.
    const active = await forkFetch(proxyUrl("/pods/port-forward/default/pod/web-1?port=8080&forwardPort=54321"), {
      method: "GET",
    });
    await expect(active.json()).resolves.toEqual({ port: 54321 });

    // DELETE stops it once; the next GET reports null.
    forwards = [
      { id: 7, context: "pinned-demo", namespace: "default", kind: "Pod", name: "web-1", remotePort: 8080, localPort: 54321 },
    ];
    const stop = await forkFetch(proxyUrl("/pods/port-forward/default/pod/web-1?port=8080&forwardPort=54321"), {
      method: "DELETE",
    });
    expect(stop.status).toBe(200);
    await expect(stop.json()).resolves.toEqual({ status: true });
    expect(commandCalls("stop_port_forward")[0]).toEqual({ id: 7 });

    const gone = await forkFetch(proxyUrl("/pods/port-forward/default/pod/web-1?port=8080&forwardPort=54321"), {
      method: "GET",
    });
    await expect(gone.json()).resolves.toEqual({ port: null });
  });

  it("normalises service forwards and validates ports", async () => {
    handler = (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts: [context] };
      if (command === "list_forwards") return { forwards: [] };
      if (command === "start_port_forward") return { id: 9, localPort: 8080, startedAt: 1 };
      return null;
    };
    const { forkFetch } = await import("./fetch");

    const service = await forkFetch(proxyUrl("/pods/port-forward/default/service/web?port=80&forwardPort=8080"), {
      method: "POST",
    });
    await expect(service.json()).resolves.toEqual({ port: 8080 });
    expect(commandCalls("start_port_forward")[0]).toMatchObject({ kind: "Service", localPort: 8080 });

    const bad = await forkFetch(proxyUrl("/pods/port-forward/default/pod/web?port=99999&forwardPort=0"), {
      method: "POST",
    });
    expect(bad.status).toBe(400);
  });

  it("restarts a forward when list_forwards already has it after a reload", async () => {
    // Simulates a saved forward: no local map entry, but the backend already runs it.
    handler = (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts: [context] };
      if (command === "list_forwards") {
        return {
          forwards: [
            { id: 12, context: "pinned-demo", namespace: "default", kind: "Pod", name: "web-2", remotePort: 3000, localPort: 40000 },
          ],
        };
      }
      return null;
    };
    const { forkFetch } = await import("./fetch");

    const res = await forkFetch(proxyUrl("/pods/port-forward/default/pod/web-2?port=3000&forwardPort=0"), {
      method: "POST",
    });
    await expect(res.json()).resolves.toEqual({ port: 40000 });
    expect(commandCalls("start_port_forward")).toEqual([]);
  });
});

describe("metrics bridge routes", () => {
  const promBody = {
    status: "success",
    data: { resultType: "matrix", result: [{ metric: { pod: "web-1" }, values: [[1700000000, "0.5"]] }] },
  };

  it("lists a provider entry and runs Helm-style queries via srelens discovery", async () => {
    handler = (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts: [context] };
      if (command === "invoke_capability" && args?.id === "k8s.prometheusDiscover") {
        return { candidates: [{ namespace: "monitoring", service: "prometheus", port: 9090, flavour: "prometheus" }] };
      }
      if (command === "freelens_prometheus_range") return { status: 200, body: promBody };
      return null;
    };
    const { forkFetch } = await import("./fetch");

    const providers = await forkFetch(proxyUrl("/metrics/providers"));
    await expect(providers.json()).resolves.toEqual([
      { name: "Prometheus (auto-detected by srelens)", id: "srelens", isConfigurable: true },
    ]);

    const payload = {
      cpuUsage: { category: "pods", pods: "web-.*", namespace: "default", selector: "pod" },
      memoryUsage: { category: "pods", pods: "web-.*", namespace: "default", selector: "pod" },
    };
    const res = await forkFetch(proxyUrl("/metrics?start=100&end=200&step=60&kubernetes_namespace=default"), {
      method: "POST",
      body: JSON.stringify(payload),
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ cpuUsage: promBody, memoryUsage: promBody });
    expect(capabilityCalls("k8s.prometheusDiscover")[0]).toEqual({ context: "pinned-demo" });
    const ranges = commandCalls("freelens_prometheus_range");
    expect(ranges).toHaveLength(2);
    expect(ranges[0]).toEqual({
      context: "pinned-demo",
      namespace: "monitoring",
      service: "prometheus",
      port: 9090,
      query:
        'sum(rate(container_cpu_usage_seconds_total{container!="POD",container!="",image!="",pod=~"web-.*",namespace="default"}[5m])) by (pod)',
      start: "100",
      end: "200",
      step: "60",
    });
  });

  it("answers {} when no Prometheus is discovered, as Freelens' own route does", async () => {
    handler = (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts: [context] };
      if (command === "invoke_capability" && args?.id === "k8s.prometheusDiscover") return { candidates: [] };
      return null;
    };
    const { forkFetch } = await import("./fetch");

    const res = await forkFetch(proxyUrl("/metrics?start=100&end=200&step=60"), {
      method: "POST",
      body: JSON.stringify("up"),
    });
    await expect(res.json()).resolves.toEqual({});
    expect(commandCalls("freelens_prometheus_range")).toEqual([]);
  });

  it("passes raw PromQL strings through and returns the Prometheus JSON", async () => {
    handler = (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts: [context] };
      if (command === "invoke_capability" && args?.id === "k8s.prometheusDiscover") {
        return { candidates: [{ namespace: "monitoring", service: "prometheus", port: 9090 }] };
      }
      if (command === "freelens_prometheus_range") return { status: 200, body: promBody };
      return null;
    };
    const { forkFetch } = await import("./fetch");

    const res = await forkFetch(proxyUrl("/metrics?start=100&end=200&step=60"), {
      method: "POST",
      body: JSON.stringify("sum(up)"),
    });
    await expect(res.json()).resolves.toEqual(promBody);
    expect(commandCalls("freelens_prometheus_range")[0].query).toBe("sum(up)");
  });

  it("substitutes an empty matrix for one failing query but {} when every query fails", async () => {
    let failAll = false;
    handler = (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts: [context] };
      if (command === "invoke_capability" && args?.id === "k8s.prometheusDiscover") {
        return { candidates: [{ namespace: "monitoring", service: "prometheus", port: 9090 }] };
      }
      if (command === "freelens_prometheus_range") {
        if (failAll || String(args?.query).includes("node_filesystem")) {
          return { status: 422, body: { kind: "Status", message: "bad query" } };
        }
        return { status: 200, body: promBody };
      }
      return null;
    };
    const { forkFetch } = await import("./fetch");
    const payload = {
      cpuUsage: { category: "cluster" },
      fsUsage: { category: "cluster", mountpoints: "/" },
    };
    const partial = await forkFetch(proxyUrl("/metrics?start=1&end=2&step=1"), {
      method: "POST",
      body: JSON.stringify(payload),
    });
    const body = await partial.json();
    expect(body.cpuUsage).toEqual(promBody);
    expect(body.fsUsage).toEqual({ status: "success", data: { resultType: "matrix", result: [] } });

    failAll = true;
    const none = await forkFetch(proxyUrl("/metrics?start=1&end=2&step=60"), {
      method: "POST",
      body: JSON.stringify(payload),
    });
    await expect(none.json()).resolves.toEqual({});
  });
});

describe("Helm bridge routes", () => {
  it("serves release values and history from k8s.getHelmRelease", async () => {
    handler = (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts: [context] };
      if (command === "invoke_capability" && args?.id === "k8s.getHelmRelease") return helmDetail;
      return null;
    };
    const { forkFetch } = await import("./fetch");

    const values = await forkFetch(proxyUrl("/v2/releases/default/web/values?all=false"));
    expect(values.status).toBe(200);
    expect(values.headers.get("content-type")).toContain("text/plain");
    await expect(values.text()).resolves.toBe("replicaCount: 2\n");

    const all = await forkFetch(proxyUrl("/v2/releases/default/web/values?all=true"));
    await expect(all.text()).resolves.toBe("replicaCount: 2\n");

    const history = await forkFetch(proxyUrl("/v2/releases/default/web/history"));
    await expect(history.json()).resolves.toEqual([
      {
        revision: 3,
        updated: "2026-12-01T10:00:00Z",
        status: "deployed",
        chart: "nginx-15.0.0",
        app_version: "1.25.0",
        description: "Upgrade complete",
      },
      {
        revision: 2,
        updated: "2026-11-01T10:00:00Z",
        status: "superseded",
        chart: "nginx-14.0.0",
        app_version: "1.25.0",
        description: "Upgrade complete",
      },
    ]);
    expect(capabilityCalls("k8s.getHelmRelease")[0]).toEqual({
      context: "pinned-demo",
      namespace: "default",
      name: "web",
    });
  });

  it("maps install, upgrade, rollback and uninstall onto Helm capabilities", async () => {
    handler = (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts: [context] };
      if (args?.id === "k8s.helmInstall") {
        return { output: JSON.stringify({ name: "my-web", namespace: "default" }) };
      }
      if (args?.id === "k8s.helmUpgrade") return { output: "Release \"web\" has been upgraded." };
      if (args?.id === "k8s.helmRollback") return { output: "Rollback was a success!" };
      if (args?.id === "k8s.helmUninstall") return { output: "release \"web\" uninstalled" };
      return null;
    };
    const { forkFetch } = await import("./fetch");

    const install = await forkFetch(proxyUrl("/v2/releases"), {
      method: "POST",
      body: JSON.stringify({
        chart: "bitnami/nginx",
        name: "my-web",
        namespace: "default",
        version: "15.0.0",
        values: "replicaCount: 2\n",
      }),
    });
    expect(install.status).toBe(201);
    await expect(install.json()).resolves.toMatchObject({
      log: expect.any(String),
      release: { name: "my-web", namespace: "default" },
    });
    expect(capabilityCalls("k8s.helmInstall")[0]).toEqual({
      context: "pinned-demo",
      name: "my-web",
      chart: "bitnami/nginx",
      namespace: "default",
      values: "replicaCount: 2\n",
      version: "15.0.0",
    });

    // Empty release name: the bridge generates one (srelens' capability requires a name).
    const generated = await forkFetch(proxyUrl("/v2/releases"), {
      method: "POST",
      body: JSON.stringify({ chart: "bitnami/nginx", namespace: "default", version: "15.0.0", values: "" }),
    });
    expect(generated.status).toBe(201);
    expect(capabilityCalls("k8s.helmInstall")[1].name).toMatch(/^nginx-[a-z0-9]+$/);

    const upgrade = await forkFetch(proxyUrl("/v2/releases/default/web"), {
      method: "PUT",
      body: JSON.stringify({
        chart: "bitnami/nginx",
        version: "15.0.0",
        values: "replicaCount: 3\n",
        forceConflicts: false,
      }),
    });
    expect(upgrade.status).toBe(200);
    expect(capabilityCalls("k8s.helmUpgrade")[0]).toEqual({
      context: "pinned-demo",
      name: "web",
      namespace: "default",
      chart: "bitnami/nginx",
      version: "15.0.0",
      values: "replicaCount: 3\n",
    });

    const rollback = await forkFetch(proxyUrl("/v2/releases/default/web/rollback"), {
      method: "PUT",
      body: JSON.stringify({ revision: 3 }),
    });
    expect(rollback.status).toBe(200);
    expect(capabilityCalls("k8s.helmRollback")[0]).toEqual({
      context: "pinned-demo",
      name: "web",
      namespace: "default",
      revision: 3,
    });

    const uninstall = await forkFetch(proxyUrl("/v2/releases/default/web"), { method: "DELETE" });
    expect(uninstall.status).toBe(200);
    expect(capabilityCalls("k8s.helmUninstall")[0]).toEqual({
      context: "pinned-demo",
      name: "web",
      namespace: "default",
    });
  });

  it("maps capability failures to error statuses", async () => {
    handler = (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts: [context] };
      if (command === "invoke_capability" && args?.id === "k8s.helmUninstall") {
        throw new Error("helm not found on PATH — install Helm to manage releases");
      }
      return null;
    };
    const { forkFetch } = await import("./fetch");

    const res = await forkFetch(proxyUrl("/v2/releases/default/web"), { method: "DELETE" });
    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toMatchObject({ message: expect.stringContaining("helm not found on PATH") });
  });

  it("lists repo charts sorted by version and serves versions, values and readme", async () => {
    handler = (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts: [context] };
      if (command === "freelens_helm_repo_charts") return chartGroups;
      if (command === "freelens_helm_show") return args?.kind === "readme" ? "# Nginx" : "image:\n  tag: latest\n";
      return null;
    };
    const { forkFetch } = await import("./fetch");

    const charts = await forkFetch(proxyUrl("/v2/charts"));
    const grouped = await charts.json();
    expect(grouped.bitnami.nginx.map((chart: any) => chart.version)).toEqual(["15.0.0", "14.0.0"]);

    const versions = await forkFetch(proxyUrl("/v2/charts/bitnami/nginx/versions"));
    const versionList = await versions.json();
    expect(versionList.map((chart: any) => chart.version)).toEqual(["15.0.0", "14.0.0"]);

    const values = await forkFetch(proxyUrl("/v2/charts/bitnami/nginx/values?version=15.0.0"));
    await expect(values.text()).resolves.toContain("image:");
    expect(commandCalls("freelens_helm_show")[0]).toEqual({
      kind: "values",
      chart: "bitnami/nginx",
      version: "15.0.0",
    });

    const readme = await forkFetch(proxyUrl("/v2/charts/bitnami/nginx/readme"));
    await expect(readme.text()).resolves.toBe("# Nginx");
    expect(commandCalls("freelens_helm_show")[1]).toEqual({
      kind: "readme",
      chart: "bitnami/nginx",
      version: null,
    });
  });

  it("answers 501 for unknown /api routes", async () => {
    handler = (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts: [context] };
      return null;
    };
    const { forkFetch } = await import("./fetch");

    const res = await forkFetch(proxyUrl("/stack"), { method: "POST", body: "yaml" });
    expect(res.status).toBe(501);
  });
});
