import { beforeEach, describe, expect, it, vi } from "vitest";

const context = {
  name: "demo",
  stableId: "/home/user/.kube/config#demo",
  key: "demo-key",
  pinnedId: "pinned-demo",
  cluster: "demo",
  server: "https://demo.example",
  namespace: "default",
  isCurrent: true,
  isLocal: false,
  sourceFile: "/home/user/.kube/config",
  authKind: "client certificate",
};

function parseKubeProxyUrl(url: URL) {
  return import("./fetch").then((m) => m.parseKubeProxyUrl(url));
}

describe("parseKubeProxyUrl", () => {
  it("recognises cluster kube-api origins", async () => {
    const { parseKubeProxyUrl: parse } = await import("./fetch");
    const target = parse(
      new URL("https://ctx0123456789abcdef.renderer.freelens.app/api-kube/api/v1/namespaces/default/pods?watch=true"),
    );

    expect(target).toEqual({
      clusterId: "ctx0123456789abcdef",
      apiPath: "/api/v1/namespaces/default/pods?watch=true",
    });
  });

  it("ignores the root frame origin and other proxy routes", async () => {
    const { parseKubeProxyUrl: parse } = await import("./fetch");
    expect(parse(new URL("https://renderer.freelens.app/api-kube/api/v1/pods"))).toBeUndefined();
    expect(
      parse(new URL("https://ctx0123456789abcdef.renderer.freelens.app/api/metrics?start=1")),
    ).toBeUndefined();
    expect(parse(new URL("https://example.com/api-kube/api/v1/pods"))).toBeUndefined();
  });
});

describe("parsePodLogPath", () => {
  it("extracts namespace and pod from a pod log path", async () => {
    const { parsePodLogPath: parse } = await import("./fetch");
    expect(parse("/api/v1/namespaces/default/pods/web-7d9c/log")).toEqual({
      namespace: "default",
      pod: "web-7d9c",
    });
  });

  it("ignores other paths", async () => {
    const { parsePodLogPath: parse } = await import("./fetch");
    expect(parse("/api/v1/namespaces/default/pods/web-7d9c")).toBeUndefined();
    expect(parse("/api/v1/namespaces/default/pods")).toBeUndefined();
  });
});

describe("forkFetch against the bridge backend", () => {
  type Invoke = (command: string, args?: Record<string, any>) => Promise<unknown>;
  let calls: Array<{ command: string; args?: Record<string, any> }>;
  let handler: Invoke;

  beforeEach(() => {
    vi.resetModules();
    document.body.innerHTML = "";
    localStorage.removeItem("srelens-freelens:tls-insecure");
    calls = [];
    handler = async (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") {
        return { contexts: [context] };
      }
      return null;
    };
    (globalThis as any).__SRELENS_BRIDGE_MOCK__ = {
      invoke: (command: string, args?: Record<string, any>) => {
        calls.push({ command, args });
        return handler(command, args);
      },
      listen: async () => () => {},
    };
  });

  it("answers list GETs through freelens_kube_get with the context's pinned id", async () => {
    handler = async (command, args) => {
      if (command === "invoke_capability") return { contexts: [context] };
      if (command === "freelens_kube_get") {
        expect(args).toEqual({ context: "pinned-demo", path: "/api/v1/namespaces/default/pods?limit=500" });
        return { status: 200, body: { apiVersion: "v1", kind: "PodList", items: [{ metadata: { name: "a" } }] } };
      }
      return null;
    };
    const { forkFetch } = await import("./fetch");

    const res = await forkFetch(
      "https://ctx0000000000000000.renderer.freelens.app/api-kube/api/v1/namespaces/default/pods?limit=500",
    );

    // The cluster id above does not match the context's derived id, so the bridge answers 404.
    expect(res.status).toBe(404);

    const { clusterIdForContextKey } = await import("./cluster-id");
    const id = clusterIdForContextKey(context.key);
    const ok = await forkFetch(
      "https://" + id + ".renderer.freelens.app/api-kube/api/v1/namespaces/default/pods?limit=500",
    );
    expect(ok.status).toBe(200);
    await expect(ok.json()).resolves.toMatchObject({ kind: "PodList" });
  });

  it("passes raw JSON GET text through without re-encoding and parses error Status text", async () => {
    const rawList = '{"apiVersion":"v1","kind":"PodList","items":[{"metadata":{"name":"a"}}]}';
    handler = async (command) => {
      if (command === "invoke_capability") return { contexts: [context] };
      if (command === "freelens_kube_get") return { status: 200, body: rawList };
      return null;
    };
    const { forkFetch } = await import("./fetch");
    const { clusterIdForContextKey } = await import("./cluster-id");
    const id = clusterIdForContextKey(context.key);
    const base = "https://" + id + ".renderer.freelens.app/api-kube";

    const ok = await forkFetch(base + "/api/v1/pods");
    expect(ok.status).toBe(200);
    await expect(ok.json()).resolves.toMatchObject({ kind: "PodList", items: [{ metadata: { name: "a" } }] });

    handler = async (command) => {
      if (command === "invoke_capability") return { contexts: [context] };
      if (command === "freelens_kube_get") {
        return {
          status: 403,
          body: JSON.stringify({ kind: "Status", status: "Failure", reason: "Forbidden", message: "pods is forbidden", code: 403 }),
        };
      }
      return null;
    };
    const denied = await forkFetch(base + "/api/v1/pods");
    expect(denied.status).toBe(403);
    const banner = document.querySelector('[data-testid="bridge-error-banner"]');
    expect(banner?.textContent).toContain("pods is forbidden");
  });

  it("turns raw watch frames into NDJSON and closes the stream on C", async () => {
    handler = async (command, args) => {
      if (command === "invoke_capability") return { contexts: [context] };
      if (command === "freelens_kube_watch") {
        const onFrame = args?.onFrame as (frame: unknown) => void;
        onFrame('D{"type":"ADDED","object":{"kind":"Pod","metadata":{"name":"web-7d9c"}}}');
        onFrame("C");
        return args?.channel;
      }
      return null;
    };
    const { forkFetch } = await import("./fetch");
    const { clusterIdForContextKey } = await import("./cluster-id");
    const id = clusterIdForContextKey(context.key);

    const res = await forkFetch(
      "https://" + id + ".renderer.freelens.app/api-kube/api/v1/namespaces/default/pods?watch=1&resourceVersion=42",
      { method: "GET" },
    );

    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(JSON.parse(new TextDecoder().decode(first.value))).toEqual({
      type: "ADDED",
      object: { kind: "Pod", metadata: { name: "web-7d9c" } },
    });
    expect((await reader.read()).done).toBe(true);
  });

  it("passes Kubernetes API error statuses through as Status responses", async () => {
    handler = async (command) => {
      if (command === "invoke_capability") return { contexts: [context] };
      if (command === "freelens_kube_get") {
        return {
          status: 403,
          body: { kind: "Status", status: "Failure", reason: "Forbidden", message: "pods is forbidden", code: 403 },
        };
      }
      return null;
    };
    const { forkFetch } = await import("./fetch");
    const { clusterIdForContextKey } = await import("./cluster-id");
    const id = clusterIdForContextKey(context.key);

    const res = await forkFetch("https://" + id + ".renderer.freelens.app/api-kube/api/v1/pods");

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({ reason: "Forbidden" });

    // The failure is not swallowed into a silent blank view: the banner shows
    // the Kubernetes message in the page.
    const banner = document.querySelector('[data-testid="bridge-error-banner"]');
    expect(banner?.textContent).toContain("GET /api/v1/pods failed (HTTP 403)");
    expect(banner?.textContent).toContain("Server https://demo.example");
    expect(banner?.textContent).toContain("pods is forbidden");
    const { currentBridgeErrors } = await import("./error-banner");
    expect(currentBridgeErrors()).toHaveLength(1);
  });

  it("shows thrown bridge errors (e.g. credential/exec failures) in the banner", async () => {
    handler = async (command) => {
      if (command === "invoke_capability") return { contexts: [context] };
      if (command === "freelens_kube_get") {
        throw new Error("exec: executable aws not found");
      }
      return null;
    };
    const { forkFetch } = await import("./fetch");
    const { clusterIdForContextKey } = await import("./cluster-id");
    const id = clusterIdForContextKey(context.key);

    const res = await forkFetch("https://" + id + ".renderer.freelens.app/api-kube/api/v1/nodes");

    expect(res.status).toBe(502);
    const banner = document.querySelector('[data-testid="bridge-error-banner"]');
    expect(banner?.textContent).toContain("GET /api/v1/nodes failed");
    expect(banner?.textContent).toContain("exec: executable aws not found");
  });

  it("reports a certificate failure that persists after the automatic insecure retry", async () => {
    let gets = 0;
    handler = async (command) => {
      if (command === "invoke_capability") return { contexts: [context] };
      if (command === "freelens_kube_get") {
        gets += 1;
        throw new Error("ServiceError: client error (Connect): invalid peer certificate: BadSignature");
      }
      return null;
    };
    const { forkFetch } = await import("./fetch");
    const { clusterIdForContextKey } = await import("./cluster-id");
    const id = clusterIdForContextKey(context.key);

    const res = await forkFetch("https://" + id + ".renderer.freelens.app/api-kube/api/v1/nodes");

    expect(res.status).toBe(502);
    expect(gets).toBe(2);
    expect(calls).toContainEqual({
      command: "freelens_set_tls_insecure",
      args: { context: "pinned-demo", insecure: true },
    });
    const banner = document.querySelector('[data-testid="bridge-error-banner"]');
    expect(banner?.textContent).toContain("BadSignature");
    expect(banner?.textContent).toContain("TLS verification skipped");
    expect(document.querySelector('[data-testid="bridge-error-action"]')?.textContent).toContain("Verify TLS again");
  });

  it("reads pod logs once through freelens_pod_logs", async () => {
    handler = async (command, args) => {
      if (command === "invoke_capability") return { contexts: [context] };
      if (command === "freelens_pod_logs") {
        return { status: 200, text: "hello from pod\n" };
      }
      return null;
    };
    const { forkFetch } = await import("./fetch");
    const { clusterIdForContextKey } = await import("./cluster-id");
    const id = clusterIdForContextKey(context.key);

    const res = await forkFetch(
      "https://" + id + ".renderer.freelens.app/api-kube/api/v1/namespaces/default/pods/web-7d9c/log?container=web&tailLines=50&timestamps=true",
      { method: "GET" },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    await expect(res.text()).resolves.toBe("hello from pod\n");
    expect(calls.find((call) => call.command === "freelens_pod_logs")?.args).toEqual({
      context: "pinned-demo",
      namespace: "default",
      pod: "web-7d9c",
      container: "web",
      previous: false,
      timestamps: true,
      tailLines: 50,
      sinceSeconds: null,
      sinceTime: null,
    });
  });

  it("turns watch frames into NDJSON lines", async () => {
    handler = async (command, args) => {
      if (command === "invoke_capability") return { contexts: [context] };
      if (command === "freelens_kube_watch") {
        expect(args?.path).toBe("/api/v1/namespaces/default/pods?watch=1");
        const onFrame = args?.onFrame as (frame: unknown) => void;
        onFrame({ type: "ADDED", object: { kind: "Pod", metadata: { name: "web-7d9c" } } });
        return args?.channel;
      }
      return null;
    };
    const { forkFetch } = await import("./fetch");
    const { clusterIdForContextKey } = await import("./cluster-id");
    const id = clusterIdForContextKey(context.key);

    const res = await forkFetch(
      "https://" + id + ".renderer.freelens.app/api-kube/api/v1/namespaces/default/pods?watch=1",
      { method: "GET" },
    );

    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const first = await reader.read();
    const line = new TextDecoder().decode(first.value);
    expect(JSON.parse(line)).toEqual({
      type: "ADDED",
      object: { kind: "Pod", metadata: { name: "web-7d9c" } },
    });
  });

  it("automatically skips TLS verification and retries a certificate failure once", async () => {
    const { resetTlsOverridesForTests, isClusterTlsInsecure } = await import("./tls-override");
    resetTlsOverridesForTests();
    let gets = 0;
    handler = async (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts: [context] };
      if (command === "freelens_set_tls_insecure") return null;
      if (command === "freelens_kube_get") {
        gets += 1;
        if (gets === 1) throw new Error("ServiceError: invalid peer certificate: BadSignature");
        return { status: 200, body: '{"kind":"NodeList","items":[]}' };
      }
      return null;
    };
    const { forkFetch } = await import("./fetch");
    const { clusterIdForContextKey } = await import("./cluster-id");
    const id = clusterIdForContextKey(context.key);

    const res = await forkFetch("https://" + id + ".renderer.freelens.app/api-kube/api/v1/nodes");

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ kind: "NodeList" });
    expect(gets).toBe(2);
    expect(calls).toContainEqual({
      command: "freelens_set_tls_insecure",
      args: { context: "pinned-demo", insecure: true },
    });
    expect(isClusterTlsInsecure(context.key)).toBe(true);
    expect(document.querySelector('[data-testid="bridge-error-banner"]')?.textContent).toContain(
      "TLS verification skipped",
    );
    resetTlsOverridesForTests();
  });

  it("routes deletes through the k8s.deleteResource capability", async () => {
    handler = async (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts: [context] };
      if (command === "invoke_capability" && args?.id === "k8s.listApiKinds") {
        return {
          kinds: [{ group: "", version: "v1", kind: "Pod", plural: "pods", namespaced: true }],
        };
      }
      if (command === "invoke_capability" && args?.id === "k8s.deleteResource") {
        return { name: "web-7d9c", ok: true };
      }
      return null;
    };
    const { forkFetch } = await import("./fetch");
    const { clusterIdForContextKey } = await import("./cluster-id");
    const id = clusterIdForContextKey(context.key);

    const res = await forkFetch(
      "https://" + id + ".renderer.freelens.app/api-kube/api/v1/namespaces/default/pods/web-7d9c?propagationPolicy=Background",
      { method: "DELETE", body: JSON.stringify({ kind: "DeleteOptions", apiVersion: "v1" }) },
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ kind: "Status", status: "Success" });
    const call = calls.find((c) => c.args?.id === "k8s.deleteResource");
    expect(call?.args?.input).toEqual({
      context: "pinned-demo",
      kind: "Pod",
      namespace: "default",
      name: "web-7d9c",
      group: "",
      version: "v1",
      plural: "pods",
    });
  });
});
