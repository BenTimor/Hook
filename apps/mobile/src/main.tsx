import React from "react";
import ReactDOM from "react-dom/client";

import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "@fontsource-variable/instrument-sans";
import "@hook/ui/tokens.css";
import "./mobile.css";

import { setPictureLoader } from "@hook/markdown";
import { applyTheme, cachedTheme } from "@hook/ui";

import { App } from "./App";
import { mobile } from "./lib/api";

// A phone draws the same document a computer does; the picture comes over the
// account by id.
setPictureLoader(mobile.pictureDataUrl);
applyTheme(cachedTheme());

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
