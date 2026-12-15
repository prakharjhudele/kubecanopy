import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/postcss";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
// @ts-expect-error plain ESM helper shared with the vendored Freelens build
import { standardDecorators } from "../scripts/vite-plugin-standard-decorators.mjs";

const root = dirname(fileURLToPath(import.meta.url));
const coreSrc = resolve(root, "../packages/core/src");
const shims = resolve(root, "src/shims");

// Ported from vendored freelens/electron.vite.config.ts: Monaco modules that
// Freelens does not use (TypeScript/JavaScript, CSS and HTML language services
// and the LSP client) are replaced with empty modules. Syntax highlighting for
// those languages is a separate language definition and stays.
const monacoModulesLeftOut = [
  "esm/vs/languages/features/typescript/register.js",
  "esm/vs/languages/features/css/register.js",
  "esm/vs/languages/features/html/register.js",
  "esm/external/monaco-lsp-client/out/index.js",
];

function monacoModulesLeftOutPlugin() {
  const found = new Set<string>();

  return {
    name: "srelens-fork:monaco-modules-left-out",
    enforce: "pre" as const,
    load(id: string) {
      const path = id.replace(/\?.*$/, "").replaceAll("\\", "/");
      const module = monacoModulesLeftOut.find((suffix) => path.endsWith("/monaco-editor/" + suffix));

      if (!module) return null;

      found.add(module);
      return { code: "export {};", moduleSideEffects: false };
    },
    buildEnd() {
      const missing = monacoModulesLeftOut.filter((module) => !found.has(module));

      if (missing.length > 0) {
        throw new Error("monaco-editor no longer has " + missing.join(", ") + ": update monacoModulesLeftOut");
      }
    },
  };
}

export default defineConfig({
  root,
  base: "./",
  plugins: [standardDecorators(), react(), monacoModulesLeftOutPlugin()],
  resolve: {
    alias: [
      // Freelens' renderer was written for Electron with nodeIntegration. In a
      // Tauri WebView these modules are replaced by browser shims.
      { find: /^electron$/, replacement: shims + "/electron.ts" },
      { find: /^node:assert$/, replacement: shims + "/assert.ts" },
      { find: /^assert$/, replacement: shims + "/assert.ts" },
      { find: /^node:url$/, replacement: shims + "/url.ts" },
      { find: /^url$/, replacement: shims + "/url.ts" },
      { find: /^node:events$/, replacement: shims + "/events.ts" },
      { find: /^events$/, replacement: shims + "/events.ts" },
      { find: /^node:buffer$/, replacement: shims + "/buffer.ts" },
      { find: /^node:querystring$/, replacement: shims + "/querystring.ts" },
      { find: /^querystring$/, replacement: shims + "/querystring.ts" },
      { find: /^node:os$/, replacement: shims + "/os.ts" },
      { find: /^os$/, replacement: shims + "/os.ts" },
      { find: /^node:tls$/, replacement: shims + "/tls.ts" },
      { find: /^tls$/, replacement: shims + "/tls.ts" },
      { find: "@freelens-core", replacement: coreSrc },
      // Reuse Freelens' Helm-style PromQL builders in the metrics bridge.
      { find: "@freelens-prometheus", replacement: resolve(root, "../packages/technical-features/prometheus/src") },
    ],
  },
  define: {
    "process.env.NODE_ENV": JSON.stringify(process.env.NODE_ENV === "development" ? "development" : "production"),
  },
  optimizeDeps: {
    exclude: ["electron"],
  },
  css: {
    postcss: {
      plugins: [tailwindcss()],
    },
    modules: {
      generateScopedName: "[name]__[local]--[hash:base64:5]",
    },
  },
  worker: {
    format: "es",
  },
  server: {
    host: "localhost",
    port: 1450,
    strictPort: true,
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "esnext",
    // The bundle is embedded in the Tauri binary; ship it minified and without
    // source maps to keep the desktop footprint small.
    minify: true,
    sourcemap: false,
    rollupOptions: {
      input: {
        main: resolve(root, "index.html"),
        clusterFrame: resolve(root, "cluster-frame.html"),
      },
    },
  },
});
