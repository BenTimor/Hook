import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { browserDir, hostFreshness, parseArgs, parseChromeVersion, parsePinnedTag, parseSeries, requiredSdkVersion } from "./lib.mjs";
import { buildConfig, staleHostProblem } from "./build.mjs";
import { HOST_BINARY, RUNTIME_FILES, missingRuntime } from "./package.mjs";
import { listFiles, inspectOverlay, overlayCopies } from "./verify.mjs";
import { adoptionProblems, analyseNetLog, componentsProblems, hostBinaryFor, matrixPlan, parseComponentsPage, singletonProblems } from "./smoke.mjs";

function workspace() {
  return mkdtempSync(join(tmpdir(), "hook-browser-"));
}

// --------------------------------------------------------------- browser/VERSION --

test("a pinned tag is four numbers and nothing else", () => {
  assert.equal(parsePinnedTag("159.0.8154.13\n"), "159.0.8154.13");
  assert.equal(parsePinnedTag("  159.0.8154.13  "), "159.0.8154.13");
});

test("a malformed pin is rejected instead of reaching gclient", () => {
  // `gclient config ...@159` would silently check out a branch head, so the
  // tools refuse anything that is not a tag.
  for (const bad of ["159", "159.0", "159.0.8154", "v159.0.8154.13", "", "159.0.8154.13-rc1"]) {
    assert.throws(() => parsePinnedTag(bad), /Chromium tag/, `accepted ${JSON.stringify(bad)}`);
  }
});

// ------------------------------------------------------------- chrome/VERSION --

const CHROME_VERSION = ["MAJOR=159", "MINOR=0", "BUILD=8154", "PATCH=13"].join("\n");

test("the checkout's own version is read from chrome/VERSION", () => {
  assert.equal(parseChromeVersion(CHROME_VERSION), "159.0.8154.13");
  assert.equal(parseChromeVersion(`${CHROME_VERSION}\r\n`), "159.0.8154.13");
});

test("a chrome/VERSION without all four fields is an error, not a wrong answer", () => {
  assert.throws(() => parseChromeVersion("MAJOR=159\nMINOR=0\nBUILD=8154"), /PATCH/);
});

test("the SDK the tree pins comes from the tree", () => {
  const root = workspace();
  mkdirSync(join(root, "src", "build"), { recursive: true });
  writeFileSync(
    join(root, "src", "build", "vs_toolchain.py"),
    "TOOLCHAIN_HASH = '3bfcb536c8'\nSDK_VERSION = '10.0.28000.0'\n",
  );
  assert.equal(requiredSdkVersion(root), "10.0.28000.0");
  assert.equal(requiredSdkVersion(join(root, "elsewhere")), null);
});

// ------------------------------------------------------------------- patches --

test("series ignores comments and blank lines", () => {
  const series = parseSeries("# title\n\n0001-one.patch\n  0002-two.patch  \n");
  assert.deepEqual(
    series.map((entry) => entry.file),
    ["0001-one.patch", "0002-two.patch"],
  );
});

// ---------------------------------------------------------------- host --
//
// `hook-host` is a second binary beside the browser, built from crates the
// browser build does not see change. A host older than the crates it links is
// the incident docs/browser-host.md ("The host is built from this tree") names:
// the browser launches it as if it were the same build.

test("a host binary older than a crate it links is stale; a rebuilt one is fresh", () => {
  const root = workspace();
  const host = join(root, "hook-host.exe");
  writeFileSync(host, "");
  mkdirSync(join(root, "crates", "hook-host", "src"), { recursive: true });
  mkdirSync(join(root, "crates", "hook-core", "src"), { recursive: true });
  writeFileSync(join(root, "Cargo.toml"), "");
  writeFileSync(join(root, "Cargo.lock"), "");
  const manifest = join(root, "crates", "hook-host", "src", "main.rs");
  const core = join(root, "crates", "hook-core", "src", "channel.rs");
  writeFileSync(manifest, "");
  writeFileSync(core, "");

  const built = new Date("2026-12-24T13:40:00Z");
  const before = new Date(built.getTime() - 60000);
  for (const file of [join(root, "Cargo.toml"), join(root, "Cargo.lock"), manifest, core]) {
    utimesSync(file, before, before);
  }
  utimesSync(host, built, built);
  assert.equal(hostFreshness(host, root).fresh, true);

  // A change in hook-core — a crate hook-host links but does not contain — is
  // what makes the host stale even though hook-host's own file did not move.
  const changed = new Date(built.getTime() + 60000);
  utimesSync(core, changed, changed);
  const stale = hostFreshness(host, root);
  assert.equal(stale.fresh, false);
  assert.equal(stale.newest.path, "crates/hook-core/src/channel.rs");
  assert.ok(Math.abs(stale.newest.mtime - changed.getTime()) < 2);
  assert.match(staleHostProblem(host, root), new RegExp("crates/hook-core/src/channel\\.rs.*pnpm browser:host"));

  // A binary that is not there is not fresh either, and has no stale file to name.
  assert.equal(hostFreshness(join(root, "missing.exe"), root).missing, true);
  assert.equal(staleHostProblem(join(root, "missing.exe"), root), "");
});

test("the lifecycle checks find the hook-host the browser would launch", () => {
  const root = workspace();
  const chromeDir = join(root, "out", "Dev");
  mkdirSync(chromeDir, { recursive: true });
  const chromeExe = join(chromeDir, "chrome.exe");
  writeFileSync(chromeExe, "");
  // The image name is the platform's: hook-host.exe on Windows, hook-host elsewhere.
  const fromTarget = join(root, "target", "release", HOST_BINARY);
  mkdirSync(join(root, "target", "release"), { recursive: true });
  writeFileSync(fromTarget, "");
  // args.gn is what build.mjs writes: the path of the binary the browser starts.
  writeFileSync(
    join(chromeDir, "args.gn"),
    `hook_host_path = "${fromTarget.replaceAll("\\", "/")}"\n`,
  );
  // args.gn carries forward slashes (as build.mjs writes it); the same file either way.
  assert.equal(resolve(hostBinaryFor(chromeExe, new Map())), resolve(fromTarget));
  // A packaged browser: the host beside chrome.exe wins.
  const beside = join(chromeDir, HOST_BINARY);
  writeFileSync(beside, "");
  assert.equal(resolve(hostBinaryFor(chromeExe, new Map())), resolve(beside));
});

// W1's invariant: a second host on a live shared folder exits 0, says why on
// stderr, and writes nothing — the live host's descriptor is what the browser
// must keep talking to.
test("a second hook-host must leave the live descriptor exactly as it was", () => {
  const descriptor = '{"port":1,"token":"t","pid":100}';
  const said = "hook-host: Hook Browser's host is already running (pid 100, channel http://127.0.0.1:1); not starting a second one\n";
  assert.deepEqual(
    singletonProblems({ before: descriptor, after: descriptor, code: 0, stderr: said }),
    [],
  );
  assert.match(
    singletonProblems({ before: descriptor, after: descriptor, code: 1, stderr: said })[0],
    /exited 1, not 0/,
  );
  assert.match(
    singletonProblems({ before: descriptor, after: descriptor, code: 0, stderr: "  " }).join(" "),
    /nothing to stderr/,
  );
  assert.match(
    singletonProblems({ before: descriptor, after: '{"port":2,"token":"u","pid":200}', code: 0, stderr: said }).join(" "),
    /replaced the live descriptor/,
  );
  assert.match(
    singletonProblems({ before: null, after: descriptor, code: 0, stderr: said }).join(" "),
    /no descriptor existed/,
  );
});

test("an adopted host is kept and no second hook-host is started beside it", () => {
  assert.deepEqual(
    adoptionProblems({ hostPid: 100, descriptor: { pid: 100, port: 1 }, launched: 0 }),
    [],
  );
  assert.match(
    adoptionProblems({ hostPid: 100, descriptor: { pid: 200 }, launched: 0 })[0],
    /replaced the running host \(pid 100\)/,
  );
  assert.match(adoptionProblems({ hostPid: 100, descriptor: null, launched: 0 })[0], /no descriptor/);
  assert.match(
    adoptionProblems({ hostPid: 100, descriptor: { pid: 100 }, launched: 1 })[0],
    /started 1 hook-host/,
  );
});

// ------------------------------------------------------------ overlay rule --

test("an overlay file that upstream already has is a copy", () => {
  // This is the rule that keeps the overlay from becoming a merged fork: the
  // only allowed overlap is our own namespace, which //hook resolves to.
  const files = ["hook/browser/tab_model.cc", "hook/browser/README.md", "chrome/browser/tab_strip.cc", "build/config/win/x.gni"];
  const upstream = new Set(["chrome/browser/tab_strip.cc", "build/config/win/x.gni"]);
  assert.deepEqual(overlayCopies(files, (rel) => upstream.has(rel)), [
    "chrome/browser/tab_strip.cc",
    "build/config/win/x.gni",
  ]);
});

test("a new path is never reported as a copy", () => {
  assert.deepEqual(overlayCopies(["hook/a.cc", "build/config/win/hook.gni"], () => false), []);
});

test("overlay files are listed as sorted POSIX paths", () => {
  const dir = workspace();
  mkdirSync(join(dir, "hook", "browser"), { recursive: true });
  writeFileSync(join(dir, "hook", "browser", "tab_model.cc"), "");
  writeFileSync(join(dir, "hook", "README.md"), "");
  assert.deepEqual(listFiles(dir), ["hook/README.md", "hook/browser/tab_model.cc"]);
  assert.deepEqual(listFiles(join(dir, "missing")), []);
});

// `browser/overlay/src` mirrors the checkout's `src`, so the comparison has to
// start there. Walking `browser/overlay` compares against `src/src/...` instead
// and silently never finds a copy — which is the one failure this check exists
// for.
test("the overlay is compared from overlay/src, not from the overlay root", () => {
  const overlaySrc = join(workspace(), "overlay", "src");
  const src = join(workspace(), "chromium", "src");
  mkdirSync(join(overlaySrc, "hook"), { recursive: true });
  mkdirSync(join(overlaySrc, "chrome", "browser"), { recursive: true });
  mkdirSync(join(src, "chrome", "browser"), { recursive: true });
  writeFileSync(join(overlaySrc, "hook", "tab_model.cc"), "");
  writeFileSync(join(overlaySrc, "chrome", "browser", "tab_strip.cc"), "");
  writeFileSync(join(src, "chrome", "browser", "tab_strip.cc"), "");

  const { files, copies } = inspectOverlay(overlaySrc, src);
  assert.deepEqual(files, ["chrome/browser/tab_strip.cc", "hook/tab_model.cc"]);
  assert.deepEqual(copies, ["chrome/browser/tab_strip.cc"]);
});

// --------------------------------------------------------------------- argv --

test("flags parse as --name value, --name=value and --switch", () => {
  const { flags, rest } = parseArgs(["--root", "C:\\Dev\\cr", "--jobs=2", "--gen-only", "add", "slug"], {
    switches: ["gen-only"],
  });
  assert.equal(flags.get("root"), "C:\\Dev\\cr");
  assert.equal(flags.get("jobs"), "2");
  assert.equal(flags.get("gen-only"), true);
  assert.deepEqual(rest, ["add", "slug"]);
});

test("everything after -- is a path, even if it looks like a flag", () => {
  const { flags, rest } = parseArgs(["add", "my-fix", "--", "--weird-name.cc", "b.cc"]);
  assert.equal(flags.has("weird-name.cc"), false);
  assert.deepEqual(rest, ["add", "my-fix", "--weird-name.cc", "b.cc"]);
});

// --no-google is only worth having if it can fail: a check that passes because it
// read nothing, or because it stopped looking, is worse than no check.
test("the Google traffic check separates the updater, preconnects and content", () => {
  const log = [
    '{"params":{"request_info":{"url":"https://update.googleapis.com/service/update2/json"}}}',
    '{"params":{"is_preconnect":true,"url":"https://www.google.com/"}}',
    '{"params":{"request_info":{"url":"https://fonts.gstatic.com/s/googlesans/x.woff2"}}}',
    '{"params":{"request_info":{"url":"https://example.com/fine"}}}',
  ].join(",");
  const traffic = analyseNetLog(log);
  assert.equal(traffic.urls, 4);
  assert.deepEqual([...traffic.allowed.keys()], ["update.googleapis.com"]);
  assert.deepEqual([...traffic.preconnects.keys()], ["www.google.com"]);
  assert.deepEqual(traffic.forbidden, ["https://fonts.gstatic.com/s/googlesans/x.woff2"]);
});

test("an empty net log proves nothing and is reported as such", () => {
  assert.equal(analyseNetLog("").urls, 0);
});

test("a preconnect to Google is not a fetch", () => {
  const traffic = analyseNetLog('{"params":{"is_preconnect":true,"url":"https://www.google.com/search/warmup.html"}}');
  assert.deepEqual(traffic.forbidden, []);
  assert.deepEqual([...traffic.preconnects.keys()], ["www.google.com"]);
});

// --all: the matrix has to be a plan, not a list of flags in a README, and the two
// checks that depend on each other have to say so instead of quietly passing.
test("the matrix runs both sign-in states, the sandbox and both halves of the channel", () => {
  const quiet = matrixPlan({ channelAlive: false });
  assert.deepEqual(
    quiet.map((check) => check.name),
    [
      "a plain launch",
      "the surfaces",
      "signed out",
      "signed in",
      "the sandbox",
      "a dialog",
      "its own host",
      "the channel",
    ],
  );
  const states = quiet.filter((check) => check.argv.includes("--signin-state")).map((check) => check.argv.join(" "));
  assert.deepEqual(states, ["--signin-state out", "--signin-state in --components"]);
  const surfaces = quiet.find((check) => check.name === "the surfaces");
  for (const flag of ["--side-panel", "--newtab", "--codecs", "--no-google"]) {
    assert.ok(surfaces.argv.includes(flag), `${flag} is in the shared launch`);
  }
  // The sandbox check publishes the browser's own descriptor, so another
  // product's host answering does not stand in its way; only Hook Browser's own
  // host owns that file.
  const sandbox = (plan) => plan.find((check) => check.name === "the sandbox");
  assert.equal(sandbox(quiet).skip, null);
  assert.ok(sandbox(quiet).argv.includes("--code"));
  assert.equal(sandbox(matrixPlan({ channelAlive: true, channelProduct: "chat" })).skip, null);
  assert.match(
    sandbox(matrixPlan({ channelAlive: true, channelProduct: "chat", ownHost: true })).skip,
    /publishes that descriptor/,
  );
  // The dialog check publishes the same descriptor, so the same rule applies.
  const dialog = (plan) => plan.find((check) => check.name === "a dialog");
  assert.ok(dialog(quiet).argv.includes("--dialogs"));
  assert.equal(dialog(quiet).skip, null);
  assert.match(
    dialog(matrixPlan({ channelAlive: true, channelProduct: "chat", ownHost: true })).skip,
    /publishes that descriptor/,
  );
});

test("another product answering does not skip the launch check, and only the own host answers it", () => {
  const quiet = matrixPlan({ channelAlive: false });
  const app = matrixPlan({ channelAlive: true, channelProduct: "chat" });
  const own = matrixPlan({ channelAlive: true, channelProduct: "chat", ownHost: true });
  const host = (plan) => plan.find((check) => check.name === "its own host");
  const channel = (plan) => plan.find((check) => check.name === "the channel");
  assert.equal(host(quiet).skip, null);
  // The whole point of the rule: the chat app answers /health, the browser must
  // still launch its own host — that one owns the tabs.
  assert.equal(
    host(app).skip,
    null,
    "a chat app answering must not skip the launch check",
  );
  assert.match(host(own).skip, /already answering/);
  assert.equal(channel(app).skip, null);
  assert.match(channel(quiet).skip, /start the Hook app/);
  assert.match(channel(matrixPlan({ channelAlive: false, ownHost: true })).skip, /own host/);
  // Every check either runs or explains itself: a silent skip reads as a pass.
  for (const check of [...quiet, ...app, ...own]) {
    assert.ok(check.skip !== undefined, `${check.name} has a skip answer`);
    if (check.skip === null) assert.ok(check.argv.length >= 0);
  }
});

// The allowlist is only a claim until something reads it back. `chrome://components`
// is that something, and the parse has to survive the page's own noise ("Components
// (23)", "Status - New collection", the per-row buttons).
test("the components page yields names, not its furniture", () => {
  const page = [
    "Components",
    "Components (2)",
    "CRLSet - Version: 0.0.0.0",
    "Status - New collection",
    "Check for update",
    "File Type Policies - Version: 1.2.3.4",
    "Status - Up-to-date",
  ].join("\n");
  assert.deepEqual(parseComponentsPage(page), ["CRLSet", "File Type Policies"]);
  assert.deepEqual(parseComponentsPage(""), []);
});

test("the signed-in launch is the one that proves the component allowlist", () => {
  const signedIn = matrixPlan({ channelAlive: false }).find((check) => check.name === "signed in");
  assert.ok(signedIn.argv.includes("--components"), "the components check runs signed in, where the gate lets a chrome:// page load");
});

// The tripwire has to bite in both directions, or it is decoration.
test("the allowlist check fails on a stray component and on a missing one", () => {
  assert.deepEqual(componentsProblems(["CRLSet", "PKI Metadata", "File Type Policies"]), []);
  assert.deepEqual(
    componentsProblems(["CRLSet", "PKI Metadata", "File Type Policies", "PKI Metadata Fastpush"]),
    [],
    "the fastpush half of PKI metadata is allowed",
  );
  const stray = componentsProblems(["CRLSet", "PKI Metadata", "File Type Policies", "Optimization Hints"]);
  assert.equal(stray.length, 1);
  assert.match(stray[0], /Optimization Hints.*not on Hook's allowlist/);
  const missing = componentsProblems(["PKI Metadata", "File Type Policies"]);
  assert.equal(missing.length, 1);
  assert.match(missing[0], /CRLSet.*upstream rename/);
  assert.match(componentsProblems([])[0], /listed nothing/);
});

// ------------------------------------------------------------- build config --

test("--release builds args.release.gn into out/NoComp", () => {
  const config = buildConfig(new Map([["release", true]]));
  assert.equal(config.release, true);
  assert.equal(config.outRel, "out/NoComp");
  assert.match(config.argsFile, /args\.release\.gn$/);
});

test("the dev build keeps out/Dev and args.gn", () => {
  const config = buildConfig(new Map());
  assert.equal(config.release, false);
  assert.equal(config.outRel, "out/Dev");
  assert.match(config.argsFile, /[\\/]args\.gn$/);
});

test("--release refuses out/Dev", () => {
  // out/Dev is the component build the dev loop relinks; a release run must not
  // overwrite its args.gn and quietly turn it into something else.
  assert.throws(() => buildConfig(new Map([["release", true], ["out", "out/Dev"]])), /out\/Dev/);
});

test("args.release.gn is the shipping shape: one image, no DCHECKs, no proprietary codecs", () => {
  const text = readFileSync(join(browserDir, "args.release.gn"), "utf8");
  const value = (name) => text.match(new RegExp(`^\\s*${name}\\s*=\\s*(.+?)\\s*$`, "m"))?.[1];
  assert.equal(value("is_component_build"), "false");
  assert.equal(value("dcheck_always_on"), "false");
  assert.equal(value("proprietary_codecs"), "false");
  assert.equal(value("ffmpeg_branding"), '"Chromium"');
  assert.equal(value("is_component_ffmpeg"), "false");
  assert.equal(value("use_siso"), "false");
  // Per-machine, written by build.mjs into the out directory: never committed.
  assert.equal(/^\s*hook_host_path\s*=/m.test(text), false);
});

// ---------------------------------------------------------------- packaging --

test("a package carries the browser and the host the launcher looks for", () => {
  assert.ok(RUNTIME_FILES.includes("chrome.exe"));
  assert.ok(RUNTIME_FILES.includes("chrome.dll"));
  // The launcher checks for the host beside chrome.exe by this exact name.
  assert.equal(HOST_BINARY, process.platform === "win32" ? "hook-host.exe" : "hook-host");
});

test("packaging names every file the out directory lacks instead of copying half a browser", () => {
  const empty = workspace();
  const missing = missingRuntime(empty);
  assert.equal(missing.length, RUNTIME_FILES.length + 1);
  assert.ok(missing.includes("chrome.exe"));
  assert.ok(missing.includes("<version>.manifest"));
  const complete = workspace();
  for (const rel of RUNTIME_FILES) {
    const path = join(complete, ...rel.split("/"));
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "");
  }
  // chrome.exe's manifest depends on the version assembly beside it.
  writeFileSync(join(complete, "159.0.8154.13.manifest"), "<assembly/>");
  assert.deepEqual(missingRuntime(complete), []);
});
