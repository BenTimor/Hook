import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { defineConfig } from "vite";
import type { Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * The product mark, from the one copy in the repository root's `public/`, the
 * way the chat tab does it: a favicon committed twice is a favicon that drifts.
 */
function sharedFavicon(): Plugin {
  return {
    name: "hook-shared-favicon",
    buildStart() {
      const target = resolve(here, "public/favicon.svg");
      mkdirSync(resolve(here, "public"), { recursive: true });
      copyFileSync(resolve(here, "../../public/favicon.svg"), target);
    },
  };
}

/**
 * Hook Workspace in a tab.
 *
 * The UI is `apps/workspace/src`'s own tree, mounted here rather than copied:
 * one Workspace, two hosts. 1431, because 1430 is the desktop app and the chat
 * tab, and all three can be open at once.
 */
export default defineConfig({
  plugins: [sharedFavicon(), react(), tailwindcss()],
  clearScreen: false,
  server: {
    port: 1431,
    strictPort: true,
    host: "127.0.0.1",
  },
  build: {
    target: "chrome110",
    sourcemap: false,
    chunkSizeWarningLimit: 4000,
  },
});
