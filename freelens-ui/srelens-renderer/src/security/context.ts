import { currentFrameClusterId } from "../bridge/cluster-id";

// The cluster-frame iframe loads as cluster-frame.html?clusterId=... and its
// router then changes the document URL to /overview (or /security), dropping
// the query. Capture the id while the entry document still has it; the same
// value is what the bridge's proxy origin resolves in this frame.
const initialClusterId = currentFrameClusterId();

export function securityClusterId(): string | undefined {
  return initialClusterId ?? currentFrameClusterId();
}
