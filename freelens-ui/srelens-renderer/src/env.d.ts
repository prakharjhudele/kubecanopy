/// <reference types="vite/client" />

interface Window {
  __TAURI_INTERNALS__?: unknown;
  __SRELENS_BRIDGE_MOCK__?: {
    invoke(command: string, args?: Record<string, unknown>): Promise<unknown>;
    listen?(event: string, handler: (payload: unknown) => void): () => void;
  };
}

// Freelens' renderer sources import stylesheets and use Chromium-only DOM
// helpers. Type-checking here covers the fork's own code (src/); the vendored
// packages are type-checked by the Freelens workspace's own tsconfigs.
declare module "@freelensapp/*/styles";
declare module "*.scss";
declare module "*.css";
declare module "*.svg?raw" {
  const content: string;
  export default content;
}

interface Element {
  scrollIntoViewIfNeeded(options?: boolean | ScrollIntoViewOptions): void;
}
interface HTMLElement {
  scrollIntoViewIfNeeded(options?: boolean | ScrollIntoViewOptions): void;
}
