import { beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketApiState } from "@freelens-core/renderer/api/websocket-api";
import { BridgeTerminalApi } from "./terminal";

const contexts = [
  {
    name: "demo",
    stableId: "/home/user/.kube/config#demo",
    key: "/home/user/.kube/config#demo",
    pinnedId: "pinned-demo",
    cluster: "demo",
    server: "https://demo.example",
    namespace: "default",
    isCurrent: true,
    isLocal: false,
    sourceFile: "/home/user/.kube/config",
    authKind: "client certificate",
  },
];

type Call = { command: string; args?: Record<string, any> };
type Handler = (command: string, args?: Record<string, any>) => unknown;

let calls: Call[];
let handler: Handler;

const deps = {
  logger: { debug() {}, info() {}, warn() {}, error() {} } as any,
  defaultParams: { logging: false, reconnectDelay: 0, flushOnOpen: false, pingMessage: '{"type":"ping"}' },
  requestShellToken: async () => new Uint8Array(),
};

function makeApi(query: Record<string, any>, mode: "cluster" | "standalone" = "cluster") {
  return new BridgeTerminalApi(deps as any, { id: "tab-1", ...query }, mode);
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  calls = [];
  handler = (command, args) => {
    if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts };
    return null;
  };
  (globalThis as any).__SRELENS_BRIDGE_MOCK__ = {
    invoke: (command: string, args?: Record<string, any>) => {
      calls.push({ command, args });
      return Promise.resolve(handler(command, args));
    },
    listen: async () => () => {},
  };
});

describe("BridgeTerminalApi", () => {
  it("runs a pod shell through start_pod_exec and translates channel frames", async () => {
    let podChannel = "";
    let sendFrame: ((frame: unknown) => void) | undefined;
    handler = (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts };
      if (command === "start_pod_exec") {
        podChannel = args?.channel;
        sendFrame = args?.onFrame;
        return 42;
      }
      if (command === "exec_close") return null;
      return null;
    };

    const api = makeApi({ type: "pod-exec", namespace: "default", pod: "web-1", container: "app" });
    const output: string[] = [];
    const statuses: Array<{ data: string; level: string }> = [];
    const closed = vi.fn();
    api.on("data", (data) => output.push(data));
    api.on("status", (data, level) => statuses.push({ data, level }));
    api.on("close", closed);

    await api.connect();
    await flush();

    const start = calls.find((call) => call.command === "start_pod_exec");
    expect(start?.args).toMatchObject({
      context: "pinned-demo",
      namespace: "default",
      pod: "web-1",
      container: "app",
      shell: null,
      command: null,
    });
    expect(api.isConnected()).toBe(true);
    expect(api.readyState).toBe(WebSocketApiState.OPEN);
    // The initial resize is flushed after CONNECTED marks the terminal ready.
    await vi.waitFor(() => expect(calls.some((call) => call.command === "exec_resize")).toBe(true));
    const initialResize = calls.find((call) => call.command === "exec_resize");
    expect(initialResize?.args).toEqual({ session: 42, cols: 120, rows: 80 });

    sendFrame?.({ event: "exec:out:" + podChannel, payload: "$ " });
    expect(output).toEqual(["$ "]);

    api.send(JSON.stringify({ type: "stdin", data: "ls\n" }));
    await vi.waitFor(() => expect(calls.some((call) => call.command === "exec_input")).toBe(true));
    expect(calls.find((call) => call.command === "exec_input")?.args).toEqual({ session: 42, data: "ls\n" });
    // Pings are harmless no-ops.
    api.send(JSON.stringify({ type: "ping" }));

    api.send(JSON.stringify({ type: "resize", data: { width: 100, height: 30 } }));
    await vi.waitFor(() =>
      expect(
        calls.some((call) => call.command === "exec_resize" && call.args?.cols === 100 && call.args?.rows === 30),
      ).toBe(true),
    );

    sendFrame?.({ event: "exec:exit:" + podChannel, payload: null });
    expect(closed).toHaveBeenCalledTimes(1);
    expect(api.isConnected()).toBe(false);
    expect(api.readyState).toBe(WebSocketApiState.CLOSED);
    expect(statuses.filter((status) => status.level === "error")).toEqual([]);
    await vi.waitFor(() => expect(calls.some((call) => call.command === "exec_close")).toBe(true));
    api.destroy();
  });

  it("shows a failed exec exit as a sticky error status", async () => {
    let channel = "";
    let sendFrame: ((frame: unknown) => void) | undefined;
    handler = (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts };
      if (command === "start_pod_exec") {
        channel = args?.channel;
        sendFrame = args?.onFrame;
        return 5;
      }
      return null;
    };

    const api = makeApi({ type: "pod-exec", namespace: "default", pod: "web-1" });
    const statuses: Array<{ data: string; level: string }> = [];
    api.on("status", (data, level) => statuses.push({ data, level }));

    await api.connect();
    sendFrame?.({ event: "exec:exit:" + channel, payload: "container \"web-1\" not found" });

    expect(statuses.some((status) => status.level === "error" && status.data.includes("not found"))).toBe(true);
    expect(api.readyState).toBe(WebSocketApiState.CLOSED);
    api.destroy();
  });

  it("reports unsupported terminal kinds instead of opening a session", async () => {
    const api = makeApi({ type: "pod-attach", namespace: "default", pod: "web-1" });
    const statuses: Array<{ data: string; level: string }> = [];
    api.on("status", (data, level) => statuses.push({ data, level }));

    await api.connect();

    expect(calls.some((call) => call.command === "start_pod_exec")).toBe(false);
    expect(statuses.some((status) => status.level === "error" && status.data.includes("attach"))).toBe(true);
    expect(api.readyState).toBe(WebSocketApiState.CLOSED);
    api.destroy();

    const drain = makeApi({ type: "node-drain", drainNode: "node-1", requestedAt: "1" });
    const drainErrors: string[] = [];
    drain.on("status", (data, level) => level === "error" && drainErrors.push(data));
    await drain.connect();
    expect(drainErrors[0]).toContain("not bridged");
    drain.destroy();
  });

  it("runs local terminals through start_terminal with terminal_input/resize/close", async () => {
    let termChannel = "";
    let sendFrame: ((frame: unknown) => void) | undefined;
    handler = (command, args) => {
      if (command === "invoke_capability" && args?.id === "k8s.listContexts") return { contexts };
      if (command === "start_terminal") {
        termChannel = args?.channel;
        sendFrame = args?.onFrame;
        return 77;
      }
      return null;
    };

    const api = makeApi({ id: "tab-local", type: "standalone" }, "standalone");
    const output: string[] = [];
    api.on("data", (data) => output.push(data));

    await api.connect();
    expect(calls.find((call) => call.command === "start_terminal")?.args).toMatchObject({
      context: "pinned-demo",
      extraKubeconfigs: ["/home/user/.kube/config"],
      command: null,
      namespace: "default",
    });
    sendFrame?.({ event: "term:out:" + termChannel, payload: "PS> " });
    expect(output).toEqual(["PS> "]);

    api.send(JSON.stringify({ type: "stdin", data: "dir\r" }));
    await vi.waitFor(() => expect(calls.some((call) => call.command === "terminal_input")).toBe(true));
    expect(calls.find((call) => call.command === "terminal_input")?.args).toEqual({ session: 77, data: "dir\r" });

    api.send(JSON.stringify({ type: "resize", data: { width: 90, height: 20 } }));
    await vi.waitFor(() => expect(calls.some((call) => call.command === "terminal_resize")).toBe(true));

    api.destroy();
    await vi.waitFor(() => expect(calls.some((call) => call.command === "terminal_close")).toBe(true));
    expect(calls.find((call) => call.command === "terminal_close")?.args).toEqual({ session: 77 });
  });
});
