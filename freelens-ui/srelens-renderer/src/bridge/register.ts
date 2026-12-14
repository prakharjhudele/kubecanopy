// DI overrides that point the Freelens renderer at the Tauri bridge.

import { fetchImplementationInjectionToken } from "@freelens-core/common/fetch/fetch-injection-token";
import {
  apiBaseHostHeaderInjectionToken,
  apiBaseServerAddressInjectionToken,
} from "@freelens-core/common/k8s-api/api-base-configs";
import { clusterApiAddressInjectionToken } from "@freelens-core/common/k8s-api/cluster-api-address-injection-token";
import hostedClusterIdInjectable from "@freelens-core/renderer/cluster-frame-context/hosted-cluster-id.injectable";
import { currentFrameClusterId } from "./cluster-id";
import { forkFetch } from "./fetch";
import { registerBridgeHandlers } from "./handlers";

import type { DiContainer } from "@ogre-tools/injectable";

export function registerInjectables(di: DiContainer): void {
  registerBridgeHandlers();

  // Every cluster request goes through the srelens backend instead of freelens-proxy.
  di.override(fetchImplementationInjectionToken, () => forkFetch);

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
