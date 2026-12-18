import { beforeEach, describe, expect, it, vi } from "vitest";

type Call = { command: string; args?: Record<string, any> };

function installMock(handler?: (command: string, args?: Record<string, any>) => unknown): Call[] {
  const calls: Call[] = [];
  (globalThis as any).__SRELENS_BRIDGE_MOCK__ = {
    async invoke(command: string, args?: Record<string, any>) {
      calls.push({ command, args });
      if (handler) return handler(command, args);
      return null;
    },
    async listen() {
      return () => {};
    },
  };
  return calls;
}

describe("native save file bridge", () => {
  beforeEach(() => {
    vi.resetModules();
    document.body.innerHTML = "";
    installMock();
  });

  it("saves text through save_text_file", async () => {
    const calls = installMock((command) => (command === "save_text_file" ? "C:\\out\\app.log" : null));
    const { saveFileToDisk } = await import("./save-file");

    await expect(saveFileToDisk("app.log", "line 1\nline 2\n", "text/plain")).resolves.toBe(
      "C:\\out\\app.log",
    );
    expect(calls).toEqual([
      { command: "save_text_file", args: { filename: "app.log", content: "line 1\nline 2\n" } },
    ]);
  });

  it("returns null when the save dialog is cancelled", async () => {
    const calls = installMock(() => null);
    const { saveFileToDisk } = await import("./save-file");

    await expect(saveFileToDisk("app.log", ["a", "b"], "text/plain")).resolves.toBeNull();
    expect(calls).toEqual([
      { command: "save_text_file", args: { filename: "app.log", content: "ab" } },
    ]);
  });

  it("saves binary parts through save_bytes_file", async () => {
    const calls = installMock((command) => (command === "save_bytes_file" ? "C:\\out\\cert.der" : null));
    const { saveFileToDisk } = await import("./save-file");

    await expect(
      saveFileToDisk("cert.der", [new Uint8Array([1, 2, 3])], "application/octet-stream"),
    ).resolves.toBe("C:\\out\\cert.der");
    expect(calls).toEqual([
      { command: "save_bytes_file", args: { filename: "cert.der", content: [1, 2, 3] } },
    ]);
  });

  it("reports save failures in the bridge error banner", async () => {
    installMock((command) => {
      if (command === "save_text_file") throw new Error("Permission denied");
      return null;
    });
    const { saveFileWithNativeDialog } = await import("./save-file");

    saveFileWithNativeDialog("app.log", "logs", "text/plain");

    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="bridge-error-banner"]')?.textContent).toContain(
        "Could not save app.log",
      ),
    );
  });
});
