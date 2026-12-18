// DI overrides that point the Freelens renderer at the Tauri bridge.

import { generalCatalogEntityInjectionToken } from "@freelens-core/common/catalog-entities/general-catalog-entities/general-catalog-entity-injection-token";
import { fetchImplementationInjectionToken } from "@freelens-core/common/fetch/fetch-injection-token";
import {
  apiBaseHostHeaderInjectionToken,
  apiBaseServerAddressInjectionToken,
} from "@freelens-core/common/k8s-api/api-base-configs";
import { clusterApiAddressInjectionToken } from "@freelens-core/common/k8s-api/cluster-api-address-injection-token";
import createStandaloneTerminalApiInjectable from "@freelens-core/renderer/api/create-standalone-terminal-api.injectable";
import createTerminalApiInjectable from "@freelens-core/renderer/api/create-terminal-api.injectable";
import hostedClusterIdInjectable from "@freelens-core/renderer/cluster-frame-context/hosted-cluster-id.injectable";
import openSaveFileDialogInjectable from "@freelens-core/renderer/utils/save-file.injectable";
import { currentFrameClusterId } from "./cluster-id";
import { forkFetch } from "./fetch";
import { type GeneralCatalogItem, registerBridgeHandlers } from "./handlers";
import { saveFileWithNativeDialog } from "./save-file";
import { createClusterTerminalApiFactory, createStandaloneTerminalApiFactory } from "./terminal";

import type { DiContainer } from "@ogre-tools/injectable";

function plainGeneralCatalogEntity(entity: {
  apiVersion: string;
  kind: string;
  metadata: unknown;
  spec: unknown;
  status: unknown;
}): GeneralCatalogItem {
  // JSON round-trip strips MobX observable proxies: postMessage cannot
  // structured-clone a proxy, and catalog items are plain data on the wire.
  return JSON.parse(
    JSON.stringify({
      apiVersion: entity.apiVersion,
      kind: entity.kind,
      metadata: entity.metadata,
      spec: entity.spec,
      status: entity.status,
    }),
  ) as GeneralCatalogItem;
}

export function registerInjectables(di: DiContainer): void {
  let generalCatalogEntities: GeneralCatalogItem[] | undefined;

  try {
    // Freelens main syncs these app-level entities (Welcome Page, Catalog,
    // Terminal, Extensions, Preferences) into the catalog. The bridge replaces
    // main, so without them the catalog lacks the General category's entries
    // and the hotbar's default Welcome/Catalog icons have no entity to run.
    generalCatalogEntities = di
      .injectMany(generalCatalogEntityInjectionToken)
      .map((entity) => plainGeneralCatalogEntity(entity));
  } catch (error) {
    console.warn("[bridge] could not read general catalog entities; using built-in shortcuts", error);
  }

  registerBridgeHandlers({ generalCatalogEntities });

  // Every cluster request goes through the srelens backend instead of freelens-proxy.
  di.override(fetchImplementationInjectionToken, () => forkFetch);

  // Freelens's default save dialog clicks a blob <a download>, which a Tauri
  // WebView ignores. Log downloads (Visible logs / All logs) use the native
  // save dialog and a Rust write through save_text_file/save_bytes_file.
  di.override(openSaveFileDialogInjectable, () => saveFileWithNativeDialog);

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
