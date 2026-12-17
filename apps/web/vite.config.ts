import { copyFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { defineConfig } from "vite";
import type { Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * The product mark, from the one copy in the repository root's `public/`.
 *
 * `publicDir` is `apps/web/public`, which is where `pnpm web:wasm` writes the
 * engine — Vite serves one public directory, so the shared favicon is copied into
 * it before a build or a dev session instead of being committed twice.
 */
function sharedFavicon(): Plugin {
  return {
    name: "hook-shared-favicon",
    buildStart() {
      copyFileSync(resolve(here, "../../public/favicon.svg"), resolve(here, "public/favicon.svg"));
    },
  };
}

// Hook in a tab.
//
// The engine is a `.wasm` module, so the assets have to be served as modules and
// the sandbox Worker as its own file. `wasm-bindgen` writes into `src/wasm/`,
// which `pnpm web:wasm` regenerates; it is a build artefact and is not committed.
export default defineConfig({
  plugins: [sharedFavicon(), react(), tailwindcss()],
  server: {
    port: 1430,
    strictPort: true,
    host: "127.0.0.1",
  },
  worker: {
    // The sandbox worker is a module: it imports `@hook/sandbox`'s entry, and the
    // CSP note in that package says which header it needs.
    format: "es",
  },
  build: {
    target: "chrome110",
    sourcemap: false,
    // The engine and the markdown renderer are both large; one chunk each is
    // better than a waterfall of small ones on a cold load.
    chunkSizeWarningLimit: 4000,
  },
  optimizeDeps: {
    // The generated bindings import the `.wasm` next to them.
    exclude: ["./src/wasm/hook_web.js"],
  },
});
