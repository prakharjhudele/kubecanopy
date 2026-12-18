// Runs before any Freelens module. The Freelens renderer was written for an
// Electron renderer with nodeIntegration: it reads a Node-like `process` and
// `Buffer` global. Neither exists in a Tauri WebView, so this file installs
// the small surface the renderer actually touches.
import { Buffer } from "buffer";

const inIframe = (() => {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
})();

function detectPlatform(): string {
  const ua = typeof navigator === "undefined" ? "" : navigator.userAgent;
  if (/Windows/i.test(ua)) return "win32";
  if (/Mac OS X|Macintosh/i.test(ua)) return "darwin";
  return "linux";
}

const platform = detectPlatform();

const env: Record<string, string | undefined> = {
  NODE_ENV: process.env.NODE_ENV ?? "production",
  ...(platform === "win32" ? { USERPROFILE: "C:\\Users\\user" } : {}),
};

const processShim = {
  env,
  isMainFrame: !inIframe,
  platform,
  arch: "x64",
  // No versions.node / versions.electron: Monaco's platform detection treats
  // any process with a string versions.node as native Electron (isNative=true,
  // isWeb=false). That binds cut/copy/paste to its native clipboard actions,
  // which cannot read the WebView2 clipboard and made Ctrl+V/Ctrl+C do nothing
  // in the Add Clusters from Kubeconfig editor. Keeping the browser versions
  // makes Monaco use its web clipboard/paste path.
  versions: {
    chrome: "130.0.0.0",
    v8: "12.0.0",
  },
  argv: ["kubecanopy"],
  cwd: () => "/",
  execPath: "/opt/kubecanopy/kubecanopy",
  resourcesPath: "/",
  stdout: { write: (chunk: unknown) => (console.log(String(chunk)), true) },
  stderr: { write: (chunk: unknown) => (console.error(String(chunk)), true) },
  on: () => processShim,
  once: () => processShim,
  off: () => processShim,
  addListener: () => processShim,
  removeListener: () => processShim,
  removeAllListeners: () => processShim,
  emit: () => false,
  listeners: () => [],
  listenerCount: () => 0,
  nextTick: (callback: (...args: unknown[]) => void, ...args: unknown[]) => {
    queueMicrotask(() => callback(...args));
  },
};

const g = globalThis as Record<string, unknown>;

g.process = processShim;
g.global = g;
g.Buffer = (g.Buffer as typeof Buffer | undefined) ?? Buffer;
