import { invokeCommand } from "./transport";

/** Calls a srelens backend capability through the Tauri bridge command. */
export async function invokeCapability<T = unknown>(id: string, input: unknown = null): Promise<T> {
  return invokeCommand<T>("invoke_capability", { id, input });
}
