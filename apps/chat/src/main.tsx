import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
// The chat product's own stylesheet — the shell, the pane, the sidebar and the
// chat surface's overrides — lives beside the chat components now, because Hook
// Web is the same product and imports the same file.
import "@hook/chat/tailwind.css";
import "@hook/ui/tokens.css";
import "@hook/chat/window.css";
// The Workspace half is the Workspace product's own tree, so it brings its own
// stylesheet. Its classes are namespaced (`ws-…`), and the one shared root
// (`.shell`) only repeats the same flex layout.
import "../../workspace/src/styles/index.css";

import { setPictureLoader } from "@hook/markdown";
import { applyTheme, cachedTheme } from "@hook/ui";
import { initErrorReporting, reactRootOptions } from "@hook/ui/observability";

import App from "./App";
import { api } from "./lib/bridge";
import { isMac } from "./lib/utils";

declare const __HOOK_APP_VERSION__: string;

// Before anything renders: report errors from this window to the desktop project.
// A production build sends to the built-in DSN; dev builds stay quiet.
initErrorReporting({ project: "hook-desktop", product: "chat", version: __HOOK_APP_VERSION__ });

// Pictures by id everywhere in this window: a document's page, a chat reply,
// and the side panel. The Workspace half imported above draws through the same
// loader, because it is the same module.
setPictureLoader(api.pictureDataUrl);

// The first frame is painted before `get_settings` answers; the backend is the
// source of truth once it does. This also covers the login screen, which the
// store's workspace load never reaches.
applyTheme(cachedTheme());
void api.getSettings().then((settings) => applyTheme(settings.theme)).catch(() => {});

// The macOS window keeps its native title bar and traffic lights as an overlay
// (tauri.macos.conf.json), so the CSS hides the Windows buttons and leaves the
// top-left corner to the system. Windows keeps the frameless custom chrome.
document.documentElement.dataset.platform = isMac ? "mac" : "other";

createRoot(document.getElementById("root")!, reactRootOptions()).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
