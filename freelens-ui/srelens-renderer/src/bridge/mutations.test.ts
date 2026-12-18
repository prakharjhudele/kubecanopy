import * as yaml from "js-yaml";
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

const kinds = [
  { group: "", version: "v1", kind: "Pod", plural: "pods", namespaced: true },
  { group: "", version: "v1", kind: "ConfigMap", plural: "configmaps", namespaced: true },
  { group: "", version: "v1", kind: "Node", plural: "nodes", namespaced: false },
  { group: "apps", version: "v1", kind: "Deployment", plural: "deployments", namespaced: true },
  { group: "acme.io", version: "v1", kind: "Widget", plural: "widgets", namespaced: true },
];

type Call = { command: string; args?: Record<string, any> };
type Handler = (command: string, args?: Record<string, any>) => unknown;

let calls: Call[];
let handler: Handler;

function proxyUrl(path: string): string {
  return "https://" + clusterIdForContextKey(context.key) + ".renderer.freelens.app/api-kube" + path;
}

function capabilityCalls(id: string): any[] {
  return calls.filter((call) => call.command === "invoke_capability" && call.args?.id === id).map((call) => call.args?.input);
}

beforeEach(() => {
  vi.resetModules();
  calls = [];
  handler = (command, args) => {
    if (command === "invoke_capability") {
      if (args?.id === "k8s.listContexts") return { contexts: [context] };
      if (args?.id === "k8s.listApiKinds") return { kinds };
    }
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

describe("kube write bridge", () => {
  it("deletes built-in and custom resources through k8s.deleteResource", async () => {
    handler = (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.deleteResource") return { name: "x", ok: true };
      if (command === "invoke_capability" && args?.id === "k8s.listApiKinds") return { kinds };
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts: [context] };
      return null;
    };
    const { forkFetch } = await import("./fetch");

    const pod = await forkFetch(proxyUrl("/api/v1/namespaces/default/pods/web-1?propagationPolicy=Background"), {
      method: "DELETE",
      body: JSON.stringify({ kind: "DeleteOptions", apiVersion: "v1" }),
    });
    expect(pod.status).toBe(200);
    await expect(pod.json()).resolves.toMatchObject({ kind: "Status", status: "Success" });
    expect(capabilityCalls("k8s.deleteResource")[0]).toEqual({
      context: "pinned-demo",
      kind: "Pod",
      namespace: "default",
      name: "web-1",
      group: "",
      version: "v1",
      plural: "pods",
    });

    const widget = await forkFetch(proxyUrl("/apis/acme.io/v1/namespaces/team/widgets/w-1"), { method: "DELETE" });
    expect(widget.status).toBe(200);
    expect(capabilityCalls("k8s.deleteResource")[1]).toMatchObject({
      kind: "Widget",
      namespace: "team",
      name: "w-1",
      group: "acme.io",
      version: "v1",
      plural: "widgets",
    });
  });

  it("treats /api/v1/namespaces/<name> as the Namespace object, not a namespaced collection", async () => {
    handler = (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts: [context] };
      if (command === "invoke_capability" && args?.id === "k8s.listApiKinds") {
        return { kinds: [...kinds, { group: "", version: "v1", kind: "Namespace", plural: "namespaces", namespaced: false }] };
      }
      if (command === "invoke_capability" && args?.id === "k8s.deleteResource") return { name: "old-ns", ok: true };
      return null;
    };
    const { forkFetch } = await import("./fetch");

    const res = await forkFetch(proxyUrl("/api/v1/namespaces/old-ns"), { method: "DELETE" });
    expect(res.status).toBe(200);
    expect(capabilityCalls("k8s.deleteResource")[0]).toEqual({
      context: "pinned-demo",
      kind: "Namespace",
      namespace: "",
      name: "old-ns",
      group: "",
      version: "v1",
      plural: "namespaces",
    });
  });

  it("maps capability failures onto Kubernetes Status responses", async () => {
    handler = (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts: [context] };
      if (command === "invoke_capability" && args?.id === "k8s.listApiKinds") return { kinds };
      if (command === "invoke_capability" && args?.id === "k8s.deleteResource") {
        throw new Error("ApiError: pods \"web-1\" is forbidden: User cannot delete");
      }
      return null;
    };
    const { forkFetch } = await import("./fetch");

    const res = await forkFetch(proxyUrl("/api/v1/namespaces/default/pods/web-1"), { method: "DELETE" });

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({
      kind: "Status",
      status: "Failure",
      reason: "Forbidden",
      code: 403,
    });
  });

  it("scales workloads through k8s.scale and answers with a Scale object", async () => {
    handler = (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.scale") return { name: "web", ok: true };
      if (command === "invoke_capability" && args?.id === "k8s.listApiKinds") return { kinds };
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts: [context] };
      return null;
    };
    const { forkFetch } = await import("./fetch");

    const res = await forkFetch(proxyUrl("/apis/apps/v1/namespaces/default/deployments/web/scale"), {
      method: "PATCH",
      headers: { "content-type": "application/merge-patch+json" },
      body: JSON.stringify({ spec: { replicas: 5 } }),
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      kind: "Scale",
      spec: { replicas: 5 },
      metadata: { name: "web", namespace: "default" },
    });
    expect(capabilityCalls("k8s.scale")[0]).toEqual({
      context: "pinned-demo",
      kind: "Deployment",
      namespace: "default",
      name: "web",
      replicas: 5,
    });
  });

  it("routes Freelens' restart annotation patch to k8s.rolloutRestart and returns the refreshed object", async () => {
    const now = new Date().toISOString();
    handler = (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts: [context] };
      if (command === "invoke_capability" && args?.id === "k8s.listApiKinds") return { kinds };
      if (command === "invoke_capability" && args?.id === "k8s.rolloutRestart") return { name: "web", ok: true };
      if (command === "freelens_kube_get") {
        // Rust returns raw JSON text for bridge GETs; mutations parse it.
        return {
          status: 200,
          body: JSON.stringify({
            apiVersion: "apps/v1",
            kind: "Deployment",
            metadata: {
              name: "web",
              namespace: "default",
              annotations: {},
            },
            spec: { template: { metadata: { annotations: { "kubectl.kubernetes.io/restartedAt": now } } } },
          }),
        };
      }
      return null;
    };
    const { forkFetch } = await import("./fetch");

    const res = await forkFetch(proxyUrl("/apis/apps/v1/namespaces/default/deployments/web"), {
      method: "PATCH",
      headers: { "content-type": "application/strategic-merge-patch+json" },
      body: JSON.stringify({
        spec: { template: { metadata: { annotations: { "kubectl.kubernetes.io/restartedAt": now } } } },
      }),
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      kind: "Deployment",
      spec: { template: { metadata: { annotations: { "kubectl.kubernetes.io/restartedAt": now } } } },
    });
    expect(capabilityCalls("k8s.rolloutRestart")[0]).toEqual({
      context: "pinned-demo",
      kind: "Deployment",
      namespace: "default",
      name: "web",
    });
    const getCall = calls.find((call) => call.command === "freelens_kube_get");
    expect(getCall?.args).toEqual({ context: "pinned-demo", path: "/apis/apps/v1/namespaces/default/deployments/web" });
  });

  it("applies a full object PUT through k8s.applyManifest and returns the server object", async () => {
    const manifest = {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: { name: "settings", namespace: "default" },
      data: { mode: "dark" },
    };
    handler = (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts: [context] };
      if (command === "invoke_capability" && args?.id === "k8s.applyManifest") {
        return { applied: true, documents: [{ kind: "ConfigMap", name: "settings", applied: true }] };
      }
      if (command === "freelens_kube_get") {
        return { status: 200, body: { ...manifest, metadata: { ...manifest.metadata, resourceVersion: "42" } } };
      }
      return null;
    };
    const { forkFetch } = await import("./fetch");

    const res = await forkFetch(proxyUrl("/api/v1/namespaces/default/configmaps/settings"), {
      method: "PUT",
      body: JSON.stringify(manifest),
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ metadata: { resourceVersion: "42" } });
    const apply = capabilityCalls("k8s.applyManifest")[0] as { context: string; yaml: string; namespace: string };
    expect(apply.context).toBe("pinned-demo");
    expect(apply.namespace).toBe("default");
    expect(yaml.load(apply.yaml)).toMatchObject(manifest);
  });

  it("sends Freelens' YAML editor JSON Patch to k8s.patchResource without a server-side apply", async () => {
    const operations = [
      { op: "replace", path: "/spec/template/spec/containers/0/env/0/value", value: "60" },
      { op: "add", path: "/metadata/labels/team", value: "platform" },
      { op: "add", path: "/metadata/annotations", value: {} },
      { op: "add", path: "/metadata/annotations/freelens.app~1resource-version", value: "v1" },
    ];
    const updated = {
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: { name: "web", namespace: "default", resourceVersion: "8", labels: { app: "web", team: "platform" } },
      spec: { replicas: 2 },
    };
    handler = (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts: [context] };
      if (command === "invoke_capability" && args?.id === "k8s.listApiKinds") return { kinds };
      if (command === "invoke_capability" && args?.id === "k8s.patchResource") return updated;
      return null;
    };
    const { forkFetch } = await import("./fetch");

    const res = await forkFetch(proxyUrl("/apis/apps/v1/namespaces/default/deployments/web"), {
      method: "PATCH",
      headers: { "content-type": "application/json-patch+json" },
      body: JSON.stringify(operations),
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual(updated);
    expect(capabilityCalls("k8s.patchResource")[0]).toEqual({
      context: "pinned-demo",
      kind: "Deployment",
      namespace: "default",
      name: "web",
      group: "apps",
      version: "v1",
      plural: "deployments",
      operations,
    });
    expect(capabilityCalls("k8s.applyManifest")).toEqual([]);
    expect(calls.some((call) => call.command === "freelens_kube_get")).toBe(false);
  });

  it("maps a JSON Patch refusal from k8s.patchResource onto a Kubernetes Status response", async () => {
    handler = (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts: [context] };
      if (command === "invoke_capability" && args?.id === "k8s.listApiKinds") return { kinds };
      if (command === "invoke_capability" && args?.id === "k8s.patchResource") {
        throw new Error(
          'ApiError: the server rejected our request due to an error in our request (422): replace operation does not apply: doc is missing path: "/spec/strategy/type"',
        );
      }
      return null;
    };
    const { forkFetch } = await import("./fetch");

    const res = await forkFetch(proxyUrl("/apis/apps/v1/namespaces/default/deployments/web"), {
      method: "PATCH",
      headers: { "content-type": "application/json-patch+json" },
      body: JSON.stringify([{ op: "replace", path: "/spec/strategy/type", value: "Recreate" }]),
    });

    expect(res.status).toBe(422);
    await expect(res.json()).resolves.toMatchObject({ kind: "Status", status: "Failure", reason: "Invalid" });
    expect(capabilityCalls("k8s.applyManifest")).toEqual([]);
  });

  it("applies a POST collection as a create and fills metadata from the URL", async () => {
    handler = (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts: [context] };
      if (command === "invoke_capability" && args?.id === "k8s.applyManifest") {
        return { applied: true, documents: [{ kind: "ConfigMap", name: "new-cm", applied: true }] };
      }
      if (command === "freelens_kube_get") {
        return { status: 200, body: { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "new-cm", namespace: "default" } } };
      }
      return null;
    };
    const { forkFetch } = await import("./fetch");

    const res = await forkFetch(proxyUrl("/api/v1/namespaces/default/configmaps"), {
      method: "POST",
      body: JSON.stringify({ apiVersion: "v1", kind: "ConfigMap", metadata: { name: "new-cm" }, data: { a: "1" } }),
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ metadata: { name: "new-cm" } });
    const apply = capabilityCalls("k8s.applyManifest")[0] as { yaml: string; namespace: string };
    expect(yaml.load(apply.yaml)).toMatchObject({ metadata: { name: "new-cm", namespace: "default" } });
    const getCall = calls.find((call) => call.command === "freelens_kube_get");
    expect(getCall?.args?.path).toBe("/api/v1/namespaces/default/configmaps/new-cm");
  });

  it("surfaces apply field conflicts as HTTP 409", async () => {
    handler = (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts: [context] };
      if (command === "invoke_capability" && args?.id === "k8s.applyManifest") {
        return {
          applied: false,
          documents: [
            {
              kind: "ConfigMap",
              name: "settings",
              applied: false,
              conflict: { managers: ["kubectl"], fields: [".data.mode"], message: "conflict with kubectl" },
            },
          ],
        };
      }
      return null;
    };
    const { forkFetch } = await import("./fetch");

    const res = await forkFetch(proxyUrl("/api/v1/namespaces/default/configmaps/settings"), {
      method: "PUT",
      body: JSON.stringify({ apiVersion: "v1", kind: "ConfigMap", metadata: { name: "settings" }, data: { mode: "x" } }),
    });

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({ reason: "Conflict", message: "conflict with kubectl" });
  });

  it("evicts pods and cordons nodes through their capabilities", async () => {
    handler = (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts: [context] };
      if (command === "invoke_capability" && args?.id === "k8s.listApiKinds") return { kinds };
      if (command === "invoke_capability" && args?.id === "k8s.evictPod") return { name: "web-1", ok: true };
      if (command === "invoke_capability" && args?.id === "k8s.cordonNode") return { name: "node-1", ok: true };
      if (command === "freelens_kube_get") {
        return { status: 200, body: { kind: "Node", metadata: { name: "node-1" }, spec: { unschedulable: true } } };
      }
      return null;
    };
    const { forkFetch } = await import("./fetch");

    const evict = await forkFetch(proxyUrl("/api/v1/namespaces/default/pods/web-1/eviction"), {
      method: "POST",
      body: JSON.stringify({ apiVersion: "policy/v1", kind: "Eviction", metadata: { name: "web-1", namespace: "default" } }),
    });
    expect(evict.status).toBe(200);
    expect(capabilityCalls("k8s.evictPod")[0]).toEqual({ context: "pinned-demo", namespace: "default", pod: "web-1" });

    const cordon = await forkFetch(proxyUrl("/api/v1/nodes/node-1"), {
      method: "PATCH",
      body: JSON.stringify({ spec: { unschedulable: true } }),
    });
    expect(cordon.status).toBe(200);
    await expect(cordon.json()).resolves.toMatchObject({ spec: { unschedulable: true } });
    expect(capabilityCalls("k8s.cordonNode")[0]).toEqual({ context: "pinned-demo", name: "node-1", unschedulable: true });
  });

  it("refuses other partial patches instead of misapplying them", async () => {
    handler = (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts: [context] };
      return null;
    };
    const { forkFetch } = await import("./fetch");

    const res = await forkFetch(proxyUrl("/api/v1/namespaces/default/configmaps/settings"), {
      method: "PATCH",
      body: JSON.stringify({ metadata: { labels: { team: "a" } } }),
    });

    expect(res.status).toBe(501);
    expect(capabilityCalls("k8s.applyManifest")).toEqual([]);
  });
});
