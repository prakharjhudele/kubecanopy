// Browser shim for the "electron" module, aliased by Vite. The Freelens
// renderer imports electron directly; everything it uses from it goes through
// the bridge (ipcRenderer), the Tauri opener/clipboard, or is main-process
// only and therefore undefined here, exactly as in Electron's own renderer.

import { ipcRenderer } from "../bridge/ipc";

export { ipcRenderer };

function randomToken(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const frameToken = typeof window !== "undefined" ? randomToken() : "";

export const webFrame = {
  frameToken,
  routingId: 0,
  processId: 0,
  setZoomFactor: (factor: number) => {
    try {
      document.documentElement.style.zoom = String(factor);
    } catch {
      // ignore
    }
  },
  getZoomFactor: () => 1,
  insertCSS: (css: string) => {
    const style = document.createElement("style");
    style.textContent = css;
    document.head.appendChild(style);
    return Promise.resolve("srelens-freelens-css-" + Math.random().toString(36).slice(2));
  },
  executeJavaScript: () => Promise.resolve(undefined),
};

export const shell = {
  async openExternal(url: string): Promise<void> {
    const opener = (globalThis as { __SRELENS_OPEN_EXTERNAL__?: (url: string) => unknown }).__SRELENS_OPEN_EXTERNAL__;
    if (opener) {
      await opener(url);
      return;
    }
    window.open(url, "_blank", "noopener,noreferrer");
  },
  showItemInFolder: (_path: string) => {},
  openPath: async (_path: string) => "",
  openFile: async (_path: string) => {},
  beep: () => {},
};

export const clipboard = {
  async writeText(text: string): Promise<void> {
    await navigator.clipboard?.writeText(text);
  },
  async readText(): Promise<string> {
    return (await navigator.clipboard?.readText()) ?? "";
  },
  write: (data: unknown) => {
    console.warn("[bridge] clipboard.write is not available in the browser shim", data);
  },
  read: () => ({}),
};

export const contextBridge = {
  exposeInMainWorld: (_key: string, _api: unknown) => {},
};

const emptyImage = {
  isEmpty: () => true,
  toDataURL: () => "",
  resize: () => emptyImage,
};

export const nativeImage = {
  createFromPath: (_path: string) => emptyImage,
  createFromDataURL: (_data: string) => emptyImage,
  createEmpty: () => emptyImage,
};

export const webUtils = {
  getPathForFile: (_file: File) => "",
};

export const crashReporter = {
  start: () => {},
  getLastCrashReport: () => null,
  getUploadedReports: () => [],
};

// Main-process APIs do not exist in a renderer. Shared Freelens modules import
// them and branch on their presence (for example: if (!webContents) return).
export const app = undefined;
export const autoUpdater = undefined;
export const BaseWindow = undefined;
export const BrowserView = undefined;
export const BrowserWindow = undefined;
export const contentTracing = undefined;
export const desktopCapturer = undefined;
export const dialog = undefined;
export const globalShortcut = undefined;
export const inAppPurchase = undefined;
export const ipcMain = undefined;
export const Menu = undefined;
export const MenuItem = undefined;
export const MessageChannelMain = undefined;
export const MessagePortMain = undefined;
export const nativeTheme = undefined;
export const net = undefined;
export const netLog = undefined;
export const Notification = undefined;
export const parentPort = undefined;
export const powerMonitor = undefined;
export const powerSaveBlocker = undefined;
export const protocol = undefined;
export const pushNotifications = undefined;
export const safeStorage = undefined;
export const screen = undefined;
export const session = undefined;
export const ShareMenu = undefined;
export const systemPreferences = undefined;
export const TouchBar = undefined;
export const Tray = undefined;
export const utilityProcess = undefined;
export const View = undefined;
export const webContents = undefined;
export const WebContentsView = undefined;
export const webFrameMain = undefined;
export const deprecate = undefined;

const electron = {
  ipcRenderer,
  webFrame,
  shell,
  clipboard,
  contextBridge,
  nativeImage,
  webUtils,
  crashReporter,
};

export default electron;
