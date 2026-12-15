// Bridge-backed Freelens TerminalApi. Freelens' own TerminalApi opens a
// WebSocket to the freelens-proxy shell route; here the terminal session is a
// srelens backend process instead:
//
//   pod-exec tab   -> Tauri start_pod_exec / exec_input / exec_resize / exec_close
//   local terminal -> Tauri start_terminal / terminal_input / terminal_resize / terminal_close
//
// Both commands push frames through a Tauri Channel (relayed from cluster
// iframes by transport.ts). This class translates those frames into the
// TerminalApi's existing event protocol, so xterm and the dock UI stay
// unchanged.

import { loggerInjectionToken } from "@freelensapp/logger";
import { TerminalChannels, type TerminalMessage } from "@freelens-core/common/terminal/channels";
import type { CreateStandaloneTerminalApi } from "@freelens-core/renderer/api/create-standalone-terminal-api.injectable";
import type { CreateTerminalApi } from "@freelens-core/renderer/api/create-terminal-api.injectable";
import defaultWebsocketApiParamsInjectable from "@freelens-core/renderer/api/default-websocket-api-params.injectable";
import { TerminalApi, type TerminalApiDependencies, type TerminalApiQuery } from "@freelens-core/renderer/api/terminal-api";
import { WebSocketApiState } from "@freelens-core/renderer/api/websocket-api";
import type { DiContainerForInjection } from "@ogre-tools/injectable";
import { currentFrameClusterId } from "./cluster-id";
import { backendContext, contextForClusterId, listContexts, type ContextDto } from "./contexts";
import { getSyncedKubeconfigFiles } from "./kubeconfig-sync";
import { errorText } from "./responses";
import { invokeCommand, openStream } from "./transport";

export type TerminalTransportMode = "cluster" | "standalone";

type SessionKind = "exec" | "terminal";

interface TerminalTarget {
  kind: SessionKind;
  ctx: ContextDto;
  args: Record<string, unknown>;
}

async function extraKubeconfigsFor(ctx: ContextDto): Promise<string[]> {
  const files = new Set<string>();

  if (ctx.sourceFile) files.add(ctx.sourceFile);
  for (const file of await getSyncedKubeconfigFiles()) files.add(file);

  return [...files];
}

function initialCols(query: TerminalApiQuery): number {
  void query;
  return 120;
}

function initialRows(query: TerminalApiQuery): number {
  void query;
  return 80;
}

function fakeSocket(api: BridgeTerminalApi): WebSocket {
  return {
    readyState: WebSocket.OPEN,
    url: "srelens-bridge://terminal",
    close: () => api.closeBridgeSession(),
    send: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as WebSocket;
}

export class BridgeTerminalApi extends TerminalApi {
  private readonly transportMode: TerminalTransportMode;
  private generation = 0;
  private session: number | undefined;
  private sessionKind: SessionKind | undefined;
  private eventChannel = "";

  constructor(dependencies: TerminalApiDependencies, query: TerminalApiQuery, transportMode: TerminalTransportMode) {
    super(dependencies, query);
    this.transportMode = transportMode;
  }

  override async connect(_url?: string): Promise<void> {
    this.closeBridgeSession();
    const generation = ++this.generation;

    this.emitTerminalStatus("Connecting ...", "info");
    this.readyState = WebSocketApiState.CONNECTING;

    let target: TerminalTarget;
    try {
      target = await this.buildTarget();
    } catch (error) {
      if (generation === this.generation) this.failConnection(errorText(error));
      return;
    }
    if (generation !== this.generation) return;

    const channel = "fterm-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
    this.eventChannel = channel;

    const outEvent = (target.kind === "exec" ? "exec:out:" : "term:out:") + channel;
    const exitEvent = (target.kind === "exec" ? "exec:exit:" : "term:exit:") + channel;

    let completed = false;
    let exitMessage: string | undefined;
    const onExit = (payload: unknown) => {
      if (completed || generation !== this.generation) return;
      completed = true;
      exitMessage = typeof payload === "string" && payload.length > 0 ? payload : undefined;
      if (this.session === undefined) return; // handled once opened resolves
      this.completeSession(exitMessage);
    };

    const stream = openStream(
      target.kind === "exec" ? "start_pod_exec" : "start_terminal",
      { ...target.args, cols: initialCols(this.query), rows: initialRows(this.query), channel },
      (frame) => {
        if (generation !== this.generation) return;
        const record = frame as { event?: unknown; payload?: unknown } | null;
        const event = typeof record?.event === "string" ? record.event : "";
        if (event === outEvent) {
          const text = typeof record?.payload === "string" ? record.payload : "";
          if (text) this.emitOutput(text);
        } else if (event === exitEvent) {
          onExit(record?.payload);
        }
      },
    );

    let opened: unknown;
    try {
      opened = await stream.opened;
    } catch (error) {
      if (generation === this.generation) this.failConnection(errorText(error));
      return;
    }

    if (typeof opened !== "number") {
      if (generation === this.generation) this.failConnection("terminal backend returned no session id");
      return;
    }
    if (generation !== this.generation) {
      void this.closeBackendSession(target.kind, opened);
      return;
    }

    this.session = opened;
    this.sessionKind = target.kind;

    if (completed) {
      // The session exited while start_pod_exec/start_terminal was still resolving.
      this.completeSession(exitMessage);
      return;
    }

    // Fake an open WebSocket so TerminalApi's own open bookkeeping runs:
    // _onOpen queues the initial resize, then becoming ready emits "ready"
    // (xterm clears its connecting line) and flushes the queued resize.
    this.socket = fakeSocket(this);
    this._onOpen(new Event("open"));
    this.isReady = true;
    this.emit("ready");
    this.flush();
    this.deliver({ type: TerminalChannels.CONNECTED });
  }

  /** Writes a JSON frame into TerminalApi's own message handler. */
  private deliver(message: TerminalMessage): void {
    this._onMessage({ data: JSON.stringify(message) } as MessageEvent<string>);
  }

  private emitOutput(text: string): void {
    this.deliver({ type: TerminalChannels.STDOUT, data: text });
  }

  private failConnection(message: string): void {
    this.generation++;
    this.readyState = WebSocketApiState.CLOSED;
    this.socket = null;
    this.isReady = false;
    this.emitTerminalStatus(message || "Failed to open the terminal session", "error");
    this.emit("close");
  }

  private completeSession(error?: string): void {
    this.generation++;
    const kind = this.sessionKind;
    const session = this.session;
    this.session = undefined;
    this.sessionKind = undefined;

    if (session !== undefined && kind) {
      // The remote side already ended; closing is a idempotent cleanup on the backend.
      void this.closeBackendSession(kind, session);
    }

    this.socket = null;
    this.isReady = false;
    this.readyState = WebSocketApiState.CLOSED;

    if (error) {
      this.emitTerminalStatus(error, "error");
    }
    this.emit("close");
  }

  private async closeBackendSession(kind: SessionKind, session: number): Promise<void> {
    const command = kind === "exec" ? "exec_close" : "terminal_close";
    try {
      await invokeCommand(command, { session });
    } catch (error) {
      console.warn("[bridge] failed to close terminal session", error);
    }
  }

  /** Called by the fake socket's close() (TerminalApi.destroy/reconnect paths). */
  closeBridgeSession(): void {
    this.generation++;
    const session = this.session;
    const kind = this.sessionKind;
    this.session = undefined;
    this.sessionKind = undefined;
    this.socket = null;
    if (session !== undefined && kind) {
      void this.closeBackendSession(kind, session);
    }
  }

  override destroy(): void {
    this.closeBridgeSession();
    clearInterval(this.pingTimer);
    clearTimeout(this.reconnectTimer);
    this.pendingCommands = [];
    this.clearAllListeners();
    this.socket = null;
    this.readyState = WebSocketApiState.PENDING;
    this.isReady = false;
  }

  override reconnect(): void {
    void this.connect();
  }

  override send(command: string): void {
    let message: TerminalMessage;
    try {
      message = JSON.parse(command) as TerminalMessage;
    } catch {
      return;
    }
    if (!message || message.type === TerminalChannels.PING) return;
    const session = this.session;
    if (session === undefined) return;
    const kind = this.sessionKind ?? "terminal";

    if (message.type === TerminalChannels.STDIN) {
      const data = String(message.data ?? "");
      if (!data) return;
      void invokeCommand(kind === "exec" ? "exec_input" : "terminal_input", { session, data }).catch((error) => {
        console.warn("[bridge] terminal input failed", error);
      });
      return;
    }

    if (message.type === TerminalChannels.RESIZE) {
      const size = message.data as { width?: unknown; height?: unknown } | undefined;
      const width = Number(size?.width);
      const height = Number(size?.height);
      const cols = Number.isFinite(width) && width > 0 ? Math.floor(width) : 80;
      const rows = Number.isFinite(height) && height > 0 ? Math.floor(height) : 24;
      void invokeCommand(kind === "exec" ? "exec_resize" : "terminal_resize", { session, cols, rows }).catch(
        (error) => {
          console.warn("[bridge] terminal resize failed", error);
        },
      );
    }
  }

  private async resolveContext(): Promise<ContextDto> {
    if (this.transportMode === "cluster") {
      const clusterId = currentFrameClusterId();
      if (clusterId) {
        const ctx = await contextForClusterId(clusterId);
        if (!ctx) throw new Error("Unknown cluster: " + clusterId);
        return ctx;
      }
    }
    const contexts = await listContexts();
    const ctx = contexts.find((item) => item.isCurrent) ?? contexts[0];
    if (!ctx) throw new Error("No kubeconfig context is available for a terminal");
    return ctx;
  }

  private async buildTarget(): Promise<TerminalTarget> {
    const query = this.query;
    const type = typeof query.type === "string" ? query.type : undefined;
    const param = (key: string): string | undefined => {
      const value = query[key];
      if (typeof value === "string" && value.length > 0) return value;
      if (Array.isArray(value) && typeof value[0] === "string" && value[0].length > 0) return value[0];
      return undefined;
    };

    const ctx = await this.resolveContext();
    const extraKubeconfigs = await extraKubeconfigsFor(ctx);

    if (this.transportMode === "standalone" || type === "standalone") {
      return {
        kind: "terminal",
        ctx,
        args: {
          context: backendContext(ctx),
          extraKubeconfigs,
          command: null,
          namespace: ctx.namespace || null,
          readOnly: null,
        },
      };
    }

    // Cluster frame terminals.
    if (type === "pod-exec" || (!type && param("pod") && param("namespace"))) {
      const namespace = param("namespace");
      const pod = param("pod");
      if (!namespace || !pod) throw new Error("Pod shell request is missing namespace or pod");
      return {
        kind: "exec",
        ctx,
        args: {
          context: backendContext(ctx),
          namespace,
          pod,
          container: param("container") ?? null,
          shell: param("os") === "windows" ? "powershell" : null,
          command: null,
        },
      };
    }

    if (type === "pod-attach") {
      throw new Error("Pod attach is not available through the srelens backend; use Shell (exec) instead.");
    }
    if (type === "debug-container") {
      throw new Error("Debug container terminals are not bridged yet.");
    }
    if (type === "node-drain") {
      throw new Error("Node drain terminals are not bridged yet; use the srelens Node actions or kubectl drain.");
    }
    if (type === "node" || param("node")) {
      throw new Error("Node shell terminals are not bridged yet; use a pod Shell instead.");
    }
    if (type && type !== "local") {
      throw new Error("Terminal type '" + type + "' is not bridged yet.");
    }

    // A plain terminal tab inside a cluster frame is a local shell scoped to the cluster.
    return {
      kind: "terminal",
      ctx,
      args: {
        context: backendContext(ctx),
        extraKubeconfigs,
        command: null,
        namespace: ctx.namespace || null,
        readOnly: null,
      },
    };
  }
}

function dependenciesFor(di: DiContainerForInjection): TerminalApiDependencies {
  return {
    logger: di.inject(loggerInjectionToken),
    defaultParams: di.inject(defaultWebsocketApiParamsInjectable),
    requestShellToken: async () => new Uint8Array(),
  };
}

export function createClusterTerminalApiFactory(di: DiContainerForInjection): CreateTerminalApi {
  const dependencies = dependenciesFor(di);
  return (query) => new BridgeTerminalApi(dependencies, query, "cluster");
}

export function createStandaloneTerminalApiFactory(di: DiContainerForInjection): CreateStandaloneTerminalApi {
  const dependencies = dependenciesFor(di);
  return (tabId) => new BridgeTerminalApi(dependencies, { id: tabId, type: "standalone" }, "standalone");
}
