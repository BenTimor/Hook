# Hook Browser — its own host process

> **Status: steps 1–4 are in.** The host is `crates/hook-host`, a plain Rust
> binary with no Tauri at all; it is `Product::Browser` with its own folder
> (`%APPDATA%\app.hook.browser`) and its own descriptor
> (`browser-channel.browser.json`), and the browser starts it whenever its own
> channel is not answering — a Hook app in the tray no longer stands in for it
> (`browser/overlay/src/hook/browser/host/hook_host.cc` — one launch per run, a
> build-time path, a pid that must be the child's, `--hook-no-host` to turn it
> off). Another product's channel is only a fallback for when the browser's own
> host cannot be started at all (not installed, or would not start). What that means in practice: Hook Browser needs no other product
> installed, running, or even built. Steps 1–4 are verified by running them, not
> just by compiling: `node browser/tools/smoke.mjs --host` launches the host from
> the browser, reads the child's own `browser-channel.browser.json`, gets
> `product: "browser"` back from `/health`, and watches the host die with the
> browser. Step 5 is in for the direct channel: the packaged folder
> (`browser/tools/package.mjs`), the NSIS installer
> (`scripts/build-browser-installer.mjs`), the version (`browser/package.json`, with
> `hook-host` versioned with it) and the release entry
> (`pnpm release -- --product browser`). What is left is the Microsoft Store
> package (`msix/browser/`), default-browser registration, and an in-app updater
> — the first build updates by hand.

## The question

The browser's chat surface and its sign-in card are served by a loopback channel
(`crates/hook-core/src/channel.rs`) published by a Hook process. Which process
is not obvious, because the channel is started in `hook-core`'s shared `setup()`
(`crates/hook-core/src/lib.rs`), not in a product:

- **Every product hosts it** — Hook, Hook Workspace, the phone — with the same
  routes and the same account.
- **The data is per product.** `app_data_dir()` is the product's own folder
  (`%APPDATA%\app.hook.chat`, `app.hook.workspace`, `app.hook.mobile`), so a
  Workspace host would serve *Workspace's* chats, not the chat app's. Only the
  account (`%USERPROFILE%\.hook\account.json` on Windows,
  `~/Library/Application Support/app.hook/account.json` on macOS) is shared.
- **The browser used to ignore which one answered.** `/health` reports
  `"product"`, and nothing in `browser/channel/` read it — so with Hook open the
  dock got the chat product's backend. It reads it now (see the next paragraph).

So the honest statement for steps 1–4 was: the browser needed *a* Hook process,
and it started one itself only when none answered — so with Hook open in the tray
the dock was served by the chat product's backend: its folder, its chats, no
browser tools and no browser socket on the relay. That is settled the way this
document always said it should be: **Hook Browser always runs its own host.**
`HookChannel` adopts its own descriptor when it answers and starts
`hook-host` when it does not — even when another product's channel is answering
— and falls back to another product only when its own host cannot be started.
The chat app on the same computer then reaches the browser the way any other
machine does: over the relay to the browser's socket (`docs/machines.md`,
`list_machines` marks this computer `can_read_pages: true` while its browser
socket is online, and `browser.*` is routed there).

The preferred shape, and the one this document specifies, is:

> The browser is a product like the other two. It runs its own host process, in
> its own data folder, syncing the same account — and it needs no other product
> running to sign in, read a conversation or send a message.

## Two ways to get there

| | Browser spawns a host process | Link the backend into the browser |
| --- | --- | --- |
| How | `base::LaunchProcess` on a small `hook-host` binary when its own channel is not answering | Build `hook-core` as a Rust static lib with a C ABI and call it from the browser process |
| Where the token lives | In the host; the page and the browser process only read a descriptor | In the browser process |
| Build system | A second Rust binary, copied next to `chrome.exe` | A Rust toolchain inside GN, a C ABI, an async runtime inside Chromium |
| Failure surface | A process that fails to start (a sentence on the card) | A crash in `chrome.dll`, and a licence/security story to redo |
| Cost | Days for the interim, one to two weeks for the clean version | Weeks, and a permanent cross-language build |
| Verdict | **Chosen** | Rejected |

The channel exists precisely so the browser never holds the credential: a
`chrome://` renderer cannot make the request, the browser process makes it, and
the token stays in the host. Linking the backend into the browser throws that
away, and buys nothing the process does not.

## The design point: the browser is a product

`Product` is already `Chat | Workspace | Mobile`, and `Capabilities` already trims
the prompt and the toolset per product without touching the data model
(`docs/change-map.md`, "New product"). The browser host is a fourth entry, not a special
case:

- `Product::Browser` and `Capabilities::browser()` in `hook-core` — no coding
  agents on this machine (the browser can drive remote ones), no local project
  folder, preview workspace yes, chat yes.
- Its own data folder `%APPDATA%\app.hook.browser`, so its chats are its own and
  cannot be confused with the chat app's or Workspace's.
- The same sync engine, account-scoped, so the conversations still meet the
  account. This is the same mechanism that already reconciles Hook and Hook
  Workspace, and it is why "its own folder" does not mean "a separate history".
- Its settings file (`settings.json`) is its own, as every product's is.

With that, "which daemon" stops being a question: the browser's host is the
browser's, and another product's channel is simply another host on the machine.

## The host binary

`--headless` *was* the Tauri app with its window hidden: it still created a
webview, still carried Wry and the window resources, and was compiled for
`Product::Chat`. That is why the first version of this borrowed the chat app. The
host is now `crates/hook-host`, a plain Rust binary that links `hook-core` with
`default-features = false`:

- `hook-core`'s stores, `auth.rs`, `sync.rs`, `turn.rs`, `tools.rs`, the channel
  — everything but `lib.rs`'s Tauri builder.
- No webview, no tray, no window, no plugins it does not use. Expect roughly the
  size of the desktop backend without the window stack.
- It writes `browser-channel.browser.json` (`Channel::serve` already does) and
  runs until it is asked to stop — Ctrl+C, or the browser terminating it.

The refactor that paid for it: **`AppState` was built around `AppHandle`**. Event
emission (`emit_auth`, `emit_chat`, the sync and preview events) and
`tauri::async_runtime::spawn` were used across `commands.rs`, `turn.rs`,
`sync.rs`, `remote.rs` and the sub-agent driver. Now:

- `events::EventSink` is the trait — `emit_value(&self, event, payload)`, with
  `EmitExt` restoring the generic `emit` the call sites had, `events::TauriSink`
  over `AppHandle::emit` behind the `desktop` feature, and `events::NoopSink` for
  a process with no window. `AppState.events` replaced `AppState.app`.
- `rt` owns the runtime handle: `rt::set` once at startup (Tauri's handle for a
  window, the host's own for the browser) and `rt::spawn`/`spawn_blocking`
  everywhere. `Handle::spawn` needs no reactor, so the "no reactor running" panic
  that used to abort a window from a command thread cannot happen.
- `hooks-core`'s Tauri is a feature (`default = ["desktop"]`), so
  `default-features = false` compiles the backend without `commands.rs`,
  `update.rs` or any Tauri type. `boot::start(StartOptions)` builds the state for
  both a window and the host; `lib.rs` keeps only the window.
- `AppState` moved to `state.rs` and the operations three surfaces share (send,
  stop, delete, sign-in, an RPC) to `session.rs`, because the channel and the
  relay call them too. `ChannelBackend` does not change, and neither do the
  routes.

## Starting it

The browser starts the host, on demand, once per browser run — implemented in
`browser/overlay/src/hook/browser/host/hook_host.cc`:

1. `/health` did not answer → launch the host with `base::LaunchProcess` (no
   shell), from a **fixed path** resolved at build time: `hook.exe` beside
   `chrome.exe` for a packaged build, and `hook_host_path` from the GN args for a
   dev tree (`browser/tools/build.mjs` writes the repository's debug binary into
   the build directory's `args.gn`, so `browser/args.gn` and
   `browser/args.release.gn` stay machine-agnostic). A path that
   comes from a page, a preference or an environment variable is not something
   the browser may execute.
2. Wait for the descriptor and require its `pid` to be the child's. A descriptor
   written by another product is not ours to use, and a stale one must not send
   the browser to a dead port.
3. Launch it with both folders named: `HOOK_DATA_DIR` is
   `%APPDATA%\app.hook.browser` (the browser's own data folder), and
   `HOOK_SHARED_DIR` is exactly `paths::SharedDir()`. The host has to see the
   account this browser's gate reads, and a *debug* host would otherwise resolve
   its own shared folder to `%USERPROFILE%\.hook-dev\` (`lib.rs::shared_dir`)
   and publish its channel where the browser never looks. Naming both makes a dev
   host and a packaged browser agree, which is what makes
   `pnpm browser:smoke --host` testable in a dev tree at all.
4. `--hook-no-host` disables the launch entirely, so a machine that runs Hook by
   hand and the smoke check can prove the signed-out card without a host. Any
   `--hook-signin-state` does too: a test seam must not leave processes behind.
5. The attempt is remembered for the life of the process: one launch, no loop. A
   second page asking at the same moment shares the same wait. If the host it
   started exits, the next ask launches again — otherwise closing a stray host
   would need a browser restart.

Exit policy, decided: **kill with the browser**.

- **Kill with its browser** keeps the machine clean and makes the host an
  implementation detail, but a turn still streaming when the window closes dies
  with it.
- **Outlive the browser** lets a long turn finish and lets the next window reuse
  the host; it needs the stale-descriptor reaping the channel already implies
  (a descriptor whose pid is gone reads as "not running").

The channel's `Check()` is already that reaper — the descriptor's `pid` is written
today (`Channel::write_descriptor`) — so either policy was cheap. Step 1 takes
the first: the child is terminated from the process-wide `AtExitManager`, which
Windows' entry point owns (`chrome/app/chrome_exe_main_win.cc`). A browser killed
outright skips it, which is why "available" is `/health` and not "a file exists"
— a survivor answers, so the next run reuses it instead of piling up a second one.
A survivor the browser adopts is now tracked and terminated the same way (see
"One host, and a slow call is not a dead host" below): the earlier version only
terminated the child that browser had launched itself, so an adopted host could
outlive the browser by hours.

## The descriptor is per product

It was one file in a folder every product shares, so the last process to start won
it. Two products running (the app in the tray, the browser's own host) is the
normal case once the browser is a product, and they must not fight over the name.

It is now `browser-channel.<product>.json` — `browser-channel.chat.json`,
`browser-channel.browser.json` — written by `Channel::serve` from the backend's
`product()`, which is `Product::slug()`. `hook_paths::ChannelDescriptorFiles()`
lists them in the order the browser reads them: its own, then the chat app (which
hosted this channel before the split), then Workspace, then the bare
`browser-channel.json` of a host that has not been rebuilt.

The browser reads **all** of them, its own first, and its own is the one it
wants: when that descriptor is missing or does not answer, it starts its own host
and waits for the new descriptor rather than settling for the app's channel — a
browser whose dock talked to the chat product's backend had that product's chats
and no browser tools (`browser/tools/smoke.mjs` still calls the `--host` launch
check "the sandbox" for that reason: only the browser's own host can show it).
The other products' descriptors are a fallback, tried only when the browser's own
host cannot be started at all (not installed, or the launcher refused). A
descriptor outlives the process that wrote it, so every candidate is probed with
`/health` rather than trusted for existing — a killed host's file is skipped, a
port whose `/health` probe failed is remembered (`refused_`) so a request does
not keep going to it while a live host sits next in the list, and only when
nothing answers does the browser report a sentence (its own host's failure first,
because that is the one it can do something about). A request that times out or
cannot connect is not put on that list (`refused_`): see "A slow request is not
a dead host" below. An older Hook that writes only the bare name is the last
candidate, which is why an installed 0.6.1 app still answers a browser built from
this tree when its own host is missing.

## One host, and a slow call is not a dead host

The 28 December incident (docs/plans/browser-host-and-turn-ownership.md, W1) was
three bugs in a line: a host call that legitimately took longer than 30 s hit a
hard client timeout, the timeout was recorded as "this port is dead", and the
browser launched a *second* `hook-host` over the live one that still held the
running turn. The second host overwrote `/.hook/browser-channel.browser.json`,
the browser adopted it, and every `browser.*` call then failed with "Hook Browser
is not running on that machine". The rules below are what keep that from
happening again, and `node browser/tools/smoke.mjs --host` checks each of them.

### A slow request is not a dead host

`HookChannel::SendRequestTo` sets a timeout on every request as a backstop, and
when it fires the caller gets a sentence ("Hook did not answer in time.") — and
nothing else changes. The channel stays on the port it adopted, the descriptor
cache is not invalidated, and no host is started. Only a failed `GET /health`
probe marks a port refused (`refused_`), in `Probe`/`OnHealthReply` and in the
probe `EnsureOwnHost` runs before it may launch anything; a successful probe or
any reply forgets it again.

### Launch only after a probe; adopt means track

`HookChannel::EnsureOwnHost` used to launch `hook-host` whenever its own
descriptor was missing *or refused*. Now a descriptor that exists is probed with
`/health` (a short 3 s timeout) before anything is launched: a host that answers
is adopted in the launcher (`hook::host::Adopt(pid)`), and its port counts as
answered for 15 s (longer than the `/browser/tasks` poll cycle), so ordinary
requests do not probe on every call. `hook_host.cc`'s `Launcher` tracks the
adopted pid like a child it launched: `ChildAlive()` opens the process
(`base::Process::Open(pid)` then `IsRunning()`), a `kRunning` launcher never
launches a second host, and the same `AtExitManager` task terminates it when the
browser exits an orderly exit — which is what `Browser.close` over CDP runs. A
browser killed outright skips the task, and the descriptor's `/health` (not its
pid) is what the next run reads.

### One host per machine

`Channel::serve` writes `browser-channel.<product>.json` last-writer-wins, so a
second `hook-host` could always replace a live host's port and token. Now
`hook-host`'s `main` calls `hook_core::live_sibling` before it starts anything:
if the shared descriptor names another process whose port still answers
`/health` with the same product, it prints one line to stderr and exits 0
without binding a port or writing a byte. Liveness here is the health route, not
the pid — a host killed hard leaves its file behind, and only the port says
whether anyone is listening (`crates/hook-core/src/channel.rs`,
`a_live_sibling_holds_the_descriptor_and_a_dead_port_does_not`). A second
browser, or someone running `hook-host` by hand, therefore cannot take a running
host's place. (The launcher also adopts a live descriptor when the child it
started exited at once because that sibling was serving.)

### Every host call may take as long as the host allows

`HookChannel::Get`/`Post` take a timeout (30 s by default), and the route that
carries a script's host calls is given more: `HookPageHandler::RunCall` passes
the page's `timeout_ms` through to `HookChannel::Post`. The page
(`browser/ui/code.ts`) computes it from the `limits.timeout_ms` the host queued
the run with — the run's remaining budget plus 15 s — so the browser's backstop
always sits above the host's own answer (`RunDesk.deadline` in
`crates/hook-core/src/browser.rs`), never below it. That is what lets a
`jobs.wait` or a forwarded `shell.run` take minutes while the page waits. The
other routes are host work bounded by the host's own timeouts (account requests
15–20 s, the `/browser/tasks` hold 10 s), all under the 30 s default.

### The host is built from this tree

The installed `hook-host.exe` once predated the browser binaries beside it
(24/12 13:40 against the 28/12 build) because the build only checked that a
release binary *existed*. `browser/tools/lib.mjs::hostFreshness` compares the
binary's mtime against every `.rs` and `.toml` under `crates/hook-host`,
`crates/hook-core`, `crates/hook-engine`, `crates/hook-code` and `crates/hook-api`
(plus the workspace `Cargo.toml` and `Cargo.lock`); `browser/tools/build.mjs` and
`browser/tools/package.mjs` refuse to continue when it is older and name the
file that made it stale. The answer is always `pnpm browser:host`
(`cargo build --release -p hook-host`), then the build or package again.

### What `--host` checks

`node browser/tools/smoke.mjs --host` keeps its original check (the browser
starts its own host, `product: "browser"`, and the host dies with the browser)
and then runs four lifecycle scenarios of its own, each in a private
`HOOK_SHARED_DIR` so the machine's real Hook Browser is not touched:

- (a) a `hook-host` started before the browser is adopted: the descriptor keeps
  its pid, the browser starts no `hook-host` of its own, and the page's channel
  check answers available;
- (b) a fake host holds a plain request past 30 s (that caller gets a timeout
  sentence, no host starts, the next request still reaches the same host) and
  holds a host call past 30 s (it succeeds, because the caller passed a 45 s
  budget: the old fixed 30 s ceiling would have failed it);
- (c) a second `hook-host` against the same shared folder exits 0, prints a
  line and leaves the descriptor byte for byte as it found it;
- (d) closing the browser (`Browser.close`, the orderly path) terminates the
  adopted host.

Pass `--host-binary <path>` to point the scenarios at a specific host binary;
without it the host is the one the build would launch (beside `chrome.exe`, the
`hook_host_path` in `args.gn`, or `target/release/hook-host.exe`). Run it with
Hook Browser closed (the original check refuses to prove a launch while the
browser's own host is answering), or point `HOOK_SHARED_DIR` at a folder of its
own — the browser and the host it launches both honour that override, and a
`account.json` copied there with `session.cloudSync` set to `false` makes the
check signed in without syncing anything to the account.

## Reading a page

The chat in the dock can read the page it is attached to, and any other tab, on
demand. Two halves make that work, and the split is the point:

- **The message carries the page's identity, never its text.**
  `hook_page_handler.cc` builds the trailing frame from the live strip — tab
  id, title, address, and the selection — and `SendMessage(id, text)` sends
  just that. The id is a short stable `t` plus one monotonic number (`t1`,
  `t2`, …), kept with the tab for its whole life and never reused; opening or
  closing other tabs never changes it, and a hidden tab keeps its id when it
  moves into the visible strip. A page's text is tens of thousands of tokens; handing it to the
  model with every message spends the conversation's budget on pages nobody
  asked about, and leaves it in the history and the sync payload forever.
- **The text is asked for by a tool.** `read_page` and `find_in_page` go through
  the queue in `crates/hook-core/src/browser.rs`: a task waits there, the browser
  polls for it, reads the tab in its own process (`tabs/hook_page.cc`, an
  isolated world, visible text only) and answers with a slice the backend caps
  again. The extraction drops nav, sidebars, footers and forms while walking the
  composed tree, so a 60k-character sidebar stays out of the answer. Open shadow
  roots, slot content and visible top-layer dialogs are included — a modal's
  text appears while it is open and is gone once it closes.
- **Everything else is a protocol command.** `crates/hook-core/src/browser.rs`
  composes `runtime.evaluate` for `run_js` and forwards `browser_cdp` verbatim;
  `browser/cdp/hook_cdp.cc` attaches a `DevToolsAgentHost` to the tab, sends the
  one command, and answers with its `result` object. Nothing listens on a port:
  the browser process attaches to a tab it already owns, and it is the only place
  a page can be driven from. `run_js` carries
  `resources/browser-agent.js` with every call and installs it as `__hook` on
  first use — a page that navigated has the helpers again on the next script,
  without a per-tab install to keep track of. The same runtime powers
  `browser.fill` and `browser.type` (one engine for the tool and `__hook`,
  through open shadow roots). `fill` replaces the whole content: an input or
  textarea through the native value setter plus input/change, a contenteditable
  through the editing pipeline (select all, `execCommand('insertText')`, with a
  text-node/`<br>` fallback), so a newline becomes a real block/`<br>` and
  editors (Gmail, ProseMirror, Lexical, Quill, Draft) accept it as an edit.
  `type` is per-character typing — keydown, beforeinput/input through the
  editing pipeline, keyup — that appends after what the field already holds,
  with a newline as Enter / line break. Both answer what the field holds
  afterwards (`value`, `length`, `expected`, `matches`), so a field that
  truncated or reformatted the text is never a plain success, and disabled,
  read-only and non-text fields are refused with a clear error. A contenteditable
  reads back from its DOM (blocks are lines, `<br>` a break) rather than
  `innerText`, whose empty-block newlines would turn one blank line into two.
  `browser.waitForText` (literal or regex text appearing or disappearing, with a
  timeout that names the condition, the wait and the page's current snippet) is
  the same runtime, and `run_js` has no character cap.
- **File upload needs its own protocol session.** `browser.upload` attaches one
  CDP session in the browser process to resolve the input (snapshot ref or CSS
  selector), validate the paths and the input's `accept`/`multiple`, run
  `DOM.setFileInputFiles` and read the FileList back. DOM object ids live only
  for that attach, which is why a generic one-command `browser.cdp` call cannot
  provide the same path.
- **A JavaScript dialog freezes one tab, not the bridge.** An alert,
  confirm, prompt or beforeunload dialog blocks its tab's renderer, so a read, a
  script or a protocol command aimed at that tab cannot be answered while it is
  up. `browser/dialog/hook_dialog.cc` asks the same dialog manager that showed
  the dialog (`TabModalDialogManager` for alert/confirm/prompt, the app-modal
  `AppModalDialogQueue` for beforeunload) what blocks a tab — patch 0032 makes
  the tab-modal manager remember its message — and answers it through that
  manager. `browser.tabs` still answers, and a blocked row carries
  `dialog: {kind, message}`; `browser.read`, `browser.upload` and a protocol
  command that needs the renderer are refused at once with a sentence naming the
  dialog and how to answer it; `browser.cdp` with method
  `Page.handleJavaScriptDialog` and `params: {accept: true|false}` (optionally
  `promptText`) accepts or dismisses it — the protocol's own handler only saw a
  dialog when an enabled Page domain was attached as it opened, which is why it
  answered "No dialog is showing" for the dialog on screen. `Page.close`,
  `Page.bringToFront` and `Target.*`/`Browser.*` still pass while a dialog is
  up. A command already waiting when a dialog opens (an `Runtime.evaluate` that
  called `alert()`) is cancelled within a quarter second with the dialog named
  instead of holding the call until `CDP_WAIT` (50 s); a page read or selection
  has a 12-second reply timeout because the host waits `ANSWER_WAIT` (20 s) for
  it; and the host's "did not answer" sentence names a dialog as the likely
  reason rather than blaming a frozen window. `pnpm browser:smoke --dialogs`
  proves it end to end.
- **Open waits, and hidden is still a real page.** `browser.open` resolves only
  after the new tab has a stable id, has committed its address and answers two
  stable ready probes, returning the final title and URL. With `hidden: true`
  the service creates a real WebContents in the same profile (cookies and
  sessions included) outside every visible strip and never active or focused;
  `browser.show` later hands that same WebContents to the strip and keeps its
  id. `browser.tabs` marks hidden rows, and `browser.close` removes a hidden
  tab from its registry. Hidden tabs read, run, fill, upload and wait like any
  other tab; a screenshot asks for `browser.show` first because a tab outside
  the strip has no painted surface to capture.

The routes are on the same channel and the same token:

| route | what it is |
| --- | --- |
| `GET /chats/<id>/events` | one turn, as it is written: server-sent events, `started` with the conversation the first time a reply appears, `delta` with only the text that grew, `done` with the authoritative list. The browser process holds this open and pushes each frame to the page over mojom (`ChatObserver`), so the dock neither polls nor redraws a transcript it already has. The channel sends no note or activity frames, so the transport follows the terminal `done` with a `note: null` — what `turn::finish` sends a window — and the dock clears its running line even when a stopped turn ended right after a tool call. Stop leaves the stream open until that `done` arrives, so the button spins until the turn settles instead of declaring itself finished. A host that does not know the route answers 404, and the transport falls back to asking for the chat the old way — an older Hook, never a silent panel |
| `GET /browser/tasks` | the browser asking for work; held open for a few seconds when there is none, so an idle browser is one request per hold. Every poll is also the heartbeat a tool reads to say "Hook Browser is running" instead of "that machine is offline". A `run` task is a script `execute_code` named this browser for: the browser hands it to a Hook page (`CodeRunner`), which runs it in the same Worker sandbox Hook Web uses |
| `POST /browser/tasks/<id>` | the answer: the tab list, a page's text and headings, one protocol command's `result`, or a script's execution |
| `POST /browser/runtime/<id>/call` | a script running in the page calling an API function. Answered by the host that queued the run, in the same `{ok, value \| error}` envelope the native sandbox builds, so a `try`/`catch` behaves the same in a Worker as in QuickJS. The route's own `ok` says the request was served; the script's envelope is inside `answer` — a top-level `{"ok":false}` means "refused request" to the channel's client, and a refused `fs.read` is an answer, not a broken route |
| `GET /settings` | the settings view: the product's preferences and account state as one object — `advancedMode` (what the dock asks for), `theme`, `analyticsEnabled`, the compaction preference, `providers`, `model`, `signedIn`, `email`, `name`, `plan`, `cloudSync`, `version` and `credits` (`preferences::settings_json` plus those). A host that does not know the route is an older Hook and answers only `advancedMode`, which is what the dock needs to draw the simple view |
| `POST /settings` | write the product's own preferences (`theme`, `analyticsEnabled`, `advancedMode`, `compactAuto`, `compactAtPercent`, `compactSelf`) and answer the new view. The same `settings.json` and account preference the desktop Settings sheet changes |
| `POST /settings/action` | the browser's other Settings actions. The `{action, body}` envelope supports `memory` (`list`/`save`/`update`/`delete`/`clear`/`enabled`), `sync` / `sync-set` / `sync-now`, `providers-save` / `providers-delete` / `providers-models` / `providers-imports` (the machine's local provider scan), and `sign-out` through shared preferences. `providers-analytics` accepts only provider setup views, connection attempts and failures and uses the host's analytics preference and event registry |
| `GET /chats/<id>/images/<attachment>` | one picture attached to that conversation, as the data URL the dock's `<img>` is given. The host checks the attachment belongs to the conversation; 404 otherwise. `message_json` carries each attachment's id, mime and size, never its bytes |
| `GET /models` | the dock's model picker: this product's own endpoints (never their keys), Hook's catalogue (`/api/providers`), the credit balance (`/api/credits`) and the model this computer starts chats with. The account routes failing leaves that group out rather than failing the list, and a host without the route leaves the dock with no picker |
| `POST /chats/<id>/model` | one model pick: the conversation's own model and this product's default for the next chat — the same write the chat window's picker makes (`session::save_chat_model`). Body `{ model: "provider/model" \| null }`; null is the default. `POST /model` is the same write for a new chat with no id yet. The channel's writes are this product's own settings (`POST /settings`, `POST /settings/action`) and this pick; it still never renames or deletes a conversation |
| `ChatSummary.model` | each conversation in `/chats` and `/chats/<id>` carries the model it answers with (`provider/model`, or null for the product's default), so the picker's label names the model the next request will use |

A script's sandbox is a Worker, and a Worker needs a document, so the browser
process is only the wire: `hook/browser/service/hook_service.cc` finds the page
that registered a `CodeRunner`, hands the run over, and posts the page's answer
back to `/browser/tasks/<id>`. No page open — a closed dock and no
`chrome://hook` tab — answers `no_page`, and the host runs that script in its
own QuickJS sandbox instead (`crates/hook-core/src/browser_run.rs`) even while
the browser is still polling the queue: a closed panel is not a broken machine,
and the script's host calls are still answered here. `pnpm browser:check --code`
is what holds all of this to the conformance table's answers, and
`--dialogs` proves a tab's JavaScript dialog is named and answerable without
wedging the queue.

**Scripts belong to the host that runs the turn.** A script `execute_code` names
for this computer runs here — in the page's Worker while a Hook page is open,
the local QuickJS sandbox otherwise — and its host calls are answered by this
process too: `browser.*` through this machine's queue, `set_title` and the other
conversation calls against the store that holds the conversation. It has to be
so: the dock's conversation lives in the browser's own folder, and a script run
anywhere else finds neither the chat nor the browser's tools. (At one point
`MachineBook` sent this computer's scripts to the Hook app beside it: an older
app answered `browser.tabs` with its own refusal and looked `set_title` up in
its own store — "Chat not found".)

What the browser's host has no copy of is a project folder, so `fs.*`,
`shell.run` and `cwd.*` are forwarded one call at a time to the Hook app on the
same computer over the relay's `code.run` (`EngineHost::forward_local_tool` in
`crates/hook-core/src/engine_turn.rs`) — the route a script for any other
machine already takes, and one an installed app answers without an update. With
no Hook app running on the machine the call is refused as before ("This machine
has no project folder…"). A host call from the page runs on a blocking thread
(`BrowserTasks::call_future`), because the host may wait on this very runtime —
a tab read waits for this browser's next poll.

The poller is `hook/browser/service/hook_service.cc`, one per profile, started by
`hook/browser/startup/hook_extra_parts.cc` at browser startup (one line in
patch `0021-start-page-queue.patch`) rather than by a page. That is deliberate: a
read has to work when the side panel is closed, because the browser merely has to
be running. It backs off to one poll every ten seconds against a host that does
not know the route, which is what an older Hook app is.

## Reading a page, and driving one, from anywhere else

The browser tools are machine operations, like the agent ones
(`docs/machines.md`): `list_tabs`, `read_page`, `find_in_page`,
`wait_for_text`, `browser_fill`, `browser_type`, `browser_upload`, `open_tab`,
`show_tab`, `switch_tab`, `close_tab`, `navigate`, `run_js`, `browser_cdp`
and `screenshot_tab` each take a `machine`; every tab-specific tool also requires
a `tab` id (a visible open also requires the source tab; a hidden open does
not). The machine that has the browser is the one that answers. `list_tabs`
returns each tab's short stable `id` (`t1`, `t2`, …) and a `hidden` flag, and
there is no implicit active tab: `screenshot_tab` (`browser.screenshot`)
captures the named tab with `Page.captureScreenshot` and puts the PNG into the
conversation as a picture message (`turn::screenshot_tab`), so the model sees
it and the user sees what it looked at; over the relay the answer carries the
base64 image. Calling a tool with a closed tab's id returns a clear "no longer
open" error; ids are never reused, so it can never hit a different tab.

The strip is the browser's own to draw. A normal `open_tab` uses
`Target.createTarget` (the same thing the `+` button does) and then waits for
the new id to appear, commit its real address and answer ready probes;
`switch_tab`/`close_tab` use `Page.bringToFront`/`Page.close`. `navigate` is
`Page.navigate` followed by a poll of `document.readyState`, because a tab that
is being replaced has no execution context to answer from — that poll is also
why a script's `location.href = …` is the wrong way to move a page. A hidden
`open_tab` skips the strip: the browser service creates a profile-owned
WebContents and keeps it out of the tab strip, and `show_tab` inserts that same
WebContents into a window with `TabStripModel::AddWebContents`.

- **This computer**, in the dock's own conversation: the host is the browser's
  host, so the task never leaves the process (`Capabilities::browser`). From
  Hook's chat app on the same computer, `list_machines` marks this computer
  `can_read_pages: true` while the browser's socket is online on the relay, and a
  `browser.*` call for it goes over the relay to that socket — the chat product's
  own host has no browser, but the machine has one.
- **Any other device**: the relay carries `browser.tabs` / `browser.read` /
  `browser.find` / `browser.waitForText` / `browser.fill` / `browser.type` /
  `browser.upload` /
  `browser.eval` / `browser.cdp` / `browser.open` / `browser.show` /
  `browser.close` / `browser.focus` / `browser.navigate` / `browser.screenshot`
  (`remote.rs`), and the
  machine at the other end runs the same queue. Slicing, searching and the
  protocol call itself happen *there*, so the relay carries the answer the model
  asked for and never a whole page. The budgets are chosen to fit under the
  relay's 60-second RPC timeout: a protocol call waits 50 seconds, and a script
  is stopped at 40.
- **The target rule is the family's own.** `can_host` means "can run agent work",
  and a browser is a controller, so `server/relay.mjs` lets `browser.*` target a
  device whose capabilities include `browser`. Without that, the only machine
  that could answer a page read would be one that runs agent work.

`list_machines` reports `can_read_pages` per device, and always includes this
computer when this process hosts a browser — a tab is local work and does not
wait for the relay. The field is named for reading, which is what it first
answered; the machine it marks is the one every browser tool reaches.

## The Settings page

`chrome://hook-settings` is the browser's Settings for Hook, opened from the
`Hook` entry in `chrome://settings` (patch `0027`). The entry is an ordinary
link to that page in a tab, like the extensions entry; patch `0026` hides the
`AI in Chrome` settings section, which this fork does not ship features for.
The page is the shared Settings surface from `packages/chat/src/settings` (the
same pages and sections the desktop, Hook Web and Workspace draw) mounted by
`panel.mjs` on `settings.html`, with `browser/ui/settings.tsx` wiring the
pages to the `PageHandler` (`GetPreferences`, `SetPreferences`,
`SettingsAction`), which forwards to the host's settings routes above. The
pages it offers are General (theme — the dock reads it too and re-applies it on
focus — and advanced mode), Conversations (compaction), Account & Credits,
Models, Memory, Data & Sync, Extensions (shown as unavailable from a page — the
desktop picks a folder) and About.

## What does not change

- **The page.** `browser/ui/transport.ts` is a `ChatTransport` over mojom; the
  routes behind it are the same. Sign-in stays `StartSignIn` → `/auth/start` →
  poll `GetSignIn` → reload.
- **The gate.** It reads the account file, not the channel. That the browser can
  browse with no host at all is already true and should stay true.
- **The security model.** Loopback, ephemeral port, per-process token, descriptor
  beside the account file, no token in the page.

## What changes for the person using it

**Changed by step 1.** The browser no longer needs someone to start Hook first: it
launches one, and the page says "Starting Hook…" for the second that takes
(`hook.html`'s `#boot`, `panel.html`'s `.dock-boot`). A launch that fails is a
sentence on the card — "Hook's host is not installed on this computer", "would not
start", "is starting, but it has not published its channel" — instead of the old
"Hook is not running on this computer, and the browser cannot sign in on its own".

**Changed by steps 2–3.** The card's failures are now about the browser's own
host ("Hook's host is not installed on this computer", "would not start", "is
starting, but it has not published its channel"), and the dock reads the
browser's own folder: a browser with no Hook app installed has its own history,
which meets the account by syncing like any other product's. A machine that also
runs Hook keeps both — each publishes its own descriptor (step 4).

## Order of work

| | Work | Size | Gives |
| --- | --- | --- | --- |
| 1 | Browser launches `hook.exe --headless` (chat product) when no host answers; pid-checked; `--hook-no-host` | ~1 session | the browser starting its own process — **done** |
| 2 | `EventSink` + tokio handles, so the backend runs without `AppHandle` | 1–2 sessions | the hard half of the refactor, testable in `cargo test` — **done** |
| 3 | The `hook-host` binary, no Tauri, `Product::Browser`, `app.hook.browser` | 1–2 sessions | the browser as a product, syncing its own folder — **done** |
| 4 | Per-product descriptor files, and the fallback reads | ½ session | two products can run at once — **done** |
| 5 | Package it: copy beside `chrome.exe`, `scripts/products.mjs` hash, MSIX, release | with the shipping work | one installer, one browser, no other product needed — **not started**, see below |

Step 1 is deliberately shippable on its own and is what `--headless` was built
for; it can be replaced by the refactor without touching the page. It is in, so
the page, the transport and the routes below are the contract steps 2–4 must keep.

### Two traps this run exposed

Both were found by the first real `--host` launch and both cost the browser its
process, so they are worth knowing before touching either half.

- **A navigation throttle must never `Resume()` from a callback that can run
  inline.** `account::RequestSignedIn` answers *immediately* when its cache is
  fresh, so `HookSignInThrottle::Check` was able to call `Resume()` from inside
  `WillStartRequest` — before the registry had recorded the `DEFER`. Content
  CHECKs that (`navigation_throttle_registry_impl.cc`,
  `ResumeProcessingNavigationEvent`), and the browser dies with
  `STATUS_BREAKPOINT`. The fix is to ask `account::SignedInIfKnown()` first and
  answer without deferring; only an unknown answer defers, and that one always
  arrives on a later task. Every earlier smoke run passed `--hook-no-host`, which
  raced ahead of the cache and hid this; the host's launch delay made the cache
  fresh in time and exposed it.
- **A process-wide launcher has no thread of its own.** The ask arrives from the
  page handler (UI thread) *and* from the channel's `/health` reply, which can
  run on a pool sequence. Two separate rules follow: the launcher's state lives
  on the UI thread (`Ask` hands the request over), and **each waiter is answered
  on the sequence that asked** — a caller's callback holds a `WeakPtr` bound to
  its own sequence, and running it from another trips the weak reference's check.
  The `Launcher` itself is a `NoDestructor`, so it uses `base::Unretained` rather
  than a `WeakPtr`: a weak reference created on a pool thread may not be
  dereferenced on the UI thread, and that is exactly what it did.

## Step 5 — what packaging means

**The packaged folder is in.** `node browser/tools/package.mjs`
(`pnpm browser:package`) puts the two halves together:

- It copies what the release-shaped build in `out/NoComp` needs to start — the
  `chrome` image, its paks, ICU, the V8 snapshot, the Windows graphics DLLs, the
  version assembly manifest (`159.0.8154.13.manifest`, which `chrome.exe`'s own
  manifest depends on), `locales/en-US.pak` and the small data folders — into
  `release/browser/` (`--dest` to change it).
- It puts the release `hook-host.exe` (`pnpm browser:host`) **beside
  `chrome.exe`**, which is where `hook_host.cc` looks first; no code of its own
  was needed for that.
- Verified by launching the packaged `chrome.exe` with the machine's other Hook
  channel removed: it starts `release/browser/hook-host.exe` (the process path
  was checked, not only the pid), `/health` says `product: "browser"`, the dock
  draws, and the host exits when the browser closes —
  `node browser/tools/smoke.mjs --chrome "<folder>\chrome.exe" --host`. The
  check runs even with a Hook app already running: another product's channel does
  not skip the launch, because the browser must start its own host anyway (the
  smoke logs that the other host answers and goes on to prove its own).

**The installer, the version and the release entry are in too.**

- **Version.** `browser/package.json` is the one place (`0.1.0`), and
  `pnpm version:bump <patch|minor|major|x.y.z> --product browser` moves it
  together with `crates/hook-host/Cargo.toml` and `Cargo.lock`: the host is
  versioned with the browser because one installer ships both and `/health`
  reports the same number. The release gate refuses a drift between the three.
- **Installer.** `browser/installer/HookBrowser.nsi`, compiled by
  `scripts/build-browser-installer.mjs` (`pnpm browser:installer`) from
  `release/browser` into `release/Hook-Browser-<version>-setup.exe` (~140 MB).
  It is an NSIS per-user installer: no administrator prompt, installs to
  `%LOCALAPPDATA%\Hook Browser`, Start Menu and Desktop shortcuts, an Add/Remove
  Programs entry and `uninstall.exe`; a reinstall replaces the folder whole,
  and uninstall keeps `%APPDATA%\app.hook.browser` and `%USERPROFILE%\.hook`.
  It is **unsigned** — an internal build; a public download needs code signing
  (SmartScreen warns on an unknown publisher), which is its own step.
- **Release entry.** `browser` is a product in `scripts/products.mjs` with a
  source hash over the pinned tag, the patch stack, the overlay, the UI, the
  release args, the host crate, the packaging and installer scripts. So
  `pnpm release -- --product browser` runs the same gate (skip when the source
  is identical to the published build, refuse changed source without a version
  bump, never downgrade), writes `release/latest-browser.json`, merges
  `release/releases.browser.json` (served at `/api/releases/browser`) and uploads
  the installer under its versioned name. The build needs the Chromium checkout
  on the machine; the installer runs anywhere.
- **Updating: by hand, for now.** The first internal build has no in-app
  updater — Chromium's own updater is Chrome's and is not wired to Hook's
  channel. A new version is installed by running its installer over the old
  one, which replaces `%LOCALAPPDATA%\Hook Browser` and leaves the data; the
  index entry carries the SHA-256 so a download can be checked. Wiring the app
  to `/api/releases/browser` — a banner and an "Update now" like the chat app's —
  is still to do, so the index is the record for now, not a live channel.
- **Store and default browser.** `msix/browser/` does not exist and
  `--product browser --store` says so. The direct channel is a registered Windows
  browser now: `0031-windows-identity` plus the NSIS installer's registration, and
  the prompt and the settings button are back on. The Store package still needs
  its own route to the same page (the MSIX `windows.protocol` +
  `AppExecutionAlias`).


## Open decisions

- ~~**Kill with the browser, or outlive it?**~~ Kill, for the first version — step
  1 terminates the child on an orderly exit, and a survivor is reused rather than
  duplicated.
- **Does the browser host sync by default?** With its own folder, yes, or its
  chats never meet the account — but a local-only browser is a coherent
  privacy stance and the sync switch already exists per account. As built, it
  follows the account: the account-wide switch turns sync off for every product
  at once, and a window with no account never reaches the network except the
  anonymous usage event its own Settings switch controls.
- ~~**What does the browser do when a chat host is also running?**~~ Decided
  (option 1): the browser is its own host completely. Hook Browser always starts
  and talks to `hook-host` — its own folder, its own chats, the browser tools and
  the relay's browser socket — even while the app sits in the tray, and the app's
  chat reaches the browser over the relay like any other machine. Another
  product's channel is only a fallback when the browser's own host cannot be
  started. A new browser also picks its model in the dock (the picker's
  `/models` route), because its `settings.json` starts without one: the
  provider's default model was refused by the endpoint until a model was chosen,
  the same choice the chat app's picker had already made.
- ~~**Version coupling.**~~ Decided: the host is versioned with the browser
  (`pnpm version:bump --product browser` moves both; the gate refuses a drift),
  because one installer ships them together and `/health` reports the browser's
  version. The channel stays append-only, so a missing route still has to read
  as "this host is too old", not as a broken turn.
- **Windows first, again.** macOS would need the same binary in the app bundle;
  Linux is not a target.
