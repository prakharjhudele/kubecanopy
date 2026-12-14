import { nodeEnvInjectable } from "./node-env.injectable";

import type { DiContainer } from "@ogre-tools/injectable";

export function registerInjectables(di: DiContainer): void {
  di.register(nodeEnvInjectable);
}
