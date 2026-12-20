import { registerInjectables as registerBridgeInjectables } from "../bridge/register";
import { registerSecurityInjectables } from "../security/register";
import applicationInformationInjectable from "./application-information.injectable";
import lensBuildEnvironmentInjectable from "./build-environment.injectable";

import type { DiContainer } from "@ogre-tools/injectable";

export function registerInjectables(di: DiContainer): void {
  di.register(applicationInformationInjectable);
  di.register(lensBuildEnvironmentInjectable);
  registerBridgeInjectables(di);
  registerSecurityInjectables(di);
}
