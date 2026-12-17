import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// Hook in a tab.
//
// The engine is a `.wasm` module, so the assets have to be served as modules and
// the sandbox Worker as its own file. `wasm-bindgen` writes into `src/wasm/`,
// which `pnpm web:wasm` regenerates; it is a build artefact and is not committed.
export default defineConfig({
  plugins: [react(), tailwindcss()],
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
