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

export default defineConfig({
  root,
  base: "./",
  plugins: [standardDecorators(), react()],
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
    minify: false,
    sourcemap: true,
    rollupOptions: {
      input: {
        main: resolve(root, "index.html"),
        clusterFrame: resolve(root, "cluster-frame.html"),
      },
    },
  },
});
