// Per-cluster opt-in TLS verification bypass. When the bridge hits a
// certificate verification error (for example a kubeconfig whose CA does not
// match the API server, or a signature rustls cannot verify), the error
// banner offers to skip verification for that cluster. The choice is stored
// in localStorage keyed by the srelens context key and pushed to the Rust
// side, where connect::config_for_context applies it to every client.

import type { BridgeErrorAction } from "./error-banner";
import type { ContextDto } from "./contexts";
import { invokeCommand } from "./transport";

const STORAGE_KEY = "srelens-freelens:tls-insecure";
const synced = new Map<string, boolean>();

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

export function tlsErrorAction(ctx: ContextDto, detail: string): BridgeErrorAction | undefined {
  if (!isTlsCertificateError(detail)) return undefined;
  return {
    label: "Skip TLS verification & retry (insecure)",
    run: () => skipTlsForClusterAndReload(ctx),
  };
}
