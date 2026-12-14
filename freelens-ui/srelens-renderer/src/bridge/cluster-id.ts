// Cluster identity in the fork. srelens context keys ("file#name" with "#"
// and "%" encoded) are not valid URL host labels, while the Freelens renderer
// builds per-cluster proxy origins (https://<clusterId>.renderer.freelens.app)
// and passes the id around as an opaque string. So the bridge derives a
// hostname-safe, deterministic id from the srelens context key. Root frame and
// cluster-frame iframes derive the same id independently from k8s.listContexts,
// with no shared state.

export function clusterIdForContextKey(key: string): string {
  // Two independent 32-bit FNV-1a passes -> 16 hex chars, prefixed "ctx".
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < key.length; i++) {
    const code = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code + i * 31), 0x85ebca6b);
    h2 = (h2 << 13) | (h2 >>> 19);
  }
  return "ctx" + (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

/** The cluster id of this document, when it is a cluster-frame iframe, else undefined. */
export function currentFrameClusterId(): string | undefined {
  if (typeof window === "undefined") return undefined;
  let inIframe = false;
  try {
    inIframe = window.parent !== window;
  } catch {
    inIframe = true;
  }
  if (!inIframe) return undefined;
  return new URLSearchParams(window.location.search).get("clusterId") ?? undefined;
}
