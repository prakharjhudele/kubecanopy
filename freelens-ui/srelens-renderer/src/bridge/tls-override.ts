// Per-cluster opt-in TLS verification bypass. When the bridge hits a
// certificate verification error (for example a kubeconfig whose CA does not
// match the API server, or a signature rustls cannot verify), the error
// banner offers to skip verification for that cluster. The choice is stored
// in localStorage keyed by the srelens context key and pushed to the Rust
// side, where connect::config_for_context applies it to every client.

import { reportBridgeError, type BridgeErrorAction } from "./error-banner";
import type { ContextDto } from "./contexts";
import { invokeCommand } from "./transport";

const STORAGE_KEY = "srelens-freelens:tls-insecure";
const synced = new Map<string, boolean>();
const pendingAuto = new Map<string, Promise<void>>();
const autoNotified = new Set<string>();

function contextId(ctx: ContextDto): string {
  return ctx.pinnedId ?? ctx.name;
}

function readOverrides(): Record<string, true> {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, true> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (value === true) result[key] = true;
    }
    return result;
  } catch {
    return {};
  }
}

function writeOverrides(overrides: Record<string, true>): void {
  try {
    if (Object.keys(overrides).length === 0) globalThis.localStorage?.removeItem(STORAGE_KEY);
    else globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(overrides));
  } catch {
    // Storage can be unavailable; the in-memory sync still applies this run.
  }
}

export function isClusterTlsInsecure(key: string): boolean {
  return readOverrides()[key] === true;
}

export function resetTlsOverridesForTests(): void {
  synced.clear();
  pendingAuto.clear();
  autoNotified.clear();
  try {
    globalThis.localStorage?.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}

export function isTlsCertificateError(text: string): boolean {
  return /invalid peer certificate|BadSignature|UnknownIssuer|NotValidForName|UnsupportedSignatureAlgorithm|BadEncoding|CertExpired|NotValidYet|certificate verify|self[- ]signed certificate/i.test(
    text,
  );
}

export async function pushTlsOverride(ctx: ContextDto, insecure: boolean): Promise<void> {
  const id = contextId(ctx);
  if (synced.get(id) === insecure) return;
  try {
    await invokeCommand("freelens_set_tls_insecure", { context: id, insecure });
    synced.set(id, insecure);
  } catch (error) {
    console.warn("[bridge] could not apply the TLS verification override", error);
  }
}

/** Push every listed context's saved override to the Rust backend. */
export async function applyClusterTlsOverrides(contexts: ContextDto[]): Promise<void> {
  const overrides = readOverrides();
  for (const ctx of contexts) {
    await pushTlsOverride(ctx, overrides[ctx.key] === true);
  }
}

export async function setClusterTlsInsecure(ctx: ContextDto, insecure: boolean): Promise<void> {
  const overrides = readOverrides();
  if (insecure) overrides[ctx.key] = true;
  else delete overrides[ctx.key];
  writeOverrides(overrides);
  synced.delete(contextId(ctx));
  await pushTlsOverride(ctx, insecure);
}

export async function skipTlsForClusterAndReload(ctx: ContextDto): Promise<void> {
  await setClusterTlsInsecure(ctx, true);
  // Reload the whole app (not just this cluster iframe) so the bridge boots
  // with the override applied before any request goes out.
  try {
    (window.top ?? window).location.reload();
  } catch {
    window.location.reload();
  }
}

async function reenableTlsForClusterAndReload(ctx: ContextDto): Promise<void> {
  await setClusterTlsInsecure(ctx, false);
  try {
    (window.top ?? window).location.reload();
  } catch {
    window.location.reload();
  }
}

/**
 * Automatic per-cluster TLS fallback. When a request fails because the API
 * server's certificate cannot be verified (self-signed, missing CA, etc.),
 * persist the insecure opt-out for that context, invalidate the cached client
 * (the Rust command does this) and tell the caller to retry once. No banner
 * action is required; the user only sees a dismissible notice with an option
 * to verify TLS again later.
 */
export async function autoSkipTlsForCluster(ctx: ContextDto, detail: string): Promise<boolean> {
  if (!isTlsCertificateError(detail)) return false;

  let pending = pendingAuto.get(ctx.key);
  if (!pending) {
    pending = (async () => {
      const alreadyInsecure = isClusterTlsInsecure(ctx.key);
      await setClusterTlsInsecure(ctx, true);

      if (!alreadyInsecure && !autoNotified.has(ctx.key)) {
        autoNotified.add(ctx.key);
        const detailPrefix = ctx.server ? "Server " + ctx.server + " — " : "";
        reportBridgeError(
          "TLS verification skipped for this cluster (insecure)",
          detailPrefix +
            "The API server certificate could not be verified. KubeCanopy connected automatically " +
            "with TLS verification disabled for this context and will remember that choice.",
          {
            label: "Verify TLS again",
            run: () => reenableTlsForClusterAndReload(ctx),
          },
        );
      }
    })().finally(() => {
      pendingAuto.delete(ctx.key);
    });
    pendingAuto.set(ctx.key, pending);
  }

  await pending;
  return true;
}

export function tlsErrorAction(ctx: ContextDto, detail: string): BridgeErrorAction | undefined {
  if (!isTlsCertificateError(detail) || isClusterTlsInsecure(ctx.key)) return undefined;
  return {
    label: "Skip TLS verification & retry (insecure)",
    run: () => skipTlsForClusterAndReload(ctx),
  };
}
