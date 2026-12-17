import "./polyfills";

import "@freelensapp/core/styles";
import "@freelensapp/button/styles";
import "@freelensapp/error-boundary/styles";
import "@freelensapp/tooltip/styles";
import "@freelensapp/resizing-anchor/styles";
import "@freelensapp/icon/styles";
import "@freelensapp/animate/styles";
import "@freelensapp/notifications/styles";
import "@freelensapp/spinner/styles";
import "./brand.css";

import { animateFeature } from "@freelensapp/animate";
import { applicationFeature, startApplicationInjectionToken } from "@freelensapp/application";
import { clusterSidebarFeature } from "@freelensapp/cluster-sidebar";
import {
  assertExtensionApiSingletonNames,
  commonExtensionApi as Common,
  metricsFeature,
  rendererExtensionApi as Renderer,
  registerLensCore,
  rendererExtensionApiSingletonModuleIds,
  rendererExtensionApiSingletons,
} from "@freelensapp/core/renderer";
import { registerFeature } from "@freelensapp/feature-core";
import { keyboardShortcutsFeature } from "@freelensapp/keyboard-shortcuts";
import { kubeApiSpecificsFeature } from "@freelensapp/kube-api-specifics";
import { loggerFeature } from "@freelensapp/logger";
import { messagingFeatureForRenderer } from "@freelensapp/messaging-for-renderer";
import { notificationsFeature } from "@freelensapp/notifications";
import { randomFeature } from "@freelensapp/random";
import { reactApplicationFeature } from "@freelensapp/react-application";
import { routingFeature } from "@freelensapp/routing";
import { createContainer } from "@ogre-tools/injectable";
import { registerMobX } from "@ogre-tools/injectable-extension-for-mobx";
import { runInAction } from "mobx";
import { installHostEventBridge } from "./bridge/ipc";
import { installParentRelay } from "./bridge/transport";
import { registerInjectables as registerCommonInjectables } from "./common/register-injectables";
import { registerInjectables as registerRendererInjectables } from "./renderer/register-injectables";

const environment = "renderer";
const di = createContainer(environment);

// @ogre-tools 23 prevents side-effect injectables by default; the production
// container must opt back in to allow them.
di.permitSideEffects();

runInAction(() => {
  registerMobX(di);
  registerLensCore(di, environment);

  registerFeature(di, loggerFeature);

  registerFeature(
    di,
    applicationFeature,
    messagingFeatureForRenderer,
    keyboardShortcutsFeature,
    reactApplicationFeature,
    routingFeature,
    metricsFeature,
    animateFeature,
    clusterSidebarFeature,
    randomFeature,
    kubeApiSpecificsFeature,
    notificationsFeature,
  );

  registerRendererInjectables(di);
  registerCommonInjectables(di);

  // srelens-freelens: registerCommonInjectables also registers the Tauri
  // bridge overrides (fetch, cluster identity, IPC handlers).
});

// The root frame is the only frame that can talk to Tauri; it relays for the
// cluster-frame iframes. Host messages from the main-process shim are
// broadcast to cluster frames too, as Electron main does for its WebContents.
installHostEventBridge();
installParentRelay();

const startApplication = di.inject(startApplicationInjectionToken);

startApplication();

// Expose the extension API through a runtime global so the published
// @freelensapp/extensions shim can re-export it.
assertExtensionApiSingletonNames(rendererExtensionApiSingletons, rendererExtensionApiSingletonModuleIds);

(globalThis as { FreelensExtensionApi?: unknown }).FreelensExtensionApi = {
  Common,
  Renderer,
  ...rendererExtensionApiSingletons,
};
