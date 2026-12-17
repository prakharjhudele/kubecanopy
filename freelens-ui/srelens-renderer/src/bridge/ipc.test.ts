import { beforeEach, describe, expect, it, vi } from "vitest";

async function loadIpc() {
  vi.resetModules();
  return import("./ipc");
}

describe("bridge ipc", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("routes invoke to request handlers and wraps failures", async () => {
    const { ipcRenderer, handleRequest } = await loadIpc();
    handleRequest("echo", (value) => value);

    await expect(ipcRenderer.invoke("echo", { a: 1 })).resolves.toEqual({ a: 1 });

    handleRequest("boom", () => {
      throw "plain string failure";
    });
    await expect(ipcRenderer.invoke("boom")).rejects.toThrow("plain string failure");
  });

  it("records unhandled channels once and rejects unknown requests", async () => {
    const { ipcRenderer, unhandledChannels } = await loadIpc();

    await expect(ipcRenderer.invoke("missing-request")).rejects.toThrow("missing-request");
    ipcRenderer.send("missing-message", 1);
    ipcRenderer.send("missing-message", 2);

    expect(unhandledChannels()).toEqual({ requests: ["missing-request"], messages: ["missing-message"] });
  });

  it("delivers host messages to on/once listeners and supports off", async () => {
    const { ipcRenderer, emitFromHost, handleMessage, handleMessagePrefix } = await loadIpc();
    const seen: unknown[][] = [];
    const listener = (_event: unknown, ...args: unknown[]) => seen.push(args);

    ipcRenderer.on("catalog:items", listener);
    ipcRenderer.once("catalog:items", () => seen.push(["once"]));
    emitFromHost("catalog:items", [1, 2]);
    emitFromHost("catalog:items", [3]);
    ipcRenderer.off("catalog:items", listener);
    emitFromHost("catalog:items", [4]);

    expect(seen).toEqual([[[1, 2]], ["once"], [[3]]]);

    const prefixes: string[] = [];
    handleMessagePrefix("store-sync-main:core:", (channel) => prefixes.push(channel));
    handleMessage("exact", () => prefixes.push("exact"));
    ipcRenderer.send("store-sync-main:core:lens-user-store", {});
    ipcRenderer.send("exact", {});

    expect(prefixes).toEqual(["store-sync-main:core:lens-user-store", "exact"]);
  });

  it("relays host messages sent from a child frame through the root frame", async () => {
    const { ipcRenderer, installHostEventBridge } = await loadIpc();
    installHostEventBridge();
    const seen: unknown[] = [];
    ipcRenderer.on("store-sync-renderer:core:lens-hotbar-store", (_event: unknown, value: unknown) => seen.push(value));

    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          __srelensCanopyHostEvent: "host-relay",
          channel: "store-sync-renderer:core:lens-hotbar-store",
          args: [{ hotbars: [] }],
        },
      }),
    );

    expect(seen).toEqual([{ hotbars: [] }]);
  });

  it("delivers host messages broadcast from the root frame into a cluster frame", async () => {
    const { ipcRenderer, installHostEventBridge } = await loadIpc();
    installHostEventBridge();
    const seen: unknown[] = [];
    ipcRenderer.on("cluster-state-sync", (_event: unknown, value: unknown) => seen.push(value));

    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          __srelensCanopyHostEvent: "host-event",
          channel: "cluster-state-sync",
          args: [{ clusterId: "ctx-demo", state: { ready: true, disconnected: false } }],
        },
      }),
    );

    expect(seen).toEqual([{ clusterId: "ctx-demo", state: { ready: true, disconnected: false } }]);
  });
});
