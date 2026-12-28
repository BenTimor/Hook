#!/usr/bin/env node
/**
 * Put the release-shaped browser and its host in one folder.
 *
 * `hook_host.cc` looks for `hook-host.exe` beside the browser binary before the
 * build-time path, so a packaged browser needs no code of its own — this tool is
 * the other half: it copies the files a non-component Chromium build needs to
 * start, and puts the release `hook-host.exe` beside `chrome.exe`
 * (`docs/browser-host.md`, step 5).
 *
 *   node browser/tools/package.mjs [--out out/NoComp] [--dest release/browser]
 *                                  [--host target/release/hook-host.exe]
 *
 * Run after `node browser/tools/build.mjs --release` and `pnpm browser:host`.
 * This is a folder, not an installer: the installer, the version and the
 * product entry are the tasks after this one.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bold, fail, hostFreshness, ok, parseArgs, repoRoot, srcDir, step, treeRoot } from "./lib.mjs";

/**
 * What a non-component Chromium build needs to start and draw a window. The
 * list is `chrome/installer/mini_installer/chrome.release` cut down to what this
 * fork has and a launch needs: one image (`chrome.dll`) with FFmpeg inside it
 * (`is_component_ffmpeg = false`), the paks, ICU, the V8 snapshot, the Windows
 * graphics DLLs, and one locale.
 */
export const RUNTIME_FILES = [
  "chrome.exe",
  "chrome.dll",
  "chrome_elf.dll",
  "chrome_100_percent.pak",
  "chrome_200_percent.pak",
  "resources.pak",
  "icudtl.dat",
  "v8_context_snapshot.bin",
  "snapshot_blob.bin",
  "d3dcompiler_47.dll",
  "dxcompiler.dll",
  "libEGL.dll",
  "libGLESv2.dll",
  "vk_swiftshader.dll",
  "vk_swiftshader_icd.json",
  "vulkan-1.dll",
  // One locale: en-US is the pak Chromium falls back to, and the whole
  // locales/ folder is 456 files and 121 MB of mostly never-loaded paks.
  "locales/en-US.pak",
];

/** Small data folders Chromium reads beside its paks; copied whole. */
export const RUNTIME_DIRS = ["MEIPreload", "IwaKeyDistribution", "hyphen-data", "resources", "angledata"];

/** The host binary the browser looks for beside itself (`hook_host.cc`). */
export const HOST_BINARY = process.platform === "win32" ? "hook-host.exe" : "hook-host";

/** Where `--dest` lands by default, relative to the repository root. */
export const DEFAULT_DEST = join("release", "browser");

/**
 * Chromium builds a side-by-side assembly manifest named after the version
 * (159.0.8154.13.manifest) and chrome.exe's embedded manifest depends on it —
 * without it the exe fails with "side-by-side configuration is incorrect".
 */
export function versionManifest(outDir) {
  return readdirSync(outDir).find((name) => /^\d+\.\d+\.\d+\.\d+\.manifest$/.test(name)) ?? null;
}

/** The files outDir lacks, relative to it; empty when it can be packaged. */
export function missingRuntime(outDir) {
  const missing = RUNTIME_FILES.filter((rel) => !existsSync(join(outDir, ...rel.split("/"))));
  if (!versionManifest(outDir)) missing.push("<version>.manifest");
  return missing;
}

function walk(dir) {
  let files = 0;
  let bytes = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      const inner = walk(path);
      files += inner.files;
      bytes += inner.bytes;
    } else {
      files += 1;
      bytes += statSync(path).size;
    }
  }
  return { files, bytes };
}

export async function main(argv) {
  const { flags } = parseArgs(argv, { switches: [] });
  const root = treeRoot(flags);
  const outRel = typeof flags.get("out") === "string" ? flags.get("out") : "out/NoComp";
  const out = resolve(join(srcDir(root), outRel));
  const dest = typeof flags.get("dest") === "string" ? resolve(flags.get("dest")) : join(repoRoot, DEFAULT_DEST);
  const host =
    typeof flags.get("host") === "string"
      ? resolve(flags.get("host"))
      : join(repoRoot, "target", "release", HOST_BINARY);

  if (!existsSync(join(out, "chrome.exe"))) {
    console.error(fail(`no browser at ${out}; run node browser/tools/build.mjs --release first.`));
    return 1;
  }
  const missing = missingRuntime(out);
  if (missing.length) {
    console.error(fail(`${outRel} lacks files a packaged browser needs: ${missing.join(", ")}`));
    return 1;
  }
  const missingDirs = RUNTIME_DIRS.filter((dir) => !existsSync(join(out, dir)));
  if (missingDirs.length) {
    console.error(fail(`${outRel} lacks runtime folders: ${missingDirs.join(", ")}`));
    return 1;
  }
  if (!existsSync(host)) {
    console.error(fail(`no release host at ${host}; run pnpm browser:host first.`));
    return 1;
  }
  // A host older than the crates it links would ship beside a newer browser and
  // behave like neither build (docs/browser-host.md, "The host is built from
  // this tree"). The folder is not packaged with a stale host.
  const freshness = hostFreshness(host);
  if (!freshness.fresh && freshness.newest) {
    console.error(
      fail(`the release host ${host} is older than ${freshness.newest.path}; run pnpm browser:host first.`),
    );
    return 1;
  }

  if (existsSync(dest)) rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });

  step(`copying ${bold(outRel)} into ${bold(dest)}`);
  for (const rel of RUNTIME_FILES) {
    const parts = rel.split("/");
    const to = join(dest, ...parts);
    mkdirSync(dirname(to), { recursive: true });
    cpSync(join(out, ...parts), to);
  }
  const manifest = versionManifest(out);
  cpSync(join(out, manifest), join(dest, manifest));
  for (const dir of RUNTIME_DIRS) {
    cpSync(join(out, dir), join(dest, dir), { recursive: true });
  }
  step(`adding ${bold(HOST_BINARY)} beside chrome.exe`);
  cpSync(host, join(dest, HOST_BINARY));

  writeFileSync(
    join(dest, "README.txt"),
    [
      "Hook Browser (packaged folder)",
      "",
      "Run chrome.exe. Its own hook-host.exe sits beside it: the browser starts the",
      "host itself when no Hook channel is answering, and the host exits with the",
      "browser. No installer and no other Hook product is needed for this folder to run.",
      "",
      "Your data lives under %APPDATA%\\app.hook.browser; the shared account file is",
      "%USERPROFILE%\\.hook\\account.json. Keep the folder together: the browser reads",
      "chrome.dll and the paks from beside chrome.exe, and the host from the same place.",
      "",
    ].join("\r\n"),
  );

  const { files, bytes } = walk(dest);
  const size = (bytes / 1048576).toFixed(1);
  console.log();
  console.log(`${ok("Packaged.")} ${dest} (${files} files, ${size} MB)`);
  console.log(`  ${bold("chrome.exe")} and ${bold(HOST_BINARY)} are beside each other.`);
  console.log(`  Check it: node browser/tools/smoke.mjs --chrome "${join(dest, "chrome.exe")}" --host`);
  console.log("  (a Hook app may be running: the browser still starts its own host and this check proves it).");
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
