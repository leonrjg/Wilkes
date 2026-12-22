/// <reference types="vitest" />
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { pdfjsAssets } from "@leonrjg/wilkes-reader/vite";

// Vite resolves a linked package to its real path, which is outside this root,
// and the dev server refuses to serve pdf.js' worker from there. Derived rather
// than hard-coded so it holds wherever the package is linked from, and inert
// once it is installed from a tag and lives under node_modules.
const require_ = createRequire(import.meta.url);
const readerRoot = dirname(require_.resolve("@leonrjg/wilkes-reader/package.json"));
// The same, for the chat's stylesheet.
const chatRoot = dirname(require_.resolve("@leonrjg/wilkes-chat/package.json"));

export default defineConfig({
  plugins: [react(), tailwindcss(), pdfjsAssets()],
  // Installing from a tag hoists the packages' peers into this root and this
  // does nothing. It earns its place the moment someone links a sibling
  // checkout to work on both at once: a linked package brings its own
  // node_modules, and a second copy of React means a second hook dispatcher --
  // which fails as `useCallback` of null the first time a component from it
  // renders, nowhere near the cause.
  resolve: { dedupe: ["react", "react-dom", "zustand"] },
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
    fs: { allow: [".", readerRoot, chatRoot] },
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  envPrefix: ["VITE_", "TAURI_ENV_*"],
  build: {
    target: process.env.TAURI_ENV_PLATFORM === "windows" ? "chrome105" : "safari13",
    minify: !process.env.TAURI_ENV_DEBUG ? "esbuild" : false,
    sourcemap: !!process.env.TAURI_ENV_DEBUG,
  },
  test: {
    globals: true,
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    css: true,
    // Tests that drive the whole document editor are pure computation, and take
    // over the default 5 s on CI's slower machines with coverage on.
    testTimeout: 30_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary", "html", "cobertura"],
    },
  },
});
