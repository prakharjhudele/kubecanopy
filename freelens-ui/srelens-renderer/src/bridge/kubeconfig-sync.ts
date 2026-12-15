import { invokeCommand } from "./transport";

// Freelens keeps the "Kubeconfig Sync" paths in the lens-user-store core
// preference store. The Tauri renderer persists that store in localStorage
// (handlers.ts); these helpers turn its paths into the kubeconfig files the
// srelens k8s.listContexts capability accepts as additional paths.

const USER_STORE_KEY = "srelens-freelens:store:lens-user-store";

let entries: string[] | null = null;
let cachedEntriesKey = "";
let cachedFiles: string[] = [];

function extractEntries(model: unknown): string[] {
  const preferences = (model as { preferences?: unknown } | null | undefined)?.preferences as
    | { syncKubeconfigEntries?: unknown }
    | undefined;
  const raw = preferences?.syncKubeconfigEntries;

  if (!Array.isArray(raw)) return [];

  const seen = new Set<string>();

  for (const entry of raw) {
    const filePath = (entry as { filePath?: unknown } | null | undefined)?.filePath;

    if (typeof filePath === "string" && filePath.trim()) {
      seen.add(filePath.trim());
    }
  }

  return [...seen];
}

function readStoredEntries(): string[] {
  try {
    const raw = globalThis.localStorage?.getItem(USER_STORE_KEY);

    return raw ? extractEntries(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

export function currentSyncEntries(): string[] {
  if (entries === null) entries = readStoredEntries();

  return [...entries];
}

/** Returns true when the model's sync paths differ from the ones already known. */
export function syncEntriesFromModel(model: unknown): boolean {
  const next = extractEntries(model);
  const previous = entries ?? readStoredEntries();
  const changed = JSON.stringify(next) !== JSON.stringify(previous);

  entries = next;

  if (changed) {
    cachedEntriesKey = "";
    cachedFiles = [];
  }

  return changed;
}

export function resetKubeconfigSyncForTests(): void {
  entries = null;
  cachedEntriesKey = "";
  cachedFiles = [];
}

/**
 * Resolve the configured sync entries (files or folders) to valid kubeconfig
 * files. Results are cached until the entries change or refresh is requested.
 */
export async function getSyncedKubeconfigFiles(refresh = false): Promise<string[]> {
  const paths = currentSyncEntries();
  const key = JSON.stringify(paths);

  if (!refresh && key === cachedEntriesKey) return [...cachedFiles];

  try {
    const files = await invokeCommand<string[]>("freelens_expand_kubeconfig_paths", { paths });

    cachedEntriesKey = key;
    cachedFiles = Array.isArray(files) ? files : [];
    return [...cachedFiles];
  } catch (error) {
    console.warn("[bridge] could not expand synced kubeconfig paths", error);
    return key === cachedEntriesKey ? [...cachedFiles] : [];
  }
}