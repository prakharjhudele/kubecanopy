import { invokeCapability } from "../bridge/backend";
import { backendContext, contextForClusterId } from "../bridge/contexts";
import type { SecurityOverview } from "./types";

export async function loadSecurityOverview(clusterId: string): Promise<SecurityOverview> {
  const context = await contextForClusterId(clusterId);

  if (!context) {
    throw new Error("Unknown cluster: " + clusterId);
  }

  return invokeCapability<SecurityOverview>("k8s.securityOverview", {
    context: backendContext(context),
  });
}
