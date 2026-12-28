#!/usr/bin/env node
/**
 * Generate and build the stock `chrome` target in a synced tree.
 *
 *   node browser/tools/build.mjs [--root C:\Dev\cr] [--out out/Dev] [--target chrome]
 *   node browser/tools/build.mjs --release           # args.release.gn into out/NoComp
 *   node browser/tools/build.mjs --gen-only          # just gn gen
 *
 * `browser/args.gn` is copied into the build directory first, so the dev
 * configuration is one file in the repository rather than a flag someone has to
 * remember. Symbol levels are part of it on purpose: changing them after the
 * first build forces a full recompile.
 *
 * `--release` does the same with `browser/args.release.gn` into `out/NoComp` —
 * the non-component, DCHECK-off, codec-off configuration a shipped browser has
 * (README, "A non-component build"). A release build needs the release
 * `hook-host` (`pnpm browser:host`); it will not quietly launch a debug one.
 *
 * Build `chrome`, never `all` — `all` drags in every test binary.
 *
 * Before ninja runs, two generated files are refreshed: the dock bundle from
 * `browser/ui/` (Vite, about half a second) and the greeting catalog copied from
 * `packages/chat/src/greeting.ts` for the new tab page. Both are not committed;
 * `build_webui` can only pack files that exist in the source tree, and GN cannot
 * express "this output depends on node_modules", so this wrapper is the one
 * place that keeps the two halves in step.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  browserDir,
  repoRoot,
  bold,
  depotToolsBin,
  detectVisualStudio,
  fail,
  findDepotTools,
  hostFreshness,
  note,
  ok,
  parseArgs,
  readPinnedTag,
  run,
  sdkStatus,
  srcDir,
  step,
  treeRoot,
} from "./lib.mjs";

const DEV_ARGS_FILE = join(browserDir, "args.gn");
const RELEASE_ARGS_FILE = join(browserDir, "args.release.gn");
const DEV_OUT = "out/Dev";
const RELEASE_OUT = "out/NoComp";

/**
 * Which configuration a run builds: dev (`args.gn` into `out/Dev`) or release
 * (`args.release.gn` into `out/NoComp`). `--release` must never share
 * `out/Dev`: that directory is the component build the dev loop relinks.
 */
export function buildConfig(flags) {
  const release = flags.get("release") === true;
  const explicitOut = typeof flags.get("out") === "string" ? flags.get("out") : null;
  const outRel = explicitOut ?? (release ? RELEASE_OUT : DEV_OUT);
  if (release && outRel === DEV_OUT) {
    throw new Error("--release cannot build into out/Dev; that directory belongs to the dev build");
  }
  return { release, outRel, argsFile: release ? RELEASE_ARGS_FILE : DEV_ARGS_FILE };
}

/**
 * Where the browser should start its Hook host from (`docs/browser-host.md`,
 * "Starting it").
 *
 * A packaged browser finds `hook-host.exe` beside itself and never reads this. A dev
 * tree has no such file, so the path to the workspace's `hook-host` binary is
 * written into the build directory's `args.gn` — computed per machine rather
 * than committed, because `browser/args.gn` and `browser/args.release.gn` have to
 * stay the same files on every checkout. It is resolved once, at build time,
 * which is what keeps the launcher from ever executing a path a page or the
 * environment named; an absent binary just means the browser says it cannot
 * start a host.
 *
 * `release` only accepts the release binary: a release-shaped browser launching
 * a debug host would be a surprise, and `pnpm browser:host` builds the one that
 * ships. Returns "" when no usable binary exists; the caller decides whether
 * that is an error (release) or just "no host" (dev).
 */
export function hostBinary(release) {
  // Release first: that is the binary `pnpm app:build` leaves behind, and it is
  // the one that behaves like an installed product's. A debug build works too
  // for the dev build — the browser names the host's data folder when it launches
  // it, so a `%APPDATA%\hook-dev\` build still publishes where the browser looks.
  // `crates/hook-host` shares the workspace's target directory, so both kinds sit
  // beside the products' binaries.
  const base = join(browserDir, "..", "target");
  return (
    (release ? ["release"] : ["release", "debug"])
      .map((kind) =>
        join(base, kind, process.platform === "win32" ? "hook-host.exe" : "hook-host"),
      )
      .find((candidate) => existsSync(candidate)) ?? ""
  );
}

export function hostArg(release) {
  const binary = hostBinary(release);
  if (!binary) return "";
  const slash = resolve(binary).replaceAll("\\", "/");
  return `\n# written by browser/tools/build.mjs: the browser starts this host itself\nhook_host_path = "${slash}"\n`;
}

/**
 * Why a host binary cannot be named in the build: empty when it can.
 *
 * A host built from another tree is the incident of docs/browser-host.md ("The
 * host is built from this tree"): the browser launches it beside the newer
 * browser, and the two disagree about routes the browser was built to call. The
 * rule is the binary's mtime against every source it links, so the answer is to
 * rebuild it (`pnpm browser:host`) rather than to touch a timestamp.
 */
export function staleHostProblem(hostPath, root = repoRoot) {
  const report = hostFreshness(hostPath, root);
  if (report.missing || !report.newest || report.fresh) return "";
  return `${hostPath} is older than ${report.newest.path}; run pnpm browser:host first.`;
}

export async function main(argv) {
  const { flags } = parseArgs(argv, { switches: ["gen-only", "release"] });
  const root = treeRoot(flags);
  let config;
  try {
    config = buildConfig(flags);
  } catch (error) {
    console.error(fail(error.message));
    return 1;
  }
  const { release, outRel, argsFile } = config;
  const target = flags.get("target") ?? "chrome";
  const genOnly = flags.get("gen-only") === true;

  const src = srcDir(root);
  if (!existsSync(join(src, "chrome", "VERSION"))) {
    console.error(fail(`${src} is not a Chromium checkout. Run node browser/tools/sync.mjs first.`));
    return 1;
  }

  const sdk = sdkStatus(root);
  if (process.platform === "win32" && sdk.required) {
    if (!sdk.hasHeaders) {
      console.error(fail(`Chromium ${readPinnedTag()} requires Windows SDK ${sdk.required}; not found at ${sdk.include}.`));
      console.error("  winget install Microsoft.WindowsSDK." + sdk.required.replace(/\.0$/, ""));
      return 1;
    }
    if (!sdk.hasDebuggers) {
      console.error(fail(`SDK ${sdk.required} is installed without "Debugging Tools for Windows"; gn gen needs dbghelp.dll.`));
      return 1;
    }
  }

  // A release build's host path is required, not best-effort: check it before
  // any work starts, so a missing `pnpm browser:host` fails in a second rather
  // than after the bundle and gn gen.
  const host = hostArg(release);
  if (release && host === "") {
    console.error(fail("a release build needs the release hook-host, and none is built; run pnpm browser:host first."));
    return 1;
  }
  // A binary that exists but predates the crates it links is the same problem as
  // no binary at all, only quieter: fail before the bundle and gn gen spend time.
  if (host !== "") {
    const stale = staleHostProblem(hostBinary(release));
    if (stale) {
      console.error(fail(`the hook-host this build would launch is stale: ${stale}`));
      return 1;
    }
  }

  // The bundle before the build: `build_webui` packs `panel.mjs` as a static file
  // and ninja cannot generate it (build_webui resolves static files against the
  // source tree, and GN cannot list node_modules as inputs). Vite takes under a
  // second, so this runs every time rather than trying to be clever about it.
  if (!existsSync(join(repoRoot, "node_modules", "vite"))) {
    console.error(fail("node_modules has no vite; run pnpm install."));
    return 1;
  }
  step("bundling the dock");
  const bundle = await run(
    process.execPath,
    [
      join(browserDir, "tools", "bundle.mjs"),
      "--out",
      join(browserDir, "overlay", "src", "hook", "resources"),
    ],
    { cwd: repoRoot },
  );
  if (bundle.code !== 0) {
    console.error(fail("the dock bundle failed to build"));
    return 1;
  }
  // Vite's exit is not always the end of its handle on Windows: a scanner or the
  // esbuild service can hold the new file for a moment, and ninja's first reader
  // then fails with a sharing violation. Reading it once here is the cheapest
  // way to wait that out.
  {
    const bundlePath = join(browserDir, "overlay", "src", "hook", "resources", "panel.mjs");
    for (let attempt = 0; ; attempt++) {
      try {
        readFileSync(bundlePath, { encoding: "utf8", flag: "r" });
        break;
      } catch (failure) {
        if (attempt >= 20) {
          console.error(fail(`the dock bundle is unreadable: ${failure.message}`));
          return 1;
        }
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
      }
    }
  }

  // The greeting is one catalog for every product. Chromium's WebUI pipeline
  // compiles TypeScript but cannot import from `packages/`, so the new tab page
  // gets a copy of the shared module beside it. Unlike the bundle this is a
  // verbatim copy: the same selection logic and rotation, not a second version.
  step("copying the greeting catalog");
  copyFileSync(
    join(repoRoot, "packages", "chat", "src", "greeting.ts"),
    join(browserDir, "overlay", "src", "hook", "resources", "greeting.generated.ts"),
  );

  // The ad/tracker ruleset: EasyList and EasyPrivacy are committed as text, and
  // this compiles them into the one generated C++ blob the browser embeds. Like
  // the bundle it has to exist before `gn gen` reads the source list.
  step("compiling the ad/tracker filter lists");
  const adblock = await run(process.execPath, [join(browserDir, "tools", "adblock.mjs")], { cwd: repoRoot });
  if (adblock.code !== 0) {
    console.error(fail("the ad/tracker filter lists failed to compile"));
    return 1;
  }

  const depotTools = findDepotTools(flags);
  if (!depotTools) {
    console.error(fail("depot_tools not found; pass --depot-tools <dir> or put it on PATH."));
    return 1;
  }

  const env = {
    ...process.env,
    PATH: `${depotTools}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
    DEPOT_TOOLS_WIN_TOOLCHAIN: "0",
  };
  const vs = await detectVisualStudio();
  if (vs) {
    // build/vs_toolchain.py only probes %ProgramFiles% for VS 2022, while
    // BuildTools installs under Program Files (x86); without this override gn
    // reports "No supported Visual Studio can be found".
    env[vs.variable] = vs.path;
  }

  const out = resolve(join(src, outRel));
  mkdirSync(out, { recursive: true });
  const argsGn = readFileSync(argsFile, "utf8") + host;
  writeFileSync(join(out, "args.gn"), argsGn);

  // A directory built by siso keeps a marker that depot_tools' ninja wrapper
  // refuses to build past. The overlay is a Windows junction, which siso's
  // hashfs cannot read, so args.gn pins ninja; clear the marker and say what
  // switching costs. Siso never wrote ninja's build log, so the first ninja
  // build recompiles the tree even though every output is already on disk.
  if (/^\s*use_siso\s*=\s*false\s*$/m.test(argsGn) && existsSync(join(out, ".siso_deps"))) {
    unlinkSync(join(out, ".siso_deps"));
    note(`cleared the siso marker in ${outRel}: switching to ninja recompiles the tree once`);
  }

  const gn = existsSync(join(src, "buildtools", "win", "gn.exe"))
    ? join(src, "buildtools", "win", "gn.exe")
    : depotToolsBin(depotTools, "gn");

  step(`gn gen ${bold(outRel)}`);
  const generated = await run(gn, ["gen", outRel], { cwd: src, env, capture: false, allowFail: true });
  if (generated.code !== 0) {
    console.error(fail("gn gen failed."));
    return generated.code || 1;
  }

  if (genOnly) {
    console.log(`${ok("Generated.")} ${join(out, "args.gn")}`);
    return 0;
  }

  step(`autoninja -C ${bold(outRel)} ${bold(target)}`);
  note("first build is hours; incremental builds are minutes");
  const built = await run(depotToolsBin(depotTools, "autoninja"), ["-C", outRel, target], {
    cwd: src,
    env,
    capture: false,
    allowFail: true,
  });
  if (built.code !== 0) {
    console.error(fail(`build failed (${built.code}).`));
    return built.code || 1;
  }

  const binary = join(out, process.platform === "win32" ? "chrome.exe" : target);
  console.log();
  console.log(`${ok("Built.")} ${binary}`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
