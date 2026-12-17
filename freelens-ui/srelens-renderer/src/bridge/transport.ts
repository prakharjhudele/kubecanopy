// Transport between the Freelens renderer and the srelens Rust backend.
//
// The Freelens UI runs in a Tauri WebView. Each cluster view is a same-origin
// <iframe> (cluster-frame.html?clusterId=...). Tauri may inject
// __TAURI_INTERNALS__ into that iframe too, but its channel callbacks only
// reach the webview's main frame (Rust delivers Channel frames with
// webview.eval, so callbacks registered in an iframe are missing). Therefore
// the root frame is the only peer that talks to Tauri, and every iframe
// request/listener/stream is relayed through window.postMessage to the root
// frame, which executes it with Tauri and posts answers and frames back.
//
// In a plain browser (vite dev without Tauri, unit tests) a test harness can
// install globalThis.__SRELENS_BRIDGE_MOCK__ to answer commands.

import { Channel, invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen, type UnlistenFn } from "@tauri-apps/api/event";

const RELAY = "__srelensForkBridge";

export interface StreamOptions {
  /** Tauri command that cancels the stream once started, e.g. "stop_watch". */
  stopCommand?: string;
  /** Name of the argument the stop command takes (default "channel"). */
  stopArg?: string;
}

interface MockBackend {
  invoke(command: string, args?: Record<string, unknown>): Promise<unknown>;
  listen?(event: string, handler: (payload: unknown) => void): Promise<UnlistenFn>;
}

function mockBackend(): MockBackend | undefined {
  return (globalThis as { __SRELENS_BRIDGE_MOCK__?: MockBackend }).__SRELENS_BRIDGE_MOCK__;
}

export function isInIframe(): boolean {
  try {
    return window.parent !== window;
  } catch {
    return true;
  }
}

/**
 * True only in the root frame. Tauri may inject `__TAURI_INTERNALS__` into
 * same-origin cluster iframes too, but a `Channel` created there registers its
 * callback in the iframe while Rust delivers channel messages through the
 * webview's main frame: every stream frame then lands on a missing callback
 * id. Cluster iframes therefore always relay to the root frame, which owns
 * the only direct Tauri transport.
 */
export function hasTauri(): boolean {
  return (
    typeof window !== "undefined" &&
    "__TAURI_INTERNALS__" in window &&
    !isInIframe()
  );
}

/* ------------------------------------------------------------------ */
/* Root frame: relay requests from child iframes to Tauri              */
/* ------------------------------------------------------------------ */

let parentRelayInstalled = false;
const forwardedEvents = new Map<string, Promise<UnlistenFn>>();

function broadcastToFrames(message: unknown): void {
  for (let i = 0; i < window.frames.length; i++) {
    try {
      window.frames[i]?.postMessage(message, "*");
    } catch {
      // A frame that went away cannot be posted to.
    }
  }
}

function forwardEventToFrames(event: string): void {
  if (!hasTauri() || forwardedEvents.has(event)) return;
  forwardedEvents.set(
    event,
    tauriListen(event, (payload) => {
      broadcastToFrames({ [RELAY]: "from-parent", kind: "event", event, payload: payload.payload });
    }).catch((error) => {
      forwardedEvents.delete(event);
      console.warn("[bridge] could not subscribe to " + event, error);
      throw error;
    }),
  );
}

/** Installs the root-frame side of the iframe relay. No-op outside Tauri or inside an iframe. */
export function installParentRelay(): void {
  if (parentRelayInstalled || !hasTauri() || isInIframe()) return;
  parentRelayInstalled = true;

  window.addEventListener("message", (messageEvent: MessageEvent) => {
    const data = messageEvent.data;
    if (!data || data[RELAY] !== "to-parent") return;
    const source = messageEvent.source as Window | null;
    if (!source) return;

    const reply = (payload: Record<string, unknown>) => {
      try {
        source.postMessage({ [RELAY]: "from-parent", ...payload }, "*");
      } catch {
        // frame closed while its request was in flight
      }
    };

    switch (data.kind) {
      case "invoke": {
        Promise.resolve()
          .then(() => tauriInvoke(data.command, data.args))
          .then(
            (result) => reply({ kind: "response", id: data.id, ok: true, result }),
            (error) => reply({ kind: "response", id: data.id, ok: false, error: errorMessage(error) }),
          );
        break;
      }
      case "stream-open": {
        const streamId = data.id as number;
        const channel = new Channel<unknown>();
        channel.onmessage = (frame) => reply({ kind: "stream-frame", streamId, frame });
        Promise.resolve()
          .then(() => tauriInvoke(data.command, { ...(data.args ?? {}), onEvent: channel }))
          .then(
            (result) => reply({ kind: "response", id: data.id, ok: true, result }),
            (error) => reply({ kind: "response", id: data.id, ok: false, error: errorMessage(error) }),
          );
        break;
      }
      case "stream-close": {
        if (data.stopCommand) {
          const stopArgs = { [data.stopArg ?? "channel"]: data.handle };
          tauriInvoke(data.stopCommand, stopArgs).catch((error) => {
            console.warn("[bridge] stop command failed", data.stopCommand, error);
          });
        }
        break;
      }
      case "event-subscribe": {
        forwardEventToFrames(data.event);
        break;
      }
    }
  });
}

/* ------------------------------------------------------------------ */
/* Child iframe: relay requests to the parent root frame               */
/* ------------------------------------------------------------------ */

let childRelayInstalled = false;
let nextRelayId = 1;
const pendingRequests = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
const streamFrameHandlers = new Map<number, (frame: unknown) => void>();
const relayedEventHandlers = new Map<string, Set<(payload: unknown) => void>>();

function ensureChildRelay(): void {
  if (childRelayInstalled) return;
  childRelayInstalled = true;

  window.addEventListener("message", (messageEvent: MessageEvent) => {
    const data = messageEvent.data;
    if (!data || data[RELAY] !== "from-parent") return;
    if (data.kind === "response") {
      const pending = pendingRequests.get(data.id);
      if (!pending) return;
      pendingRequests.delete(data.id);
      if (data.ok) pending.resolve(data.result);
      else pending.reject(new Error(data.error || "bridge request failed"));
    } else if (data.kind === "stream-frame") {
      streamFrameHandlers.get(data.streamId)?.(data.frame);
    } else if (data.kind === "event") {
      for (const handler of relayedEventHandlers.get(data.event) ?? []) handler(data.payload);
    }
  });
}

function relayRequest(message: Record<string, unknown>): Promise<unknown> {
  ensureChildRelay();
  const id = nextRelayId++;
  return new Promise((resolve, reject) => {
    pendingRequests.set(id, { resolve, reject });
    try {
      window.parent.postMessage({ [RELAY]: "to-parent", id, ...message }, "*");
    } catch (error) {
      pendingRequests.delete(id);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

function errorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return String(error);
}

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

export async function invokeCommand<T = unknown>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (hasTauri()) return tauriInvoke<T>(command, args);
  const mock = mockBackend();
  if (mock) return mock.invoke(command, args) as Promise<T>;
  if (isInIframe()) return relayRequest({ kind: "invoke", command, args }) as Promise<T>;
  throw new Error("[bridge] no backend available for " + command + " (not running under Tauri)");
}

export interface OpenStream {
  /** Resolves with the handle the command returned once the stream is open. */
  opened: Promise<unknown>;
  close(): void;
}

/**
 * Starts a Rust command that pushes frames through a Tauri Channel. Resolves
 * the handle the command returns; frames go to onFrame.
 */
export function openStream(
  command: string,
  args: Record<string, unknown>,
  onFrame: (frame: unknown) => void,
  options: StreamOptions = {},
): OpenStream {
  let closeStream: () => void = () => {};
  // The Rust side keys a stream by the channel id it is given and returns it
  // as the handle, so a cancelled reader can stop exactly what it started.
  const channelId =
    typeof args.channel === "string"
      ? args.channel
      : "fstream-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
  const streamArgs = { ...args, channel: channelId };
  const opened = (async () => {
    if (hasTauri()) {
      const channel = new Channel<unknown>();
      channel.onmessage = onFrame;
      const handle = await tauriInvoke(command, { ...streamArgs, onEvent: channel });
      closeStream = () => {
        if (!options.stopCommand) return;
        tauriInvoke(options.stopCommand, { [options.stopArg ?? "channel"]: handle ?? channelId }).catch((error) => {
          console.warn("[bridge] stop command failed", options.stopCommand, error);
        });
      };
      return handle;
    }

    const mock = mockBackend();
    if (mock) return mock.invoke(command, { ...streamArgs, onFrame });

    if (isInIframe()) {
      ensureChildRelay();
      const id = nextRelayId++;
      streamFrameHandlers.set(id, onFrame);
      const handle = await new Promise((resolve, reject) => {
        pendingRequests.set(id, { resolve, reject });
        window.parent.postMessage(
          {
            [RELAY]: "to-parent",
            id,
            kind: "stream-open",
            command,
            args: streamArgs,
            stopCommand: options.stopCommand,
            stopArg: options.stopArg,
          },
          "*",
        );
      });
      closeStream = () => {
        streamFrameHandlers.delete(id);
        if (!options.stopCommand) return;
        window.parent.postMessage(
          {
            [RELAY]: "to-parent",
            kind: "stream-close",
            stopCommand: options.stopCommand,
            stopArg: options.stopArg,
            handle,
          },
          "*",
        );
      };
      return handle;
    }

    throw new Error("[bridge] no backend available for stream " + command + " (not running under Tauri)");
  })();

  return { opened, close: () => closeStream() };
}

export async function listenEvent<T = unknown>(event: string, handler: (payload: T) => void): Promise<UnlistenFn> {
  if (hasTauri()) {
    return tauriListen<T>(event, (payload) => handler(payload.payload));
  }

  const mock = mockBackend();
  if (mock?.listen) return mock.listen(event, handler as (payload: unknown) => void);

  if (isInIframe()) {
    ensureChildRelay();
    let handlers = relayedEventHandlers.get(event);
    if (!handlers) {
      handlers = new Set();
      relayedEventHandlers.set(event, handlers);
      window.parent.postMessage({ [RELAY]: "to-parent", kind: "event-subscribe", event }, "*");
    }
    const wrapped = handler as (payload: unknown) => void;
    handlers.add(wrapped);
    return () => {
      handlers?.delete(wrapped);
    };
  }

  return () => {};
}
