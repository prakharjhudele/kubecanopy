// Save-to-disk for Freelens screens. Freelens's renderer default
// (saveFileDialog) clicks a blob <a download>, which does not trigger a save
// in a Tauri WebView (see apps/desktop/src-tauri/src/files.rs). Logs and other
// text downloads go through this native save dialog + Rust write instead.

import { reportBridgeError } from "./error-banner";
import { invokeCommand } from "./transport";

/** Writes a text or binary payload through the native save dialog. Returns the chosen path, or null when cancelled. */
export async function saveFileToDisk(
  filename: string,
  contents: BlobPart | BlobPart[],
  type: string,
): Promise<string | null> {
  const parts = [contents].flat() as BlobPart[];
  const text = parts.every((part) => typeof part === "string")
    ? (parts as string[]).join("")
    : undefined;

  if (text !== undefined) {
    return invokeCommand<string | null>("save_text_file", { filename, content: text });
  }

  const bytes = new Uint8Array(await new Blob(parts, { type }).arrayBuffer());

  return invokeCommand<string | null>("save_bytes_file", {
    filename,
    content: Array.from(bytes),
  });
}

/**
 * Drop-in replacement for Freelens's openSaveFileDialogInjectable. The
 * Freelens callers do not await the save, so errors are reported in the
 * bridge error banner instead of being silently lost.
 */
export function saveFileWithNativeDialog(
  filename: string,
  contents: BlobPart | BlobPart[],
  type: string,
): void {
  void saveFileToDisk(filename, contents, type).catch((error) => {
    const detail = error instanceof Error ? error.message : typeof error === "string" ? error : String(error);
    console.error("[bridge] could not save " + filename, error);
    reportBridgeError("Could not save " + filename, detail);
  });
}
