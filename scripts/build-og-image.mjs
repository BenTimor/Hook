#!/usr/bin/env node
/**
 * Render the link-preview picture for hookcode.io: public/og-image.jpg.
 *
 * The composition lives in scripts/og-image.html and uses the real product
 * screens (waitlist/scene) and the site's Inter font, inlined so the page can
 * be opened as one file. Chrome or Edge draws it at 1200×630 through the
 * DevTools protocol; the result is a JPEG small enough for WhatsApp, Discord,
 * Facebook and the rest.
 *
 *   node scripts/build-og-image.mjs
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import WebSocket from "ws";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = join(root, "scripts", "og-image.html");
const output = join(root, "public", "og-image.jpg");

const dataUrl = (path, type) =>
  `data:${type};base64,${readFileSync(path).toString("base64")}`;

function findBrowser() {
  const candidates = [
    process.env.HOOK_CHROME,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error("Chrome or Edge was not found; set HOOK_CHROME.");
  return found;
}

const html = (await readFile(source, "utf8"))
  .replace("{{INTER_FONT}}", () => dataUrl(join(root, "node_modules", "@fontsource-variable", "inter", "files", "inter-latin-wght-normal.woff2"), "font/woff2"))
  .replace("{{HOOK_DESKTOP}}", () => dataUrl(join(root, "waitlist", "scene", "hook-desktop.jpg"), "image/jpeg"))
  .replace("{{HOOK_PHONE}}", () => dataUrl(join(root, "waitlist", "scene", "hook-phone.jpg"), "image/jpeg"))
  .replace("{{WORKSPACE_BOARDS}}", () => dataUrl(join(root, "waitlist", "scene", "workspace-boards.webp"), "image/webp"));

const profile = await mkdtemp(join(tmpdir(), "hook-og-image-"));
const browser = spawn(findBrowser(), [
  "--headless=new",
  "--disable-gpu",
  "--hide-scrollbars",
  "--no-first-run",
  "--no-default-browser-check",
  `--user-data-dir=${profile}`,
  "--remote-debugging-port=0",
  "about:blank",
], { stdio: "ignore" });

try {
  const portFile = join(profile, "DevToolsActivePort");
  let port = 0;
  for (let attempt = 0; attempt < 100 && !port; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (!existsSync(portFile)) continue;
    port = Number((await readFile(portFile, "utf8")).split("\n")[0]);
  }
  if (!port) throw new Error("The browser did not open a DevTools port.");

  const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((response) => response.json());
  const page = targets.find((target) => target.type === "page");
  if (!page) throw new Error("The browser opened no page.");

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });

  let nextId = 0;
  const pending = new Map();
  const events = [];
  ws.on("message", (raw) => {
    const message = JSON.parse(String(raw));
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    } else if (message.method) {
      events.push(message.method);
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const waitFor = async (method) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (events.includes(method)) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`Timed out waiting for ${method}`);
  };

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", {
    width: 1200,
    height: 630,
    deviceScaleFactor: 1,
    mobile: false,
  });

  const pageFile = join(profile, "og-image.html");
  await writeFile(pageFile, html);
  await send("Page.navigate", { url: pathToFileURL(pageFile).href });
  await waitFor("Page.loadEventFired");
  await send("Runtime.evaluate", {
    expression: `Promise.all([
      document.fonts.ready,
      ...Array.from(document.images, (image) => image.decode().catch(() => undefined)),
    ]).then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))`,
    awaitPromise: true,
  });

  const shot = await send("Page.captureScreenshot", {
    format: "jpeg",
    quality: 90,
    clip: { x: 0, y: 0, width: 1200, height: 630, scale: 1 },
  });
  const image = Buffer.from(shot.data, "base64");
  await writeFile(output, image);
  console.log(`Wrote ${output} (${(image.length / 1024).toFixed(0)} KB, 1200×630)`);
  ws.close();
} finally {
  browser.kill();
  await new Promise((resolve) => {
    browser.once("exit", resolve);
    setTimeout(resolve, 2000);
  });
  await rm(profile, { recursive: true, force: true }).catch(() => undefined);
}