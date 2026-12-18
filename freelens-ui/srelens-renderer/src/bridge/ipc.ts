// The ipcRenderer replacement Freelens code talks to. It keeps Electron's
// surface (invoke/send/on/off) and routes requests and messages to the channel
// handlers registered by the bridge ("main-process shim" implemented in
// TypeScript on top of the srelens backend).

export interface IpcRendererEvent {
  senderId: number;
  ports: never[];
}

export type IpcListener = (event: IpcRendererEvent, ...args: any[]) => void;
export type RequestHandler = (...args: any[]) => unknown;
export type MessageHandler = (...args: any[]) => void;

const listeners = new Map<string, Set<IpcListener>>();
const requestHandlers = new Map<string, RequestHandler>();
const messageHandlers = new Map<string, MessageHandler>();
const messagePrefixHandlers: Array<[string, (channel: string, ...args: any[]) => void]> = [];
const unhandledRequests = new Set<string>();
const unhandledMessages = new Set<string>();

export function handleRequest(channel: string, handler: RequestHandler): void {
  requestHandlers.set(channel, handler);
}

export function handleMessage(channel: string, handler: MessageHandler): void {
  messageHandlers.set(channel, handler);
}

/** Handles every message channel whose id starts with prefix. */
export function handleMessagePrefix(prefix: string, handler: (channel: string, ...args: any[]) => void): void {
  messagePrefixHandlers.push([prefix, handler]);
}

export function hasRequestHandler(channel: string): boolean {
  return requestHandlers.has(channel);
}

/**
 * Delivers one host/main-process message to the listeners in this frame.
 * Exported so the cross-frame relay can feed cluster-frame iframes.
 */
export function dispatchHostMessage(channel: string, args: any[]): void {
  const set = listeners.get(channel);
  if (!set || set.size === 0) return;
  const event: IpcRendererEvent = { senderId: 0, ports: [] };
  for (const listener of [...set]) {
    try {
      listener(event, ...args);
    } catch (error) {
      console.error("[bridge] listener for " + channel + " threw", error);
    }
  }
}

const HOST_EVENT_KEY = "__srelensCanopyHostEvent";

/**
 * Delivers a message to every listener registered with ipcRenderer.on.
 *
 * In Freelens each cluster view is its own WebContents and the Electron main
 * process broadcasts host messages (cluster-state-sync, catalog:items, ...)
 * to all of them. A cluster view here is an iframe whose ipcRenderer shim is
 * local to that frame, so the root frame's host messages must also be posted
 * to child frames. Without this a cluster frame activated after its app
 * started never learns that the cluster became ready (cluster-state-sync),
 * so initClusterFrame waits forever and the frame stays empty.
 */
export function emitFromHost(channel: string, ...args: any[]): void {
  dispatchHostMessage(channel, args);

  if (typeof window === "undefined") return;
  try {
    if (window.parent !== window) return;
    const message = { [HOST_EVENT_KEY]: "host-event", channel, args };
    for (let index = 0; index < window.frames.length; index++) {
      try {
        window.frames[index]?.postMessage(message, "*");
      } catch {
        // A frame that went away cannot be posted to.
      }
    }
  } catch {
    // Cross-origin parent/frames: this frame has no host role.
  }
}

/**
 * Emits a host message from whichever frame handled an event. In the root
 * frame this is emitFromHost; in a cluster iframe the message is also relayed
 * to the root frame, which then broadcasts it to every frame.
 *
 * Needed for shared core stores: a change made inside a cluster frame (for
 * example "Add to Hotbar" in its sidebar) must reach the root frame's hotbar.
 */
export function emitFromAnyFrame(channel: string, ...args: any[]): void {
  if (typeof window === "undefined") {
    dispatchHostMessage(channel, args);
    return;
  }
  if (window.parent === window) {
    emitFromHost(channel, ...args);
    return;
  }
  dispatchHostMessage(channel, args);
  try {
    window.parent.postMessage({ [HOST_EVENT_KEY]: "host-relay", channel, args }, "*");
  } catch {
    // Parent frame unavailable; the local dispatch above still happened.
  }
}

/**
 * Broadcast a renderer message the way Electron main's broadcastMessage does:
 * every frame receives it once, including the frame that sent it. From the
 * root frame this is emitFromHost; from a cluster iframe it is relayed to the
 * root frame without a local echo so the returned host-event broadcast is the
 * single delivery.
 */
export function broadcastFromAnyFrame(channel: string, ...args: any[]): void {
  if (typeof window === "undefined") {
    dispatchHostMessage(channel, args);
    return;
  }
  if (window.parent === window) {
    emitFromHost(channel, ...args);
    return;
  }
  try {
    window.parent.postMessage({ [HOST_EVENT_KEY]: "host-relay", channel, args }, "*");
  } catch {
    dispatchHostMessage(channel, args);
  }
}

let hostEventBridgeInstalled = false;

/** Listens for host messages broadcast by the root frame (no-op in root). */
export function installHostEventBridge(): void {
  if (typeof window === "undefined" || hostEventBridgeInstalled) return;
  hostEventBridgeInstalled = true;
  window.addEventListener("message", (messageEvent: MessageEvent) => {
    const data = messageEvent.data;
    if (!data || typeof data.channel !== "string" || !Array.isArray(data.args)) return;

    if (data[HOST_EVENT_KEY] === "host-event") {
      dispatchHostMessage(data.channel, data.args);
    } else if (data[HOST_EVENT_KEY] === "host-relay" && window.parent === window) {
      emitFromHost(data.channel, ...data.args);
    }
  });
}

async function dispatchRequest(channel: string, args: any[]): Promise<unknown> {
  const handler = requestHandlers.get(channel);

  if (!handler) {
    if (!unhandledRequests.has(channel)) {
      unhandledRequests.add(channel);
      console.warn("[bridge] no handler for request channel " + channel);
    }
    throw new Error("[srelens-freelens] no bridge handler for request channel " + channel);
  }

  try {
    return await handler(...args);
  } catch (error) {
    if (error instanceof Error) throw error;
    throw new Error(typeof error === "string" ? error : JSON.stringify(error));
  }
}

function dispatchMessage(channel: string, args: any[]): void {
  const handler = messageHandlers.get(channel);

  if (handler) {
    try {
      handler(...args);
    } catch (error) {
      console.error("[bridge] handler for message channel " + channel + " threw", error);
    }
    return;
  }

  for (const [prefix, prefixHandler] of messagePrefixHandlers) {
    if (channel.startsWith(prefix)) {
      try {
        prefixHandler(channel, ...args);
      } catch (error) {
        console.error("[bridge] handler for message channel " + channel + " threw", error);
      }
      return;
    }
  }

  if (!unhandledMessages.has(channel)) {
    unhandledMessages.add(channel);
    console.info("[bridge] no handler for message channel " + channel);
  }
}

/** Lists channels the bridge did not handle, for diagnostics/tests. */
export function unhandledChannels(): { requests: string[]; messages: string[] } {
  return { requests: [...unhandledRequests].sort(), messages: [...unhandledMessages].sort() };
}

export interface BridgeIpcRenderer {
  invoke(channel: string, ...args: any[]): Promise<any>;
  send(channel: string, ...args: any[]): void;
  on(channel: string, listener: IpcListener): BridgeIpcRenderer;
  addListener(channel: string, listener: IpcListener): BridgeIpcRenderer;
  once(channel: string, listener: IpcListener): BridgeIpcRenderer;
  off(channel: string, listener: IpcListener): BridgeIpcRenderer;
  removeListener(channel: string, listener: IpcListener): BridgeIpcRenderer;
  removeAllListeners(channel?: string): BridgeIpcRenderer;
  listenerCount(channel: string): number;
}

export const ipcRenderer: BridgeIpcRenderer = {
  async invoke(channel: string, ...args: any[]): Promise<any> {
    return dispatchRequest(channel, args);
  },

  send(channel: string, ...args: any[]): void {
    dispatchMessage(channel, args);
  },

  on(channel: string, listener: IpcListener): BridgeIpcRenderer {
    let set = listeners.get(channel);
    if (!set) listeners.set(channel, (set = new Set()));
    set.add(listener);
    return ipcRenderer;
  },

  addListener(channel: string, listener: IpcListener): BridgeIpcRenderer {
    return ipcRenderer.on(channel, listener);
  },

  once(channel: string, listener: IpcListener): BridgeIpcRenderer {
    const wrapper: IpcListener = (event, ...args) => {
      ipcRenderer.off(channel, wrapper);
      listener(event, ...args);
    };
    (wrapper as { listener?: IpcListener }).listener = listener;
    return ipcRenderer.on(channel, wrapper);
  },

  off(channel: string, listener: IpcListener): BridgeIpcRenderer {
    const set = listeners.get(channel);
    if (!set) return ipcRenderer;
    for (const candidate of [...set]) {
      if (candidate === listener || (candidate as { listener?: IpcListener }).listener === listener) {
        set.delete(candidate);
      }
    }
    if (set.size === 0) listeners.delete(channel);
    return ipcRenderer;
  },

  removeListener(channel: string, listener: IpcListener): BridgeIpcRenderer {
    return ipcRenderer.off(channel, listener);
  },

  removeAllListeners(channel?: string): BridgeIpcRenderer {
    if (channel === undefined) listeners.clear();
    else listeners.delete(channel);
    return ipcRenderer;
  },

  listenerCount(channel: string): number {
    return listeners.get(channel)?.size ?? 0;
  },
};
