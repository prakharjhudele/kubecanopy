import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearBridgeErrors, currentBridgeErrors, reportBridgeError } from "./error-banner";

describe("bridge error banner", () => {
  beforeEach(() => {
    clearBridgeErrors();
    document.body.innerHTML = "";
  });

  it("renders an alert with the error title and detail", () => {
    reportBridgeError("GET /api/v1/nodes failed (HTTP 403)", "Forbidden: nodes is forbidden");

    const banner = document.querySelector('[data-testid="bridge-error-banner"]');
    expect(banner?.getAttribute("role")).toBe("alert");
    expect(banner?.textContent).toContain("GET /api/v1/nodes failed (HTTP 403)");
    expect(banner?.textContent).toContain("Forbidden: nodes is forbidden");
  });

  it("deduplicates identical errors and counts repeats", () => {
    reportBridgeError("WATCH /api/v1/pods failed", "unauthorized");
    reportBridgeError("WATCH /api/v1/pods failed", "unauthorized");

    expect(currentBridgeErrors()).toHaveLength(1);
    expect(currentBridgeErrors()[0].count).toBe(2);
    expect(document.querySelector('[data-testid="bridge-error-banner"]')?.textContent).toContain("(x2)");
  });

  it("keeps at most three recent distinct errors and dismisses them", () => {
    reportBridgeError("one", "detail one");
    reportBridgeError("two", "detail two");
    reportBridgeError("three", "detail three");
    reportBridgeError("four", "detail four");

    expect(currentBridgeErrors().map((entry) => entry.title)).toEqual(["two", "three", "four"]);
    expect(document.querySelector('[data-testid="bridge-error-banner"]')).not.toBeNull();

    (document.querySelector('[data-testid="bridge-error-dismiss"]') as HTMLButtonElement).click();
    expect(currentBridgeErrors()).toHaveLength(0);
    expect(document.querySelector('[data-testid="bridge-error-banner"]')).toBeNull();
  });

  it("renders and runs an action such as the TLS opt-out retry", async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    reportBridgeError("GET /api/v1/nodes failed", "invalid peer certificate: BadSignature", {
      label: "Skip TLS verification & retry (insecure)",
      run,
    });

    const actionButton = document.querySelector('[data-testid="bridge-error-action"]') as HTMLButtonElement;
    expect(actionButton.textContent).toBe("Skip TLS verification & retry (insecure)");
    actionButton.click();
    await Promise.resolve();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("copies all error details to the clipboard", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis.navigator, "clipboard", { value: { writeText }, configurable: true });

    reportBridgeError("GET /api/v1/pods failed (HTTP 500)", "boom");
    (document.querySelector('[data-testid="bridge-error-copy"]') as HTMLButtonElement).click();

    expect(writeText).toHaveBeenCalledWith("GET /api/v1/pods failed (HTTP 500)\nboom");
  });
});
