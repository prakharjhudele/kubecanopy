import { applicationInformationToken } from "@freelensapp/application";
import { getInjectable } from "@ogre-tools/injectable";

// Mirrors the application information the Freelens app package supplies.
const applicationInformationInjectable = getInjectable({
  id: "application-information",
  instantiate: () => ({
    name: "kubecanopy",
    version: "2.2.0-0",
    productName: "KubeCanopy",
    copyright: "© 2026 KubeCanopy contributors; UI © 2024-2026 Freelens Authors",
    description: "KubeCanopy: Freelens UI on the srelens backend",
    k8sProxyVersion: "2.0.2",
    bundledKubectlVersion: "1.37.4",
    bundledHelmVersion: "4.3.3",
    contentSecurityPolicy:
      "script-src 'unsafe-eval' 'self' freelens-extension:; frame-src https://*.renderer.freelens.app:*/; img-src * data:",
    welcomeRoute: "/welcome",
    updatingIsEnabled: false,
    dependencies: {},
  }),
  causesSideEffects: true,
  injectionToken: applicationInformationToken,
});

export default applicationInformationInjectable;
