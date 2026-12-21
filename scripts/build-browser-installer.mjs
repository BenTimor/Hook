#!/usr/bin/env node
/**
 * Build Hook Browser's Windows installer (NSIS, per-user) from the packaged
 * folder.
 *
 *   node scripts/build-browser-installer.mjs            # package, then install-maker
 *   node scripts/build-browser-installer.mjs --no-package   # use release/browser as is
 *
 * Inputs, all on the machine that has the Chromium checkout:
 *   out/NoComp                the release-shaped build — `node browser/tools/build.mjs --release`
 *   target/release/hook-host.exe   the release host — `pnpm browser:host`
 *   browser/package.json      the version (hook-host's Cargo version must agree)
 *   browser/installer/HookBrowser.nsi
 *
 * Output: release/Hook-Browser-<version>-setup.exe
 *
 * `pnpm release -- --product browser` calls this (`pnpm browser:installer`);
 * the release gate decides whether the source changed, the manifest carries the
 * SHA-256 and the index entry is merged by the same scripts as the other two
 * products. The installer installs to %LOCALAPPDATA%\Hook Browser and writes
 * an Add/Remove Programs entry; it needs no administrator rights.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { PRODUCTS, root } from "./products.mjs";
import { readRepoVersion } from "./release-gate.mjs";

/** release/Hook-Browser-<version>-setup.exe — the name every release script uses. */
export function installerFileName(version) {
  return `${PRODUCTS.browser.binary.replaceAll(" ", "-")}-${version}-setup.exe`;
}

/** 0.1.0 -> 0.1.0.0: VIProductVersion requires exactly four numbers. */
export function version4(version) {
  const parts = version.split(".").map(Number);
  if (parts.length < 3 || parts.length > 4 || parts.some((n) => !Number.isInteger(n) || n < 0)) {
    throw new Error(`not a version VIProductVersion can carry: ${version}`);
  }
  while (parts.length < 4) parts.push(0);
  return parts.join(".");
}

/** The NSIS toolchain: explicit env, PATH, or the copy Tauri already installed. */
export function findMakensis(env = process.env) {
  const candidates = [];
  if (env.MAKENSIS) candidates.push(env.MAKENSIS);
  if (env.LOCALAPPDATA) {
    candidates.push(join(env.LOCALAPPDATA, "tauri", "NSIS", "Bin", "makensis.exe"));
    candidates.push(join(env.LOCALAPPDATA, "tauri", "NSIS", "makensis.exe"));
  }
  candidates.push("makensis.exe");
  candidates.push("makensis");
  return candidates;
}

function dirBytes(dir) {
  let bytes = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    bytes += entry.isDirectory() ? dirBytes(path) : statSync(path).size;
  }
  return bytes;
}

function parse(argv) {
  const flags = new Map();
  const switches = new Set(["no-package"]);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) continue;
    const name = arg.slice(2);
    if (!switches.has(name) && argv[index + 1] !== undefined && !argv[index + 1].startsWith("--")) {
      flags.set(name, argv[index + 1]);
      index += 1;
    } else {
      flags.set(name, true);
    }
  }
  return flags;
}

export function main(argv) {
  const flags = parse(argv);
  const product = PRODUCTS.browser;
  const version = readRepoVersion(product);
  const stage = flags.has("package")
    ? resolve(flags.get("package"))
    : join(root, "release", "browser");
  const out = flags.has("out")
    ? resolve(flags.get("out"))
    : join(root, "release", installerFileName(version));
  const nsi = join(root, "browser", "installer", "HookBrowser.nsi");
  const icon = join(root, "browser", "overlay", "src", "hook", "app", "theme", "hook.ico");

  if (!flags.has("no-package")) {
    const packaged = spawnSync(process.execPath, [join(root, "browser", "tools", "package.mjs")], {
      cwd: root,
      stdio: "inherit",
    });
    if (packaged.status !== 0) return packaged.status ?? 1;
  }

  for (const needed of ["chrome.exe", "hook-host.exe"]) {
    if (!existsSync(join(stage, needed))) {
      console.error(
        `release/browser is missing ${needed} — run \`pnpm browser:host\` and \`node browser/tools/build.mjs --release\` first (or drop --no-package)`,
      );
      return 1;
    }
  }
  if (!existsSync(icon)) {
    console.error(`missing installer icon: ${icon}`);
    return 1;
  }

  mkdirSync(join(root, "release"), { recursive: true });
  const estimatedKb = Math.ceil(dirBytes(stage) / 1024);

  let makensis = null;
  for (const candidate of findMakensis()) {
    if (candidate.includes("/") || candidate.includes("\\")) {
      if (existsSync(candidate)) {
        makensis = candidate;
        break;
      }
    } else {
      const probe = spawnSync(candidate, ["/VERSION"], { stdio: "ignore", windowsHide: true });
      if (probe.status === 0) {
        makensis = candidate;
        break;
      }
    }
  }
  if (!makensis) {
    console.error(
      "no makensis found — set MAKENSIS, put it on PATH, or let Tauri's NSIS live under %LOCALAPPDATA%\\tauri\\NSIS",
    );
    return 1;
  }

  console.log(`==> makensis: ${product.name} ${version} -> ${out}`);
  const built = spawnSync(
    makensis,
    [
      "/V2",
      `/DVERSION=${version}`,
      `/DVERSION4=${version4(version)}`,
      `/DSTAGE=${stage}`,
      `/DOUTFILE=${out}`,
      `/DICON=${icon}`,
      `/DESTIMATED_KB=${estimatedKb}`,
      nsi,
    ],
    { cwd: root, stdio: "inherit" },
  );
  if (built.status !== 0) {
    console.error(`makensis failed (${built.status ?? built.signal})`);
    return built.status ?? 1;
  }
  if (!existsSync(out)) {
    console.error(`makensis returned 0 but ${out} does not exist`);
    return 1;
  }
  const bytes = readFileSync(out);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  console.log(
    `Built. ${out} (${(bytes.length / 1048576).toFixed(1)} MB) ${sha256.slice(0, 12)}…`,
  );
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
