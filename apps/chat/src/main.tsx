import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "./styles/tailwind.css";
import "@hook/ui/tokens.css";
import "./styles/index.css";
// The Workspace half is the Workspace product's own tree, so it brings its own
// stylesheet. Its classes are namespaced (`ws-…`), and the one shared root
// (`.shell`) only repeats the same flex layout.
import "../../workspace/src/styles/index.css";

import { setPictureLoader } from "@hook/markdown";

import App from "./App";
import { api } from "./lib/bridge";
import { isMac } from "./lib/utils";

// Pictures by id everywhere in this window: a document's page, a chat reply,
// and the side panel. The Workspace half imported above draws through the same
// loader, because it is the same module.
setPictureLoader(api.pictureDataUrl);

// The macOS window keeps its native title bar and traffic lights as an overlay
// (tauri.macos.conf.json), so the CSS hides the Windows buttons and leaves the
// top-left corner to the system. Windows keeps the frameless custom chrome.
document.documentElement.dataset.platform = isMac ? "mac" : "other";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
