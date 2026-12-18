import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
// The reset first, then the design foundation, then the product's own layout —
// the same three files, in the same order, that `apps/workspace/src/main.tsx`
// loads for the window.
import "./styles.css";
import "@hook/ui/tokens.css";
import "../../workspace/src/styles/index.css";

import { applyTheme, cachedTheme } from "@hook/ui";
import { setPictureLoader } from "@hook/markdown";

import { pictureDataUrl } from "../../workspace/src/lib/bridge";
import { installWebWorkspace } from "./web";
import { WorkspaceRoot } from "./Root";

// Before anything renders: every call the UI makes reads these hooks.
installWebWorkspace();

// A document names a picture by id; this is how a page turns one into an <img>.
setPictureLoader(pictureDataUrl);

// Paint the last chosen palette before the account read answers.
applyTheme(cachedTheme());

// No title bar and no traffic lights: the window chrome rules key off this.
document.documentElement.dataset.platform = "web";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <WorkspaceRoot />
  </StrictMode>,
);
