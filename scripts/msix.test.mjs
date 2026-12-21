import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { PRODUCTS, root } from "./products.mjs";

/**
 * MSIX never services a package that is in use. Without `defer`, a Store update
 * that finds the app running fails with ERROR_PACKAGES_IN_USE (0x80073D02) and
 * the Store only offers "try again" — the bug `pnpm app:msix` was shipped with.
 * The element lives in `<Properties>`, and the namespace has to be ignorable so
 * Windows versions that predate it (before Windows 11 24H2) still parse the
 * manifest.
 */
const UAP17 = "http://schemas.microsoft.com/appx/manifest/uap/windows10/17";

function manifestFor(product) {
  return readFileSync(join(root, product.msix, "AppxManifest.xml"), "utf8");
}

function propertiesOf(xml) {
  const match = xml.match(/<Properties>[\s\S]*?<\/Properties>/);
  assert.ok(match, "AppxManifest.xml has no <Properties> block");
  return match[0];
}

function capabilitiesOf(xml) {
  const match = xml.match(/<Capabilities>[\s\S]*?<\/Capabilities>/);
  assert.ok(match, "AppxManifest.xml has no <Capabilities> block");
  return match[0];
}

// The templates explain in comments why a capability is *not* asked for, so a
// check that reads the file as text has to drop the comments first.
function withoutComments(xml) {
  return xml.replace(/<!--[\s\S]*?-->/g, "");
}

// Only a desktop product with an MSIX folder is packaged as MSIX. A phone build
// has no Partner Center identity and no `msix/<id>/` folder; the stores own that
// pipeline. Hook Browser ships its own NSIS installer first and its Store listing
// (`msix/browser/`) is a separate task.
const products = Object.values(PRODUCTS).filter(
  (product) => product.kind === "desktop" && product.msix,
);

test("every product defers Store updates while the app is in use", () => {
  for (const product of products) {
    const xml = manifestFor(product);
    assert.match(
      xml,
      new RegExp(`xmlns:uap17="${UAP17}"`),
      `${product.msix} does not declare the uap17 namespace`,
    );
    const ignorable =
      xml.match(/IgnorableNamespaces="([^"]*)"/)?.[1].split(/\s+/) ?? [];
    assert.ok(
      ignorable.includes("uap17"),
      `${product.msix} does not list uap17 in IgnorableNamespaces`,
    );
    assert.match(
      propertiesOf(xml),
      /<uap17:UpdateWhileInUse>defer<\/uap17:UpdateWhileInUse>/,
      `${product.msix} does not defer updates while in use`,
    );
  }
});

test("every placeholder in a template is one the packager fills", () => {
  const script = readFileSync(join(root, "scripts/build-msix.mjs"), "utf8");
  const filled = new Set(
    [...script.matchAll(/replaceAll\("\{\{(\w+)\}\}"/g)].map((match) => match[1]),
  );
  for (const product of products) {
    const used = new Set(
      [...manifestFor(product).matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]),
    );
    const unfilled = [...used].filter((name) => !filled.has(name));
    assert.deepEqual(
      unfilled,
      [],
      `${product.msix} has placeholders build-msix.mjs never replaces`,
    );
  }
});

/**
 * The DisplayName is the name Partner Center reserved, which is a Store fact,
 * not the app's own name: the executable, the window and the tray stay
 * `product.name`. Both halves are written once — `storeName` in
 * scripts/products.mjs — so a rename is one line plus the template, and a
 * hardcoded name in a template cannot drift from the descriptor. A hardcoded
 * "HookCode" here is what made the HookChat rename a package-wide search.
 */
test("the package display name is the reserved Store name", () => {
  for (const product of products) {
    assert.ok(
      typeof product.storeName === "string" && product.storeName.trim(),
      `${product.id} has no storeName in scripts/products.mjs`,
    );
    const xml = manifestFor(product);
    assert.match(
      propertiesOf(xml),
      /<DisplayName>\{\{DISPLAY_NAME\}\}<\/DisplayName>/,
      `${product.msix} hardcodes Properties/DisplayName instead of {{DISPLAY_NAME}}`,
    );
    assert.match(
      xml,
      /DisplayName="\{\{DISPLAY_NAME\}\}"/,
      `${product.msix} hardcodes VisualElements/@DisplayName instead of {{DISPLAY_NAME}}`,
    );
  }
});

/**
 * A packaged app's taskbar/Start icon is drawn on a square "plate" filled with
 * uap:VisualElements/@BackgroundColor unless the package carries per-size,
 * unplated AppList variants. "transparent" resolves to the user's accent
 * colour, and because Hook's mark is a rounded square the plate showed through
 * its corners — a red ring on a red-accent machine. Keep both halves of the
 * fix: a real colour in the manifest and the generated asset set next to the
 * icon the manifest points at.
 */
const APPS_LIST_SIZES = [16, 20, 24, 30, 32, 36, 40, 48, 60, 64, 72, 80, 96, 256];
const APPS_LIST_FORMS = ["", "_altform-unplated", "_altform-lightunplated"];

function pngSize(path) {
  const bytes = readFileSync(path);
  assert.deepEqual(
    [...bytes.subarray(0, 8)],
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    `${path} is not a PNG`,
  );
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

test("the taskbar icon never sits on an accent-coloured plate", () => {
  for (const product of products) {
    const xml = manifestFor(product);
    const background = xml.match(/BackgroundColor="([^"]+)"/)?.[1];
    assert.ok(background, `${product.msix} has no VisualElements BackgroundColor`);
    assert.notEqual(
      background.toLowerCase(),
      "transparent",
      `${product.msix} lets the user's accent colour plate the taskbar icon`,
    );

    const base = xml.match(/Square44x44Logo="Assets\\([^"]+)\.png"/)?.[1];
    assert.ok(base, `${product.msix} does not name Square44x44Logo under Assets\\`);
    for (const size of APPS_LIST_SIZES) {
      for (const form of APPS_LIST_FORMS) {
        const icon = join(
          root,
          product.dir,
          "src-tauri/icons",
          `${base}.targetsize-${size}${form}.png`,
        );
        assert.ok(
          existsSync(icon),
          `${product.dir} is missing ${base}.targetsize-${size}${form}.png; run \`pnpm msix:icons\``,
        );
        const { width, height } = pngSize(icon);
        assert.deepEqual(
          { width, height },
          { width: size, height: size },
          `${icon} is not ${size}x${size}`,
        );
      }
    }
  }
});

/**
 * `unvirtualizedResources` is a restricted capability that Microsoft reviews,
 * and it was denied for HookWorkspace on the grounds that the app could work
 * without it. It is not needed: it was only ever the gate on
 * `desktop6:FileSystemWriteVirtualization`, which stops MSIX from redirecting a
 * package's `%APPDATA%` writes into a private per-package folder, and the one
 * thing that had to escape that redirection — the account file every Hook
 * product shares — now lives at `%USERPROFILE%\.hook`, outside `AppData`
 * entirely (`crates/hook-core/src/lib.rs::shared_dir`).
 *
 * Asking for it again is a resubmission that gets denied again, so the guard is
 * both halves: no capability, and no virtualisation opt-out that would silently
 * need it. `runFullTrust` stays — it is approved and unrelated.
 */
test("no product asks for the unvirtualizedResources capability", () => {
  for (const product of products) {
    const xml = withoutComments(manifestFor(product));
    assert.doesNotMatch(
      capabilitiesOf(xml),
      /unvirtualizedResources/,
      `${product.msix} requests unvirtualizedResources; the shared account lives outside AppData instead`,
    );
    assert.doesNotMatch(
      xml,
      /FileSystemWriteVirtualization/,
      `${product.msix} disables AppData write virtualisation, which needs unvirtualizedResources`,
    );
    // The namespaces those elements live in. A leftover declaration is how the
    // capability comes back: add the element back and it parses.
    assert.doesNotMatch(
      xml,
      /xmlns:(desktop6|virtualization)=/,
      `${product.msix} still declares a virtualisation namespace`,
    );
    assert.match(
      xml,
      /<rescap:Capability Name="runFullTrust" \/>/,
      `${product.msix} lost runFullTrust, which it still needs`,
    );
  }
});
