import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
// @ts-expect-error plain ESM helper shared with the vendored Freelens build
import { standardDecorators } from "../scripts/vite-plugin-standard-decorators.mjs";

const root = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [standardDecorators()],
  resolve: {
    alias: [
      { find: "@freelens-core", replacement: resolve(root, "../packages/core/src") },
      { find: "@freelens-prometheus", replacement: resolve(root, "../packages/technical-features/prometheus/src") },
    ],
  },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.ts"],
  },
});
