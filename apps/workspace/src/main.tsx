import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "./styles/tailwind.css";
import "@hook/ui/tokens.css";
import "./styles/index.css";

import { setPictureLoader } from "@hook/markdown";

import App from "./App";
import { pictureDataUrl } from "./lib/bridge";

// One id for every picture: a document's Markdown names it, and this is how
// this window turns one into something an <img> can draw.
setPictureLoader(pictureDataUrl);

// The macOS window keeps its native title bar and traffic lights as an overlay,
// so the CSS leaves the top-left to the system and the rail clears it.
const isMac = /Mac/.test(navigator.platform) || /Mac OS X/.test(navigator.userAgent);
document.documentElement.dataset.platform = isMac ? "mac" : "other";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
