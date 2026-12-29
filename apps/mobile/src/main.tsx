import React from "react";
import ReactDOM from "react-dom/client";

import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "@fontsource-variable/instrument-sans";
import "@hook/ui/tokens.css";
import "./mobile.css";

import { setPictureLoader } from "@hook/markdown";
import { applyTheme, cachedTheme } from "@hook/ui";
import { initErrorReporting, reactRootOptions } from "@hook/ui/observability";

import { App } from "./App";
import { mobile } from "./lib/api";

declare const __HOOK_APP_VERSION__: string;

// Before anything renders: report errors from this phone to its own project.
// A production build sends to the built-in DSN; dev builds stay quiet.
initErrorReporting({ project: "hook-mobile", product: "mobile", version: __HOOK_APP_VERSION__ });

// A phone draws the same document a computer does; the picture comes over the
// account by id.
setPictureLoader(mobile.pictureDataUrl);
applyTheme(cachedTheme());

ReactDOM.createRoot(document.getElementById("root")!, reactRootOptions()).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
