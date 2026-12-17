import React from "react";
import ReactDOM from "react-dom/client";

import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "@fontsource-variable/instrument-sans";
// The chat product's own stylesheets, in the desktop window's order: the
// reset, the design tokens, then the shell and the chat surface. Hook in a tab is
// the same product, so it loads the same files — and that is what keeps the two
// from drifting into two looks for one app.
import "@hook/chat/tailwind.css";
import "@hook/ui/tokens.css";
import "@hook/chat/window.css";
import "./styles.css";

import { setPictureLoader } from "@hook/markdown";
import { applyTheme, cachedTheme } from "@hook/ui";

import { App } from "./App";

// A tab has no account to fetch a picture from, so a `hook:picture` reference is
// drawn as its caption until pictures are stored here. Declaring the loader is
// what keeps that a missing picture rather than an empty `<img>`.
setPictureLoader(async () => undefined);
applyTheme(cachedTheme());

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
