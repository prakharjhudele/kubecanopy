// Helm requests that Freelens' renderer sends over its IPC request channels
// (not over /api/*):
//
//   "list-helm-releases" / "get-helm-release"
//       -> srelens k8s.listHelmReleases / k8s.getHelmRelease (read from Helm's
//          release Secrets, no helm binary needed)
//   "get-helm-active-list-repositories" / "add-helm-repository-channel" /
//   "remove-helm-repository-channel"
//       -> local helm CLI for listing/removing, k8s.helmRepoAdd for adding
//
// The response shapes are the ones Freelens' main-process handlers returned.

import * as yaml from "js-yaml";
import { invokeCapability } from "./backend";
import { currentFrameClusterId } from "./cluster-id";
import { backendContext, contextForClusterId, listContexts } from "./contexts";
import { emitFromHost, handleRequest } from "./ipc";
import { errorText } from "./responses";
import { invokeCommand } from "./transport";

interface HelmRevision {
  revision: number;
  status: string;
  updated: string;
  chartVersion: string;
  description: string;
}

interface HelmReleaseDetail {
  name: string;
  namespace: string;
  revision: number;
  status: string;
  chart: string;
  chartVersion: string;
  appVersion: string;
  updated: string;
  valuesYaml: string;
  chartValuesYaml?: string;
  computedValuesYaml?: string;
  manifest: string;
  notes: string;
  history: HelmRevision[];
}

interface ListedHelmRelease {
  name: string;
  namespace: string;
  revision: string;
  updated: string;
  status: string;
  chart: string;
  app_version: string;
}

function chartLabel(chart: string, chartVersion: string): string {
  if (chart && chartVersion) return chart + "-" + chartVersion;
  return chart || chartVersion || "";
}

function listedRelease(detail: HelmReleaseDetail): ListedHelmRelease {
  return {
    name: detail.name,
    namespace: detail.namespace,
    revision: String(detail.revision),
    updated: detail.updated ?? "",
    status: detail.status ?? "",
    chart: chartLabel(detail.chart ?? "", detail.chartVersion ?? ""),
    app_version: detail.appVersion ?? "",
  };
}

function parseConfig(valuesYaml: string | undefined): Record<string, unknown> {
  if (!valuesYaml || !valuesYaml.trim()) return {};
  try {
    const parsed = yaml.load(valuesYaml);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch (error) {
    console.warn("[bridge] could not parse Helm values YAML", error);
    return {};
  }
}

function parseResources(manifest: string | undefined): unknown[] {
  if (!manifest || !manifest.trim()) return [];
  const resources: unknown[] = [];
  const visit = (item: unknown) => {
    if (!item || typeof item !== "object") return;
    const record = item as { items?: unknown };
    if (Array.isArray(record.items)) {
      for (const child of record.items) visit(child);
    } else {
      resources.push(item);
    }
  };
  try {
    for (const doc of yaml.loadAll(manifest)) visit(doc);
  } catch (error) {
    console.warn("[bridge] could not parse Helm release manifest", error);
  }
  return resources;
}

let registered = false;

export function registerHelmBridgeHandlers(): void {
  if (registered) return;
  registered = true;

  handleRequest("list-helm-releases", async (args: { clusterId?: string; namespace?: string } | undefined) => {
    const clusterId = args?.clusterId;
    const ctx = clusterId ? await contextForClusterId(clusterId) : undefined;
    if (!ctx) {
      return { callWasSuccessful: false, error: `Cluster with id "${String(clusterId)}" not found` };
    }
    try {
      const out = await invokeCapability<{
        releases?: Array<{
          name: string;
          namespace: string;
          revision: number;
          status: string;
          chart: string;
          chartVersion: string;
          appVersion: string;
          updated: string;
        }>;
      }>("k8s.listHelmReleases", {
        context: backendContext(ctx),
        namespace: args?.namespace || null,
      });
      const listed: ListedHelmRelease[] = (out?.releases ?? []).map((release) => ({
        name: release.name,
        namespace: release.namespace,
        revision: String(release.revision),
        updated: release.updated ?? "",
        status: release.status ?? "",
        chart: chartLabel(release.chart ?? "", release.chartVersion ?? ""),
        app_version: release.appVersion ?? "",
      }));
      return { callWasSuccessful: true, response: listed };
    } catch (error) {
      return { callWasSuccessful: false, error: "Failed to list helm releases: " + errorText(error) };
    }
  });

  handleRequest(
    "get-helm-release",
    async (args: { clusterId?: string; releaseName?: string; namespace?: string } | undefined) => {
      const ctx = args?.clusterId ? await contextForClusterId(args.clusterId) : undefined;
      if (!ctx) {
        return { callWasSuccessful: false, error: `Cluster with id "${String(args?.clusterId)}" not found` };
      }
      const releaseName = args?.releaseName ?? "";
      const namespace = args?.namespace ?? "";
      try {
        const detail = await invokeCapability<HelmReleaseDetail>("k8s.getHelmRelease", {
          context: backendContext(ctx),
          namespace,
          name: releaseName,
        });
        const history = Array.isArray(detail.history) ? detail.history : [];
        const ordered = [...history].sort((a, b) => a.revision - b.revision);
        const firstDeployed = ordered[0]?.updated || detail.updated || "";
        const listed = listedRelease(detail);
        return {
          callWasSuccessful: true,
          response: {
            name: detail.name,
            namespace: detail.namespace,
            info: {
              first_deployed: firstDeployed,
              last_deployed: detail.updated ?? "",
              deleted: "",
              description: history[0]?.description ?? "",
              status: detail.status ?? "",
              notes: detail.notes ?? "",
            },
            config: parseConfig(detail.valuesYaml),
            manifest: detail.manifest ?? "",
            version: detail.revision,
            resources: parseResources(detail.manifest),
            listed,
          },
        };
      } catch (error) {
        return { callWasSuccessful: false, error: "Failed to get helm release data: " + errorText(error) };
      }
    },
  );

  /* --- Helm repositories (Preferences) --- */

  handleRequest("get-helm-active-list-repositories", async () => {
    try {
      const rows = await invokeCommand<Array<{ name?: string; url?: string }> | null>("freelens_helm_repo_list", {});
      const repositories = (Array.isArray(rows) ? rows : [])
        .filter((row) => row && typeof row.name === "string")
        .map((row) => ({
          name: row.name,
          url: row.url ?? "",
          caFile: "",
          certFile: "",
          insecureSkipTlsVerify: false,
          keyFile: "",
          username: "",
          password: "",
          cacheFilePath: "",
        }));
      return { callWasSuccessful: true, response: repositories };
    } catch (error) {
      return { callWasSuccessful: false, error: "Error getting Helm repositories: " + errorText(error) };
    }
  });

  handleRequest("add-helm-repository-channel", async (repo: Record<string, any> | undefined) => {
    const name = typeof repo?.name === "string" ? repo.name : "";
    const url = typeof repo?.url === "string" ? repo.url : "";
    if (!name || !url) {
      return { callWasSuccessful: false, error: "A Helm repository needs a name and a URL" };
    }
    const extras = ["caFile", "certFile", "keyFile", "username", "password"].filter(
      (key) => typeof repo?.[key] === "string" && repo[key].length > 0,
    );
    if (repo?.insecureSkipTlsVerify === true) extras.push("insecureSkipTlsVerify");
    if (extras.length > 0) {
      return {
        callWasSuccessful: false,
        error:
          "The srelens helmRepoAdd capability does not accept TLS/credential options (" + extras.join(", ") + ") yet",
      };
    }

    const frameId = currentFrameClusterId();
    const frameCtx = frameId ? await contextForClusterId(frameId) : undefined;
    const contexts = await listContexts();
    const ctx = frameCtx ?? contexts.find((item) => item.isCurrent) ?? contexts[0];
    try {
      await invokeCapability("k8s.helmRepoAdd", {
        context: ctx ? backendContext(ctx) : "",
        name,
        url,
      });
      emitFromHost("helm-repositories-changed");
      return { callWasSuccessful: true };
    } catch (error) {
      return { callWasSuccessful: false, error: errorText(error) };
    }
  });

  handleRequest("remove-helm-repository-channel", async (repo: { name?: string } | undefined) => {
    const name = typeof repo?.name === "string" ? repo.name : "";
    if (!name) return { callWasSuccessful: false, error: "A Helm repository name is required" };
    try {
      await invokeCommand("freelens_helm_repo_remove", { name });
      emitFromHost("helm-repositories-changed");
      return { callWasSuccessful: true };
    } catch (error) {
      return { callWasSuccessful: false, error: errorText(error) };
    }
  });
}
