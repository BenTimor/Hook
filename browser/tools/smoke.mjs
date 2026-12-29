#!/usr/bin/env node
/**
 * Check that a built Hook Browser really renders the overlay — and, with
 * `--channel`, that its dock reaches a running Hook app.
 *
 *   node browser/tools/smoke.mjs                       # out/Dev, a temp profile
 *   node browser/tools/smoke.mjs --side-panel          # also the side panel
 *   node browser/tools/smoke.mjs --signin-state out    # the gate refuses, and the
 *                                                    # page draws the shared card
 *   node browser/tools/smoke.mjs --channel             # needs Hook running
 *   node browser/tools/smoke.mjs --dialogs             # a JS dialog in one tab
 *                                                      # is named and answerable,
 *                                                      # and never wedges the queue
 *   node browser/tools/smoke.mjs --codecs              # H.264 and AAC decode,
 *                                                    # claimed and decoded
 *   node browser/tools/smoke.mjs --codecs --media a.mp4  # also that a frame
 *                                                    # came out of a real file
 *   node browser/tools/smoke.mjs --adblock             # the blocker cancels a
 *                                                      # known tracker request
 *   node browser/tools/smoke.mjs --newtab              # the new tab page, and that
 *                                                    # a new tab is ours at all
 *   node browser/tools/smoke.mjs --host                # the browser starts its own
 *                                                    # Hook host when it is not answering,
 *                                                    # adopts a running one, keeps a slow
 *                                                    # request on its host, and hook-host
 *                                                    # is a singleton (the W1 lifecycle
 *                                                    # scenarios, each in a private
 *                                                    # shared folder)
 *   node browser/tools/smoke.mjs --host-lifecycle    # only the four scenarios
 *   node browser/tools/smoke.mjs --host --host-binary <hook-host.exe>
 *   HOOK_SHARED_DIR=<dir> node browser/tools/smoke.mjs  # a shared folder of its own,
 *                                                    # not ~/.hook
 *   node browser/tools/smoke.mjs --no-google          # nothing but the updater
 *                                                    # may talk to Google
 *   node browser/tools/smoke.mjs --shot hook.png       # screenshots too
 *   node browser/tools/smoke.mjs --chrome <path to chrome.exe>
 *   node browser/tools/smoke.mjs --all                 # the whole matrix, one
 *                                                    # launch per configuration
 *
 * `--all` is the command to run after a build and before a build goes out: the
 * flags above are things a person forgets, and a check nobody runs proves
 * nothing. It costs about a minute and a half.
 *
 * Every run passes `--hook-no-host` unless it asks for `--host`: a check must not
 * leave a Hook process behind, and the sign-in gate's seams must not spawn one.
 *
 * It launches the binary with a throwaway profile and the DevTools protocol on a
 * loopback port, opens `chrome://hook`, and reads what the page drew: the tab
 * list from the mojom seam, the dock from the Vite bundle, the composer, one send
 * round trip, the sign-in gate, and — when asked — the side panel and the real
 * conversations of the Hook app that is running on this machine.
 *
 * Run it after a build, never during one: it maps DLLs out of `out/`, and the
 * linker cannot overwrite a file that is mapped.
 *
 * `ws` is the repository's dependency, so this runs from a checkout with
 * `pnpm install` done; nothing here is part of a release.
 */
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import WebSocket from "ws";

import { bold, fail, ok, parseArgs, repoRoot, srcDir, step, treeRoot, warn } from "./lib.mjs";

const PAGE = "chrome://hook/";
const PANEL = "chrome://hook-panel/";

// Declared, so `--all --side-panel` cannot read as `--all=--side-panel`... or as
// `--all` swallowing the next switch. Anything not listed takes a value.
const SWITCHES = [
  "all",
  "side-panel",
  "channel",
  "codecs",
  "components",
  "newtab",
  "host",
  "host-lifecycle",
  "no-google",
  "code",
  "dialogs",
  "adblock",
];

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// ------------------------------------------------------------------ plumbing --

/** Poll `url` until it answers JSON, or give up. */
async function waitFor(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return await response.json();
    } catch {
      // not up yet
    }
    await sleep(250);
  }
  return null;
}

/** A CDP session with just enough of the protocol for these checks. */
function connect(socketUrl) {
  const socket = new WebSocket(socketUrl);
  const pending = new Map();
  const events = [];
  let nextId = 1;

  socket.on("message", (raw) => {
    const message = JSON.parse(String(raw));
    if (message.id && pending.has(message.id)) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
      else entry.resolve(message.result);
      return;
    }
    events.push(message);
  });

  const opened = new Promise((done, bad) => {
    socket.on("open", done);
    socket.on("error", bad);
  });

  const send = (method, params = {}) =>
    new Promise((done, bad) => {
      const id = nextId++;
      pending.set(id, { resolve: done, reject: bad });
      socket.send(JSON.stringify({ id, method, params }));
    });

  const evaluate = async (expression, timeout = 20000) => {
    const result = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      timeout,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? "exception");
    }
    return result.result?.value;
  };

  return { opened, send, evaluate, events, close: () => socket.close() };
}

const problemsOf = (client) =>
  client.events
    .filter(
      (event) =>
        event.method === "Runtime.exceptionThrown" ||
        event.method === "Log.entryAdded" ||
        (event.method === "Runtime.consoleAPICalled" && event.params.type === "error"),
    )
    .map((event) => JSON.stringify(event.params).slice(0, 300));

/**
 * The account file the browser's gate reads, so the check knows what to expect
 * when nothing forces the answer. Only the presence of a token matters.
 *
 * `hook-core`'s `lib::shared_dir`: `%USERPROFILE%\.hook` on Windows — outside
 * `AppData`, out of which an MSIX package's writes are redirected — and below the
 * platform's application-data directory everywhere else.
 */
function sharedDir() {
  // `paths::SharedDir()` in the browser honours this override, so a check that
  // must not touch the machine's own channel — or the Hook Browser that is open
  // on it — can point the browser and the host it launches at a folder of its
  // own.
  if (process.env.HOOK_SHARED_DIR) return process.env.HOOK_SHARED_DIR;
  if (process.platform === "win32") {
    const home = process.env.USERPROFILE;
    return home ? join(home, ".hook") : null;
  }
  const dir =
    process.platform === "darwin"
      ? join(process.env.HOME ?? "", "Library", "Application Support")
      : (process.env.XDG_DATA_HOME ?? join(process.env.HOME ?? "", ".local", "share"));
  return dir ? join(dir, "app.hook") : null;
}

function machineSignedIn() {
  const dir = sharedDir();
  if (!dir) return false;
  const path = join(dir, "account.json");
  if (!existsSync(path)) return false;
  try {
    const account = JSON.parse(readFileSync(path, "utf8"));
    return typeof account?.session?.token === "string" && account.session.token.length > 0;
  } catch {
    return false;
  }
}

// The descriptor a running Hook host publishes (`crates/hook-core/src/channel.rs`).
//
// One file per product, so a Hook app in the tray and the browser's own host can
// run at once: the browser's first, then the products it may fall back to, then
// the single name every build before the split wrote. The order is the browser's
// (`browser/overlay/src/hook/browser/account/hook_paths.cc`).
const DESCRIPTOR_NAMES = [
  "browser-channel.browser.json",
  "browser-channel.chat.json",
  "browser-channel.workspace.json",
  "browser-channel.json",
];

function readDescriptor() {
  return readDescriptors()[0] ?? null;
}

// Every descriptor that exists, in the browser's preference order. The browser
// tries them in turn and uses the first that answers — a host killed while the app
// runs leaves a dead file in front of a live one — so a check that reasons about
// "is a channel answering" has to look past the first name too.
function readDescriptors() {
  const dir = sharedDir();
  if (!dir) return [];
  const found = [];
  for (const name of DESCRIPTOR_NAMES) {
    const path = join(dir, name);
    if (!existsSync(path)) continue;
    try {
      const descriptor = JSON.parse(readFileSync(path, "utf8"));
      if (typeof descriptor?.port === "number" && descriptor.port > 0) {
        found.push({ ...descriptor, file: name });
      }
    } catch {
      // An unreadable file is the browser's problem to report, not this check's.
    }
  }
  return found;
}

// A descriptor outlives a killed host, so "published" is not "running": the
// health route is, exactly as the browser decides it.
async function descriptorAlive(descriptor) {
  if (!descriptor) return null;
  try {
    const health = await (await fetch(`http://127.0.0.1:${descriptor.port}/health`)).json();
    return health?.ok ? health : null;
  } catch {
    return null;
  }
}

// The component updater is an allowlist (`kHookComponentAllowlist`,
// components/component_updater/component_updater_service.cc): the three components
// that carry a security obligation, and nothing else. `chrome://components` is the
// only place that list can be read from outside, so it is where the claim is
// checked -- in both directions:
//
//   - a name that is listed but not allowed is a new Google service arriving on
//     Google's schedule, which is exactly what the allowlist exists to stop;
//   - a required name that is missing is an upstream rename, and a rename fails
//     closed: that component silently stops updating, so CRLSet would stop
//     revoking certificates in a build that otherwise looks healthy.
export const COMPONENTS_REQUIRED = ["CRLSet", "PKI Metadata", "File Type Policies"];
export const COMPONENTS_ALLOWED = [
  ...COMPONENTS_REQUIRED,
  "PKI Metadata Fastpush",
  // Listed only once the licence is signed and the CDM is on the allowlist.
  "Widevine Content Decryption Module",
];

/** `chrome://components` as names: "CRLSet - Version: 0.0.0.0" is CRLSet. */
export function parseComponentsPage(text) {
  return String(text)
    .split("\n")
    .map((line) => /^(.*) - Version: /.exec(line.trim()))
    .filter(Boolean)
    .map((match) => match[1].trim());
}

/** What is wrong with a `chrome://components` listing, if anything is. */
export function componentsProblems(listed) {
  if (listed.length === 0) {
    return ["chrome://components listed nothing, so the allowlist was not proven"];
  }
  const problems = [];
  for (const name of COMPONENTS_REQUIRED) {
    if (!listed.includes(name)) {
      problems.push(`chrome://components no longer lists "${name}": an upstream rename stopped a security component silently`);
    }
  }
  for (const name of listed) {
    if (!COMPONENTS_ALLOWED.includes(name)) {
      problems.push(`chrome://components lists "${name}", which is not on Hook's allowlist`);
    }
  }
  return problems;
}

// --no-google: what a fresh profile talks to Google about, from the browser's own
// net log. The point is not to whitelist today's traffic once, it is to fail the
// day a new piece of Chromium phones home — the NTP component extension, the AI
// mode eligibility check and the search prewarm were all found that way.
//
// The name is historical and the browser is not anti-Google: the rule is that no
// traffic arrives without a decision, and Translate — a feature people use — is
// deliberately not on this list's business at all, since it only talks when asked
// (docs/browser-branding.md, "What this work is for"). An entry here is a cost we
// accepted, with the reason written beside it.
//
// Allowed, each with the reason it is still here; anything else that resolves to a
// Google host fails the run. Preconnects are allowed and reported: no request
// carries content on one, and they follow the default search engine.
export const GOOGLE_ALLOWED = new Map([
  ["update.googleapis.com", "the component updater, narrowed to CRLSet, PKI metadata and file-type policies (docs/browser-branding.md)"],
  ["clients2.google.com", "the component updater's clock"],
  ["edgedl.me.gvt1.com", "the component updater's payloads"],
  ["dns.google", "the machine's resolver; the browser did not pick it"],
]);

const GOOGLE_HOST = /(^|\.)(google|gstatic|googleapis|gvt1|ggpht|googleusercontent|googlevideo|youtube)\.[a-z0-9.-]+$/i;

export function analyseNetLog(text) {
  const allowed = new Map();
  const preconnects = new Map();
  const forbidden = [];
  let urls = 0;
  for (const match of text.matchAll(/"url":"(https?:\/\/[^"]+)"/g)) {
    urls += 1;
    let host;
    try {
      host = new URL(match[1]).hostname;
    } catch {
      continue;
    }
    if (!GOOGLE_HOST.test(host) && host !== "google.com") continue;
    // `is_preconnect` belongs to the event that carries the url, so look back only
    // as far as that event's own `"params":` — a lookbehind of a fixed size picks
    // up the previous event's preconnect and calls a real fetch a preconnect.
    const paramsStart = text.lastIndexOf('"params":', match.index);
    const isPreconnect = text.slice(Math.max(0, paramsStart), match.index).includes('"is_preconnect":true');
    if (GOOGLE_ALLOWED.has(host)) {
      allowed.set(host, (allowed.get(host) ?? 0) + 1);
    } else if (isPreconnect) {
      preconnects.set(host, (preconnects.get(host) ?? 0) + 1);
    } else {
      forbidden.push(match[1].length > 140 ? `${match[1].slice(0, 140)}…` : match[1]);
    }
  }
  return { urls, allowed, preconnects, forbidden };
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (failure) {
    // EPERM is a process that exists and is not ours to signal.
    return failure?.code === "EPERM";
  }
}

/** A local page the gate can either reach or refuse; no network involved. */
function probeServer() {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end("<!DOCTYPE html><title>gate probe</title><p>reached");
  });
  return new Promise((done) => {
    server.listen(0, "127.0.0.1", () => done(server));
  });
}

async function screenshot(client, path, target) {
  if (!path || !client) return;
  try {
    await client.send("Page.bringToFront").catch(() => {});
    await sleep(300);
    let image;
    try {
      image = await client.send("Page.captureScreenshot", { format: "png", ...target });
    } catch {
      image = await client.send("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: true,
        ...target,
      });
    }
    writeFileSync(path, Buffer.from(image.data, "base64"));
    console.log(`    screenshot: ${path}`);
  } catch (failure) {
    console.error(warn(`screenshot skipped: ${String(failure).slice(0, 120)}`));
  }
}

// ------------------------------------------------------- the sandbox check --
//
// `--code` proves the browser is a machine a chat can send a script to: the host
// queues one, the browser hands it to a page, the page runs it in a Worker, every
// API call comes back over the channel, and the answer returns to the host.
//
// There is no signed-in Hook and no model in that sentence, so there is none in
// this check either: a fake host serves the handful of routes the browser uses
// (`crates/hook-core/src/channel.rs`), and the script it queues is a case from
// `crates/hook-code/tests/conformance.json` — the table both other sandboxes are
// held to. The same value, the same stdout and the same error kind are asserted
// here as in `cargo test -p hook-code` and `pnpm test:sandbox`.

const CODE_CASES = [
  // A host call, its answer, a value and a line of output.
  "awaits a call, filters a typed array and logs what it kept",
  // A refusal: the envelope the script catches, from the host that refused it.
  "a refused host call is a host error the model can read",
  // Both output streams, which is the one place a browser and QuickJS could
  // quietly differ.
  "warn and error go to stderr, log and info to stdout",
];

function conformanceTable() {
  // The table is the repository's, not the checkout's: it is the contract between
  // this sandbox and the two in `crates/hook-code`.
  const candidates = [join(repoRoot, "crates", "hook-code", "tests", "conformance.json")];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * A host that asks for scripts, and nothing else.
 *
 * The descriptor goes where the browser looks for its own host
 * (`browser-channel.browser.json`), and any file already there is put back when
 * the check ends: a killed Hook leaves one behind, and deleting it would be this
 * check tidying up after somebody else's crash.
 */
async function startCodeHost(root) {
  const table = conformanceTable();
  if (!table) {
    console.error(fail("no crates/hook-code/tests/conformance.json; run this from the repo."));
    return null;
  }
  const cases = CODE_CASES.map((name) => table.cases.find((entry) => entry.name === name));
  if (cases.some((entry) => !entry)) {
    console.error(fail(`the conformance table has no case named one of: ${CODE_CASES.join(" / ")}`));
    return null;
  }

  const tasks = cases.map((entry, index) => ({
    id: `code${index + 1}`,
    entry,
    task: {
      id: `code${index + 1}`,
      op: "run",
      request: {
        source: entry.source,
        prefix_len: entry.prefix_len,
        limits: entry.limits ?? table.defaults.limits,
      },
    },
    calls: [],
    answer: null,
    failure: "",
  }));
  for (const run of tasks) {
    run.settled = new Promise((done) => {
      run.done = done;
    });
  }

  const token = `smoke-${Math.random().toString(36).slice(2)}`;
  const byId = new Map(tasks.map((run) => [run.id, run]));
  // Nothing is handed over until the page that would run it is up: a run queued
  // before its panel loads would be answered "no page", which is the truth but
  // not what this check is about.
  let booted = false;
  let inFlight = false;
  let next = 0;

  const seen = [];
  const json = (res, status, body) => {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(text),
    });
    res.end(text);
  };

  const server = createServer(async (req, res) => {
    const parts = new URL(req.url ?? "/", "http://127.0.0.1").pathname.split("/").filter(Boolean);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      return json(res, 400, { ok: false, error: "The body was not JSON." });
    }

    // `/health` is the one route without the token, exactly as the host has it.
    if (parts.length === 1 && parts[0] === "health") {
      return json(res, 200, { ok: true, product: "browser", version: "smoke" });
    }
    seen.push(`${req.method} ${req.url} ${req.headers.authorization === `Bearer ${token}` ? "" : "(bad token)"}`);
    if (req.headers.authorization !== `Bearer ${token}`) {
      return json(res, 403, { ok: false, error: "Sign in to use this route." });
    }

    if (parts[0] === "settings") return json(res, 200, { ok: true, advancedMode: false });
    if (parts[0] === "auth" && parts[1] === "status") {
      return json(res, 200, { ok: true, signIn: { signedIn: true, state: "signed_in" } });
    }
    if (parts[0] === "chats" && parts.length === 1) {
      // The dock's first request. Its code runner is registered before this —
      // `serveCode` runs before the page connects.
      booted = true;
      return json(res, 200, { ok: true, chats: [] });
    }

    if (parts[0] === "browser" && parts[1] === "tasks" && parts.length === 2) {
      // One at a time, and only once the page is up: a run handed over before its
      // runner registered is answered "no page", and a second one while the first
      // is still running would make a failure ambiguous.
      const ready = booted && !inFlight && next < tasks.length;
      const run = ready ? tasks[next++] : null;
      if (run) inFlight = true;
      return json(res, 200, { ok: true, task: run ? run.task : null });
    }

    // One API call from the script, answered by this "host".
    if (parts[0] === "browser" && parts[1] === "runtime" && parts[3] === "call") {
      const run = byId.get(parts[2]);
      const name = body.name ?? "";
      if (run) run.calls.push(name);
      // The route's `ok` is about the request; the script's own envelope is
      // `answer`, because a top-level `{"ok":false}` is what the channel reads as
      // "this request was refused" (`crates/hook-core/src/channel.rs`).
      const deny = run?.entry.deny?.[name];
      if (deny) {
        return json(res, 200, {
          ok: true,
          answer: { ok: false, error: { kind: "denied", message: deny.message, function: name } },
        });
      }
      return json(res, 200, {
        ok: true,
        answer: { ok: true, value: run?.entry.ok?.[name] ?? null },
      });
    }

    // The end of a run.
    if (parts[0] === "browser" && parts[1] === "tasks" && parts.length === 3) {
      const run = byId.get(parts[2]);
      if (run) {
        if (body?.ok === true) run.answer = body.execution;
        else run.failure = body?.error ?? "the run failed";
        inFlight = false;
        run.done();
      }
      return json(res, 200, { ok: true });
    }

    return json(res, 404, { ok: false, error: "No such route." });
  });

  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const port = server.address().port;

  const dir = sharedDir();
  if (!dir) {
    console.error(fail("no shared folder to publish a channel in."));
    server.close();
    return null;
  }
  mkdirSync(dir, { recursive: true });
  const descriptorPath = join(dir, "browser-channel.browser.json");
  const replaced = existsSync(descriptorPath) ? readFileSync(descriptorPath, "utf8") : null;
  writeFileSync(
    descriptorPath,
    JSON.stringify({ port, token, pid: process.pid, product: "browser", version: "smoke" }),
  );

  const stop = () => {
    server.close();
    try {
      if (replaced === null) unlinkSync(descriptorPath);
      else writeFileSync(descriptorPath, replaced);
    } catch {
      // A descriptor that cannot be put back reads as "not answering" either way.
    }
  };

  return {
    port,
    stop,
    runs: tasks,
    seen,
    /** When the dock first asked the host for something, or false. */
    async waitForBooted(within) {
      const deadline = Date.now() + within;
      while (Date.now() < deadline) {
        if (booted) return true;
        await sleep(200);
      }
      return booted;
    },
    /** Every script the page was asked to run, held to the table's answer. */
    async check() {
      const failures = [];
      for (const run of tasks) {
        await Promise.race([
          run.settled,
          sleep(30000).then(() => {
            run.failure = "the browser never answered the run";
            run.done();
          }),
        ]);
        const where = `[${run.entry.name}]`;
        if (run.failure) {
          failures.push(`${where} ${run.failure}`);
          continue;
        }
        const expect = run.entry.expect;
        const got = run.answer ?? {};
        if (expect.calls && JSON.stringify(run.calls) !== JSON.stringify(expect.calls)) {
          failures.push(
            `${where} host calls were ${JSON.stringify(run.calls)}, expected ${JSON.stringify(expect.calls)}`,
          );
        }
        if (expect.value !== undefined) {
          const actual = JSON.stringify(got.value ?? null);
          const wanted = JSON.stringify(expect.value);
          if (actual !== wanted) failures.push(`${where} value ${actual}, expected ${wanted}`);
        }
        if (expect.stdout !== undefined && (got.stdout ?? "") !== expect.stdout) {
          failures.push(
            `${where} stdout ${JSON.stringify(got.stdout ?? "")}, expected ${JSON.stringify(expect.stdout)}`,
          );
        }
        if (expect.stderr !== undefined && (got.stderr ?? "") !== expect.stderr) {
          failures.push(
            `${where} stderr ${JSON.stringify(got.stderr ?? "")}, expected ${JSON.stringify(expect.stderr)}`,
          );
        }
        if (expect.errorKind !== undefined) {
          const kind = got.error?.kind ?? "(no error)";
          if (kind !== expect.errorKind) {
            failures.push(`${where} error kind ${kind}, expected ${expect.errorKind}`);
          }
          if (
            expect.errorMessageIncludes &&
            !(got.error?.message ?? "").includes(expect.errorMessageIncludes)
          ) {
            failures.push(
              `${where} error message ${JSON.stringify(got.error?.message ?? "")} does not include ${JSON.stringify(expect.errorMessageIncludes)}`,
            );
          }
        } else if (got.error) {
          failures.push(`${where} failed where it should have succeeded: ${got.error.message}`);
        }
      }
      return failures;
    },
  };
}

/**
 * A host that queues browser tasks and records their answers, for `--dialogs`.
 *
 * Same channel contract as `startCodeHost` — the descriptor goes where the
 * browser looks for its own host and is put back when the check ends — but each
 * task is asked for by name and resolved with the browser's answer and how long
 * it took. That is what lets the check prove a tab's JavaScript dialog is named
 * and answerable and that no call waits out the host's timeout.
 */
async function startDialogHost() {
  const token = `smoke-dialogs-${Math.random().toString(36).slice(2)}`;
  let nextId = 0;
  const queue = [];
  const waiting = new Map();
  const json = (res, status, body) => {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(text),
    });
    res.end(text);
  };
  const server = createServer(async (req, res) => {
    const parts = new URL(req.url ?? "/", "http://127.0.0.1").pathname.split("/").filter(Boolean);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      return json(res, 400, { ok: false, error: "The body was not JSON." });
    }
    if (parts.length === 1 && parts[0] === "health") {
      return json(res, 200, { ok: true, product: "browser", version: "smoke" });
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      return json(res, 403, { ok: false, error: "Sign in to use this route." });
    }
    if (parts[0] === "browser" && parts[1] === "tasks" && parts.length === 2) {
      return json(res, 200, { ok: true, task: queue.shift() ?? null });
    }
    if (parts[0] === "browser" && parts[1] === "tasks" && parts.length === 3) {
      const entry = waiting.get(parts[2]);
      if (entry) {
        waiting.delete(parts[2]);
        entry.done({ answer: body, ms: Date.now() - entry.started });
      }
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { ok: false, error: "No such route." });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const port = server.address().port;
  const dir = sharedDir();
  if (!dir) {
    server.close();
    return null;
  }
  mkdirSync(dir, { recursive: true });
  const descriptorPath = join(dir, "browser-channel.browser.json");
  const replaced = existsSync(descriptorPath) ? readFileSync(descriptorPath, "utf8") : null;
  writeFileSync(
    descriptorPath,
    JSON.stringify({ port, token, pid: process.pid, product: "browser", version: "smoke" }),
  );
  return {
    port,
    stop() {
      server.close();
      try {
        if (replaced === null) unlinkSync(descriptorPath);
        else writeFileSync(descriptorPath, replaced);
      } catch {
        // A descriptor that cannot be put back reads as "not answering" either way.
      }
    },
    /** Queues one task, `{ id, op, ...extra }`, and resolves its answer or timeout. */
    ask(op, extra = {}, timeoutMs = 8000) {
      const id = `dialog${++nextId}`;
      return new Promise((done) => {
        const started = Date.now();
        const timer = setTimeout(() => {
          waiting.delete(id);
          done({ answer: null, ms: Date.now() - started, timedOut: true });
        }, timeoutMs);
        waiting.set(id, {
          started,
          done: (result) => {
            clearTimeout(timer);
            done(result);
          },
        });
        queue.push({ id, op, ...extra });
      });
    },
  };
}

// ------------------------------------------------------- the host lifecycle --
//
// W1 of docs/plans/browser-host-and-turn-ownership.md, proved by running it:
//
//   (a) a hook-host already running when the browser starts is adopted, not
//       doubled;
//   (b) a slow channel request starts no second host, and the channel stays on
//       it — the page's host-call route keeps the run's own budget, past the old
//       30 s ceiling;
//   (c) a second hook-host against a shared folder one is serving exits 0,
//       says so on stderr, and writes nothing;
//   (d) closing the browser kills the host it adopted.
//
// Every scenario runs in a shared folder of its own (HOOK_SHARED_DIR), so the
// machine's real Hook Browser and its host are neither consulted nor disturbed —
// and a check that passes here cannot have passed because of them.

const HOST_IMAGE = process.platform === "win32" ? "hook-host.exe" : "hook-host";

/** The verdict on a second hook-host started against a shared folder one serves. */
export function singletonProblems({ before, after, code, stderr }) {
  const problems = [];
  if (code !== 0) problems.push(`the second hook-host exited ${code}, not 0`);
  if (!String(stderr ?? "").trim()) problems.push("the second hook-host printed nothing to stderr");
  if (before === null || before === undefined) {
    problems.push("no descriptor existed before the second hook-host ran");
  } else if (after !== before) {
    problems.push("the second hook-host replaced the live descriptor");
  }
  return problems;
}

/** The verdict on a browser that found its own host already running. */
export function adoptionProblems({ hostPid, descriptor, launched }) {
  const problems = [];
  if (!descriptor || descriptor.pid !== hostPid) {
    problems.push(
      `the browser replaced the running host (pid ${hostPid}) with ` +
        (descriptor ? `pid ${descriptor.pid}` : "no descriptor"),
    );
  }
  if (launched > 0) {
    problems.push(`the browser started ${launched} hook-host process(es) beside the adopted host`);
  }
  return problems;
}

/** The hook-host binary a build would launch: beside chrome.exe, in args.gn, or in target/. */
export function hostBinaryFor(chromeBinary, flags) {
  if (typeof flags?.get?.("host-binary") === "string") {
    const explicit = resolve(flags.get("host-binary"));
    return existsSync(explicit) ? explicit : null;
  }
  const beside = join(dirname(chromeBinary), HOST_IMAGE);
  if (existsSync(beside)) return beside;
  const argsGn = join(dirname(chromeBinary), "args.gn");
  if (existsSync(argsGn)) {
    const match = /^\s*hook_host_path\s*=\s*"([^"]+)"/m.exec(readFileSync(argsGn, "utf8"));
    if (match && existsSync(match[1])) return match[1];
  }
  for (const kind of ["release", "debug"]) {
    const candidate = join(repoRoot, "target", kind, HOST_IMAGE);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** hook-host processes, with the parent that started each (empty off Windows). */
function hostProcesses() {
  if (process.platform !== "win32") return [];
  const command =
    "Get-CimInstance Win32_Process -Filter \"Name='hook-host.exe'\" | " +
    "Select-Object ProcessId,ParentProcessId,ExecutablePath | ConvertTo-Json -Compress";
  const out = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", command], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 20000,
  });
  if (out.status !== 0) return [];
  try {
    const parsed = JSON.parse(out.stdout || "[]");
    return (Array.isArray(parsed) ? parsed : [parsed]).map((row) => ({
      pid: row.ProcessId,
      parent: row.ParentProcessId,
      path: String(row.ExecutablePath ?? ""),
    }));
  } catch {
    return [];
  }
}

/** Stops one process tree by the pid this check started (never by image name). */
function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
    } else {
      process.kill(pid, "SIGKILL");
    }
  } catch {
    // already gone
  }
}

/** Poll until `check` answers something truthy, or the deadline passes. */
async function until(check, within, every = 250) {
  const deadline = Date.now() + within;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() >= deadline) return null;
    await sleep(every);
  }
}

const descriptorPathOf = (shared) => join(shared, "browser-channel.browser.json");

/** The descriptor a host published in `shared`, once it answers /health, or null. */
async function waitForHost(shared, within) {
  return until(async () => {
    if (!existsSync(descriptorPathOf(shared))) return null;
    let descriptor;
    try {
      descriptor = JSON.parse(readFileSync(descriptorPathOf(shared), "utf8"));
    } catch {
      return null;
    }
    if (!descriptor?.port) return null;
    const health = await descriptorAlive(descriptor);
    return health ? { ...descriptor, health } : null;
  }, within);
}

/** What /health answers from `port`, or null. */
async function healthOf(port) {
  try {
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    return health?.ok ? health : null;
  } catch {
    return null;
  }
}

/** A browser of its own for one lifecycle scenario, on a shared folder of its own. */
async function launchLifecycleBrowser(binary, { profile, port, shared }) {
  const child = spawn(
    binary,
    [
      `--user-data-dir=${profile}`,
      "--no-default-browser-check",
      "--disable-breakpad",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      "--disable-features=CalculateNativeWinOcclusion",
      `--remote-debugging-port=${port}`,
      PAGE,
    ],
    {
      env: { ...process.env, HOOK_SHARED_DIR: shared },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: false,
    },
  );
  const log = [];
  child.stdout?.on("data", (chunk) => log.push(String(chunk)));
  child.stderr?.on("data", (chunk) => log.push(String(chunk)));
  const version = await waitFor(`http://127.0.0.1:${port}/json/version`, 60000);
  if (!version) {
    killTree(child.pid);
    throw new Error(`the browser never answered on port ${port}: ${log.join("").slice(-400)}`);
  }
  return { child, port, log };
}

/** The chrome://hook page of a running browser, connected over CDP. */
async function hookPage(browser) {
  let targets = await waitFor(`http://127.0.0.1:${browser.port}/json/list`, 5000);
  if (!targets?.some((target) => target.type === "page" && target.url === PAGE)) {
    await fetch(`http://127.0.0.1:${browser.port}/json/new?${PAGE}`, { method: "PUT" }).catch(() => {});
    await sleep(1500);
    targets = (await waitFor(`http://127.0.0.1:${browser.port}/json/list`, 5000)) ?? [];
  }
  const target = targets.find((row) => row.type === "page" && row.url === PAGE);
  if (!target) throw new Error("chrome://hook did not open in the lifecycle browser");
  const client = connect(target.webSocketDebuggerUrl);
  await client.opened;
  await client.send("Runtime.enable");
  await client.send("Page.enable");
  await sleep(1000);
  return client;
}

/**
 * Closes a browser the way a person does — Browser.close over the browser-level
 * CDP socket, which is chrome::ExitIgnoreUnloadHandlers and runs the process's
 * AtExitManager — rather than killing it, which would prove nothing about (d).
 */
async function closeLifecycleBrowser(browser) {
  const version = await waitFor(`http://127.0.0.1:${browser.port}/json/version`, 5000);
  if (version?.webSocketDebuggerUrl) {
    const socket = new WebSocket(version.webSocketDebuggerUrl);
    try {
      await new Promise((done, bad) => {
        socket.on("open", done);
        socket.on("error", bad);
      });
      socket.send(JSON.stringify({ id: 1, method: "Browser.close" }));
      await sleep(500);
      socket.close();
    } catch {
      // fall through to the kill below
    }
  }
  await until(() => !processAlive(browser.child.pid), 20000, 250);
  if (processAlive(browser.child.pid)) killTree(browser.child.pid);
}

/** The page's own channel check: the same Check the dock runs on load. */
const CHANNEL_JS = `(async () => {
  const module = await import("./hook.mojom-webui.js");
  return await module.PageHandler.getRemote().getChannel();
})()`;

/**
 * A host that answers /health and holds two responses past the channel's old
 * 30 s ceiling: the first plain GET /chats, and the first host call on
 * POST /browser/runtime/<run>/call. Its descriptor names pid 0 on purpose:
 * this is the check's own Node process, and a descriptor that named it would
 * have the browser terminate the check when the browser exits.
 */
async function startSlowFakeHost(shared, holdMs = 32000) {
  const token = `smoke-slow-${Math.random().toString(36).slice(2)}`;
  const state = { slowChats: false, slowCalls: false, health: 0, chats: 0, calls: 0 };
  const json = (res, status, body) => {
    if (res.writableEnded || res.destroyed) return;
    const text = JSON.stringify(body);
    try {
      res.writeHead(status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(text),
        connection: "close",
      });
      res.end(text);
    } catch {
      // The client gave up on this one: expected for the slow routes.
    }
  };
  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    if (path === "/health") {
      state.health += 1;
      return json(res, 200, { ok: true, product: "browser", version: "smoke-slow" });
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      return json(res, 403, { ok: false, error: "The channel needs its token." });
    }
    if (path === "/browser/tasks") {
      // Held, like the host holds it, so the browser's poller is not a busy loop.
      await sleep(8000);
      return json(res, 200, { ok: true, task: null });
    }
    if (path === "/chats") {
      state.chats += 1;
      if (!state.slowChats) {
        state.slowChats = true;
        await sleep(holdMs);
      }
      return json(res, 200, {
        ok: true,
        chats: [{ id: "fake", title: "Fake host", updatedAt: 1, busy: false, unsynced: false }],
      });
    }
    if (path === "/auth/status") {
      return json(res, 200, { ok: true, signIn: { signedIn: false, state: "signed_out" } });
    }
    if (path === "/settings") {
      return json(res, 200, { ok: true, advancedMode: false });
    }
    const call = /^\/browser\/runtime\/([^/]+)\/call$/.exec(path);
    if (call) {
      state.calls += 1;
      if (!state.slowCalls) {
        state.slowCalls = true;
        await sleep(holdMs);
      }
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      return json(res, 200, {
        ok: true,
        answer: { ok: true, value: { called: body.name ?? "", slow: true } },
      });
    }
    return json(res, 404, { ok: false, error: "No such route." });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const port = server.address().port;
  writeFileSync(
    descriptorPathOf(shared),
    JSON.stringify({ port, token, pid: 0, product: "browser", version: "smoke-slow" }),
  );
  return {
    port,
    token,
    state,
    stop: () => {
      server.closeAllConnections?.();
      server.close();
    },
  };
}

/**
 * The four lifecycle scenarios of docs/plans/browser-host-and-turn-ownership.md
 * (W1), each in a shared folder of its own. Returns the failure sentences.
 */
async function hostLifecycle({ binary, flags, basePort }) {
  const failures = [];
  const hostBinary = hostBinaryFor(binary, flags);
  if (!hostBinary) {
    failures.push(
      "--host's lifecycle checks need the hook-host binary: pass --host-binary <path>, or build it (pnpm browser:host)",
    );
    return failures;
  }
  console.log(`    lifecycle host binary: ${hostBinary}`);
  const previousShared = process.env.HOOK_SHARED_DIR;
  const shared = mkdtempSync(join(tmpdir(), "hook-smoke-shared-"));
  process.env.HOOK_SHARED_DIR = shared;
  const resetShared = () => {
    for (const name of DESCRIPTOR_NAMES) {
      try {
        unlinkSync(join(shared, name));
      } catch {
        // absent is what we want
      }
    }
  };
  const hostEnv = (data) => ({ ...process.env, HOOK_SHARED_DIR: shared, HOOK_DATA_DIR: data });

  try {
    // ---- (c) a second hook-host on a live shared folder exits, writes nothing ----
    step("host lifecycle (c): a second hook-host leaves the live descriptor alone");
    {
      const data = mkdtempSync(join(tmpdir(), "hook-smoke-hostdata-"));
      const first = spawn(hostBinary, [], {
        env: hostEnv(data),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      const firstErrors = [];
      first.stderr?.on("data", (chunk) => firstErrors.push(String(chunk)));
      const up = await waitForHost(shared, 30000);
      if (!up || up.pid !== first.pid) {
        failures.push(
          `the hook-host started by hand never published a descriptor answering /health${firstErrors.length ? `: ${firstErrors.join("").trim().slice(-300)}` : ""}`,
        );
      } else {
        const before = readFileSync(descriptorPathOf(shared), "utf8");
        const second = spawnSync(hostBinary, [], {
          env: hostEnv(data),
          encoding: "utf8",
          timeout: 30000,
          windowsHide: true,
        });
        const after = existsSync(descriptorPathOf(shared))
          ? readFileSync(descriptorPathOf(shared), "utf8")
          : null;
        failures.push(
          ...singletonProblems({ before, after, code: second.status, stderr: second.stderr ?? "" }),
        );
        if (!(await healthOf(up.port))) {
          failures.push("the live host stopped answering after the second hook-host ran");
        } else {
          const line = String(second.stderr ?? "").trim().split(/\r?\n/)[0] ?? "";
          console.log(`    second hook-host: exited ${second.status} — ${line}`);
        }
      }
      killTree(first.pid);
      await until(() => !processAlive(first.pid), 5000);
      rmSync(data, { recursive: true, force: true });
      resetShared();
    }

    // ---- (a) a host already running is adopted, not doubled; (d) it dies with the browser ----
    step("host lifecycle (a)+(d): a running host is adopted, not doubled, and dies with the browser");
    {
      const data = mkdtempSync(join(tmpdir(), "hook-smoke-hostdata-"));
      const host = spawn(hostBinary, [], {
        env: hostEnv(data),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      const hostPid = host.pid;
      const hostErrors = [];
      host.stderr?.on("data", (chunk) => hostErrors.push(String(chunk)));
      const up = await waitForHost(shared, 30000);
      if (!up || up.pid !== hostPid) {
        failures.push("the host started before the browser did not publish a descriptor answering /health");
      } else {
        const beforeProcesses = new Set(hostProcesses().map((row) => row.pid));
        const profile = mkdtempSync(join(tmpdir(), "hook-smoke-adopt-"));
        const port = basePort + 50;
        let browser = null;
        let client = null;
        try {
          browser = await launchLifecycleBrowser(binary, { profile, port, shared });
          client = await hookPage(browser);
          const channel = await until(async () => {
            const reply = await client.evaluate(CHANNEL_JS).catch(() => null);
            return reply?.available ? reply : null;
          }, 30000, 500);
          const descriptor = readDescriptor();
          const launched = hostProcesses().filter((row) => row.parent === browser.child.pid);
          failures.push(...adoptionProblems({ hostPid, descriptor, launched: launched.length }));
          const newcomers = [...new Set(hostProcesses().map((row) => row.pid))].filter(
            (pid) => !beforeProcesses.has(pid) && pid !== hostPid,
          );
          if (newcomers.length) {
            failures.push(`the browser started hook-host during (a): pid ${newcomers.join(", ")}`);
          }
          if (!channel) failures.push("the page's channel check never said available with a host already running");
          if (!failures.length) console.log(`    adopted host pid ${hostPid}: alive, not doubled, channel available`);

          // (d) the person closes the browser: ExitIgnoreUnloadHandlers runs the
          // AtExitManager, which is what terminates an adopted host.
          client.close();
          client = null;
          await closeLifecycleBrowser(browser);
          browser = null;
          const gone = await until(() => !processAlive(hostPid), 15000);
          if (!gone) failures.push(`the adopted host (pid ${hostPid}) outlived the browser`);
          else console.log(`    adopted host pid ${hostPid} died with the browser`);
          if (!gone) killTree(hostPid);
        } catch (failure) {
          failures.push(`the adoption check failed: ${String(failure).slice(0, 300)}`);
        } finally {
          client?.close();
          if (browser) killTree(browser.child.pid);
          killTree(hostPid);
          await sleep(500);
          rmSync(profile, { recursive: true, force: true });
          rmSync(data, { recursive: true, force: true });
          resetShared();
        }
      }
    }

    // ---- (b) a slow request starts no second host and the channel stays on it ----
    step("host lifecycle (b): a slow request starts no second host, and the host call keeps its budget");
    {
      const fake = await startSlowFakeHost(shared);
      const profile = mkdtempSync(join(tmpdir(), "hook-smoke-slow-"));
      const port = basePort + 51;
      let browser = null;
      let client = null;
      try {
        browser = await launchLifecycleBrowser(binary, { profile, port, shared });
        const beforeProcesses = new Set(hostProcesses().map((row) => row.pid));
        client = await hookPage(browser);
        const ready = await until(async () => {
          const reply = await client.evaluate(CHANNEL_JS).catch(() => null);
          return reply?.available ? reply : null;
        }, 30000, 500);
        if (!ready) failures.push("the channel never came up against the slow fake host");

        // 1. A plain request the host holds past 30 s: this caller gets a sentence
        //    and nothing else — no port refused, no host started.
        const listChats = `(async () => {
          const module = await import("./hook.mojom-webui.js");
          const started = Date.now();
          const reply = await module.PageHandler.getRemote().listChats();
          return { ...reply, ms: Date.now() - started };
        })()`;
        const slow = await client.evaluate(listChats, 90000);
        if (!/time|answer/i.test(slow?.error ?? "")) {
          failures.push(`the slow plain request answered ${JSON.stringify(slow)}, expected a timeout sentence`);
        }
        const descriptorAfterSlow = readDescriptor();
        const launched = hostProcesses().filter((row) => row.parent === browser.child.pid);
        if (!descriptorAfterSlow || descriptorAfterSlow.port !== fake.port) {
          failures.push(`the descriptor moved after the slow request (now ${JSON.stringify(descriptorAfterSlow)})`);
        }
        if (launched.length) failures.push(`a slow request started ${launched.length} hook-host process(es)`);

        // 2. The channel is still on the same host: the next request answers with
        //    the fake host's own list.
        const again = await client.evaluate(listChats, 30000);
        if (again?.error || again?.chats?.[0]?.id !== "fake") {
          failures.push(`the request after the slow one did not reach the same host: ${JSON.stringify(again)}`);
        }

        // 3. The host-call route keeps the run's budget: the page passes the
        //    remaining deadline + 15 s down, and the browser's backstop sits above
        //    the host's answer instead of the old fixed 30 s under it.
        const call = `(async () => {
          const module = await import("./hook.mojom-webui.js");
          const started = Date.now();
          const reply = await module.PageHandler.getRemote().runCall("run1", "shell.run", "{}", 45000);
          return { ...reply, ms: Date.now() - started };
        })()`;
        const slowCall = await client.evaluate(call, 90000);
        let answer = null;
        try {
          answer = JSON.parse(slowCall?.answer ?? "null");
        } catch {
          answer = null;
        }
        if (!answer?.ok || answer?.value?.called !== "shell.run") {
          failures.push(`the slow host call did not succeed: ${JSON.stringify(slowCall).slice(0, 300)}`);
        } else if ((slowCall.ms ?? 0) < 30000) {
          failures.push(`the slow host call answered in ${slowCall.ms} ms, not held past 30 s: nothing was proven`);
        } else {
          console.log(`    slow host call: answered after ${Math.round(slowCall.ms / 1000)} s, past the old 30 s ceiling`);
        }

        // 4. Still one host, still the fake, after both slow requests.
        const after = readDescriptor();
        if (!after || after.port !== fake.port) failures.push("the descriptor moved after the slow host call");
        const born = [...new Set(hostProcesses().map((row) => row.pid))].filter(
          (pid) => !beforeProcesses.has(pid),
        );
        if (born.length) failures.push(`a slow request started hook-host pid ${born.join(", ")}`);
      } catch (failure) {
        failures.push(`the slow-request check failed: ${String(failure).slice(0, 300)}`);
      } finally {
        client?.close();
        fake.stop();
        if (browser) killTree(browser.child.pid);
        await sleep(500);
        rmSync(profile, { recursive: true, force: true });
        resetShared();
      }
    }
  } finally {
    if (previousShared === undefined) delete process.env.HOOK_SHARED_DIR;
    else process.env.HOOK_SHARED_DIR = previousShared;
    try {
      rmSync(shared, { recursive: true, force: true });
    } catch {
      // a locked shared file is not worth failing the check
    }
  }
  return failures;
}

// ---------------------------------------------------------------------- main --

export async function main(argv) {
  const { flags } = parseArgs(argv, { switches: SWITCHES });
  if (flags.get("all") === true) return runMatrix(argv);
  const root = treeRoot(flags);
  const out = flags.get("out") ?? "out/Dev";
  const port = Number(flags.get("port") ?? 9333);
  const shot = typeof flags.get("shot") === "string" ? resolve(flags.get("shot")) : null;
  const sidePanel = flags.get("side-panel") === true;
  const channelCheck = flags.get("channel") === true;
  const codecCheck = flags.get("codecs") === true;
  const newTabCheck = flags.get("newtab") === true;
  const componentsCheck = flags.get("components") === true;
  const hostCheck = flags.get("host") === true;
  const codeCheck = flags.get("code") === true;
  const dialogsCheck = flags.get("dialogs") === true;
  const adblockCheck = flags.get("adblock") === true;
  const noGoogle = flags.get("no-google") === true;
  const media = typeof flags.get("media") === "string" ? flags.get("media") : null;
  // `--mse` appends the same file to a MediaSource instead of playing it. It needs
  // `--media`: an append is the only thing that proves the stream-parser list,
  // and a fragmented file (`-movflags frag_keyframe+empty_moov`) is what a site
  // hands a MediaSource.
  const mseCheck = flags.get("mse") === true;
  const signin = flags.get("signin-state");
  if (signin !== undefined && signin !== "in" && signin !== "out") {
    console.error(fail("--signin-state takes in or out"));
    return 1;
  }

  const binary =
    typeof flags.get("chrome") === "string"
      ? resolve(flags.get("chrome"))
      : join(srcDir(root), out, process.platform === "win32" ? "chrome.exe" : "chrome");
  if (!existsSync(binary)) {
    console.error(fail(`no browser at ${binary}; run node browser/tools/build.mjs first.`));
    return 1;
  }

  // The W1 lifecycle scenarios on their own (docs/browser-host.md, "What --host
  // checks"): each launches its own browser on a shared folder of its own, so
  // this needs the built browser and the hook-host binary and nothing else —
  // not the machine's shared folder, and not a hook-host left running there.
  if (flags.get("host-lifecycle") === true) {
    const problems = await hostLifecycle({ binary, flags, basePort: port });
    if (problems.length) {
      console.error(fail("Host lifecycle checks failed:"));
      for (const problem of problems) console.error(`  - ${problem}`);
      return 1;
    }
    console.log(ok("Host lifecycle checks passed."));
    return 0;
  }

  // The sandbox check needs a host that asks for a script. Standing one up here
  // — rather than needing a signed-in Hook with a model — is what lets the check
  // prove the seam on any machine: the routes it serves are the ones
  // `hook-core/src/channel.rs` serves, and the script is the conformance table's
  // own, so the browser is held to the same answer as QuickJS and Hook Web.
  let code = null;
  if (codeCheck) {
    // Another product's host answering is fine: the browser reads descriptors in
    // preference order and ours (`browser-channel.browser.json`) is first. A
    // browser host answering is not — that file would be its, and this check
    // would be overwriting a live channel.
    for (const descriptor of readDescriptors()) {
      const health = await descriptorAlive(descriptor);
      if (health?.product === "browser") {
        console.error(
          fail(
            `Hook Browser's own host is already answering on ${descriptor.port}; ` +
              `--code needs that descriptor.`,
          ),
        );
        return 1;
      }
      if (health) {
        console.log(`    another host is answering (${health.product}); ours takes precedence`);
      }
    }
    code = await startCodeHost(root);
    if (!code) return 1;
  }

  // `--dialogs` needs a host that asks for tab tasks and reads the answers; the
  // same descriptor guard as `--code`: only a live Hook Browser host would own
  // the file this check publishes.
  let dialogs = null;
  if (dialogsCheck) {
    for (const descriptor of readDescriptors()) {
      const health = await descriptorAlive(descriptor);
      if (health?.product === "browser") {
        console.error(
          fail(
            `Hook Browser's own host is already answering on ${descriptor.port}; ` +
              `--dialogs needs that descriptor.`,
          ),
        );
        return 1;
      }
    }
    dialogs = await startDialogHost();
    if (!dialogs) return 1;
  }

  const profile = mkdtempSync(join(tmpdir(), "hook-smoke-"));
  // Only Hook Browser's own host already answering is a reason this run cannot
  // prove a launch. Another product answering (the chat app in the tray) is the
  // case the rule exists for: the browser must still start its own host, because
  // only that one owns the tabs and publishes the browser's socket on the relay.
  let existingDescriptor = null;
  let existing = null;
  if (hostCheck) {
    for (const descriptor of readDescriptors()) {
      const health = await descriptorAlive(descriptor);
      if (!health) continue;
      if (health.product === "browser") {
        existingDescriptor = descriptor;
        existing = health;
        break;
      }
      console.log(
        `    another host is answering (${health.product}, pid ${descriptor.pid}); the browser must still start its own`,
      );
    }
  }
  let hostPid = 0;
  step(`launching ${bold(binary)}`);
  const child = spawn(
    binary,
    [
      `--user-data-dir=${profile}`,
      // Deliberately no `--no-first-run`: Chromium's onboarding is suppressed by
      // the browser itself (`0018-skip-first-run`), and the profile is fresh in
      // every launch, so the first tab is the tripwire for that patch surviving a
      // rebase. It used to open `chrome://intro/welcome`, with a startup sound.
      "--no-default-browser-check",
      "--disable-breakpad",
      // The check runs unattended: a window nobody is looking at is occluded by
      // definition, and an occluded window stops producing frames — which makes a
      // screenshot fail rather than the page being wrong.
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      "--disable-features=CalculateNativeWinOcclusion",
      `--remote-debugging-port=${port}`,
      ...(hostCheck ? [] : ["--hook-no-host"]),
      ...(signin ? [`--hook-signin-state=${signin}`] : []),
      ...(noGoogle ? [`--log-net-log=${join(profile, "netlog.json")}`] : []),
      ...(sidePanel ? ["--hook-side-panel"] : []),
      PAGE,
    ],
    // Piped, not ignored: a browser that dies during startup says why on stderr,
    // and "Targets: " is not an explanation. Kept small — at default verbosity it
    // is a handful of lines.
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: false },
  );
  const browserLog = [];
  const keepBrowserLog = (chunk) => {
    browserLog.push(String(chunk));
    if (browserLog.length > 60) browserLog.shift();
  };
  child.stdout?.on("data", keepBrowserLog);
  child.stderr?.on("data", keepBrowserLog);

  const stop = () => {
    try {
      if (process.platform === "win32") {
        spawn("taskkill", ["/F", "/T", "/PID", String(child.pid)], {
          stdio: "ignore",
          windowsHide: true,
        });
      } else {
        child.kill("SIGTERM");
      }
    } catch {
      // already gone
    }
  };

  const failures = [];

  try {
    const version = await waitFor(`http://127.0.0.1:${port}/json/version`, 60000);
    if (!version) {
      console.error(fail("the browser never answered on its debugging port."));
      return 1;
    }
    console.log(`    ${version.Browser}`);

    // The URL argument sometimes opens beside the new tab page; ask for it.
    let targets = await waitFor(`http://127.0.0.1:${port}/json/list`, 5000);
    if (!targets?.some((target) => target.url === PAGE)) {
      await fetch(`http://127.0.0.1:${port}/json/new?${PAGE}`, { method: "PUT" });
      await sleep(1500);
      targets = await waitFor(`http://127.0.0.1:${port}/json/list`, 5000) ?? [];
    }
    const page = targets.find((target) => target.type === "page" && target.url === PAGE);
    if (!page) {
      const seen = (targets ?? []).map((target) => target.url).join(" | ");
      const why =
        child.exitCode !== null
          ? `the browser exited (code ${child.exitCode})`
          : "the browser is alive but has no such page";
      console.error(fail(`chrome://hook did not open: ${why}. Targets: ${seen}`));
      if (browserLog.length) {
        console.error(browserLog.join("").trimEnd());
      }
      return 1;
    }

    const client = connect(page.webSocketDebuggerUrl);
    await client.opened;
    await client.send("Runtime.enable");
    await client.send("Log.enable");
    await client.send("Page.enable");
    await sleep(1500);

    // ---- the dock, on the seam page -----------------------------------------
    const report = await client.evaluate(`(() => {
      const dock = document.querySelector('#dock > .dock');
      return {
        title: document.title,
        status: document.querySelector('#status')?.textContent ?? '',
        tabs: [...document.querySelectorAll('#tabs .tab')].map((row) => ({
          title: row.querySelector('.tab-title')?.textContent ?? '',
          domain: row.querySelector('.tab-domain')?.textContent ?? '',
          active: row.classList.contains('tab-active'),
        })),
        dock: dock ? {
          width: Math.round(dock.getBoundingClientRect().width),
          composer: !!dock.querySelector('textarea'),
          text: dock.textContent?.slice(0, 160) ?? '',
        } : null,
        gate: (() => {
          const host = document.querySelector('#gate');
          const card = host?.querySelector('.signin-card');
          if (!host || !card) return null;
          return {
            visible: !host.hidden,
            kicker: card.querySelector('.signin-kicker')?.textContent ?? '',
            title: card.querySelector('.signin-title')?.textContent ?? '',
            button: card.querySelector('.signin-primary')?.textContent ?? '',
            copy: card.querySelector('.signin-copy')?.textContent ?? '',
            code: card.querySelector('.signin-code')?.textContent ?? '',
          };
        })(),
        seamHidden: document.querySelector('#seam')?.hidden ?? null,
      };
    })()`);
    console.log(JSON.stringify(report, null, 2));

    if (!report.title) failures.push("the page has no title");

    // ---- stable short tab ids, across a tab opening and closing -------------
    //
    // The mojom list is what the message frame and every browser tool key on.
    // Opening a tab used to renumber the whole strip; these ids must survive
    // both a user opening one and closing it again.
    const readTabIds = `(async () => {
      const module = await import("./hook.mojom-webui.js");
      const {tabs} = await module.PageHandler.getRemote().getTabs();
      return tabs.map((tab) => ({id: tab.id, index: tab.index, active: tab.active}));
    })()`;
    const firstTabs = await client.evaluate(readTabIds);
    const firstIds = (firstTabs ?? []).map((tab) => tab.id);
    console.log(`    tab ids: ${JSON.stringify(firstTabs)}`);
    if (!firstIds.length) {
      failures.push("the tab id check saw no tabs");
    } else {
      if (!firstIds.every((id) => /^t[0-9]+$/.test(id))) {
        failures.push(`tab ids are not short stable ids: ${JSON.stringify(firstIds)}`);
      }
      if (new Set(firstIds).size !== firstIds.length) {
        failures.push(`two tabs have the same id: ${JSON.stringify(firstIds)}`);
      }
    }
    let createdTab = null;
    try {
      const created = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, {
        method: "PUT",
      });
      createdTab = await created.json();
      await sleep(700);
      const opened = await client.evaluate(readTabIds);
      const openedIds = (opened ?? []).map((tab) => tab.id);
      if (!firstIds.every((id) => openedIds.includes(id))) {
        failures.push(`opening a tab changed an existing id: ${JSON.stringify(firstIds)} → ${JSON.stringify(openedIds)}`);
      }
      const added = openedIds.filter((id) => !firstIds.includes(id));
      if (added.length !== 1) {
        failures.push(`opening one tab added ${added.length} ids: ${JSON.stringify(openedIds)}`);
      }
      await fetch(`http://127.0.0.1:${port}/json/close/${createdTab.id}`);
      await sleep(700);
      const closed = await client.evaluate(readTabIds);
      const closedIds = (closed ?? []).map((tab) => tab.id);
      if (!firstIds.every((id) => closedIds.includes(id))) {
        failures.push(`closing another tab changed an existing id: ${JSON.stringify(firstIds)} → ${JSON.stringify(closedIds)}`);
      }
      if (closedIds.length !== firstIds.length) {
        failures.push(`closing the new tab left ${closedIds.length} ids instead of ${firstIds.length}`);
      }
    } catch (failure) {
      if (createdTab?.id) {
        try {
          await fetch(`http://127.0.0.1:${port}/json/close/${createdTab.id}`);
        } catch {
          // already gone
        }
      }
      failures.push(`the stable tab id check could not open or close a tab: ${failure}`);
    }


    // ---- the page helpers on real shadow DOM and modal surfaces ------------
    //
    // Runs the runtime that browser.run installs against a small fixture:
    // custom-element controls, an input inside a shadow root, slotted text, and
    // a native modal dialog that opens and closes.
    {
      const agentRuntime = readFileSync(
        join(repoRoot, "crates", "hook-core", "resources", "browser-agent.js"),
        "utf8",
      );
      const fixture = `<!doctype html><meta charset="utf-8"><title>hook agent fixture</title>
<x-card><span id="slotted">Slotted words</span></x-card>
<dialog id="modal">
  <h2>Send 3 changes for review?</h2>
  <p>This modal only exists in the top layer.</p>
  <button id="confirm">Confirm changes</button>
  <input id="draft" value="draft">
</dialog>
<div id="editor" contenteditable="true" role="textbox" aria-label="Editor"></div>
<textarea id="notes" aria-label="Notes"></textarea>
<input id="title" aria-label="Title">
<textarea id="locked" readonly aria-label="Locked"></textarea>
<input id="agree" type="checkbox" aria-label="Agree">
<input id="count" type="number" aria-label="Count">
<button id="notfield">Not a field</button>
<script>
window.__events = [];
window.__fieldEvents = {};
function traceField(id) {
  var row = window.__fieldEvents[id] = { input: 0, change: 0, beforeinput: 0, keydown: 0, keyup: 0, lastInputType: "" };
  var el = document.getElementById(id);
  el.addEventListener("input", function (event) { row.input++; row.lastInputType = event.inputType || ""; });
  el.addEventListener("change", function () { row.change++; });
  el.addEventListener("beforeinput", function () { row.beforeinput++; });
  el.addEventListener("keydown", function () { row.keydown++; });
  el.addEventListener("keyup", function () { row.keyup++; });
}
traceField("editor");
traceField("notes");
traceField("title");
class XCard extends HTMLElement {
  constructor() {
    super();
    const root = this.attachShadow({mode: 'open'});
    root.innerHTML = '<div><button id="shadow-btn">Shadow action</button>' +
      '<input id="shadow-field" aria-label="Shadow field" name="shadowField">' +
      '<slot></slot></div>';
  }
}
customElements.define('x-card', XCard);
customElements.whenDefined('x-card').then(() => {
  const root = document.querySelector('x-card').shadowRoot;
  root.getElementById('shadow-btn').addEventListener('click', () => window.__events.push('shadow-click'));
  const field = root.getElementById('shadow-field');
  field.addEventListener('input', () => window.__events.push('shadow-input:' + field.value.slice(0, 20)));
  field.addEventListener('change', () => window.__events.push('shadow-change'));
  document.getElementById('confirm').addEventListener('click', () => window.__events.push('confirm-click'));
});
</script>`;
      const fixtureServer = createServer((request, response) => {
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        response.end(fixture);
      });
      await new Promise((done) => fixtureServer.listen(0, "127.0.0.1", done));
      const fixturePort = fixtureServer.address().port;
      let helperTab = null;
      let helperClient = null;
      try {
        const created = await fetch(
          `http://127.0.0.1:${port}/json/new?${encodeURIComponent(`http://127.0.0.1:${fixturePort}/`)}`,
          { method: "PUT" },
        );
        helperTab = await created.json();
        helperClient = connect(helperTab.webSocketDebuggerUrl);
        await helperClient.opened;
        await helperClient.send("Runtime.enable");
        for (let i = 0; i < 50; i++) {
          if ((await helperClient.evaluate("document.readyState")) === "complete") break;
          await sleep(100);
        }
        const expression = `(async () => {
          ${agentRuntime}
          const hook = globalThis.__hook;
          await new Promise((done) => setTimeout(done, 0));
          const before = hook.snapshot();
          const shadowButton = before.elements.find((row) => row.name === "Shadow action");
          const shadowInput = before.elements.find((row) => row.name === "Shadow field");
          const closedText = hook.text();
          const closedState = hook.state();
          if (!shadowButton || !shadowInput) {
            return {before, error: "shadow controls missing from snapshot"};
          }
          const clicked = hook.click(shadowButton.ref);
          const typed = hook.type(shadowInput.ref, "secret");
          const field = document.querySelector("x-card").shadowRoot.getElementById("shadow-field");
          const fieldValueAfterType = field.value;
          const eventsAfterShadow = window.__events.slice();
          window.__events.length = 0;
          const longText = "Long description ".repeat(800);
          const filled = hook.fill(shadowInput.ref, longText);
          const fillEvents = window.__events.slice();
          const fill = {
            expected: longText.length,
            length: filled.length,
            valueLength: field.value.length,
            matches: field.value === longText,
            events: fillEvents,
          };
          // ---- contenteditable / textarea / input: fill replaces, type types ----
          const resetEvents = (id) => {
            const row = window.__fieldEvents[id];
            row.input = 0; row.change = 0; row.beforeinput = 0; row.keydown = 0; row.keyup = 0; row.lastInputType = "";
          };
          const eventsFor = (id) => Object.assign({}, window.__fieldEvents[id]);
          const errorOf = (run) => {
            try { run(); return ""; } catch (error) { return String((error && error.message) || error); }
          };
          const editor = document.getElementById("editor");
          const notes = document.getElementById("notes");
          const titleField = document.getElementById("title");

          // fill on a contenteditable with a newline: a real block/<br> break,
          // two lines in innerText, the returned length/value right, events fired.
          resetEvents("editor");
          const editorFill = hook.fill("#editor", "one\\ntwo");
          const editorFillHtml = editor.innerHTML;
          const editorFillText = editor.innerText;
          const editorFillEvents = eventsFor("editor");

          // fill replaces what was there (including a blank line).
          resetEvents("editor");
          const editorReplace = hook.fill("#editor", "alpha\\n\\nbeta");
          const editorReplaceText = editor.innerText;
          const editorReplaceHtml = editor.innerHTML;

          // fill clears a field with an empty string.
          const editorClear = hook.fill("#editor", "");
          const editorCleared = editor.innerText.trim();

          // type appends one character at a time after what the field holds; a
          // newline is Enter / a real line break.
          hook.fill("#editor", "one");
          resetEvents("editor");
          const editorType = hook.type("#editor", "\\ntwo!");
          const editorTypeHtml = editor.innerHTML;
          const editorTypeEvents = eventsFor("editor");

          // textarea: fill replaces, type appends with a newline.
          resetEvents("notes");
          const notesFill = hook.fill("#notes", "line one\\nline two");
          const notesValue = notes.value;
          const notesFillEvents = eventsFor("notes");
          resetEvents("notes");
          const notesType = hook.type("#notes", " end\\nlast");
          const notesAfterType = notes.value;
          const notesTypeEvents = eventsFor("notes");

          // input: fill replaces, type appends char by char.
          titleField.value = "old title";
          resetEvents("title");
          const titleFill = hook.fill("#title", "hello");
          const titleValue = titleField.value;
          const titleFillEvents = eventsFor("title");
          resetEvents("title");
          const titleType = hook.type("#title", " world");
          const titleAfterType = titleField.value;
          const titleTypeEvents = eventsFor("title");

          // errors: read-only, checkbox, a button, disabled; and a field that
          // reformats what it was given is reported as not matching.
          const disabledField = document.createElement("input");
          disabledField.id = "disabled-field";
          disabledField.disabled = true;
          document.body.appendChild(disabledField);
          const fieldErrors = {
            readonly: errorOf(() => hook.fill("#locked", "x")),
            checkbox: errorOf(() => hook.fill("#agree", "x")),
            button: errorOf(() => hook.fill("#notfield", "x")),
            disabled: errorOf(() => hook.type("#disabled-field", "x")),
          };
          const numberFill = hook.fill("#count", "abc");

          const dialog = document.getElementById("modal");
          dialog.showModal();
          const openText = hook.text();
          const openSnap = hook.snapshot();
          const confirm = openSnap.elements.find((row) => row.name === "Confirm changes");
          const dialogRow = openSnap.elements.find((row) => row.dialog);
          const openState = hook.state();
          const openFind = hook.find("Send 3 changes");
          if (!confirm) return {before, openSnap, error: "dialog button missing from snapshot"};
          hook.click(confirm.ref);
          dialog.close();
          const afterText = hook.text();
          const afterState = hook.state();
          const afterSnap = hook.snapshot();
          return {
            before: {
              count: before.count,
              shadowButton: {ref: shadowButton.ref, tag: shadowButton.tag, role: shadowButton.role, visible: shadowButton.visible},
              shadowInput: {ref: shadowInput.ref, tag: shadowInput.tag, role: shadowInput.role, field: shadowInput.field},
              hasSlotted: before.elements.length > 0 && hook.text().includes("Slotted words"),
            },
            shadow: {
              clicked: clicked.ok,
              typed: typed.value,
              fieldValue: fieldValueAfterType,
              events: eventsAfterShadow,
            },
            fill,
            fields: {
              editorFill,
              editorFillHtml,
              editorFillText,
              editorFillEvents,
              editorReplace,
              editorReplaceText,
              editorReplaceHtml,
              editorClear,
              editorCleared,
              editorType,
              editorTypeHtml,
              editorTypeEvents,
              notesFill,
              notesValue,
              notesFillEvents,
              notesType,
              notesAfterType,
              notesTypeEvents,
              titleFill,
              titleValue,
              titleFillEvents,
              titleType,
              titleAfterType,
              titleTypeEvents,
              fieldErrors,
              numberFill,
            },
            closed: {
              dialogText: closedText.includes("Send 3 changes for review?"),
              dialogs: closedState.dialogs.length,
              text: closedText.slice(0, 300),
            },
            open: {
              hasTitle: openText.includes("Send 3 changes for review?"),
              hasBody: openText.includes("This modal only exists in the top layer."),
              dialogs: openState.dialogs.length,
              dialogText: openState.dialogs[0]?.text ?? "",
              confirmModal: !!confirm.modal,
              dialogRow: dialogRow ? {role: dialogRow.role, dialog: dialogRow.dialog, modal: dialogRow.modal, visible: dialogRow.visible} : null,
              findHits: openFind.hits.length,
            },
            after: {
              hasTitle: afterText.includes("Send 3 changes for review?"),
              dialogs: afterState.dialogs.length,
              confirmStillThere: afterSnap.elements.some((row) => row.name === "Confirm changes"),
              confirmClicked: window.__events.includes("confirm-click"),
            },
          };
        })()`;
        const outcome = await helperClient.evaluate(expression);
        console.log(`    page helpers: ${JSON.stringify(outcome)}`);
        if (outcome?.error) {
          // Signed out the gate refuses the local fixture page too — that is
          // the gate working, not the helpers failing. The gate's own checks
          // are what this launch is for.
          const gated = signin === "out" || (signin === undefined && !machineSignedIn());
          if (gated && outcome.error === "shadow controls missing from snapshot") {
            console.log("    page helpers: skipped — signed out, the gate refuses the local fixture");
          } else {
            failures.push(`page helpers: ${outcome.error}`);
          }
        } else if (outcome) {
          if (!outcome.before?.shadowButton || !outcome.before?.shadowInput) {
            failures.push("a custom-element button or shadow input is missing from snapshot()");
          }
          if (!outcome.before?.hasSlotted) failures.push("slotted text is missing from __hook.text()");
          if (!outcome.shadow?.clicked || !outcome.shadow?.events?.includes("shadow-click")) {
            failures.push("click() on a custom-element/shadow ref did not run the handler");
          }
          if (outcome.shadow?.fieldValue !== "secret" || !outcome.shadow?.events?.includes("shadow-input:secret")) {
            failures.push("type() into a shadow input did not update it or fire input");
          }
          if (!outcome.fill?.matches || outcome.fill?.length !== outcome.fill?.expected ||
              outcome.fill?.valueLength !== outcome.fill?.expected) {
            failures.push("fill() did not put the whole long text into the shadow input");
          }
          if (!outcome.fill?.events?.includes("shadow-change") ||
              !outcome.fill?.events?.some((event) => event.startsWith("shadow-input:"))) {
            failures.push("fill() did not fire input and change on the shadow input");
          }
          const fields = outcome.fields;
          if (!fields) {
            failures.push("the contenteditable/textarea/input fill and type checks did not run");
          } else {
            const lines = (text) => String(text ?? "").replace(/\r/g, "").trim();
            const ef = fields.editorFill ?? {};
            if (!ef.matches || ef.length !== 7 || ef.expected !== 7 || ef.value !== "one\ntwo") {
              failures.push(`fill() of a contenteditable did not report "one\\ntwo": ${JSON.stringify(ef)}`);
            }
            if (!/<div|<br/i.test(fields.editorFillHtml ?? "")) {
              failures.push(`fill() of a contenteditable left no block/<br> line break in innerHTML: ${JSON.stringify(fields.editorFillHtml)}`);
            }
            if (String(fields.editorFillHtml ?? "").includes("one\ntwo")) {
              failures.push("fill() of a contenteditable left the newline in one raw text node");
            }
            if (lines(fields.editorFillText) !== "one\ntwo") {
              failures.push(`fill() of a contenteditable innerText is not two lines: ${JSON.stringify(fields.editorFillText)}`);
            }
            if (!(fields.editorFillEvents?.input > 0) || !(fields.editorFillEvents?.change > 0)) {
              failures.push(`fill() of a contenteditable did not fire input and change: ${JSON.stringify(fields.editorFillEvents)}`);
            }
            if (!fields.editorReplace?.matches || fields.editorReplace?.value !== "alpha\n\nbeta") {
              failures.push(`fill() did not replace a contenteditable's content with a blank line kept: ${JSON.stringify(fields.editorReplace)}`);
            }
            if (!/<div><br><\/div>|<br\s*\/?>/i.test(fields.editorReplaceHtml ?? "")) {
              failures.push(`fill() of a contenteditable dropped the blank line's <div><br>/<br>: ${JSON.stringify(fields.editorReplaceHtml)}`);
            }
            if (!fields.editorClear?.matches || fields.editorCleared !== "") {
              failures.push("fill() with empty text did not clear the contenteditable");
            }
            const et = fields.editorType ?? {};
            if (!et.matches || et.typed !== 5 || et.value !== "one\ntwo!") {
              failures.push(`type() into a contenteditable did not append char by char: ${JSON.stringify(et)}`);
            }
            if (!/<div|<br/i.test(fields.editorTypeHtml ?? "")) {
              failures.push(`type() into a contenteditable made no line break for a newline: ${JSON.stringify(fields.editorTypeHtml)}`);
            }
            if (!(fields.editorTypeEvents?.keydown >= 5) || !(fields.editorTypeEvents?.keyup >= 5) ||
                !(fields.editorTypeEvents?.beforeinput >= 5) || !(fields.editorTypeEvents?.input > 0) ||
                !(fields.editorTypeEvents?.change > 0)) {
              failures.push(`type() into a contenteditable did not fire per-char key/input events and change: ${JSON.stringify(fields.editorTypeEvents)}`);
            }
            if (!fields.notesFill?.matches || fields.notesValue !== "line one\nline two" ||
                !(fields.notesFillEvents?.input > 0) || !(fields.notesFillEvents?.change > 0)) {
              failures.push(`fill() on a textarea did not set the value with input and change: ${JSON.stringify(fields.notesFill)} / ${JSON.stringify(fields.notesValue)} / ${JSON.stringify(fields.notesFillEvents)}`);
            }
            if (!fields.notesType?.matches || fields.notesType?.typed !== 9 ||
                fields.notesAfterType !== "line one\nline two end\nlast" ||
                !(fields.notesTypeEvents?.keydown >= 9) || !(fields.notesTypeEvents?.keyup >= 9) ||
                !(fields.notesTypeEvents?.beforeinput >= 9)) {
              failures.push(`type() on a textarea did not append with a newline: ${JSON.stringify(fields.notesType)} / ${JSON.stringify(fields.notesAfterType)} / ${JSON.stringify(fields.notesTypeEvents)}`);
            }
            if (!fields.titleFill?.matches || fields.titleValue !== "hello" ||
                fields.titleFill?.length !== 5 || fields.titleFill?.expected !== 5 ||
                !(fields.titleFillEvents?.input > 0) || !(fields.titleFillEvents?.change > 0)) {
              failures.push(`fill() on an input did not replace its value: ${JSON.stringify(fields.titleFill)} / ${JSON.stringify(fields.titleValue)} / ${JSON.stringify(fields.titleFillEvents)}`);
            }
            if (!fields.titleType?.matches || fields.titleType?.typed !== 6 ||
                fields.titleAfterType !== "hello world" ||
                !(fields.titleTypeEvents?.keydown >= 6) || !(fields.titleTypeEvents?.keyup >= 6) ||
                !(fields.titleTypeEvents?.beforeinput >= 6)) {
              failures.push(`type() on an input did not append char by char: ${JSON.stringify(fields.titleType)} / ${JSON.stringify(fields.titleAfterType)} / ${JSON.stringify(fields.titleTypeEvents)}`);
            }
            const errs = fields.fieldErrors ?? {};
            if (!errs.readonly?.includes("read-only")) failures.push(`fill() on a read-only field said: ${JSON.stringify(errs.readonly)}`);
            if (!errs.checkbox?.includes("checkbox")) failures.push(`fill() on a checkbox said: ${JSON.stringify(errs.checkbox)}`);
            if (!errs.button?.includes("cannot be filled")) failures.push(`fill() on a button said: ${JSON.stringify(errs.button)}`);
            if (!errs.disabled?.includes("disabled")) failures.push(`type() on a disabled field said: ${JSON.stringify(errs.disabled)}`);
            if (fields.numberFill?.matches !== false || fields.numberFill?.value !== "" || !fields.numberFill?.note) {
              failures.push(`fill() on a number input with letters reported plain success: ${JSON.stringify(fields.numberFill)}`);
            }
          }
          if (outcome.closed?.dialogText) failures.push("a closed dialog's text is in page text");
          if (outcome.closed?.dialogs !== 0) failures.push("a closed dialog is listed in state().dialogs");
          if (!outcome.open?.hasTitle || !outcome.open?.hasBody) {
            failures.push("an open modal's text is missing from page text");
          }
          if (outcome.open?.dialogs !== 1 || !outcome.open?.dialogText?.includes("Send 3 changes")) {
            failures.push("an open modal is missing from state().dialogs");
          }
          if (!outcome.open?.confirmModal || !outcome.open?.dialogRow?.dialog) {
            failures.push("an open modal's button or dialog row is missing state from snapshot()");
          }
          if (!(outcome.open?.findHits > 0)) failures.push("find() did not see text inside the open modal");
          if (outcome.after?.hasTitle) failures.push("a closed modal's text still appears in page text");
          if (outcome.after?.dialogs !== 0) failures.push("state().dialogs did not clear after the modal closed");
          if (outcome.after?.confirmStillThere) failures.push("a closed modal's button still appears in snapshot()");
          if (!outcome.after?.confirmClicked) failures.push("click() on the modal button did not run its handler");
        }
      } catch (failure) {
        failures.push(`the page helper check failed: ${failure}`);
      } finally {
        helperClient?.close();
        if (helperTab?.id) {
          try {
            await fetch(`http://127.0.0.1:${port}/json/close/${helperTab.id}`);
          } catch {
            // already gone
          }
        }
        fixtureServer.close();
      }
    }

    // ---- a JavaScript dialog in one tab: named, answerable, never a wedge ----
    //
    // The incident: a beforeunload dialog on one tab froze its renderer, and
    // every browser.* call waited out its timeout while Page.handleJavaScriptDialog
    // answered "No dialog is showing". The fake host asks the browser for tasks
    // directly (GET /browser/tasks, POST /browser/tasks/<id>) and times each
    // answer: the tab list must still answer and name the dialog, a read or a
    // protocol call must be refused at once with the dialog named, and
    // Page.handleJavaScriptDialog must actually dismiss or accept it.
    if (dialogsCheck) {
      const dialogFixture = `<!doctype html><meta charset="utf-8"><title>hook dialog fixture</title>
<button id="ask">Ask</button>
<textarea id="draft">unsaved</textarea>
<script>
document.getElementById("ask").addEventListener("click", function () { location.reload(); });
window.addEventListener("beforeunload", function (event) {
  event.preventDefault();
  event.returnValue = "";
});
</script>`;
      const dialogServer = createServer((request, response) => {
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        response.end(dialogFixture);
      });
      await new Promise((done) => dialogServer.listen(0, "127.0.0.1", done));
      const dialogFixtureUrl = `http://127.0.0.1:${dialogServer.address().port}/`;
      let dialogClient = null;
      let dialogTarget = null;
      try {
        const created = await fetch(
          `http://127.0.0.1:${port}/json/new?${encodeURIComponent(dialogFixtureUrl)}`,
          { method: "PUT", signal: AbortSignal.timeout(5000) },
        );
        dialogTarget = await created.json();
        dialogClient = connect(dialogTarget.webSocketDebuggerUrl);
        await dialogClient.opened;
        // A protocol send can never be left to hang this check: a renderer held
        // by a dialog does not answer, which is the whole point of it.
        const cdp = (method, params = {}, ms = 5000) =>
          Promise.race([
            dialogClient.send(method, params).then((result) => ({ ok: true, result })),
            sleep(ms).then(() => ({ ok: false, timedOut: true })),
          ]);
        await cdp("Runtime.enable", {}, 3000);
        for (let i = 0; i < 50; i++) {
          const ready = await cdp(
            "Runtime.evaluate",
            { expression: "document.readyState", returnByValue: true },
            2000,
          );
          if (ready.ok && ready.result?.result?.value === "complete") break;
          await sleep(100);
        }

        // 1. The tab list answers and lists the fixture with no dialog field.
        const listed = await dialogs.ask("tabs", {}, 6000);
        const fixtureRow = (listed.answer?.tabs ?? []).find((row) =>
          String(row.url ?? "").startsWith(dialogFixtureUrl),
        );
        let dialogTab = "";
        if (listed.timedOut || listed.answer?.ok !== true || !fixtureRow) {
          failures.push(`the dialog fixture tab is missing from browser.tabs: ${JSON.stringify(listed).slice(0, 300)}`);
        } else {
          dialogTab = fixtureRow.id;
          if (fixtureRow.dialog) failures.push("a tab with no dialog already carries a dialog field");
        }

        if (dialogTab) {
          // 2. No dialog: Page.handleJavaScriptDialog says so.
          const none = await dialogs.ask(
            "cdp",
            { tab: dialogTab, method: "Page.handleJavaScriptDialog", params: { accept: true } },
            6000,
          );
          if (none.answer?.ok !== false || !/no javascript dialog/i.test(none.answer?.error ?? "")) {
            failures.push(`Page.handleJavaScriptDialog with no dialog said: ${JSON.stringify(none.answer).slice(0, 200)}`);
          }

          // 3. The incident: a beforeunload dialog, raised by a click on the
          // page's button inside a user-gesture evaluation (Chrome shows a
          // beforeunload dialog only after the page has been interacted with).
          await cdp("Page.bringToFront", {}, 2000);
          const clicked = await cdp(
            "Runtime.evaluate",
            {
              expression: 'document.getElementById("ask").click()',
              userGesture: true,
              returnByValue: true,
            },
            3000,
          );
          // The evaluation can stay unanswered while the reload's dialog is up
          // (the dialog freezes the renderer), so a timeout here is expected: the
          // tab poll below is what proves the dialog opened.
          void clicked;
          let dialogRow = null;
          for (let attempt = 0; attempt < 30; attempt++) {
            await sleep(150);
            const probe = await dialogs.ask("tabs", {}, 4000);
            const found = (probe.answer?.tabs ?? []).find((row) => row.id === dialogTab);
            if (found?.dialog) {
              dialogRow = found;
              break;
            }
          }
          if (!dialogRow) {
            failures.push("a beforeunload dialog did not show up in browser.tabs");
          } else {
            if (dialogRow.dialog.kind !== "beforeunload") {
              failures.push(`the beforeunload dialog was reported as ${JSON.stringify(dialogRow.dialog.kind)}`);
            }
            if (!dialogRow.dialog.message) failures.push("the beforeunload dialog carried no message");
          }

          // 4. The tab list still answers fast while the dialog is up, and a read
          // or a protocol call is refused at once, naming the dialog.
          const tabsWhile = await dialogs.ask("tabs", {}, 6000);
          if (tabsWhile.timedOut || tabsWhile.answer?.ok !== true) {
            failures.push(`browser.tabs did not answer with a dialog up (${tabsWhile.ms} ms)`);
          } else if (tabsWhile.ms > 4000) {
            failures.push(`browser.tabs took ${tabsWhile.ms} ms with a dialog up`);
          } else {
            console.log(`    dialogs: browser.tabs answered in ${tabsWhile.ms} ms with a beforeunload dialog up`);
          }
          const readWhile = await dialogs.ask("read", { tab: dialogTab }, 6000);
          if (readWhile.timedOut) {
            failures.push("browser.read hung while another tab's dialog was up");
          } else if (
            readWhile.answer?.ok !== false ||
            !/javascript dialog/i.test(readWhile.answer?.error ?? "") ||
            !/beforeunload/i.test(readWhile.answer?.error ?? "") ||
            !/Page\.handleJavaScriptDialog/.test(readWhile.answer?.error ?? "")
          ) {
            failures.push(`browser.read with a dialog said: ${JSON.stringify(readWhile.answer).slice(0, 300)}`);
          }
          const shotWhile = await dialogs.ask(
            "cdp",
            { tab: dialogTab, method: "Page.captureScreenshot", params: {} },
            6000,
          );
          if (shotWhile.timedOut || shotWhile.answer?.ok !== false || !/javascript dialog/i.test(shotWhile.answer?.error ?? "")) {
            failures.push(`a protocol call with a dialog up said: ${JSON.stringify(shotWhile.answer).slice(0, 300)}`);
          }

          // 5. Dismiss it: the page is readable again and the tab has no dialog.
          const dismissed = await dialogs.ask(
            "cdp",
            { tab: dialogTab, method: "Page.handleJavaScriptDialog", params: { accept: false } },
            6000,
          );
          if (dismissed.timedOut || dismissed.answer?.ok !== true) {
            failures.push(`Page.handleJavaScriptDialog accept:false said: ${JSON.stringify(dismissed.answer).slice(0, 250)}`);
          }
          let recovered = null;
          for (let attempt = 0; attempt < 20; attempt++) {
            await sleep(150);
            recovered = await dialogs.ask("read", { tab: dialogTab }, 6000);
            if (recovered.answer?.ok === true) break;
          }
          if (recovered?.answer?.ok !== true) {
            failures.push(`browser.read did not recover after the dialog was dismissed: ${JSON.stringify(recovered?.answer).slice(0, 300)}`);
          }
          const listedAfter = await dialogs.ask("tabs", {}, 6000);
          const rowAfter = (listedAfter.answer?.tabs ?? []).find((row) => row.id === dialogTab);
          if (rowAfter?.dialog) failures.push("the dismissed dialog is still reported on the tab");

          // 6. A command that opens alert() itself: answered at once with the
          // dialog named instead of holding the call until the host gives up.
          const alertRun = await dialogs.ask(
            "cdp",
            {
              tab: dialogTab,
              method: "Runtime.evaluate",
              params: {
                expression: 'alert("stopped here"); 1',
                returnByValue: true,
                userGesture: true,
              },
            },
            9000,
          );
          if (alertRun.timedOut) {
            failures.push("a command that opened alert() held the call for the whole timeout");
          } else if (
            alertRun.answer?.ok !== false ||
            !/javascript dialog/i.test(alertRun.answer?.error ?? "") ||
            !/stopped here/.test(alertRun.answer?.error ?? "")
          ) {
            failures.push(`a command that opened alert() answered: ${JSON.stringify(alertRun.answer).slice(0, 300)}`);
          } else if (alertRun.ms > 4000) {
            failures.push(`the in-flight alert() command was only answered after ${alertRun.ms} ms`);
          } else {
            console.log(`    dialogs: an in-flight command blocked by alert() was answered in ${alertRun.ms} ms`);
          }
          const alertTabs = await dialogs.ask("tabs", {}, 6000);
          const alertRow = (alertTabs.answer?.tabs ?? []).find((row) => row.id === dialogTab);
          if (alertRow?.dialog?.kind !== "alert" || alertRow?.dialog?.message !== "stopped here") {
            failures.push(`the alert dialog was reported as ${JSON.stringify(alertRow?.dialog)}`);
          }
          const accepted = await dialogs.ask(
            "cdp",
            { tab: dialogTab, method: "Page.handleJavaScriptDialog", params: { accept: true } },
            6000,
          );
          if (accepted.timedOut || accepted.answer?.ok !== true) {
            failures.push(`Page.handleJavaScriptDialog accept:true said: ${JSON.stringify(accepted.answer).slice(0, 250)}`);
          }
          let afterAlert = null;
          for (let attempt = 0; attempt < 20; attempt++) {
            await sleep(150);
            afterAlert = await dialogs.ask("read", { tab: dialogTab }, 6000);
            if (afterAlert.answer?.ok === true) break;
          }
          if (afterAlert?.answer?.ok !== true) {
            failures.push(`browser.read did not recover after the alert was accepted: ${JSON.stringify(afterAlert?.answer).slice(0, 300)}`);
          }
        }
      } catch (failure) {
        failures.push(`the dialog check failed: ${failure}`);
      } finally {
        dialogClient?.close();
        if (dialogTarget?.id) {
          try {
            await fetch(`http://127.0.0.1:${port}/json/close/${dialogTarget.id}`, {
              signal: AbortSignal.timeout(3000),
            });
          } catch {
            // already gone
          }
        }
        dialogServer.close();
      }
    }

    // ---- the sandbox, through a host that asked for a script ----------------
    if (codeCheck) {
      if (!(await code.waitForBooted(20000))) {
        failures.push("no page asked the host for anything, so no code runner was registered");
      } else {
        const runs = await code.check();
        failures.push(...runs);
        if (runs.length) console.log(`    requests: ${code.seen.join(", ")}`);
        if (!runs.length) {
          console.log(`    sandbox: ${code.runs.length} scripts ran in the page`);
        }
      }
    }

    // A signed-out page has one job: the card, and no conversation surface. A
    // signed-in page has the tab list and the dock. The switch is the only thing
    // that decides which, and the page must follow it exactly.
    if (signin === "out") {
      if (!report.gate) {
        failures.push("no sign-in card on a signed-out page");
      } else {
        if (!report.gate.visible) failures.push("the sign-in card is hidden");
        if (!/sign in/i.test(report.gate.title)) {
          failures.push(`the card's title is "${report.gate.title}"`);
        }
        if (!/sign in/i.test(report.gate.button)) {
          failures.push(`the card's button is "${report.gate.button}"`);
        }
        if (!report.gate.copy) failures.push("the card has no explanation");
      }
      if (!report.seamHidden) failures.push("the signed-out page still shows the browser");
      if (report.dock) failures.push("a signed-out page mounted the dock");
    } else {
      if (report.tabs.length < 1) failures.push("the tab list is empty: the mojom read failed");
      if (!report.tabs.some((tab) => tab.active)) failures.push("no tab is marked active");
      if (!report.dock) failures.push("no dock: the panel bundle did not mount");
      else {
        if (report.dock.width < 300) failures.push(`the dock is ${report.dock.width}px, narrower than 380`);
        if (!report.dock.composer) failures.push("the dock has no composer");
      }
    }

    // ---- one send, so the transport is exercised rather than painted --------
    const roundTrip = signin === "out" ? null : await client.evaluate(`(async () => {
      const box = document.querySelector('#dock textarea');
      if (!box) return { error: 'no textarea' };
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(box, 'ping from the smoke check');
      box.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((done) => setTimeout(done, 120));
      const form = box.closest('form');
      if (form) form.requestSubmit();
      await new Promise((done) => setTimeout(done, 3000));
      return { text: document.querySelector('#dock')?.textContent?.slice(-240) ?? '' };
    })()`);
    if (signin !== "out" && !roundTrip?.text?.includes("smoke check")) {
      failures.push("a sent message never reached the thread");
    }

    const problems = problemsOf(client);
    if (problems.length) {
      console.error(warn("console problems:"));
      for (const problem of problems) console.error(`  ${problem}`);
      failures.push(`${problems.length} console error(s)`);
    }

    // ---- the side panel ------------------------------------------------------
    let panelShotTarget = null;
    if (sidePanel) {
      const panelTarget = (await waitFor(`http://127.0.0.1:${port}/json/list`, 5000) ?? []).find(
        (target) => target.url.startsWith("chrome://hook-panel"),
      );
      if (!panelTarget) {
        failures.push("--side-panel was set, but no chrome://hook-panel target exists");
      } else {
        const panel = connect(panelTarget.webSocketDebuggerUrl);
        await panel.opened;
        await panel.send("Runtime.enable");
        await sleep(2000);
        // The panel's width is Chromium's to choose (360 today), so what is
        // asserted is that the dock *fits* it: it used to be a fixed 380px, which
        // left 20px — the close button among them — outside the panel.
        const panelDock = await panel.evaluate(`(() => {
          const dock = document.querySelector('#dock > .dock');
          if (!dock) return null;
          const rect = (el) => {
            const r = el.getBoundingClientRect();
            return { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width) };
          };
          const close = dock.querySelector('.dock-actions .icon-btn');
          return {
            width: rect(dock).width,
            viewport: document.documentElement.clientWidth,
            overflow: Math.max(0, document.body.scrollWidth - document.documentElement.clientWidth),
            close: close ? rect(close) : null,
            composer: !!dock.querySelector('textarea'),
          };
        })()`);
        console.log(`    side panel: ${JSON.stringify(panelDock)}`);
        if (!panelDock?.composer) failures.push("the side panel did not draw the dock");
        else if (panelDock.width < 300) failures.push(`the side panel's dock is ${panelDock.width}px wide`);
        else if (panelDock.overflow > 0) {
          failures.push(
            `the dock is ${panelDock.width}px in a ${panelDock.viewport}px panel: ${panelDock.overflow}px of it is off-screen`,
          );
        } else if (!panelDock.close || panelDock.close.right > panelDock.viewport || panelDock.close.left < 0) {
          failures.push(`the dock's close button is outside the panel (${JSON.stringify(panelDock.close)})`);
        }
        const panelProblems = problemsOf(panel);
        if (panelProblems.length) {
          console.error(warn(`side panel console problems: ${panelProblems.length}`));
          failures.push(`${panelProblems.length} console error(s) in the side panel`);
        }
        if (shot) {
          panelShotTarget = panel;
        } else {
          panel.close();
        }
      }
    }

    // ---- the browser starting its own host -----------------------------------
    //
    // `docs/browser-host.md`, steps 1 and 3. The page asks for the channel as it
    // loads; the browser's own host is not answering (nothing is, or only another
    // product's host is, which answers /health but owns no tabs), so the browser
    // process launches `hook-host.exe` (`host/hook_host.cc`) and only accepts the
    // descriptor that names its child. The pid is the assertion: a descriptor that
    // was already there is not this run's, and one that survives the browser is
    // not "kill on exit". The product is the other half of step 3: the host is
    // the browser's own, not a chat app borrowed for the occasion.
    if (hostCheck) {
      if (existing) {
        console.error(warn(
          `Hook Browser's own host is already answering (${existing.product}, pid ${existingDescriptor?.pid}, ${existingDescriptor?.file}): ` +
            `--host proves a launch, so close Hook Browser and run again to check this`,
        ));
      } else {
        const deadline = Date.now() + 30000;
        let started = null;
        let health = null;
        while (Date.now() < deadline) {
          const descriptor = readDescriptor();
          if (descriptor?.pid) {
            health = await descriptorAlive(descriptor);
            if (health) {
              started = descriptor;
              break;
            }
          }
          await sleep(500);
        }
        if (!started) {
          failures.push(
            "--host was set, but the browser started no host: no descriptor answered /health",
          );
        } else {
          hostPid = started.pid;
          console.log(`    host: pid ${hostPid}, ${health.product} ${health.version}`);
          if (processAlive(child.pid) && hostPid === child.pid) {
            failures.push("the descriptor names the browser itself, not a host");
          }
          if (health.product !== "browser") {
            failures.push(
              `the host serves the "${health.product}" product, not "browser" ` +
                `(hook-host, not a chat app)`,
            );
          }
          if (started.file !== "browser-channel.browser.json") {
            failures.push(
              `the host published ${started.file}: the browser's own host writes ` +
                `browser-channel.browser.json, so this one is another product's`,
            );
          }
        }
      }
    }

    // ---- the codecs the build has to carry -----------------------------------
    //
    // The capability report: what the build claims it can play. Two builds are
    // worth checking and they get it from opposite places. `out/Dev` carries
    // FFmpeg's own decoders (`proprietary_codecs`, `ffmpeg_branding = "Chrome"`),
    // so it answers for free; a shipped build carries none and answers from the
    // platform (Windows' Media Foundation, via patches 0022-0025). Run this on
    // both -- a claim that only holds with FFmpeg compiled in is a browser that
    // cannot play an MP4 in the build anyone installs.
    if (codecCheck) {
      const codecs = await client.evaluate(`(() => {
        const video = document.createElement("video");
        const audio = document.createElement("audio");
        return {
          h264: video.canPlayType('video/mp4; codecs="avc1.42E01E"'),
          aac: audio.canPlayType('audio/mp4; codecs="mp4a.40.2"'),
          vp9: video.canPlayType('video/webm; codecs="vp9"'),
        };
      })()`);
      console.log(`    codecs: ${JSON.stringify(codecs)}`);
      if (!codecs?.h264) failures.push('H.264 does not decode: the dev build gets it from args.gn (proprietary_codecs), a shipped build from Media Foundation');
      if (!codecs?.aac) failures.push('AAC does not decode: the dev build gets it from args.gn (ffmpeg_branding = "Chrome"), a shipped build from Media Foundation');
      if (!codecs?.vp9) failures.push("VP9 does not decode, which is wider than the codec flags");

      // `canPlayType` is what the build *claims* (the codec tables, the platform
      // report, the parsers). Every site that streams rather than serves a file
      // asks a second question — MediaSource — and it is answered from a
      // different list, which is how a build can play a local MP4 and still tell
      // YouTube "not supported".
      const mse = await client.evaluate(`(() => ({
        h264: MediaSource.isTypeSupported('video/mp4; codecs="avc1.42E01E"'),
        aac: MediaSource.isTypeSupported('audio/mp4; codecs="mp4a.40.2"'),
      }))()`);
      console.log(`    mse: ${JSON.stringify(mse)}`);
      if (!mse?.h264) {
        failures.push(
          "MediaSource refuses H.264: stream_parser_factory's list is not in " +
            "0025 (browser/patches), so a MSE site says \"not supported\"",
        );
      }

      // And the frame itself, when a file is handed over: a claim is not a
      // decode, which is exactly the difference the OS-decoder work turned on.
      //
      // It runs on a served page, not on chrome://hook: a chrome:// page has every
      // cross-scheme subresource refused by the URL safety check, so a video
      // element there can only ever report that, never anything about a decoder.
      if (media) {
        const bytes = readFileSync(resolve(media));
        const probe = `<!doctype html><meta charset="utf-8"><title>media probe</title>
<video id="v" muted playsinline></video>
<script>
window.__frames = 0;
const v = document.getElementById("v");
v.src = "/media.mp4";
if (v.requestVideoFrameCallback) {
  const tick = () => { window.__frames += 1; v.requestVideoFrameCallback(tick); };
  v.requestVideoFrameCallback(tick);
}
window.__mse = async (ms) => {
  const result = { playable: false, frames: 0, error: null, readyState: 0, currentTime: 0 };
  const kind = 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"';
  if (!window.MediaSource || !MediaSource.isTypeSupported(kind)) {
    result.error = "isTypeSupported said no";
    return result;
  }
  const element = document.createElement("video");
  element.muted = true;
  element.playsInline = true;
  document.body.appendChild(element);
  if (element.requestVideoFrameCallback) {
    const tick = () => { result.frames += 1; element.requestVideoFrameCallback(tick); };
    element.requestVideoFrameCallback(tick);
  }
  const source = new MediaSource();
  element.src = URL.createObjectURL(source);
  await new Promise((done) => source.addEventListener("sourceopen", done, { once: true }));
  const buffer = source.addSourceBuffer(kind);
  const bytes = new Uint8Array(await (await fetch("/media.mp4")).arrayBuffer());
  try {
    await new Promise((done, fail) => {
      buffer.addEventListener("updateend", done, { once: true });
      buffer.addEventListener("error", fail, { once: true });
      buffer.appendBuffer(bytes);
    });
  } catch (error) {
    result.error = "append failed: " + String(error);
    return result;
  }
  // No endOfStream() before playing: a site that streams never signals the
  // end while it plays, and endOfStream() is what let this check pass while
  // the audio decoder produced nothing -- EOS forces the buffering state to
  // HAVE_ENOUGH on its own, so the video ran even though audio never started
  // (0030-adts-is-not-raw-aac). A wait without EOS is the streaming case: the
  // audio pipeline has to reach HAVE_ENOUGH by itself.
  element.play().catch((error) => { result.playError = String(error); });
  await new Promise((done) => setTimeout(done, ms));
  try { source.endOfStream(); } catch (error) { /* not part of the measurement */ }
  result.readyState = element.readyState;
  result.currentTime = Number(element.currentTime.toFixed(3));
  if (!result.error && element.error) result.error = element.error.message;
  result.playable = result.frames > 0;
  return result;
};
window.__play = async (ms) => {
  try { await v.play(); } catch (error) { /* counted below */ }
  await new Promise((done) => setTimeout(done, ms));
  return {
    frames: window.__frames,
    audioBytes: v.webkitAudioDecodedByteCount || 0,
    currentTime: Number(v.currentTime.toFixed(3)),
    readyState: v.readyState,
    videoWidth: v.videoWidth,
    error: v.error ? v.error.message : null,
  };
};
</script>`;
        const mediaServer = createServer((request, response) => {
          if (request.url === "/media.mp4") {
            response.writeHead(200, {
              "Content-Type": "video/mp4",
              "Content-Length": String(bytes.length),
            });
            response.end(bytes);
            return;
          }
          response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          response.end(probe);
        });
        await new Promise((done) => mediaServer.listen(0, "127.0.0.1", done));
        const mediaPort = mediaServer.address().port;
        let playable = null;
        try {
          await client.send("Page.navigate", {
            url: `http://127.0.0.1:${mediaPort}/probe.html`,
          });
          await sleep(1200);
          playable = await client.evaluate("window.__play(2500)");
        } finally {
          mediaServer.close();
          // Back to the page the checks after this one are about.
          await client.send("Page.navigate", { url: PAGE });
          await sleep(1500);
        }
        console.log(`    media: ${JSON.stringify(playable)}`);
        // A frame is the proof for a picture; decoded bytes are the proof for
        // sound, and an audio-only file (.m4a) has no frame to count. Either one
        // is a decode; a claim alone is neither.
        if (!(playable?.frames > 0) && !(playable?.audioBytes > 0)) {
          failures.push(
            `a local file produced neither a decoded frame nor decoded audio (${JSON.stringify(playable)}): ` +
              "the capability is advertised, the decoder is not producing anything",
          );
        }
        if (mseCheck) {
          // The claim in `mse` above is a list; this is the append. A site that
          // streams asks both, and they are answered from different tables.
          await client.send("Page.navigate", { url: `http://127.0.0.1:${mediaPort}/probe.html` });
          await sleep(800);
          const appended = await client.evaluate("window.__mse(3000)");
          console.log(`    mse append: ${JSON.stringify(appended)}`);
          // A frame is painted once even when the stream then stalls on its
          // audio (0030-adts-is-not-raw-aac), so a frame count is not enough:
          // the media time has to be moving.
          if (!(appended?.frames > 0) || !(appended?.currentTime > 0)) {
            failures.push(
              `a fragmented MP4 appended to a MediaSource did not play (${JSON.stringify(appended)}): ` +
                "isTypeSupported may be claiming a stream the parser cannot take, or the audio never started",
            );
          }
        }
      }
    }

    // ---- the built-in ad/tracker blocker ------------------------------------
    //
    // A local page fetches a host EasyPrivacy blocks (Google Analytics) and a
    // same-origin control. The fetch has to reject *and* the browser's own
    // blocked-request counter has to move, so a network failure cannot pass for
    // the blocker and the blocker cannot pass without cancelling anything.
    if (adblockCheck) {
      const readAdblock = `(async () => {
        const module = await import("./hook.mojom-webui.js");
        const handler = module.PageHandler.getRemote();
        const reply = await handler.getAdblock();
        const stats = reply.stats ?? reply;
        return {
          enabled: stats.enabled,
          version: stats.version,
          blockedRequests: stats.blockedRequests ?? stats.blocked_requests ?? 0,
          hostRules: stats.hostRules ?? stats.host_rules ?? 0,
          keywordRules: stats.keywordRules ?? stats.keyword_rules ?? 0,
        };
      })()`;
      const before = await client.evaluate(readAdblock);
      console.log(`    adblock: ${JSON.stringify(before)}`);
      if (!before?.enabled) failures.push("--adblock: the blocker is off in a fresh profile");
      if (!/EasyList/.test(before?.version ?? "")) {
        failures.push(`--adblock: compiled ruleset has no EasyList version (${before?.version ?? "none"})`);
      }
      if (!(before?.hostRules > 100000)) {
        failures.push(`--adblock: the ruleset has only ${before?.hostRules ?? 0} host entries`);
      }
      const adblockPage = `<!doctype html><meta charset="utf-8"><title>adblock probe</title>
<script>
window.__adblockProbe = (async () => {
  const result = { blocked: null, control: null };
  try {
    await fetch("https://www.google-analytics.com/analytics.js", { mode: "no-cors", cache: "no-store" });
    result.blocked = "loaded";
  } catch (error) {
    result.blocked = "blocked";
  }
  try {
    const response = await fetch("/ok");
    result.control = response.ok ? "ok" : "bad";
  } catch (error) {
    result.control = String(error);
  }
  return result;
})();
</script>`;
      const probed = createServer((request, response) => {
        if (request.url === "/ok") {
          response.writeHead(200, { "Content-Type": "text/plain" });
          response.end("ok");
          return;
        }
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        response.end(adblockPage);
      });
      await new Promise((done) => probed.listen(0, "127.0.0.1", done));
      const probePort = probed.address().port;
      let outcome = null;
      try {
        await client.send("Page.navigate", {
          url: `http://127.0.0.1:${probePort}/probe.html`,
        });
        await sleep(1200);
        outcome = await client.evaluate("window.__adblockProbe");
      } finally {
        probed.close();
        await client.send("Page.navigate", { url: PAGE });
        await sleep(1500);
      }
      console.log(`    adblock probe: ${JSON.stringify(outcome)}`);
      if (outcome?.blocked !== "blocked") {
        failures.push("--adblock: a Google Analytics request was not cancelled");
      }
      if (outcome?.control !== "ok") {
        failures.push(`--adblock: the local control request failed (${outcome?.control})`);
      }
      const after = await client.evaluate(readAdblock);
      const delta = (after?.blockedRequests ?? 0) - (before?.blockedRequests ?? 0);
      console.log(`    adblock blocked: ${delta} request(s)`);
      if (!(delta >= 1)) {
        failures.push("--adblock: the page's request failed but the blocker counted no cancellation");
      }
    }

    // ---- the real backend, when a Hook app is running ------------------------
    if (channelCheck) {
      const state = await client.evaluate(`(async () => {
        const module = await import("./hook.mojom-webui.js");
        const handler = module.PageHandler.getRemote();
        const status = await handler.getChannel();
        const list = await handler.listChats();
        // How the dock is told to draw a turn. /settings is append-only, so a
        // host too old to know it answers an error here and the panel falls back
        // to the simple view; this check is where that gets noticed. (No backticks
        // in this block: it is the body of a template literal.)
        let settings = null;
        let settingsError = null;
        try {
          settings = await handler.getSettings();
        } catch (error) {
          settingsError = String(error);
        }
        const first = list.chats[0];
        let view = null;
        let refused = null;
        let stream = null;
        if (first) {
          const got = await handler.getChat(first.id);
          view = got.chat
            ? { title: got.chat.chat.title, messages: got.chat.messages.length, busy: got.chat.chat.busy }
            : null;
          // A whitespace-only message is refused by hook-core before any turn:
          // this proves the write path without spending a model call.
          refused = await handler.sendMessage(first.id, "   ");

          // The turn as it is written, over the observer the dock's transport
          // uses. A chat that is idle answers started and done at once, so this
          // proves the route, the SSE parser in the browser process and the mojom
          // push without spending a model call. (No backticks in here: this whole
          // block is the body of a template literal.)
          const seen = [];
          const receiver = new module.ChatObserverReceiver({
            onChatEvent: (frame) => seen.push(frame),
            onChatEnd: (error) =>
              seen.push(JSON.stringify({ kind: "end", error: String(error ?? "") })),
          });
          handler.observeChat(first.id, receiver.$.bindNewPipeAndPassRemote());
          for (let i = 0; i < 100 && seen.length < 2; i++) {
            await new Promise((done) => setTimeout(done, 100));
          }
          if (receiver.$.close) receiver.$.close();
          stream = seen.slice(0, 4);
        }
        return {
          available: status.available,
          reason: status.reason,
          chats: list.chats.length,
          listError: list.error,
          view,
          refused,
          stream,
          settings,
          settingsError,
        };
      })()`);
      console.log(`    channel: ${JSON.stringify(state)}`);
      if (!state?.available) {
        failures.push(`the browser sees no channel: ${state?.reason ?? "no answer"}`);
      } else {
        if (typeof state.settings?.advancedMode !== "boolean") {
          failures.push(
            state.settingsError
              ? `the host answered no advanced mode (${state.settingsError}): ` +
                  `rebuild it, /settings is what the dock asks`
              : "the host answered no advanced mode: /settings carries no advancedMode",
          );
        }
        if (!(state.chats > 0)) {
          failures.push(`the channel returned no chats (${state.listError})`);
        } else {
          if (!state.view || state.view.messages < 1) failures.push("the first conversation came back empty");
          if (!state.refused || state.refused.ok) failures.push("an empty message was accepted");

          // The stream, not the poll: the dock's transport holds this open while a
          // turn runs, so a build that lost the observer would show a reply only
          // at the end (or not at all).
          const frames = (state.stream ?? []).map((frame) => {
            try {
              return JSON.parse(frame);
            } catch {
              return { kind: "unparsed" };
            }
          });
          const kinds = frames.map((frame) => frame.kind ?? frame.error);
          if (!frames.length) {
            failures.push("observeChat delivered no frame: the turn stream is not wired");
          } else if (!kinds.includes("started") && !kinds.includes("done")) {
            // An installed Hook from before the route exists answers 404 to
            // /chats/<id>/events, and the browser process ends the observer with
            // that error. That is the documented fallback -- the dock polls such
            // a host -- so it is a thing to say, not a thing to fail on. Anything
            // else is this build's fault.
            const last = frames[frames.length - 1] ?? {};
            const why = String(last.error ?? last.message ?? "").trim();
            // A live host sends `started` at once, even for an idle conversation,
            // so an observer that ends before a single frame cannot be anything
            // but a host that predates the route (it answers 404) -- or one that
            // refused the connection. Both mean "the dock polls it instead".
            if (kinds.length === 1 && kinds[0] === "end") {
              console.log(
                warn(
                  "the running Hook cannot stream: the observer ended before any frame" +
                    `${why ? ` (${why.slice(0, 80)})` : ""}, so this host predates ` +
                    "/chats/<id>/events and the dock falls back to asking",
                ),
              );
            } else {
              failures.push(`the turn stream sent ${JSON.stringify(kinds)}, not a started or done frame`);
            }
          }
        }
      }
    }

    // ---- the pictures, before the gate sends the tab away --------------------
    if (shot) {
      await screenshot(client, shot);
      if (panelShotTarget) {
        await screenshot(panelShotTarget, shot.replace(/\.png$/, "-panel.png"), { fromSurface: false });
        panelShotTarget.close();
      }
    }

    // ---- the new tab page ----------------------------------------------------
    //
    // Two things are worth asserting, and the second is the one a patch can
    // break silently: that `chrome://hook-newtab` draws, and that the browser's
    // own "open a new tab" lands there. The first window is the cheapest proof
    // of the second — it asks the same constant Ctrl+T does
    // (`ChromeUINewTabURLAsGURL`), and the profile is fresh, so it has no
    // restored tabs to confuse the answer.
    if (newTabCheck) {
      const firstTab = (await waitFor(`http://127.0.0.1:${port}/json/list`, 5000) ?? []).find(
        (target) => target.type === "page",
      );
      await client.send("Page.navigate", { url: "chrome://hook-newtab/" });
      await sleep(1500);
      const newTab = await client.evaluate(`(() => ({
        url: location.href,
        title: document.title,
        greeting: document.querySelector("#greeting")?.textContent ?? "",
        chips: [...document.querySelectorAll(".ntp-chip-title")].map((chip) => chip.textContent),
      }))()`);
      console.log(`    new tab: ${JSON.stringify(newTab)}`);
      if (!/^chrome:\/\/hook-newtab\//.test(newTab?.url ?? "")) {
        failures.push(`chrome://hook-newtab did not load, got ${newTab?.url}`);
      }
      if (!newTab?.greeting) failures.push("the new tab page has no greeting");
      if ((newTab?.chips?.length ?? 0) !== 3) {
        failures.push(`the new tab page has ${newTab?.chips?.length ?? 0} chips, not 3`);
      }
      if (!firstTab) {
        failures.push("no first tab to prove the new tab URL on");
      } else if (/^chrome:\/\/intro\//.test(firstTab.url ?? "")) {
        failures.push(`the first tab is Chrome's onboarding (${firstTab.url}): 0018-skip-first-run is missing`);
      } else if (!/^chrome:\/\/(hook-newtab|hook)\//.test(firstTab.url ?? "")) {
        // Signed in: the new tab page. Signed out: the gate, which sends the first
        // navigation to chrome://hook. Both are ours; Chromium's new tab page and
        // its onboarding are not.
        failures.push(`a fresh profile opened ${firstTab.url}, which is neither Hook's new tab page nor the gate`);
      }

      // A new tab opens with the keyboard in the URL bar, the way Chrome's own
      // NTP does, so a pasted URL or a search lands there.
      // 0029-new-tab-address-bar is what teaches the browser's
      // ShouldFocusLocationBarByDefault the chrome://hook-newtab host; without
      // it the page keeps the focus and the first Ctrl+V goes nowhere. Top
      // chrome cannot be read over CDP, so the signal is the page itself not
      // holding the focus.
      const opened = await fetch(`http://127.0.0.1:${port}/json/new?chrome://hook-newtab/`, {
        method: "PUT",
      })
        .then((response) => response.json())
        .catch(() => null);
      await sleep(2000);
      const fresh = ((await waitFor(`http://127.0.0.1:${port}/json/list`, 5000)) ?? []).find(
        (target) => target.id === opened?.id,
      );
      if (!fresh) {
        failures.push("a new tab did not open chrome://hook-newtab");
      } else {
        const tab = connect(fresh.webSocketDebuggerUrl);
        await tab.opened;
        await tab.send("Runtime.enable");
        const state = await tab.evaluate("({ url: location.href, focused: document.hasFocus() })");
        console.log(`    new tab focus: ${JSON.stringify(state)}`);
        if (!/^chrome:\/\/hook-newtab\//.test(state?.url ?? "")) {
          failures.push(`a new tab opened ${state?.url}, not Hook's new tab page`);
        }
        if (state?.focused !== false) {
          failures.push("a new tab left the keyboard focus on the page instead of the URL bar");
        }
        // Put the browser back the way the rest of the check found it.
        tab.close();
        await fetch(`http://127.0.0.1:${port}/json/close/${fresh.id}`).catch(() => {});
        await sleep(500);
      }
    }

    // ---- the component updater's allowlist ----------------------------------
    if (componentsCheck) {
      await client.send("Page.navigate", { url: "chrome://components/" });
      await sleep(2500);
      const listed = parseComponentsPage(await client.evaluate("document.body.innerText"));
      console.log(`    components: ${listed.length} registered - ${listed.join(", ")}`);
      failures.push(...componentsProblems(listed));
    }

    // ---- the sign-in gate, last: it navigates the tab -----------------------
    const server = await probeServer();
    try {
      const probePort = server.address().port;
      const probe = `http://127.0.0.1:${probePort}/gate`;
      const gated = signin === "out" || (signin === undefined && !machineSignedIn());
      await client
        .send("Page.navigate", { url: probe })
        .catch(() => {
          // the navigation is cancelled when the gate fires; that is the point
        });
      await sleep(2500);
      const landed = String(await client.evaluate("location.href"));
      console.log(`    gate: ${gated ? "signed out" : "signed in"} → ${landed}`);
      if (gated) {
        if (!landed.startsWith("chrome://hook")) {
          failures.push(`signed out, but ${probe} loaded (landed on ${landed})`);
        }
      } else if (!landed.startsWith(probe)) {
        failures.push(`signed in, but ${probe} did not load (landed on ${landed})`);
      }
    } catch (failure) {
      failures.push(`the sign-in gate check failed: ${String(failure).slice(0, 120)}`);
    } finally {
      server.close();
    }
    client.close();
  } finally {
    code?.stop();
    dialogs?.stop();
    stop();
    await sleep(500);
    if (hostPid) {
      await sleep(1500);
      if (processAlive(hostPid)) {
        failures.push(`the host (pid ${hostPid}) outlived the browser`);
      } else {
        console.log(`    host: pid ${hostPid} went with the browser`);
      }
    }
    if (noGoogle) {
      try {
        const logPath = join(profile, "netlog.json");
        const traffic = analyseNetLog(existsSync(logPath) ? readFileSync(logPath, "utf8") : "");
        if (traffic.urls === 0) {
          failures.push("--no-google produced an empty net log: nothing was captured, so nothing was proven");
        }
        for (const [host, count] of traffic.allowed) {
          console.log(`    google: ${host} (${count}) - ${GOOGLE_ALLOWED.get(host)}`);
        }
        for (const [host, count] of traffic.preconnects) {
          console.log(`    google: ${host} (${count}) - preconnect only, follows the default search engine`);
        }
        if (traffic.urls > 0 && traffic.forbidden.length === 0) {
          console.log(`    google: ${traffic.urls} urls in the log, ${traffic.allowed.size + traffic.preconnects.size} Google hosts, none of them served a page`);
        }
        for (const url of [...new Set(traffic.forbidden)].slice(0, 8)) {
          failures.push(`the browser fetched a Google resource: ${url}`);
        }
      } catch (failure) {
        failures.push(`--no-google could not read the net log: ${String(failure).slice(0, 120)}`);
      }
    }
    try {
      rmSync(profile, { recursive: true, force: true });
    } catch {
      // a locked profile file is not worth failing the check
    }
  }

  // The lifecycle scenarios of W1: adoption, a slow request, the singleton, and
  // a browser closed the way a person closes it. Each launches its own browser
  // on a shared folder of its own, after this launch is over.
  if (hostCheck) {
    failures.push(...(await hostLifecycle({ binary, flags, basePort: port })));
  }

  if (failures.length) {
    console.error(fail("Smoke check failed:"));
    for (const failure of failures) console.error(`  - ${failure}`);
    return 1;
  }
  console.log(ok("Smoke check passed."));
  return 0;
}

// ------------------------------------------------------------- the matrix --

/**
 * What `--all` runs, and in what order.
 *
 * Seven checks: the plain baseline on its own, the two sign-in states and
 * `--host` each on their own (a launch flag cannot be changed once the browser
 * is up), and the four surface checks sharing one, because by then the browser
 * is open anyway.
 *
 * `ownHost` is Hook Browser's own host answering right now: it is what makes
 * `--host` (which proves a launch) and `--code` (which publishes that very
 * descriptor) unable to run. `channelAlive` is a Hook app — any other product —
 * answering: `--host` still runs then (the browser must launch its own host even
 * when the app answers), and `--channel` proves that app's data. Whichever way it
 * falls, the skipped check stays in the list and says why: a check that vanishes
 * from a summary reads as one that passed.
 */
export function matrixPlan({ channelAlive, channelProduct = null, ownHost = false }) {
  return [
    { name: "a plain launch", why: "the seam page, the dock, the composer", argv: [], skip: null },
    {
      name: "the surfaces",
      why: "the side panel, the new tab page, the codecs and Google traffic",
      argv: ["--side-panel", "--newtab", "--codecs", "--no-google", "--adblock"],
      skip: null,
    },
    {
      name: "signed out",
      why: "the gate refuses the page and draws the card",
      argv: ["--signin-state", "out"],
      skip: null,
    },
    {
      name: "signed in",
      why: "the gate lets a page through, and the updater's allowlist",
      argv: ["--signin-state", "in", "--components"],
      skip: null,
    },
    {
      name: "the sandbox",
      why: "a script the host asked for runs in the page's Worker",
      argv: ["--code"],
      // Another product's host is fine (this check publishes the browser's own
      // descriptor, which the browser prefers); a browser host owns that file.
      skip:
        ownHost || channelProduct === "browser"
          ? "Hook Browser's own host is answering, and this check publishes that descriptor"
          : null,
    },
    {
      name: "a dialog",
      why: "a tab's JavaScript dialog is named and answerable, and never wedges a call",
      argv: ["--dialogs"],
      skip:
        ownHost || channelProduct === "browser"
          ? "Hook Browser's own host is answering, and this check publishes that descriptor"
          : null,
    },
    {
      name: "its own host",
      why: "the browser starts its own hook-host and kills it on exit",
      argv: ["--host"],
      // Another product answering does not skip it: that is the case in which
      // the browser must still launch its own host, which owns the tabs.
      skip: ownHost ? "Hook Browser's own host is already answering — this check proves a launch" : null,
    },
    {
      name: "the channel",
      why: "a running Hook app's conversations through the seam",
      argv: ["--channel"],
      skip: channelAlive
        ? null
        : ownHost
          ? "only Hook Browser's own host is answering — start the Hook app (or `hook --headless`)"
          : "nothing is answering — start the Hook app (or `hook --headless`)",
    },
  ];
}

// `--all` forwards what says *which tree to check* and nothing else: a per-run
// flag would contradict the matrix (`--signin-state out --all` asks for both
// states at once).
const MATRIX_FORWARDED = ["out", "root", "chrome"];

async function runMatrix(argv) {
  const { flags } = parseArgs(argv, { switches: SWITCHES });
  const basePort = Number(flags.get("port") ?? 9333);
  const forwarded = [];
  for (const name of MATRIX_FORWARDED) {
    const value = flags.get(name);
    if (value !== undefined) forwarded.push(`--${name}`, String(value));
  }

  // Answering, not existing: a descriptor is left behind by a host that crashed,
  // and `--host` would then be skipped over a corpse. Every descriptor is asked:
  // Hook Browser's own host and the chat app can answer at the same time, and
  // they decide different checks.
  let answering = null;
  let ownHost = null;
  for (const descriptor of readDescriptors()) {
    const health = await descriptorAlive(descriptor);
    if (!health) continue;
    if (health.product === "browser") {
      ownHost ??= health;
    } else {
      answering ??= health;
    }
  }

  const plan = matrixPlan({
    channelAlive: Boolean(answering),
    channelProduct: answering?.product ?? null,
    ownHost: Boolean(ownHost),
  });
  const runnable = plan.filter((check) => !check.skip).length;
  step(`the whole check matrix: ${runnable} launches, ${plan.length - runnable} skipped`);
  if (answering) {
    console.log(`    a Hook app is answering (${answering.product})`);
  }
  if (ownHost) {
    console.log(`    Hook Browser's own host is answering (${ownHost.product})`);
  }

  const results = [];
  let ran = 0;
  for (const [index, check] of plan.entries()) {
    if (check.skip) {
      console.log(`${warn("–")} ${check.name} — skipped: ${check.skip}`);
      results.push({ ...check, status: "skipped" });
      continue;
    }
    ran += 1;
    console.log("");
    console.log(`${bold("==>")} check ${ran} of ${runnable}: ${check.name} — ${check.why}`);
    const started = Date.now();
    // A port per check: the previous browser's loopback socket is not always
    // gone by the time the next one binds.
    const code = await main([...forwarded, "--port", String(basePort + index), ...check.argv]);
    results.push({ ...check, status: code === 0 ? "passed" : "failed", ms: Date.now() - started });
  }

  const skipped = results.filter((result) => result.status === "skipped");
  const failed = results.filter((result) => result.status === "failed");
  const passed = results.filter((result) => result.status === "passed");
  console.log("");
  for (const result of results) {
    const mark = result.status === "passed" ? ok("✔") : result.status === "failed" ? fail("✘") : warn("–");
    const detail =
      result.status === "skipped"
        ? `skipped: ${result.skip}`
        : `${result.status}${result.ms ? ` in ${(result.ms / 1000).toFixed(0)} s` : ""}`;
    console.log(`  ${mark} ${result.name.padEnd(16)} ${detail}`);
  }
  const total = passed.length + failed.length;
  console.log("");
  if (failed.length) {
    console.error(fail(`${failed.length} of ${total} checks failed: ${failed.map((result) => result.name).join(", ")}`));
    return 1;
  }
  console.log(ok(`All ${total} checks passed${skipped.length ? `, ${skipped.length} skipped` : ""}.`));
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}