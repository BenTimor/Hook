import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
// The version reported as the Sentry release, straight from the package the
// release bump writes.
import pkg from "./package.json";
import tailwindcss from "@tailwindcss/vite";

// Tauri expects a fixed port and no screen clearing so Rust logs stay visible.
// 1430, not the chat app's 1420: both can run side by side while developing.
export default defineConfig({
  define: { __HOOK_APP_VERSION__: JSON.stringify(pkg.version) },
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  server: {
    port: 1430,
    strictPort: true,
    host: "127.0.0.1",
    watch: { ignored: ["**/src-tauri/**"] },
  },
  build: {
    target: "chrome110",
    sourcemap: false,
    chunkSizeWarningLimit: 1500,
  },
});
