// DI overrides that point the Freelens renderer at the Tauri bridge.

import { fetchImplementationInjectionToken } from "@freelens-core/common/fetch/fetch-injection-token";
import {
  apiBaseHostHeaderInjectionToken,
  apiBaseServerAddressInjectionToken,
} from "@freelens-core/common/k8s-api/api-base-configs";
import { clusterApiAddressInjectionToken } from "@freelens-core/common/k8s-api/cluster-api-address-injection-token";
import createStandaloneTerminalApiInjectable from "@freelens-core/renderer/api/create-standalone-terminal-api.injectable";
import createTerminalApiInjectable from "@freelens-core/renderer/api/create-terminal-api.injectable";
import hostedClusterIdInjectable from "@freelens-core/renderer/cluster-frame-context/hosted-cluster-id.injectable";
import { currentFrameClusterId } from "./cluster-id";
import { forkFetch } from "./fetch";
import { registerBridgeHandlers } from "./handlers";
import { createClusterTerminalApiFactory, createStandaloneTerminalApiFactory } from "./terminal";

import type { DiContainer } from "@ogre-tools/injectable";

export function registerInjectables(di: DiContainer): void {
  registerBridgeHandlers();

  // Every cluster request goes through the srelens backend instead of freelens-proxy.
  di.override(fetchImplementationInjectionToken, () => forkFetch);

  // Terminals run as srelens backend sessions (start_pod_exec / start_terminal)
  // instead of WebSockets to freelens-proxy.
  di.override(createTerminalApiInjectable, (di) => createClusterTerminalApiFactory(di));
  di.override(createStandaloneTerminalApiInjectable, (di) => createStandaloneTerminalApiFactory(di));

  // Cluster frames are same-origin iframes carrying ?clusterId=...; root frame has none.
  di.override(hostedClusterIdInjectable, () => currentFrameClusterId());

  // Synthetic proxy origins the fetch bridge understands:
  // https://<clusterId>.renderer.freelens.app/api-kube/...
  di.override(apiBaseHostHeaderInjectionToken, () => undefined);
  di.override(apiBaseServerAddressInjectionToken, () => {
    const clusterId = currentFrameClusterId();
    return "https://" + (clusterId ?? "renderer") + ".renderer.freelens.app";
  });
  di.override(clusterApiAddressInjectionToken, () => (clusterId: string) => ({
    serverAddress: "https://" + clusterId + ".renderer.freelens.app",
  }));
}
