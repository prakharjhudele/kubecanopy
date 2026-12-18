import { beforeEach, describe, expect, it } from "vitest";
import { clearBridgeErrors, currentBridgeErrors } from "./error-banner";
import {
  applyClusterTlsOverrides,
  autoSkipTlsForCluster,
  isClusterTlsInsecure,
  isTlsCertificateError,
  resetTlsOverridesForTests,
  setClusterTlsInsecure,
  tlsErrorAction,
} from "./tls-override";

const context = {
  name: "prod",
  stableId: "/home/user/.kube/config#prod",
  key: "/home/user/.kube/config#prod",
  pinnedId: "srelens-context:/home/user/.kube/config#prod",
  cluster: "prod",
  server: "https://prod.example:6443",
  namespace: "default",
  isCurrent: true,
  isLocal: false,
  sourceFile: "/home/user/.kube/config",
  authKind: "client certificate",
};

function installMock() {
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  (globalThis as { __SRELENS_BRIDGE_MOCK__?: unknown }).__SRELENS_BRIDGE_MOCK__ = {
    async invoke(command: string, args?: Record<string, unknown>) {
      calls.push({ command, args });
      return null;
    },
    async listen() {
      return () => {};
    },
  };
  return calls;
}

describe("per-cluster TLS verification override", () => {
  let calls: Array<{ command: string; args?: Record<string, unknown> }>;

  beforeEach(() => {
    resetTlsOverridesForTests();
    clearBridgeErrors();
    calls = installMock();
  });

  it("persists the opt-out by context key and pushes the pinned id to Rust", async () => {
    await setClusterTlsInsecure(context, true);

    expect(isClusterTlsInsecure(context.key)).toBe(true);
    expect(JSON.parse(localStorage.getItem("srelens-freelens:tls-insecure") ?? "{}")).toEqual({
      [context.key]: true,
    });
    expect(calls).toContainEqual({
      command: "freelens_set_tls_insecure",
      args: { context: "srelens-context:/home/user/.kube/config#prod", insecure: true },
    });

    await setClusterTlsInsecure(context, false);
    expect(isClusterTlsInsecure(context.key)).toBe(false);
    expect(calls.at(-1)).toEqual({
      command: "freelens_set_tls_insecure",
      args: { context: "srelens-context:/home/user/.kube/config#prod", insecure: false },
    });
  });

  it("pushes saved overrides once per listing and clears stale flags", async () => {
    localStorage.setItem("srelens-freelens:tls-insecure", JSON.stringify({ [context.key]: true }));

    await applyClusterTlsOverrides([context]);
    await applyClusterTlsOverrides([context]);

    expect(calls.filter((call) => call.command === "freelens_set_tls_insecure")).toEqual([
      {
        command: "freelens_set_tls_insecure",
        args: { context: "srelens-context:/home/user/.kube/config#prod", insecure: true },
      },
    ]);

    localStorage.removeItem("srelens-freelens:tls-insecure");
    await applyClusterTlsOverrides([context]);
    expect(calls.at(-1)).toEqual({
      command: "freelens_set_tls_insecure",
      args: { context: "srelens-context:/home/user/.kube/config#prod", insecure: false },
    });
  });

  it("offers the insecure retry action only for certificate errors", () => {
    expect(isTlsCertificateError("ServiceError: invalid peer certificate: BadSignature")).toBe(true);
    expect(isTlsCertificateError("invalid peer certificate: UnknownIssuer")).toBe(true);
    expect(isTlsCertificateError("tcp connect error: Connection refused")).toBe(false);
    expect(isTlsCertificateError("pods is forbidden")).toBe(false);

    const action = tlsErrorAction(context, "invalid peer certificate: BadSignature");
    expect(action?.label).toContain("Skip TLS verification");
    expect(tlsErrorAction(context, "pods is forbidden")).toBeUndefined();
  });

  it("automatically enables the per-cluster override once on certificate errors", async () => {
    const results = await Promise.all([
      autoSkipTlsForCluster(context, "ServiceError: invalid peer certificate: BadSignature"),
      autoSkipTlsForCluster(context, "invalid peer certificate: UnknownIssuer"),
    ]);

    expect(results).toEqual([true, true]);
    expect(isClusterTlsInsecure(context.key)).toBe(true);
    expect(calls.filter((call) => call.command === "freelens_set_tls_insecure")).toEqual([
      {
        command: "freelens_set_tls_insecure",
        args: { context: "srelens-context:/home/user/.kube/config#prod", insecure: true },
      },
    ]);
    expect(currentBridgeErrors()).toEqual([
      expect.objectContaining({
        title: expect.stringContaining("TLS verification skipped"),
        action: expect.objectContaining({ label: "Verify TLS again" }),
      }),
    ]);
    // Once insecure, the old banner action is no longer offered.
    expect(tlsErrorAction(context, "invalid peer certificate: BadSignature")).toBeUndefined();
  });

  it("leaves non-certificate errors alone", async () => {
    await expect(autoSkipTlsForCluster(context, "connect error: Connection refused")).resolves.toBe(false);

    expect(isClusterTlsInsecure(context.key)).toBe(false);
    expect(calls.some((call) => call.command === "freelens_set_tls_insecure")).toBe(false);
    expect(currentBridgeErrors()).toEqual([]);
  });
});
