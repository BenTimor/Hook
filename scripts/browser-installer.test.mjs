import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { installerFileName, version4 } from "./build-browser-installer.mjs";
import { PRODUCTS, root } from "./products.mjs";
import { readRepoVersion } from "./release-gate.mjs";

test("the browser installer is named after its version, with a four-part file version", () => {
  assert.equal(installerFileName("0.1.0"), "Hook-Browser-0.1.0-setup.exe");
  assert.equal(version4("0.1.0"), "0.1.0.0");
  assert.equal(version4("1.2.3.4"), "1.2.3.4");
  assert.throws(() => version4("1.2"), /VIProductVersion/);
});

test("the browser's version is one number: package.json and hook-host's Cargo version agree", () => {
  // The host is versioned with the browser: one installer ships both, and
  // `/health` reports the same version — readRepoVersion refuses a drift.
  const version = readRepoVersion(PRODUCTS.browser);
  assert.match(version, /^\d+\.\d+\.\d+$/);
  const host = /\[package\][\s\S]*?\r?\nversion\s*=\s*"([^"]+)"/.exec(
    readFileSync(join(root, "crates/hook-host/Cargo.toml"), "utf8"),
  )?.[1];
  assert.equal(host, version);
});

test("the NSIS script installs per user and uses only defines the builder passes", () => {
  const nsi = readFileSync(join(root, "browser/installer/HookBrowser.nsi"), "utf8");
  const builder = readFileSync(join(root, "scripts/build-browser-installer.mjs"), "utf8");

  assert.match(nsi, /RequestExecutionLevel user/);
  assert.match(nsi, /InstallDir "\$LOCALAPPDATA\\Hook Browser"/);
  assert.match(nsi, /WriteUninstaller /);
  assert.match(nsi, /UninstallString/);
  // Data lives outside $INSTDIR and a reinstall replaces the program folder,
  // so an update must never delete %APPDATA%\app.hook.browser or .hook.
  assert.match(nsi, /RMDir \/r "\$INSTDIR"/);

  const local = new Set(["APP_NAME", "APP_ID", "APP_PUBLISHER"]);
  const passed = new Set([...builder.matchAll(/\/D(\w+)=/g)].map((match) => match[1]));
  const used = new Set([...nsi.matchAll(/\$\{(\w+)\}/g)].map((match) => match[1]));
  const unknown = [...used].filter((name) => !local.has(name) && !passed.has(name));
  assert.deepEqual(unknown, [], `NSIS script uses defines the builder never passes: ${unknown.join(", ")}`);
});

test("the browser is a release product with a source hash over what its installer carries", async () => {
  const { appInputs } = await import("./products.mjs");
  const inputs = appInputs(PRODUCTS.browser);
  for (const needed of ["browser/patches", "browser/overlay", "browser/args.release.gn", "crates/hook-host", "browser/installer"]) {
    assert.ok(inputs.includes(needed), `browser inputs lack ${needed}`);
  }
});
