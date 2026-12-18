import { invokeCommand } from "./transport";

// Freelens keeps the "Kubeconfig Sync" paths in the lens-user-store core
// preference store. The Tauri renderer persists that store in localStorage
// (handlers.ts); these helpers turn its paths into the kubeconfig files the
// srelens k8s.listContexts capability accepts as additional paths.

const USER_STORE_KEY = "srelens-freelens:store:lens-user-store";

// Freelens's production default is to sync the whole `~/.kube` folder (not
// just `~/.kube/config`), so kubeconfigs dropped there are picked up live. A
// stored array replaces the default, including an empty array ("sync
// nothing"); only an absent preference uses the default folder.
type SyncSelection =
  | { kind: "default" }
  | {
      kind: "explicit";
      paths: string[];
    };

let selection: SyncSelection | null = null;
let cachedEntriesKey = "";
let cachedFiles: string[] = [];
let defaultPathsPromise: Promise<string[]> | undefined;

function extractPaths(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;

  const seen = new Set<string>();

  for (const entry of raw) {
    const filePath = (entry as { filePath?: unknown } | null | undefined)?.filePath;

    if (typeof filePath === "string" && filePath.trim()) {
      seen.add(filePath.trim());
    }
  }

  return [...seen];
}

function extractSelection(model: unknown): SyncSelection {
  const preferences = (model as { preferences?: unknown } | null | undefined)?.preferences as
    | { syncKubeconfigEntries?: unknown }
    | undefined;
  const paths = extractPaths(preferences?.syncKubeconfigEntries);

  return paths ? { kind: "explicit", paths } : { kind: "default" };
}

function readStoredSelection(): SyncSelection {
  try {
    const raw = globalThis.localStorage?.getItem(USER_STORE_KEY);

    return raw ? extractSelection(JSON.parse(raw)) : { kind: "default" };
  } catch {
    return { kind: "default" };
  }
}

function sameSelection(left: SyncSelection, right: SyncSelection): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "default" || right.kind === "default") return true;

  return JSON.stringify(left.paths) === JSON.stringify(right.paths);
}

export function currentSyncEntries(): SyncSelection {
  if (selection === null) selection = readStoredSelection();

  return selection.kind === "default"
    ? { kind: "default" }
    : { kind: "explicit", paths: [...selection.paths] };
}

/** Returns true when the model's sync paths differ from the ones already known. */
export function syncEntriesFromModel(model: unknown): boolean {
  const next = extractSelection(model);
  const previous = selection ?? readStoredSelection();
  const changed = !sameSelection(next, previous);

  selection = next;

  if (changed) {
    cachedEntriesKey = "";
    cachedFiles = [];
  }

  return changed;
}

export function resetKubeconfigSyncForTests(): void {
  selection = null;
  cachedEntriesKey = "";
  cachedFiles = [];
  defaultPathsPromise = undefined;
}

async function defaultSyncEntries(): Promise<string[]> {
  defaultPathsPromise ??= invokeCommand<{ kube?: unknown }>("freelens_user_directories", {})
    .then((directories) =>
      typeof directories?.kube === "string" && directories.kube ? [directories.kube] : [],
    )
    .catch(() => []);

  return defaultPathsPromise;
}

/**
 * Resolve the configured sync entries (files or folders) to valid kubeconfig
 * files. Results are cached until the entries change or refresh is requested.
 */
export async function getSyncedKubeconfigFiles(refresh = false): Promise<string[]> {
  const current = currentSyncEntries();
  const paths = current.kind === "default" ? await defaultSyncEntries() : current.paths;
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