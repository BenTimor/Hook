# AGENTS.md

Onboarding for coding agents working on Hook. If your change makes a line here
wrong, fix it in the same commit.

## Commit and push only when asked

Work is finished when the files are edited and the checks pass, not when it is
pushed. Stop there and report what changed.

- Commit only when the user asks for a commit. Push only when the user asks for a
  push in that same message — "commit" is not a push, and "looks good" is not
  either.
- Do not run `pnpm version:bump` unless asked: a bump is the first step of a
  release, not part of a code change.
- Do not push to `main` to "see if CI passes". A push to `main` runs the checks;
  hookcode.io is deployed by a `deploy-*` tag on the tip of `main`, and an
  installer is published by `pnpm release`. Both are deliberate, separate
  actions, not a side effect of a merge.

## What this is

Hook is an ecosystem of local-first desktop products that share one account, one
design system and one backend. Tauri 2 (Rust) + React 19 + TypeScript, in a
single pnpm + Cargo workspace.

It is built for people who run open models: **an account is optional**, and the
models are either your own provider's key or the ones Hook serves against
**prepaid credits**. There are no plans or subscriptions any more — a request is
served only when the balance covers it, and `credits.mjs` is the ledger. A
computer that never signs in keeps everything local and sends nothing to
hookcode.io. `docs/plans.md` is the whole rule.

| Product | Code | Dev | Build | Deploy |
| --- | --- | --- | --- | --- |
| **Hook** (AI chat + sub-agents) | `apps/chat/` | `pnpm app:dev` | `pnpm app:build` / `pnpm app:portable` | `pnpm release` |
| **Hook Workspace** (projects, boards, tasks, docs) | `apps/workspace/` | `pnpm workspace:dev` | `pnpm workspace:app:build` | `pnpm release` |
| **Hook Workspace** (browser) | `apps/workspace-web/` | `pnpm workspace-web:dev` | `pnpm workspace-web:build` | the same tag: `scripts/deploy-waitlist.sh` uploads it to **workspace.hookcode.io** |
| **Hook** (phone: chat + Workspace, no local agents) | `apps/mobile/` | `pnpm mobile:android` / `pnpm mobile:ios` | `pnpm mobile:build` | App Store Connect / Play Console |
| Landing page | `waitlist/` | `pnpm waitlist:dev` → :5173 | `pnpm waitlist:build` → `dist-waitlist/` | `.github/workflows/deploy-waitlist.yml`, on a `deploy-*` tag |
| **Hook Web** (chat in a tab, no install) | `apps/web/` | `pnpm web:dev` → :1430 | `pnpm web:build` → `apps/web/dist` | the same tag: `scripts/deploy-waitlist.sh` uploads it to **chat.hookcode.io** |
| Account service | `server/` | `pnpm waitlist:start` | Docker image | `scripts/deploy-waitlist.sh` |

Windows is the published desktop channel today. **Hook's chat app also runs and
builds natively on macOS** (`pnpm app`; `pnpm app:build` produces an unsigned
`Hook.app` and `.dmg` under `target/release/bundle/`), using the system git,
native traffic lights and an overlay title bar. Publishing a signed/notarized
macOS build is separate work; `pnpm release` still means the Windows index.
The macOS chat window also carries Workspace: `apps/chat/src/WorkspaceView.tsx`
renders the Workspace product's own tree (`apps/workspace/src/App.tsx` exports
`Workspace`) inside the chat window, with a Chat/Workspace switch at the top of
each rail. The standalone Workspace product also builds natively on macOS now
(`apps/workspace/src-tauri/tauri.macos.conf.json`; `pnpm --dir apps/workspace
run app:bundle` produces an unsigned `Hook Workspace.app`/`.dmg`), with native
traffic lights and no bundled engine or MinGit — `Capabilities::workspace` is a
controller, not a host, so the macOS bundle sets `resources: []`. The phone app is
unchanged.

Shared, and the reason the products look and behave alike:

```
crates/hook-core/    the backend every product links: account, chats + sync,
                     the agent engine, preview, the assistant turn, the IPC surface
packages/ui/         tokens.css, window chrome, buttons/inputs, dialogs, the mark
packages/account/    a browser tab's half of the account: the token, one HTTP call, the device flow
packages/chat/       the chat surface: Markdown, CodeBlock, Thread, MessageItem,
                     Composer, and the ChatDock panel every product embeds
packages/chat/src/preview/
                     the Hook Workspace preview: a board, a task, a document, a roadmap and a brainstorm,
                     drawn from the JSON `workspace_preview` returns. The
                     desktop puts it in its side panel, the phone in a sheet.
packages/markdown/  the document dialect: one registry of rules, the parser the
                     live editor, the read view and a chat reply share, and the
                     deletion repair (direction is part of the Markdown).
packages/sandbox/   the browser half of `hook-code`: a Worker that strips types
                     with `sucrase`, evaluates a script the Rust wrapper already
                     assembled, and reports the same `Execution` QuickJS would.
```

`server/` and `waitlist/` deliberately stay at the repo root: they are one deploy
unit (one container, one `/data` volume) that every product talks to, not an app
you build alongside the others.

## Commands

```bash
# Desktop apps
pnpm install                     # once: with missing links tsc blames a source
                                 # file (TS2307) instead of node_modules
cp harness.config.ci.toml harness.config.toml  # required before any cargo build
pnpm dev                          # chat UI in a plain browser (mock backend)
pnpm app                          # chat product: production backend, hot reload
pnpm app:dev                      # chat product: local backend on :5174
pnpm workspace:dev                # Workspace: local backend on :5174
pnpm workspace:web                # Workspace UI in a plain browser (mock backend)
pnpm workspace-web:dev            # Workspace in a tab, against the real account
pnpm workspace-web:build          # its static build, served at workspace.hookcode.io
pnpm workspace:app                # Workspace: production backend
pnpm mobile:dev                   # phone UI in a plain browser (mock backend)
pnpm mobile:android               # phone product on an emulator or device
pnpm mobile:ios                   # phone product on a simulator or iPhone (Vite dev server)
pnpm typecheck                    # every package + the landing page (the only static gate)
pnpm app:build                    # chat build: NSIS on Windows, .app/.dmg on macOS
                                  # (fetches the engine; MinGit only on Windows)
pnpm workspace:app:build          # Workspace NSIS installer (Windows)
pnpm app:msix                     # HookChat MSIX for the Microsoft Store (unsigned)
pnpm workspace:app:msix           # Hook Workspace MSIX; both are built on demand
pnpm version:bump patch           # patch|minor|major, add --product workspace
pnpm release                      # build + publish installers (-- --dry-run, -- --store)
cargo test                        # whole workspace, at the repo root; no engine or network
cargo test -p hook-core -- --ignored   # live tests; run `pnpm mock` first

# Landing page + account service
pnpm waitlist:dev
pnpm waitlist:test                # API, device login, proxy, releases, sync, git
pnpm waitlist:build

# Release pipeline (Node only)
pnpm test:release

# The document dialect: the parser, the live editor's deletion repair and the
# read-only renderer (pure functions over Markdown, no window needed)
pnpm test:markdown

# The browser sandbox against the shared conformance table. Needs no Rust:
# the wrapped source of every case is in `crates/hook-code/tests/conformance.json`
pnpm test:sandbox

# Workspace: editor updates, stable ordering and serialized board-view saves
pnpm test:workspace

# Dependency licenses (also runs in CI, after `pnpm install`)
pnpm test:licenses

# The CLA gate's parsing rules (`.github/workflows/cla.yml`)
pnpm test:cla

# Bundled git (pinned; ~93 MB per app)
pnpm git

# Hook Browser: the Chromium checkout lives outside the repo, see browser/README.md.
# It has been built at least once, so check before treating a build as cold:
# `out/Dev/chrome.exe` plus `ninja -C out/Dev -n chrome` says whether the answer is
# minutes or hours, and `browser:build` always re-runs `gn gen` anyway (the
# `hook_host_path` define is machine-specific).
pnpm browser:sync               # fetch/refresh the tree at browser/VERSION
pnpm browser:build              # gn gen + autoninja -C out/Dev chrome
pnpm browser:host               # cargo build --release -p hook-host (the browser's own backend)
ninja -C out/Dev -n chrome      # (from the checkout) dry run: how much is left to build
pnpm browser:ui                 # rebuild the dock bundle (panel.mjs) with Vite
pnpm browser:verify             # tag, overlay rule, patch stack, junction
pnpm browser:smoke              # launch the built browser, read chrome://hook over CDP
pnpm browser:check              # the whole check matrix, one launch per configuration
pnpm browser:test

# Offline chat against a fake OpenAI-compatible endpoint on :8787
pnpm mock

# Hook Web: the engine in a browser tab (`apps/web`). `web:wasm` needs the
# wasm32 target and `wasm-bindgen-cli` at the version pinned in Cargo.lock.
pnpm web:wasm                     # cargo build + wasm-bindgen -> apps/web/public/wasm
pnpm web:dev                       # the tab on :1430, against `pnpm mock` or your own endpoint
pnpm web:build                     # static output in apps/web/dist
```

The `:dev` app commands (`pnpm app:dev`, `pnpm workspace:dev`) run
`scripts/backend-mode.mjs`: they build from a local-backend
`harness.config.toml`, set `HOOK_DATA_DIR` to `%TEMP%\hook-local-<product>`, and
use `http://127.0.0.1:5174` with the seeded local token. The local account
service must already be running. Override with `HOOK_LOCAL_API` or
`HOOK_LOCAL_TOKEN`. The non-`:dev` app and build commands restore
`harness.config.production.toml` and leave `HOOK_DATA_DIR` unset. Both config
files are gitignored; `harness.config.production.toml` is the saved production
copy, not a committed template. `pnpm workspace:web` is the old browser UI.

A **debug build** (`pnpm app`, `cargo run`) keeps its data in
`%APPDATA%\hook-dev\<identifier>`, one folder deeper than an installed product's,
and its shared folder in `%USERPROFILE%\.hook-dev\`: its own sign-in, device id,
chats and sync cursor. That is what lets a dev Hook and the Store one run at the
same time. `HOOK_DATA_DIR` overrides the product folder — point it at
`%APPDATA%\app.hook.chat` to read the installed app's data from a debug build —
and `HOOK_SHARED_DIR` overrides the shared one (Hook Browser's launcher sets it).
A release build is the installed product and is never redirected on its own.

**The shared folder — `account.json`, `memory/` and the browser channel
descriptor — is `%USERPROFILE%\.hook` on Windows, not `%APPDATA%\app.hook`.** MSIX
redirects a package's AppData writes into a private per-package folder, so a
shared file kept there would give HookChat and Hook Workspace one copy each: two
sign-ins and two device ids for one computer. Outside `AppData` every package
writes it as an ordinary file, which is what lets one sign-in serve every product
without the `unvirtualizedResources` capability Microsoft refused. Product data
stays in `%APPDATA%\<identifier>` and is still virtualized for a Store package.
`lib.rs::shared_dir` is the one rule; `docs/data-layout.md` has the tree.

On macOS the same layout lives under `~/Library/Application Support/`:
`app.hook.chat/` for an installed or release build, `hook-dev/app.hook.chat/`
for a debug one, and the shared `app.hook/` beside them (`account.json`,
`memory/`, the channel descriptor) — unchanged, because nothing virtualizes it
there. `HOOK_DATA_DIR` and `HOOK_SHARED_DIR` win there too.

No ESLint, Prettier or rustfmt config. Match the file you are editing.

Commands run under bash on Windows, not `cmd.exe`, so redirect to
`/dev/null` and never `>nul`. `nul` is the null device in `cmd.exe` only; from
bash it creates a file named `nul` in the working directory, and `nul` is a
reserved device name on Windows. A stray `nul` at the repo root is that
mistake: delete it, never commit it.

**Never kill processes by image name.** `taskkill /F /IM node.exe /T`,
`pkill -f node` or `Stop-Process -Name node` matches every Node process on the
machine — the dev servers, the desktop app, and the agent (or whatever
harness) you are running inside. Killing your own process tree ends the task
mid-command and can leave a dev server, a lockfile or a half-written build
behind. Stop the process you actually started: run it with a PID you kept
(`cmd & echo $!`), or kill the port it owns
(`netstat -ano | grep :1420`, then `taskkill //F //PID <pid>`). This is the same
class of mistake as `>nul`: a Windows habit that is silently destructive from
bash.

## Where things live

- `crates/hook-core/src/turn.rs` — the universal system prompt, streaming and
  cancellation, plus the legacy `build_history` serializer and its tests. The old
  JSON-tool loop is deleted and `run_turn` hands every turn to `engine_turn.rs`;
  the legacy serializer is unreachable from any command and should be removed as
  its remaining coverage is ported to `engine_history`. Largest, most delicate
  file.
  Its request is **append-only**: the leading system message is the instructions
  and the API, both pure functions of the build, and everything volatile
  (sub-agent notes, memory frames, the live hint, window context) is a message
  appended after it. On the engine path the same rule lives in
  `engine_turn::engine_history` and `ProviderModel::provider_history`. See
  "Never rewrite the request prefix" below before touching `system_message`,
  `engine_history` or `ensure_memory_frames`. Compaction is the one deliberate
  exception: `compact.rs` folds the older turns into a hidden summary once the
  chat crosses `[compact] at`, and `engine_history` replays from it.
  `emit` is the one way an event reaches the window; for a chat a controller is
  watching it publishes to the relay too, coalesced to one frame per 400 ms.
  Never publish a delta per token: the server closes a host that outruns its
  frame budget, and the frames it missed are never replayed.
- `crates/hook-engine/` and `crates/hook-code/` — the one agent, split in two.
  `hook-engine` owns the message shape, the `Model` and `RuntimeBook` traits,
  the loop, events and cancellation; it must not name Hook or touch a file,
  process, network or tokio. `hook-code` owns the TypeScript transform (`oxc`),
  the QuickJS sandbox, the one `Host::call` boundary, output limits, timeouts
  and error shaping; it must not name a Hook tool. Both compile for
  `wasm32-unknown-unknown` (the CI check), as does `hook-api` — the third crate
  that has to reach a browser. On wasm the sandbox is a browser
  Worker: `wire.rs` is the protocol, `wrapper.rs` assembles the source (so the
  API and the bindings are Rust-only), and `packages/sandbox` is the far side —
  strip the types, evaluate, capture, shape. `tests/conformance.json` runs the
  same scripts through both sandboxes, and a table entry's `source` is checked
  against `wrapper.rs` by the native test, so the two sides cannot be fed
  different scripts. Regenerate it with
  `cargo run -p hook-code --example conformance-bundle -- --write`. The model gets
  one tool, `execute_code`: `machine`, `title`, `code`, `timeout` (required, no
  ceiling) and optional output caps. `title` is the model's name for the run,
  three to eight words: it is the code card's heading and the status line while
  it runs. A script gets a fresh context and no ambient authority.
- `crates/hook-web/` — Hook in a browser tab. The loop is the real `hook-engine`,
  the API and prompt are `hook-api`, and a script runs in `hook-code`'s
  `WorkerRuntime`, so a tab is a machine with the phone's abilities. The two
  things a page has are behind traits and that is deliberate: `model::Transport`
  sends one request and streams bytes (`fetch` in a page, a recorded stream in a
  test) and the host's backend answers the API (IndexedDB locally, HTTP to the
  account when signed in). Everything that decides what a model sees —
  `hook_engine::history` for the request prefix, `sse.rs` for the framing and the
  deltas — is therefore testable with no browser at all; `cargo test -p hook-web`
  is where it is. Nothing here names a filesystem.
  `host.rs::route` is the rule that keeps a tab from being a smaller API that
  drifts: every path in `hook_api::paths()` has an answer (local, one HTTP call,
  or a refusal with the sentence the model reads), and
  `every_function_has_an_answer` fails when a new function appears without one.
  `session.rs` is one turn: the memory frame goes in above the message that
  caused it, the history is `hook_engine`'s, the model is `HttpModels` (the
  person's own endpoint first, then Hook's catalogue with a session), and the
  outcome is written back through the store.
  **The threading bounds are `hook_code::MaybeSend`.** A desktop's host must be
  `Send + Sync`; a page's host holds values that belong to its one thread. Rather
  than two traits, the bound is declared per target once, and `Host::call_future`
  is the async seam a page answers (its default is `call`). The Worker runtime
  awaits it; QuickJS blocks inside `call`.
  **The two things a browser found that no check could** (they are the reason
  `pnpm web:dev` is worth running before touching anything here): a wasm export
  named `memory` makes the whole module fail to instantiate, and the Worker wire
  is JSON *text* in both directions — `packages/sandbox/src/worker.ts` parses and
  stringifies, because `worker.rs` posts a string and parses one back.
- `apps/web/` — Hook in a browser tab. **It draws what the desktop draws**:
  `packages/chat/window.css` (the chat product's own stylesheet, which the window
  loads too) plus `packages/chat/src/shell/` — `ChatRow`, `ChatList`, `Hero`, prop
  driven over a `ShellChat` — and `@hook/ui`'s `SettingsLayout` for Settings. A
  tab with its own frame is a second product, and it looked like one. Everything
  that decides an answer is `crates/hook-web` compiled to wasm. The page's half is
  five small modules: `lib/storage.ts` (one IndexedDB store, one key per
  document), `lib/api.ts` (the service root and a token in `localStorage` —
  signed out is the default and sends nothing), `lib/sandbox.ts`
  (`new Worker(new URL(...))`, the one form Vite can bundle), `lib/sync.ts` (when
  a cycle runs: boot, after a turn, after a write, on focus — never a timer) and
  `lib/session.ts`, the single seam where Rust is told what the page has.
  `public/wasm/` is generated by `pnpm web:wasm` and not committed;
  `lib/engine.ts` declares the surface the page may call, so a typecheck never
  needs a build. **Signing in is the device flow** (`lib/signin.ts`: code, link,
  poll, token) and a reload, because a session is decided once at boot as the
  account file is on a desktop. **A signed-in tab syncs like any other device**:
  `crates/hook-web/src/sync.rs` pushes and pulls conversations, tombstones and
  memory against `/api/sync`, and the account's advanced mode and personal
  endpoint are adopted from `/api/auth/me` and `/api/account/providers/secret`.
  That is why `hook-web::store::Chat` is the *desktop's* document — `{meta,
  messages}`, camelCase, `status` on a message — and why it keeps the fields it
  does not draw (`#[serde(flatten)] extra`): a tab that invented its own shape,
  or dropped what it could not model, cannot merge safely with a desktop.
  `packages/account/` is the account half both tabs share: the service root, the
  token under `hook.web.token`, one HTTP call that keeps the status (a 409 is a
  conversation), and the device flow — so the two web products cannot sign in
  differently. Each host is its own origin and therefore its own sign-in.
- `apps/workspace-web/` — Hook Workspace in a browser tab, at
  **workspace.hookcode.io**. It mounts `apps/workspace/src/App.tsx`'s own
  `Workspace`, with `apps/workspace/src/styles/index.css` and `@hook/ui/tokens.css`
  in the desktop's order, so there is one Workspace UI and no second data model.
  The Rust half is replaced by the seam `apps/workspace/src/lib/bridge.ts` already
  had: `setWebHooks`/`setWebApi` (installed by `src/web.ts` before React mounts)
  answer `call()` — the one function behind all forty-odd endpoints — with
  `{origin}/api/ws…` and the session's bearer token, and answer auth, settings,
  credits and sync themselves. A method a web host leaves out keeps the demo
  answer, which is what keeps `pnpm workspace:web` the mock it has always been.
  `chat={false}` on `Workspace` is why no chat dock is mounted and the rail's Ask
  Hook row is gone; the Chat row opens `chat.hookcode.io`. PDF
  export is the print dialog's (`direct: false`, as on macOS). Signing out stops
  the five-second changes poll (`stopPolling`) instead of 401ing under a sign-in
  card. `docs/workspace.md`, "Hook Workspace in a browser", is the whole story.
- `crates/hook-api/` — the universal API and the universal prompt: every tool
  Hook has, as a namespaced path (`list_machines` → `machines.list`), the schemas
  in `src/schemas/`, the generated `.d.ts` that is the API half of the system
  message, and `DEFAULT_SYSTEM_PROMPT`. It is a crate of its own because it has
  no I/O: a product that cannot link `hook-core` — a browser tab running the
  engine in wasm — must still produce the *same* system message, or the request
  prefix (the thing providers cache) differs between products and the
  append-only rule in `docs/agent-engine.md` is broken. `hook-core` re-exports it
  as `crate::api`, so every call site reads as it did. It is the same on every
  product; a function a machine cannot serve returns a clear error instead of
  being removed. The per-function `machine` argument is stripped: the whole
  script runs on the machine named on `execute_code`, and `EngineHost` puts that
  name back only for the old dispatcher. `stability::the_declaration_does_not_
  change_by_accident` is a digest of the declaration: a deliberate change updates
  it, an accidental one fails.
- `crates/hook-core/src/engine_turn.rs` — the desktop half: `engine_history`
  (store → engine messages, including compaction, memory frames, tool pairs and
  the newest pictures), `ProviderModel` (engine `Model` over
  `provider::stream_chat`, with reasoning echo), `EngineSink` (events →
  `StreamEvent`), `EngineHost` (tool calls back through `run_tool` and
  `local_tools`), `MachineBook` (local QuickJS, or a named relay host), and the
  store write-back. `EngineHost` also answers `progress.note` before any tool
  runs: it is the conversation's status line, not a machine's work, so it needs
  no capability and the phone answers it as a desktop does. A turn's first
  assistant placeholder is replaced by the engine's first assistant message; a
  cancelled or failed turn leaves an aborted/error message rather than a spinner.
- `crates/hook-core/src/local_tools.rs` — `fs` (read/write/list/stat/mkdir/
  remove/rename/search), `shell.run` and `cwd.get`/`cwd.set`. Paths resolve
  against `Settings::chat_cwd` on this machine; `cwd` is device-local. `shell.run`
  and `fs` are host functions, not sandbox capabilities. `shell.run` takes a
  `shell` (`cmd`, `powershell`, `sh`, `bash`; the platform default is unchanged),
  runs `cmd`/`powershell` from a temporary script through `call`/`-File` so a
  path with a space and a quote-heavy command are read as written, and answers
  `{ shell, shellPath, command, cwd, exitCode, ok, stdout, stderr,
  stdoutTruncated, stderrTruncated, timedOut, cancelled, durationMs }`. `ok` is
  exit 0 and neither timed out nor cancelled; PowerShell's `-File` exiting 0 for
  a missing command is repaired in the script. `fs.search` is the quoting-free
  way to grep (path/line/text, `filesSearched`, `truncated`).
- `crates/hook-core/src/scratch.rs` — `scratch.set/get/list/delete/clear/dir`,
  the conversation's scratch store (`scratch/<chat id>/values.json` and
  `files/`): device-local and unsynced like `cwd`, 64 KB a value, 1 MB and 200
  keys a conversation, removed by `Store::delete` with the chat. A sub-agent is
  its own conversation and inherits nothing. Hook Web refuses it with
  `NO_SCRATCH`; the phone refuses the whole local family.
- `crates/hook-core/compact.rs` — folding a long chat into a summary
  (`[compact]` in the TOML): the token estimate, the share-of-window test, the
  cut (always on a user turn, so no call is separated from its result), the
  summary request and the hidden `role: "compaction"` message it writes. A
  provider that refuses the request as too long triggers one compaction and a
  retry (`looks_like_overflow`), because the share is only an estimate of the
  model's window. The
  message sits where the cut happened and is the one place the request prefix is
  rewritten on purpose; `engine_turn::engine_history` replays from it and starts every
  request with its summary. `context_start` is the single definition of "what
  the model still sees" — images and memory frames use it too.
- `crates/hook-core/src/slash.rs` — the composer's commands: the registry
  (`COMMANDS`), the parser, and the runner. `slash_commands` sends the list to
  the window (empty unless advanced mode), and `send_message` intercepts a message
  that parses, so typing a command the menu hides is impossible.
- `crates/hook-core/src/memory.rs` — what the chat agent remembers between
  conversations: entries (text, kind, pin, source chat), the pinned block, the
  frames that carry it into a chat, `memory_search`, and per-account files in
  the shared folder's `memory\` (`lib.rs::shared_dir`).
- `crates/hook-core/src/tools.rs` — the tool schemas and implementations the
  universal API is generated from. The engine dispatches a schema through
  `EngineHost`, not through a second loop.
- `crates/hook-core/src/question.rs` — the agent stopping to ask. One tool,
  `ask_user_question`, carries one to six questions in one call: a radio list, a
  checkbox list, or no options at all for a free-text answer. Every list ends in
  the card's own "Something else" (the model may not write an "Other" option),
  every question takes a note, and the card takes one note for all of it.
  The question *is* a message (`role: "question"`, `status: waiting`), so the
  thread draws it and the chat keeps the record after the answer; the parked tool
  is a oneshot in `QuestionDesk`, which only exists in this process, so a
  question whose turn died reads `expired` instead of answerable. `ask_tool` is
  the one door for the chat agent's turn and for a function called from an
  `execute_code` sandbox; `answer_question` / `question.answer` are the two ways
  in. `docs/questions.md` is the whole story.
- `crates/hook-core/src/browser.rs` — reading a tab, from anywhere, and doing
  something to it. A page belongs to a machine, so the browser tools are machine
  operations like the agent ones and take a `machine`; the machine with the
  browser answers. `BrowserTasks` is that machine's half: the browser is a
  *client* of the channel, so the host leaves a task in this queue
  (`GET /browser/tasks`, `POST /browser/tasks/<id>`) and waits, and the browser
  polls it, runs it in its own process and answers. Only what a tool asked for
  crosses the wire — never a whole page — and slicing and searching happen on the
  machine that owns the tab. `list_tabs`/`read_page`/`find_in_page` are the fixed
  vocabulary for reading; `open_tab`/`switch_tab`/`close_tab`/`navigate` are the
  strip, and they are protocol calls (`Target.createTarget`, `Page.close`,
  `Page.bringToFront`, `Page.navigate`) rather than new browser code, because a
  tab is the browser's to draw; `run_js` evaluates a script with `AGENT_RUNTIME`
  (`resources/browser-agent.js`, installed into the page as `__hook`) and
  `browser_cdp` sends one raw DevTools protocol command, so a new capability is
  a change here and not a new tool. Both keep the relay's 60-second RPC budget in
  mind: `CDP_WAIT` is 50s and a script is stopped at 40. `Capabilities::browser`
  is what makes a read local; every other product reaches it over the relay
  (`browser.*`).
- `crates/hook-core/src/subagents.rs` — sub-agents: the `agents.spawn/list/send/
  wait/stop` functions in the universal API, the child conversation
  (`ChatMeta.agent`), the live wait handles, the completion note and the parent
  wake. A child is an ordinary chat run by `engine_turn::run`; the tree and the
  inspector are drawn from those chats, not from a second registry. `agents.spawn`
  runs where the `execute_code` script runs; `parent_owned` keeps a relayed spawn
  from waking the parent's copy on another machine. A child's own turn can spawn
  its own children, up to `[engine] max_subagent_depth`; the process caps live
  children at `max_subagents`.
- **`agent.rs`, `coding.rs`, `bridge.rs`, `guard.rs` and `runtime.rs` are
  deleted.** `pi`, its guard, its loopback bridge, its session driver and
  `resources/pi-runtime` are no longer part of the build. The old `ChatMeta`
  fields (`kind`, `projectPath`, `sessionId`, `remote`, `stubState`) are read only
  by `store::migrate_legacy_coding` at boot: a local direct chat becomes an
  ordinary conversation whose working directory is its old folder, and a remote
  cache is dropped without a tombstone. Do not add a new writer for those fields.
- `crates/hook-core/src/{relay,remote,devices}.rs` — the account relay client
  (presence, RPC, subscriptions, reconnect), the commands a controller sends to
  a host (`code.run`, `agent.stop`, `projects.*`, `folders.*`, the browser
  operations) and the description this machine registers.
  `docs/relay-protocol.md` is the contract;
  `docs/remote-control-status.md` is the handoff (what exists, what is left).
- `crates/hook-core/src/lib.rs` — `Product`, `Capabilities`, and the Tauri
  builder every product calls. `resolve_data_dir` / `product_data_dir` are the
  one place that decides where a process keeps its data: `%APPDATA%\<identifier>`
  on Windows and `~/Library/Application Support/<identifier>` on macOS for an
  installed build, `hook-dev\<identifier>` below either for a debug one,
  `HOOK_DATA_DIR` over both (see **Commands**); `Product::identifier()` names the
  folder and `Product::slug()` the word used everywhere a product is named to a
  machine (`/health`, the descriptor file, analytics). The old JSON prompt and
  toolset were trimmed by capability; the engine's prompt and API are universal,
  and a function a machine cannot serve returns an error. A capability must never
  change the data model. The six fields are places an answer can
  appear or things a device can reach: `preview_pages` (an HTML file served from
  a project), `preview_workspace` (a board, task, document, roadmap or brainstorm — just account
  data), `coding_agents` (this process is a host other devices may name), `remote_agents` (it can
  drive a Hook host on another machine), `workspace_tools`, `projects` (a folder
  on this machine). `Capabilities::mobile()` is the phone: Workspace, the
  other machines and account-only code on itself, with no local folder, shell or
  filesystem tool. `Capabilities::workspace()` is a controller too: Hook on the
  same computer is the host.
  `Capabilities::browser()` is Hook Browser's host: the phone's shape in its own
  folder (`%APPDATA%\app.hook.browser`) — a controller, never a host.
  `Capabilities::web()` is a browser tab, and it is `mobile()` exactly: both call
  one `account_in_a_page()`, so they cannot drift. A tab has no project folder,
  so `fs`, `shell` and `cwd` answer "this machine has no project folder"
  (`engine_turn.rs`) instead of being served from an invented one. The browser is
  not a filesystem; OPFS is storage a product may use internally, never an API
  the agent can see.
- `crates/hook-core/src/{boot,events,rt,state,session}.rs` — the backend without
  a window. `boot::start(StartOptions)` builds the state for both a Tauri product
  and `hook-host`: the stores, the account, sync, the agent supervisor, the
  relay, the preview server and the channel, but never a window. `lib.rs` keeps
  only what a window adds (the tray, focus, `--headless`) and calls it.
  `events::EventSink` is what replaced `AppState.app`: a product says what
  happened and nothing below `lib.rs` holds an `AppHandle`. `rt` owns the tokio
  handle (`rt::set` once at startup, `rt::spawn` everywhere) — `Handle::spawn`
  needs no reactor, which is why the "no reactor running" panic that used to
  abort a window from a command thread cannot come back through it. `state.rs`
  holds `AppState`; `session.rs` holds the operations the IPC, the channel and
  the relay all drive (send, stop, delete, browser sign-in, an RPC), so the three
  cannot disagree about what a chat may do. Tauri is a feature:
  `default = ["desktop"]`, and `hook-core` with `default-features = false`
  compiles none of `commands.rs`, `update.rs` or any Tauri type — so a new IPC
  command needs no host branch, and a capability that only makes sense with a
  window must not be read from the backend's shared code.
- `crates/hook-core/src/auth.rs` — device flow, the shared
  `account.json` under `lib.rs::shared_dir()`, per-product mirrors, git-token
  rotation,
  and the account side of entitlements: the plan, the account-wide cloud-sync
  switch, the shared advanced-mode preference and the free message window
  (`/api/auth/me`, `/api/auth/preferences`).
- `crates/hook-core/src/settings.rs` — this *product's* `settings.json`: the
  projects folder, the memory switch, this device's palette, this device's
  answer for advanced mode (a fallback when the account has none), the personal
  model endpoint with the
  stamp of when it was last set or cleared, and the folders a controller starred
  in this machine's remote folder picker (`pinned_folders`: paths on this
  computer, so they are not account data). The key is never in the account
  file; it reaches the other products only through `server/provider.mjs`, which
  keeps it encrypted for a signed-in account whose sync switch is on.
- `server/plans.mjs` — what is left of plans: the sync gate (`syncRefusal`, still
  read by `sync.mjs`, `git.mjs`, `provider.mjs` and the proxy) and the old
  free-plan helpers the desktop still asks about. Nothing new belongs here: the
  entitlement is **credits**, in `server/credits.mjs` (the ledger, the balance,
  `creditRefusal`, `GET /api/credits`; enforcement behind `HOOK_CREDITS=enforce`)
  and **the model catalogue**, in `server/providers.mjs` + `server/providers/*.json`
  (one file per provider: upstream, key env, models, and prices with peak /
  off-peak and cache rates). A model with no published price is refused for
  metered use rather than billed at a guess. `server/events.mjs` accepts the
  client-side analytics kinds the proxy cannot see (personal endpoint, quota
  refusal, sync switch).
- `crates/hook-core/src/pictures.rs` — every picture in Hook, under one id:
  `pic_` plus 96 bits of the bytes' SHA-256, so the same image is the same id on
  every machine, in a chat, in a document and in a tool call, and nothing has to
  assign it. The bytes live in `<product data>/pictures/<id>.<ext>` — one file
  however many chats and documents name it (a chat's `images/<chat>/` folder is
  only read, for chats written before this). `pictures::load` answers an id: the
  local store, then the account's documents. The `pictures` tool is the agent's
  half — `list`, `look`, `save`, `add_to_document` — and `store.rs` records the
  id on every attachment. A document references one as
  `![caption](hook:picture/pic_…)`, uploaded to the document's project so the
  people it is shared with can see it. `docs/pictures.md` is the whole story.
- `crates/hook-core/src/{store,sync}.rs` — chats on disk and the background
  sync engine (cursor, pending queue, account quarantine, media, memory, the
  personal endpoint). A chat is `Untitled` until its agent names it: the model
  calls `set_title` in the first reply (`Chat::set_agent_title`; `tools::title`
  is the answer it gets), never from the user's message and never from a coding
  chat's folder. Nothing enforces the first reply — the prompt asks for it, the
  tool works on any turn, so the user can ask for a rename. The tool stays
  advertised for the whole conversation (removing it would rewrite the cached
  prefix) and `title_hint` reminds the model at the end of the first reply's
  request. One chat has several writers — the reply turn, a tool call, the
  composer, the sync merge — so a change is `Store::update`, which holds a
  per-chat lock across load → change → save; a load followed by `save` lets the
  last writer put the others' work back. `Store::create` is for a chat that has
  no file yet, and nothing holds the lock across an `await` or re-enters the
  store from inside a change.
  `sync.rs` also owns the policy: an account whose switch is off never reaches
  the network, and the loop re-checks
  `/api/auth/me` so a change made in another product arrives without a restart
  (sync switch and advanced mode alike). The plan is a label: nothing
  about syncing depends on it.
  A sub-agent is a `ChatMeta.agent` on ordinary chat data; there is no second
  kind. The old `kind`/stub fields are migration input only (`store.rs`), not a
  sync rule: every engine conversation uploads.
- `crates/hook-core/src/{git,projects}.rs` — bundled MinGit, scoped git config,
  project folders and their account ids. "Project" here means a **code project**,
  a folder on disk; Workspace projects are a different thing (`ws_` ids).
  Both Git launch paths use the same command builder to keep background
  commands from opening a console in Windows desktop builds.
- `crates/hook-core/src/preview.rs` — the loopback preview server. A `workspace_*` call reaches the panel
  through one door, `turn::workspace_tool` — the tool plus its panel half — and
  that is what `EngineHost` calls for every turn. A call that asks for a preview is shown by
  `show_workspace_preview` (`show_workspace`, which opens the panel); a write the
  panel already shows is re-read (`PreviewManager::refresh_workspace`) from
  every turn, so an edit is on screen without closing and reopening the
  document. A refresh never opens a panel the reader hid (`open: false`);
  `show_workspace` is what opens it the first time. Calling
  `workspace::execute` directly skips both — that is how a `workspace_preview`
  asked for from a direct chat used to answer with the entity and change
  nothing. Successful agent writes also emit `hook://workspace-changed` before
  checking for an open preview. Workspace drains its account changes feed on
  that event, coalescing a notification during a fetch into one further fetch;
  the existing five-second poll covers other processes. The store retains a
  document's updated body, and `DocumentPage` follows newer revisions when the
  editor is clean or offers Load latest / Keep mine for an unsaved draft.
  `DocumentEditor` applies accepted external text in place without saving it
  back or adding it to undo history; the same path updates task and milestone
  descriptions. `documentUpdates.ts` keeps unchanged text and cursor positions
  outside the edit intact, with `pnpm test:workspace` covering the mapping.
- `crates/hook-core/src/{provider,import,update,reports}.rs` — SSE client
  (`ProviderTarget` resolves each turn to Hook's proxy or the user's own
  endpoint), the ChatGPT/Claude export readers, the release index and update
  policy, AI reports.
- `crates/hook-core/src/commands.rs` — the whole IPC surface.
- `packages/chat/src/{Thread,MessageItem,TurnActivity,Composer}.tsx` — the
  conversation and the input, prop-driven and store-free. `TurnActivity` is the
  line that says what a running turn is doing ("Thinking…", "Searching the web
  for …"); the store hands it the labels and the agent's own `note`, and it owns
  the pacing. The note wins whenever it exists — a script's `title` starts it
  and `progress.note` replaces it — so an agent that describes its work is what
  the reader sees, and the line never falls back to "Thinking" under a script
  that said what it was doing. `Thread` also
  owns the arrow back to the last message (`.thread-jump`): it is drawn only
  while the reader is up in history, and `onScrollDown` — a scroll the reader
  made, never one of our own pins — is how a phone knows to drop its keyboard.
  Being pinned to the last message is `stick`, and the trap that keeps costing
  it is that a pin's own scroll event is delivered *after* the next render has
  often grown the thread: measured against the new height the event says "not
  at the bottom", so reading it as the reader scrolling up unpins us and the
  rest of a reply streams in off screen (`pinning`/`pinFrame` in `onScroll` —
  a jump we wrote teaches nothing, and it is never a reason to stop following).
  In advanced
  mode `Thread` keeps a turn in reading order (`turns.ts`): each message the
  model wrote, with one fold of thinking and tool calls between the messages,
  drawn by `WorkSteps.tsx`, so the conversation and the sub-agent inspector
  share one renderer. With advanced off the turn draws only its last message;
  the prompt always says that the final message is the complete answer, so the
  same reply works in both views. A sub-agent uses the same turn and the same
  rule.
  `QuestionItem.tsx` is the agent's question: a card that is its own thread block
  in both views (radio list, checkboxes, free text, a note per question, one
  Submit), because the turn is parked on it — see `docs/questions.md`.
  `apps/chat/src/components/{Thread,Composer}.tsx` are the thin store adapters;
  a product supplies the pictures (`renderExtras`) and what Report means
  (`onReport`). A `compaction` message is hidden and drawn by `CompactionItem` in
  advanced mode only; the simple view shows the activity line while it runs.
  `Composer` takes a `commands` list for its `/` menu, and the backend decides
  what is in it.
  `apps/chat/src/components/{AgentTree,AgentInspector}.tsx` are the sidebar tree
  and the read-only transcript drawer. `chat.css` holds their styles and
  `dock.css` the 380px overrides, so both apps look the same.
- `packages/chat/src/ChatDock.tsx` — the collapsible chat panel every product
  embeds, built from those same pieces. It takes a `ChatTransport`, so it knows
  nothing about which app it is running in; a `DockChat.unsynced` flag draws the
  "not in the cloud" mark in its history, and the product supplies it;
  `apps/workspace/src/lib/chatTransport.ts` is that adapter. `advancedMode()` on
  the transport is how the dock knows to draw a turn's thinking and tool calls
  (`Thread showDetails`), and it is asked each time the panel opens. Closing it
  hides the mounted panel instead of unmounting it, so the draft, the selected
  chat and the thread's scroll survive a close and reopen. Workspace puts it in
  `WorkspaceChatDock`, which becomes a drawer below 720px of working width.
  Above that, a pointer/keyboard separator resizes the split from 320–760px,
  preserving at least 360px for the work. The preferred width is device-local.
  Ask Hook in the rail footer opens it. `ChatTransport.readImage` enables the
  shared composer's picker, paste/drop and six-image draft plus the thread's
  shared `MessageImages`/lightbox. `send` passes the images to `send_message`;
  Workspace uses the same image read/open/save commands as Hook Chat. A failed
  send restores the draft and attachments instead of losing them.
  `ChatTransport.models` / `chooseModel` enable the shared `ModelPicker` in
  Workspace's dock: personal providers and Hook's priced catalogue, with the
  same `set_chat_model` / `set_model` commands as the chat app. The conversation
  retains its model and new chats use the device default; a change during a
  reply applies to the next turn. The dock keeps the draft above the controls
  so a long model name cannot squeeze the input at its narrowest width.
- `packages/chat/src/greeting.ts` — the one greeting catalog and its selection
  logic: six windows on the device's local clock (night wraps 23:00–04:59), a
  per-window shuffle kept in `localStorage` so all twelve lines appear before any
  repeat, a pick frozen for the session until the window changes, and the only
  two entries allowed a first name (`Good morning.` / `Good evening.`, rendered
  from `auth.name`). Every home screen calls it: the desktop `Hero`, the phone's
  `Home`, `ChatDock` (whose host passes `userName`), and Hook Browser's new tab
  through a generated copy — `browser/tools/build.mjs` copies this file in
  before the Chromium build, so a copy edit is still one file.
  `pnpm test:greetings` covers the boundaries, the rotation and the name rule.
- `packages/chat/src/RemoteChatDialog.tsx` — **removed from the UI in phase 5**;
  the file is no longer imported. A sub-agent is started by the agent inside
  `execute_code`, not by a host/project picker.
- `packages/markdown/` — the document dialect every Workspace surface draws.
  `rules.ts` is the registry (a word, an element, a class, a scope); `parse.ts`
  turns one inline block into constructs through micromark's directive grammar;
  `remark.ts` is the same grammar for `react-markdown`, plus the editor's
  line-break rule (a single newline stays a line break; CommonMark would print a
  space, and a document's rows would come out as one run-on line); `DocumentMarkdown.tsx`
  is the renderer `QuickPreview`, `WorkspacePreview` and the phone all use;
  `live.ts` is the CodeMirror half — decorations, the deletion repair, the
  toolbar's `applyRule`, the block scan and the metadata line. A document's
  direction is in the text, not beside it: `meta.ts` reads the top line
  (`readDocumentMeta`), `remark.ts` drops it and draws `:::rtl`/`:::ltr` through
  `dir`, and the editor keeps the caret off it. `rules.ts`,
  `packages/ui/src/tokens.css` and `docs/document-markdown.md` are the only
  three files a new rule touches: the last is the syntax a model reads through
  the `document_markdown` tool, embedded into `hook-core` by `include_str!`, and
  `reference.test.ts` fails when a registered rule is missing from it. Pages are
  the same setting as the direction, on the same line and in the same place:
  `pages.ts` has the paper (`::meta{pages=a4|letter}`), the `::pagebreak`
  marker and the one geometry the editor, the print stylesheet and the PDF
  writer share, and `pagination.ts` is where a page fills up — a pure function
  over line heights, so the editor feeds it CodeMirror's geometry and the tests
  feed it numbers: it adds up line *heights*, never positions, so the bands it
  draws cannot move their own boundaries. `apps/workspace/src/lib/paged.ts`
  draws them — a `StateField` of page starts plus a block widget each, made of
  the two margins in paper with `PAGE_SEAM_PX` of canvas between them, so every
  page looks as tall as it prints — and fills the last sheet with the content's
  bottom padding (`--page-tail`). The first and last margins are real content
  padding, painted with absolutely positioned pseudo-elements at their own
  sheet widths: in-flow pseudo-elements shift text without shifting
  CodeMirror's pointer geometry, so a click would land several lines too low.
  A page can be turned on its own:
  `::pagebreak{layout=landscape}` starts a landscape sheet, and the next break
  restores the one above it, so a band's bottom and top margins can belong to
  two different page widths. The widest sheet is fitted to the editor pane by
  scaling width, margins and type together (`--page-scale`); the PDF is not
  scaled. Lists keep their indents inside the paper margins, including in RTL.
  A scale change requests a fresh CodeMirror measurement before pagination;
  forcing a DOM reflow alone leaves its line-height cache stale. Page-shape
  attributes belong to CodeMirror's facet, so updates cannot reset a mixed
  document's canvas to portrait. `live.ts::setPageLayouts` turns a selection of
  measured page numbers in one edit, preserving the unselected neighbours;
  `DocumentEditor` reuses `parsePageSelection` for the setup popover. A blank
  range means all pages, invalid ranges disable Apply, and orientation choices
  remain drafts until Apply. In Scroll the fixed right-hand orientation button
  toggles directly; colour/image tools stay in the left formatting group.
  A block decoration has to come from a state
  field, never a plugin. The mode is per document and visible in the bar; a
  narrow read surface (the dock, the phone) draws the same seam and stays one
  column. A picture
  a document names by id (`hook:picture/pic_…`) is not a rule: `pictures.ts` is
  its grammar and the one cache every surface draws from, and each product
  registers a loader at startup (`setPictureLoader`. `apps/{chat,workspace,mobile}
  /src/main.tsx`). `PictureImage` is the picture; a page that measures itself
  (a PDF export) calls `ensurePictures(pictureIdsIn(markdown))` first.
- `packages/chat/src/preview/` — `WorkspacePreview` and its five renderers,
  `reportableFrom` and `ReportContentDialog`. A roadmap draws its milestones on
  a vertical timeline in the panel. A brainstorm draws its central
  word with the ideas around it, and falls back to the stored-order list when
  the panel is narrow or the ring cannot hold every idea. A document is drawn
  as a page:
  `.hook-doc` (`packages/ui/src/tokens.css`) is the read view's typography, and
  its numbers are the formatted editor's, so the panel and the phone sheet match
  the Workspace window instead of approximating it. The direction is the
  document's own `::meta{direction=rtl}` line, so the page flips itself through
  `dir` and nothing travels beside the Markdown; keep new rules logical
  (`padding-inline-start`, `text-align: start`) or RTL silently breaks. The JSON
  is what `workspace_preview` returned; the components own no frame, so
  `PreviewPanel` (desktop, side panel) and
  `apps/mobile/src/components/PreviewSheet.tsx`
  (phone, bottom sheet) draw the same thing. A task's comments are other
  people's words: that is what `ReportContentDialog` is for, not the AI report.
- `packages/chat/src/images/` — the picture strip and its lightbox. A product
  supplies `load`, the only part that knows where the bytes are; `onOpen`,
  `onSave` and `onSaveAs` are optional, so a phone draws none of those buttons.
  The chat window reads from the chat's image folder, the phone from the same
  folder inside its own container. The lightbox is a portal on `document.body`
  on purpose: a `.msg` is `isolation: isolate`, so a fixed overlay opened
  *inside* a message lost its z-index to the composer and the plan board and drew
  under them.
- `apps/mobile/` — Hook on a phone. One shell (`AppHeader` + `ChatDrawer`),
  three views (a new chat, a thread, the Workspace task list) and the sheets
  (preview, settings) and anchored attachment/chat-action menus, with `mobile.css` as the phone's
  chrome. `useMobileAppearance` synchronizes the web palette metadata and the
  shared canvas RGB with `set_status_bar_style`: iOS window/controller traits,
  WebView/scroll-view backing colors and edge effects must follow the theme,
  including behind the keyboard. Sign-in is a light-status-icon override;
  unmounting it must not force a dark app back to light system traits.
  `mobileAppearance.ts` is the pure policy, covered by `pnpm test:mobile`.
  The stylesheet is the phone's
  re-skin of the shared surface the way `dock.css` is the 380px one. The home
  screen is a new conversation, like the desktop's; history is the drawer,
  opened by the header button or a right-swipe from the edge and closed by a
  left-swipe, the scrim or a chosen row; a row is a title and a stamp, and its
  actions are a long-press popover anchored to that row (VoiceOver reaches it
  through a clipped button). The composer opens into a writing surface on focus
  (`Composer`'s `onFocusChange`, a `min-height` in `mobile.css`) and the home's
  sync row hides while the keyboard is up; `fit()` measures with the
  `min-height` released, or it would record the lifted box as the text.
  Text and attachment/model/send controls occupy separate grid rows, even
  while blurred: scrolling a long draft must never put its last line under
  a button. The shared width observer measures the border box and schedules
  fitting on the next frame rather than writing inside an observer delivery.
  `WorkspaceTasks` reads the account's
  projects, boards and tasks through `ws_request` — the same command the
  Workspace window uses, so the server still owns permissions — and is
  read-only: there is no phone Workspace app and no invented task data.
  Three gestures are the phone's own: `Composer enterSends={false}` (Enter is a
  new line, only the send button sends, Ctrl/⌘+Enter sends for a keyboard); a
  scroll down while the field is focused blurs it, so the keyboard gives the
  screen back; and the preview sheet opens only on a tap (`handlePreview` never
  sets `previewOpen`), unlike the desktop panel, which opens itself once.
  `src/lib/back.ts` routes the Android back gesture
  to the top layer (dialog, sheet, drawer, screen) and closes a sheet or dialog
  before leaving a screen.
  `src-tauri` passes `Product::Mobile` + `Capabilities::mobile()`; it runs
  account-only code on itself with the same engine, and can drive agents on the
  account's computers (`remote_agents`), but has no local folder, shell or
  filesystem tool and no folder picker. It ships through the stores, and
  `scripts/release.sh` does not build it.
- `browser/` — Hook Browser's build environment, and the only part of the browser
  that is in this repository. `VERSION` is the one pinned Chromium tag,
  `args.gn` the dev GN args (`proprietary_codecs` and `ffmpeg_branding="Chrome"`
  are on: H.264 and AAC are what the web's MP4s are made of, and a shipped build
  does not carry them — it decodes through Windows' Media Foundation instead, the
  decision in `docs/browser-os-decoders.md`, which now works end to end:
  `0022`–`0025` in `patches/series` are that work, and a codec-off build decodes
  an MP4, an `.m4a`, and a fragmented MP4 through `MediaSource`. Read
  `docs/browser-os-decoders.md` "It decodes" before touching another codec flag:
  the failure mode of a half-un-gated one is "no frame, no error", not a crash),
  `overlay/src/hook/` the new paths that are
  junctioned into the checkout as `src/hook`, `patches/series` the small edits to
  upstream files that survive a rebase, and `tools/{sync,build,verify,patch,smoke}.mjs`
  the whole interface. The product name and icon are `0011-branding`, the largest
  patch in the stack (it renames 690 messages in `chromium_strings.grd` and
  `settings_chromium_strings.grdp`); `tools/brand-strings.py` regenerates that
  part after a sync, because a new release adds strings the patch does not cover.
  `patch.mjs add` passes `--binary`, so an icon replacement round-trips.
  `0012-no-google-ai` is the feature defaults (Glic, Compose, Lens, Skills, the
  Prompt API), `0013-no-google-services` the API-keys infobar and
  `0014-safe-browsing-off` the Safe Browsing pref default,
  `0015-no-google-at-startup` the four Google component extensions, the AIM
  eligibility check and the search prewarm — off because a build with
  no key cannot use it, and `safe_browsing_mode = 0` does not build (six targets
  depend on the component unconditionally), `0016-wordmark` the payment sheet's
  picture, and `0017-component-allowlist` the updater narrowed to the three
  components that decide whether a certificate is accepted, `0018-skip-first-run`
  Chromium's onboarding (and its startup sound), `0019-panel-button` the dock's
  toolbar button, and `0020-not-default-yet` the default-browser prompt — off until
  something registers this binary as a browser, because asking for something
  Windows cannot give is a promise the product does not keep. **Nothing there was
  removed for being Google's**: the rule is that a dependency has to earn its keep
  (used, cheap for people who don't use it, worth its maintenance), so Translate and
  the search engine stay on purpose — `docs/browser-branding.md`, "What this work is
  for", is the test to apply before removing the next thing. That doc also has the
  two `.rc`/`grit` traps, what still talks to Google, and what is still open. `browser/ui/` is the dock's own Vite project: it builds
  `packages/chat` into `overlay/src/hook/resources/panel.mjs` — generated, not
  committed (`browser/tools/build.mjs` runs Vite before ninja, because
  `build_webui` can only pack static files that exist in the source tree and GN
  cannot list `node_modules`), because Chromium's WebUI pipeline has no React
  (`.mjs`, its stylesheet inlined, and `preview.html` to iterate without a
  rebuild — `browser/README.md`, "The dock bundle"). The overlay is more than the seam now:
  `browser/navigation/` is the signed-out gate, `browser/account/` is the shared
  account read both the gate and the card use, `browser/ui/views/` is the dock as
  a side-panel entry (`chrome://hook-panel`; its toolbar action is pinned by
  default, `0019-panel-button`, and `--hook-side-panel` opens it at startup),
  `browser/ui/webui/hook_newtab_ui.*` is the New Tab page (a new tab is ours via
  `ChromeUINewTabURLAsGURL`, patch 0009; its greeting is the generated copy of
  `packages/chat/src/greeting.ts`), `browser/service/hook_service.cc` is the
  task poller (one per profile, started at browser startup by
  `browser/startup/hook_extra_parts.cc`, patch 0021 — not by a page, because a
  read has to work with the side panel closed), `browser/tabs/hook_page.cc` reads
  a tab's visible text in an isolated world, `browser/cdp/hook_cdp.cc` attaches a
  `DevToolsAgentHost` to a tab and answers exactly one protocol command (the
  browser process is the only place a page can be driven from; nothing listens on
  a port), and
  `browser/channel/` is the client for a *running* Hook host's loopback channel
  (`crates/hook-core/src/channel.rs`) — the browser process makes those calls
  because a `chrome://` renderer is killed for a cross-scheme request, and that is
  also why its token never reaches the page — and `browser/host/` starts that host
  when none answers: one launch per browser run, `hook-host`
  (`crates/hook-host`), a path fixed at build time (`hook_host_path` in the GN
  args, written by `build.mjs`; beside `chrome.exe` in a packaged build), a
  descriptor accepted only when its `pid` is the child's, and `--hook-no-host` to
  turn it off (`docs/browser-host.md`).
  `pnpm browser:check` (the smoke matrix) is the check:
  the tab list, the dock, the gate both ways (the card is on the page), the side
  panel, `--newtab`, `--codecs`, the component updater's allowlist
  (`--components`, which fails on a name that should not be there and on one that
  should), `--host` for the launch (the pid, the
  `browser` product, and the browser's own descriptor file), and `--channel`
  against a running app — or against `hook --headless`, the chat app with no
  window. It is one launch per configuration that a launch flag decides and one
  shared launch for the rest, so it costs about a minute and a half; a check that
  cannot run (no channel answering, or one answering while `--host` needs none)
  is listed with the reason instead of being dropped. Every
  flag passes `--hook-no-host` unless it is `--host`, so no check leaves a process behind. The
  ~100 GB checkout itself never
  enters the repo and `browser/README.md` carries the dev loop, the toolchain
  prerequisites, the traps, and "Testing it like a person" -- the pass the checks
  cannot do (real profile, real sites, media, downloads, a killed browser). `args.gn` pins `use_siso = false`: siso cannot read
  the overlay junction, so the tree builds with ninja. `out/Dev` keeps fatal
  DCHECKs on purpose (they catch our own bugs); `out/NoComp` — the build pages are
  judged on — sets `dcheck_always_on=false`, because a non-official Chromium
  build otherwise kills the renderer on valid pages (`bentimor.com` at
  `compositor_animations.cc:589`; "Aw, Snap! … STATUS_BREAKPOINT")
  (`browser/README.md`, "Assertions, and the two builds", "Traps"). Nothing in `scripts/products.mjs` or `pnpm release` knows about it: no
  Chromium build ever runs on a push.
- `apps/chat/src/WorkspaceView.tsx` — Hook Workspace in the chat window. It
  imports `Workspace` from `apps/workspace/src/App.tsx` (boards, documents,
  properties, templates, the editor and its store), passes the chat window's
  auth and `windowControls={!isMac}`, and hands it `onChat`. The chat app imports
  the Workspace stylesheet in `main.tsx`; the classes are namespaced except the
  shared `.shell`, which only repeats the same flex layout. The chat's product
  source hash includes `apps/workspace/src`, because that source is now part of
  the chat installer.
- `apps/chat/src/lib/bridge.ts` — typed `invoke` wrappers and app-wide events
  (`hook://chat`, `hook://agents`, `hook://preview`, `hook://auth`,
  `hook://sync`, `hook://import`, `hook://update`).
- `apps/chat/src-tauri/tauri.{windows,macos}.conf.json` — the platform overrides
  of `tauri.conf.json`. Windows keeps the frameless custom chrome and bundles
  MinGit; macOS sets `app`/`dmg` targets, keeps native traffic lights as an
  overlay title bar, and bundles only the engine (system git). `main.tsx` marks
  the page `data-platform="mac"` so the chat CSS hides the Windows buttons and
  leaves the top-left to the system; `lib.rs` handles Dock reopen and the
  menu-bar tray. Workspace and the phone do not have these files.
- `apps/chat/src/store/useChatStore.ts` — all chat state; coalesces stream deltas.
- `apps/workspace/src/App.tsx` — `Workspace` is exported and takes `onChat`
  (the Chat row at the top of the rail) and `windowControls` (false on macOS,
  where the system traffic lights are the window's own). The standalone app
  passes neither and is unchanged.
- `apps/workspace/src/components/WorkspaceHome.tsx` — invitations, projects and
  getting-started actions. `InvitationCard.tsx` shares response states with the
  Invites inbox; sender profiles are optional fields from `GET /api/ws/invites`.
- `apps/workspace/src/lib/documentImages.ts` — validates image sources and
  sizes images added by the toolbar, clipboard or file drop in the Markdown
  editor shared by documents and tasks.
- `apps/workspace/src/lib/pdf.ts` — "Export as PDF", in the window's half: draw
  the document once outside CodeMirror (which only holds the lines it is
  showing), wait for that copy to be laid out and its pictures decoded, lay it
  out again at the page's own width to learn how tall one page has to be, then
  let the window write the file. `crates/hook-core/src/pdf.rs` is the other
  half: WebView2's `PrintToPdf` at that height, the white page, and the
  suggested file name; the print stylesheet in
  `apps/workspace/src/styles/index.css` decides what is on the sheet.
- `packages/ui/src/tokens.css` — the design foundation (tokens, base elements,
  window chrome, prose, buttons/inputs). Both products import it first.
- `packages/ui/src/SettingsLayout.tsx` - the two-pane Settings shell every
  product shares: grouped categories on the left, one page on the right, and the
  chosen page remembered in `localStorage`. A host supplies the pages and a
  `storageKey`; account, sync and model behaviour stay in the product. Hook's
  pages are General, Account & Credits, Models, Memory, Data & Sync, Devices &
  Projects and About; Workspace has the subset it owns, and the phone presents
  the same page names as an index.
- `waitlist/LandingPage.tsx` — the one-screen landing hero, with a public
  Download link to Microsoft Store (the listing id comes from
  `release.config.json`). `waitlist/Waitlist.tsx` puts Google sign-in/sign-up
  in the header beside Info, separate from downloading.
  The Workspace link opens `/workspace` (`waitlist/WorkspacePage.tsx`), its
  one-screen product page with screenshots from `msix/workspace/store/screenshots/`
  and a Microsoft Store link built from the Workspace product id.
  `waitlist/SyncScene.tsx` draws the desktop-and-phone scene: a monitor and a
  phone standing square to the reader, both showing a real screenshot of the
  app (`waitlist/scene/*.jpg`, cut from `docs/assets/`). A message leaves the
  desktop's chat, shrinks on the way over and becomes the message the phone
  already shows; the answer flies back the other way. Both legs run on the Web
  Animations API and land on fixed devices. The screens face the reader
  directly to keep the screenshots sharp. The monitor's stand
  is drawn, not a photograph (`PcStand`): a slim neck in the frame's dark
  metal on a flat plate, hanging below the chin so nothing of it is ever on
  top of the screen.

  `waitlist/ModelRail.tsx` runs a continuous marquee of
  open-weight models.
  `waitlist/publicContent.ts` holds the public product facts, setup steps and
  FAQ. `waitlist/prerender.tsx` uses those facts to render the site, JSON-LD,
  sitemap and llms.txt at build time. `public/robots.txt` carries crawler policy.
  `waitlist/content.json` holds the shared onboarding copy and interest definitions.
- `server/cors.mjs` — cross-origin access for the web product, which is the only
  client that lives in a browser: `WAITLIST_ORIGIN`, `https://chat.<site>` (where
  the tab is served, so a deployment need not repeat its own domain), 
  `HOOK_WEB_ORIGINS` (comma list) and the tab's dev server when the site is local.
  In production the tab is same-origin anyway: `infra/chat.caddy` proxies `/api/*`
  to the container, and `apps/web`'s service root is the page it is on. No `*`, because
  the flow it enables is the device flow and any page on the web could then start
  one; no `Access-Control-Allow-Credentials`, because the token is a bearer header
  the page keeps itself, which is what keeps the service unreachable by ambient
  authority. An origin that is not named gets no headers — the request still runs
  (a native client looks the same), and the browser refuses the answer.
- `server/platform.mjs` — mounts signup (the `waitlist_signups` row and its
  `/api/waitlist` routes keep that name; signing up creates an approved `free`
  account, and a first native Google sign-in does too, so there is no waitlist
  and `revoked` is the only status that keeps someone out), device login, the
  release index, sync,
  git, events, devices, the preview ticket route and the model proxy under
  `/api`. It mounts no download route: Windows builds come from the Store. `/git`
  is mounted but answers `git_sync_disabled` until `HOOK_GIT_SYNC=1`
  (`server/git.mjs::gitSyncEnabled`).
- `server/devices.mjs` — the account's machine registry (`GET/PATCH/DELETE
  /api/devices`) and the in-memory presence map.
- `server/relay.mjs` — the WebSocket hub at `/api/relay`: host/controller
  connections, presence, RPC routing, per-chat fan-out, preview frames.
- `server/preview-tunnel.mjs` — `*.preview.hookcode.io`: mints a ticket and
  tunnels each HTTP request over the machine's outbound socket.
- `server/workspace.mjs` — Workspace projects/boards/tasks/documents/members.
  Sidebar siblings of all types share `position`; new items take the first
  position in their destination. `PATCH /projects/:id/tree` moves/reorders a
  row atomically, checks write access and folder ancestry, and returns feed
  rows without document bodies. Documents gain a backwards-compatible
  `position` column; edits never reorder the tree. `workspaceTree.ts` builds
  the same mixed order in the desktop rail, including for older metadata.
  The document feed includes `createdAt`; for older servers the client resolves
  missing creation times from one listing per project before applying a feed
  page, so opening a document never introduces its sort key for the first time.
  The rail supports before/after/inside drops, auto-opening hovered folders,
  Move up/down menu actions and Alt+ArrowUp/Down. The order belongs to the
  project, while expansion remains a local preference.
- `server/pictures.mjs` — the pictures a document shows: a `ws_pictures` row per
  project a picture belongs to (the id is the digest, so one file, one id) and
  the bytes under `WORKSPACE_PICTURES_ROOT` (default
  `waitlist-data/workspace/pictures`). Reading needs the id alone: the row says
  which project it is in, and `workspace.mjs` checks the caller's role there.
- `infra/` — reference server config, uploaded by `scripts/deploy-waitlist.sh`.
  `preview.caddy` is the per-preview site block; `hook-preview-cert.cron` renews
  its wildcard certificate. `chat.caddy` and `workspace.caddy` are the two web
  products: static trees filled from `apps/web/dist` and
  `apps/workspace-web/dist`, with `/api/*` proxied to the container so each page
  is same-origin, and **no CSP header** (each page carries its own policy in a
  meta tag, and a header is intersected with it). The Cloudflare API token lives
  only on the VPS.
- `release.config.json` — per-product minimum versions and the Store channel:
  the listing id (`store.productId`), the certified Store version and its floor.
- `msix/<product>/` — Partner Center identity, the manifest template and the
  Store listing per product: `store/short-description.txt`, `full-description.txt`,
  `feature-bullets.txt`, `release-notes.txt`, `store-logo-300.png` and
  `store/screenshots/` (1920×1080 PNGs plus `captions.txt`), and Workspace's
  `store/capability-justification.md` (Partner Center asks why `runFullTrust` is
  needed; the answer cites the project folders, the loopback preview, the save
  dialogs and the shared account folder). It also carries the support and website
  URLs, which Partner Center wants as listing fields of its own. No product asks
  for `unvirtualizedResources` any more — see **The shared folder is outside
  AppData** above, and `scripts/msix.test.mjs` keeps it that way. The display
  name and the package filename come from `storeName` in `scripts/products.mjs`,
  not from the manifest, so a rename is one line there plus its templates.
- `play/mobile/` — the Google Play release of the phone product: the signed
  AAB procedure, the upload key (kept outside the repo), listing copy, Data
  safety and content-rating answers, reviewer notes, and the 512 icon, 1024×500
  feature graphic and phone screenshots. `README.md` there is the whole story;
  `scripts/release.sh` does not build the phone product.
- `scripts/products.mjs` — what a product is and what its source hash covers.
- `scripts/build-msix.mjs`, `scripts/make-portable.mjs` — take `--product <id>`.
- `scripts/fetch-git.mjs` — takes an app dir.
- `scripts/app-source-hash.mjs` — a product's installer inputs (shared packages
  included, so a change in `packages/*` invalidates every product). Tests are
  excluded: they run in CI but never enter an executable.
- `scripts/site-source-hash.mjs` — what the server container runs, so a deploy
  that only changes the site skips the Docker rebuild.
- `scripts/release.sh` — `pnpm release`: refuses a dirty or unpushed tree, runs
  the checks, builds each changed product, publishes the installer and the index.
- `scripts/release-gate.mjs` — decides whether a product's source is already
  published (and refuses a missing version bump).
- `scripts/merge-release-index.mjs` — folds a build into `releases.json`.

## Touch every layer

- **Workspace account settings:** the rail ends with Settings; sign-out and
  the prepaid balance live in `WorkspaceSettings.tsx` under Account & Credits.
  The product's bridge calls the shared `credits_balance` IPC command used by
  Hook Chat, with a browser-preview balance. Sign-out is passed back to
  `Workspace` so standalone and embedded products update their auth state.

- **Project overview:** `apps/workspace/src/components/ProjectHome.tsx` is the
  complete searchable library for all five item types. `lib/projectOverview.ts`
  follows the sidebar tree order and builds folder paths; `lib/projectShortcuts.ts`
  keeps personal favorites/recent history on this device, including legacy
  board/document shortcuts. Favorite order is personal; folder moves use the
  shared `moveTreeItem` operation. See `docs/workspace.md` for the flow.

Changing one side of a boundary is the most common way to break this repo.

- **New IPC command:** `crates/hook-core/src/commands.rs` → `generate_handler!` in
  `crates/hook-core/src/lib.rs` → the product's `bridge.ts` wrapper → `types.ts`
  → the `mock.ts` fallback → store/component. Both `isTauri()` branches must work.
  A command that only the phone has still goes in `hook-core` (it is the same
  account code) and its `Capabilities` decide whether the prompt mentions it.
- **Saving a page as a PDF (or printing one):** `crates/hook-core/src/pdf.rs`
  (the file name, the white page, the page's width and its one-page height, and
  WebView2's `PrintToPdf` on Windows; elsewhere `DIRECT` is false and the window
  falls back to the system print dialog, which is where "Save as PDF" lives) →
  `commands::export_pdf` in the handler → `bridge.ts` (`exportPdf`) →
  `apps/workspace/src/lib/pdf.ts` (the print copy, the frame and picture waits,
  and the sheet's measured height or its paper) → the product's print stylesheet
  (`apps/workspace/src/styles/index.css`, `@media print`) → the menu item.
  **PDF export is one page field everywhere:** the Workspace document menu puts
  it beside **Export PDF**; the preview header opens it in
  `DocumentExportDialog` (`packages/chat/src/preview`), where an empty field
  makes the primary button read **Quick Export**. `packages/markdown/src/export.ts`
  owns the parser, the file name and the split into `.ws-print-page` sections,
  so Workspace, the chat panel and the phone cannot disagree. An empty field
  exports every page; a range selects a subset, and no sheet carries a page
  number of its own. A range is refused with the real page count and never
  silently clamped. A PDF is always paginated: the document's own paper, or A4
  for a continuous document, without changing the document itself.
  What prints is never the editor: CodeMirror only holds the lines it is
  showing, so a document is drawn once by `DocumentMarkdown` into `.ws-print`
  and mounted only for the length of the export. The element is a portal child
  of `body`, because `@media print` hides everything else by that rule; keep
  that shape, and keep `html`/`body`'s `height: 100%; overflow: hidden` released
  in print, or the sheet ends at the fold.
  A PDF is **always paginated**: the document's own paper, or A4 for a document
  still written as one continuous column. `pdf.ts::paperSheet` names the paper,
  `withPaper` puts the matching `@page` rule in for the dialog, and each selected
  page is a `.ws-print-page` at least as tall as the sheet (`min-height`, never
  `overflow: hidden`: an export a few pixels out must show the extra line, not
  lose it). The page itself is never changed, and no sheet carries a page
  number. A page the editor laid out prints with the editor's own line rhythm:
  `DocumentMarkdown pageGaps` marks the source's blank lines (`remark.ts`) and
  the print stylesheet spaces blocks by them, with no margin the editor never
  measured, so a sheet holds exactly the lines the editor's cuts counted.
  `flow-root` belongs on the `.hook-doc`, not on the named `.ws-print-page`: a
  block with a named page and its own formatting context gets a break in front
  of it, which prints an empty sheet before every document. The chat panel and
  the phone paginate an estimate and keep the compact rhythm it was tuned for.
  The height crosses that boundary in **inches** — the
  unit the print settings speak, because the measurement is the only part that
  knows about pixels — and the writer refuses anything outside 1–200 inches.
  That floor is not decoration: a page a fraction of an inch tall used to be
  what a unit mistake looked like, and Chromium answers a sheet cut into
  thousands of slices by killing its renderer (`STATUS_BREAKPOINT`, "This page
  is having a problem"). A wrong height must leave as ordinary pages instead.
  The sheet's own rules sit outside the print media on
  purpose — the measurement has to be the layout that prints. `SHEET` in
  `pdf.ts`, `@page`'s margins in `index.css` and the page width in `pdf.rs` are
  one page's geometry in three files: change them together, because a page one
  rounding error too short becomes a second sheet holding nothing.
  The page is white: a window paints its background *onto the paper* through
  WebView2 (the `@page` margins came out in Hook's warm canvas), so `pdf.rs`
  paints the window's default background white for the print and puts the
  original back in the completion handler — including on the path where the
  print never starts.
- **Native sign-in:** `plugins/google-signin` (Kotlin Credential Manager +
  `register_android_plugin` in its `lib.rs`) → `apps/mobile/src/lib/api.ts` →
  `POST /api/auth/config` and `POST /api/auth/google` in `server/auth.mjs` → the
  same `api_tokens` row the device flow writes. A verified Google subject with no
  `waitlist_signups` row gets an approved free one there; a revoked row stays
  refused. The Android OAuth client
  (package `app.hook.mobile` + the SHA-1 of the signing key) must exist in the
  same GCP project as the web client, or Google refuses to show the sheet; the
  server hands the client id to the app so nothing is baked into a build.
- **New document directive, or any new Markdown the documents draw:** the
  dialect is **one registry, two renderers**, and "Markdown renders in a
  document" means all of these, in this order. Walk the list; a construct that
  skips one shows up somewhere as raw text.
  1. `packages/markdown/src/rules.ts` — one entry: `names`, `scope`, `element`,
     `className`, `family`, and `dir` for a block that only sets a direction.
  2. `packages/markdown/src/remark.ts` — how the read view draws it: the element,
     the class, extra attributes, or consuming the node (a metadata line is never
     text). A construct the page draws as DOM that Markdown cannot express needs
     a **rehype** stage instead, and that stage is listed once, in
     `packages/markdown/src/math.ts` (`MATH_REHYPE`), because both renderers read
     it.
  3. `packages/markdown/src/parse.ts` — what the formatted editor sees. An inline
     text run just needs the registry; a **replaced unit** (an image, a formula)
     needs a `Construct` of `kind: "replace"` with its payload, and the payload
     type in `live.ts`'s `LiveOptions` (`image`, `math`, …).
  4. `packages/markdown/src/live.ts` — decorations (which markers are hidden,
     which runs are styled), the widget hook for a replaced unit, the
     **viewport/selection rule** (a formula shows its TeX while the caret is in
     the run or at either end of it — a click opens it, because the click lands
     at an edge — and never while the caret is on the line beside it, or
     walking past a block would flash TeX that is not being edited; its widget
     is not in `hidden`, because hidden ranges are atomic and an atomic formula
     is one the caret can only jump over; and the widget's CSS says
     `pointer-events: none`, or the click selects the widget's own DOM and never
     reaches the editor), the run's own direction (the TeX is
     `direction: ltr; unicode-bidi: isolate`, a display block's lines are laid
     out left to right, and the same ranges are published to
     `EditorView.bidiIsolatedRanges` with `perLineTextDirection` on, so the
     caret's idea of the line's order is the one on screen in an RTL document),
     and the deletion repair's unit list in
     `repairTransaction` (`kind === "replace"` — a new replaced unit must join
     it or Backspace will chew into it). A unit that can be opened for editing
     (a formula) must then be *excluded* from that list while the caret touches
     it: `touchesRange` is the one answer both the drawing and the repair read,
     or Backspace deletes the whole formula you are typing into.
  5. Any shared helper that both halves call, so they cannot disagree: `math.ts`
     exports `proseMath`, and the page and the editor both use it to keep
     "it costs $5 and $10" out of a formula. `normalizeDisplayMath` is the
     other: both read surfaces run it before parsing, so `$$...$$` with the
     formula on the same line as its fences is still a display block instead of
     being swallowed by `remark-math`'s fenced-block rule.
  6. `apps/workspace/src/components/DocumentEditor.tsx` — supply the widget
     (`imageWidget`, `MathWidget`, `TableWidget`) and, only if a person needs to
     reach the construct, a toolbar button. Its page-side class goes in
     `packages/ui/src/tokens.css`; its editor-side class (`.cm-*`) in
     `apps/workspace/src/styles/index.css`.
  7. `docs/document-markdown.md` — the reference `document_markdown` hands the
     model, enforced by `reference.test.ts`. An undocumented rule is one no agent
     will ever use.
  8. Tests: `parse.test.ts` (the editor's spans), `remark.test.ts` (the page's
     HTML), `live.test.ts` (decorations, the widget, the caret).
  9. The chat needs nothing: `packages/chat/src/Markdown.tsx` runs the same
     plugins and `rehypePlugins`, so a reply draws what a page draws — but a
     class that only looks right in a document needs its `.md` numbers in
     `tokens.css`, and a 380px check in `dock.css` plus `mobile.css`.

  A rule must never map to `style`, to a handler or to raw HTML: raw HTML is not
  parsed at all, which is what lets documents be shared without a sanitizer.
  Never let the editor and the preview parse separately — both go through
  `micromark`'s grammar, and a hand-rolled matcher for one side is how a
  formatted run ends up looking different from the page.

  **A rule whose body is data** (`:::chart`, `:::sketch`, `:::diagram`) is the
  one deliberate exception to "a body is Markdown", and it is a narrow one: the
  body crosses as a string (`blocks.ts::blockBody`), the renderer is chosen by
  the block's *name* from a fixed catalogue, the settings it accepts are the
  ones the rule declares (`carries`), and nothing is ever executed, fetched or
  written back into the document. In the editor such a block is never decorated
  line by line — `live.ts` marks its lines and moves on — and a keystroke on
  either fence takes the whole block, because there is no unwrapped form of a
  chart. The drawing itself is `live.ts::blockDecorations`, a **state field**:
  CodeMirror throws "Block decorations may not be specified via plugins", and
  the block is the source again while the caret is inside it. Drawings are
  sized in pixels, never percentages — a percentage-sized SVG in a clipping box
  is what printed as nothing at all in an exported PDF. A new one is a rule, a
  reader, a component in `BlockElement.tsx`, a
  reference section and tests; it is never a way to put HTML in a document.
- **Formatted-editor editing rule (deletion, the caret):** inline markup is
  invisible, so an edit must never change it — `repairTransaction` in
  `packages/markdown/src/live.ts` puts the markers back around whatever survived
  and removes a construct only when its content is gone. A Backspace that lands
  on an invisible marker therefore deletes the neighbouring *character*. A marker
  also draws at the same place as the content edge beside it, so the caret stops
  only on the content edge (`settle` / `settleSelection`): one arrow press always
  crosses a visible character, typing at the end of a run stays in the run, and
  the ghost position beside the marker is never a stop. Blocks and pictures are
  units: a delete at their edge removes them. Do not "fix" this by revealing
  markers when the caret arrives — the point is that a reader never sees them.
- **A file or folder attached to a message:** the path belongs to the *message*,
  the way a picture does, and never to the conversation.
  `store::MessagePath`/`PathKind` (`crates/hook-core/src/store.rs`) →
  `commands::pick_paths` (the native dialog, `file` or `folder`, multi-select;
  only paths come back) and `send_message`'s `paths` → `generate_handler!` →
  `engine_turn::user_message`, which appends a `[Pointed at]` block to the text
  the model reads for that one message (the stored content stays what the person
  typed, so Edit and Copy are unaffected) → `apps/chat/src/lib/{types,bridge,mock}.ts`
  → `useChatStore.draftPaths` → `packages/chat/src/Composer.tsx` (chips above the
  input, and a path alone is enough to send) and `Paths.tsx` (the chips a sent
  message draws above its text). The attach button's menu is the host's: the
  window supplies `apps/chat/src/components/AttachmentMenu.tsx` (Picture, File,
  Folder), which is why the shared composer grows the button for `onAttach` alone.
  A dock with no picker simply never passes paths, and the phone has no
  filesystem to point at. Nothing on disk is copied or uploaded: a path is a
  string in the chat document, so it syncs and reads back like the text does.
- **Chat surface change:** `packages/chat/src` (component + `chat.css`) → check
  it at both sizes (the chat window and the 380px dock) → the adapters in
  `apps/chat/src/components` if the store gains a prop. Never fork a component
  into one app: the dock and the window are meant to be the same thing. The work
  fold (`WorkSteps.tsx`) is the only thing that collapses: reasoning inside it is
  drawn at its full length with no `max-height` and no scrollbar of its own, so
  the conversation is the one scroller — a box inside a message re-pins itself to
  the bottom while it streams and takes the line being read with it. A fold the
  reader opened or closed by hand is never moved by the turn afterwards, and
  `Copy` takes the answer, not the reasoning. The `execute_code` card is **inside**
  that one fold: the head says "N code runs" so the code is discoverable, and
  the card is its own fold named by the model's required `title` — closed until
  the reader opens it, with the machine and, closed and finished, one line of
  the output as its detail. Nothing keeps the outer fold open once the turn
  ends: a turn that ran code folds away exactly like one that only thought, and
  a fold the reader opened by hand stays open. The
  live event freezes the current thought into a step when a script starts, so the
  next round's thinking lands after that code card; the same card fills its output
  when the script ends. The live steps belong to the running turn only —
  `turns.ts` attaches them to the live block, never to the history above it. The
  activity line (`TurnActivity.tsx`, drawn by `Thread.tsx`) is the *empty*
  reply's place: a message that is merely streaming must not hide it, or a
  thinking model leaves a blank window for half a minute. Only text that is on
  screen counts as "arriving". The line lives as long as the turn: a finished
  tool clears its labels but not the turn, and `StreamEvent::Note { None }` from
  `finish` is what ends it with the note. With Advanced off the thread draws only the
  turn's last message (`turns.ts`). The prompt's **Style** section always says the final message is
  the complete answer, independent of the mode, so the same reply works in both
  views. `Markdown.tsx` is the document dialect applied to an answer — the same
  three remark plugins (`remarkDirective`, `documentDirectives`,
  `documentBreaks`), so a callout or a colour in a reply draws as it does on a
  page, and a single newline is a line break. Only a reply goes through it: a
  user's message is drawn as the text it is. A reply's direction is its own too:
  `dir="auto"` lays it out from its first strong character, exactly as a user's
  message does, and `:::rtl`/`:::ltr` or a top `::meta{direction=…}` line still
  overrides that (`declaredDirection`, `meta.ts`). Copy runs the reply through
  `copyableMarkdown` (`packages/markdown/src/copy.ts`), which drops both kinds of
  direction marker: they are structure, never text, and a reader pasting a
  message should not get `:::rtl` fences.
- **Advanced-mode change (thinking, tool calls, sub-agent inspector):**
  `server/auth.mjs` (`advanced_mode` column, `advancedMode` on `publicUser` and
  `/api/auth/preferences`) → `auth.rs` (`advanced_mode` on the session,
  `set_advanced_mode`; `sync.rs::refresh_account` seeds a window that already had
  it on) → `settings.rs` (`advanced_mode`, the signed-out fallback) →
  `commands.rs` (`set_advanced_mode`, `settings_view`) →
  `bridge.ts` / `types.ts` / `mock.ts` → the settings in the store →
  `Thread showDetails` → `packages/chat/src/turns.ts` and `WorkSteps.tsx`.
  It is account state, not product state: the phone follows the computer, a free
  account may set it (it is a boolean, not content), and `settings.json` only
  answers when the account has no value. `AppState::advanced_mode()` is that one
  answer; it is what `settings_view` and the channel's `GET /settings` report.
  **Every product that draws a conversation follows it, not just the desktop
  window:** the shared `ChatDock` asks its transport (`ChatTransport.advancedMode`)
  when it opens and hands `Thread` the `showDetails` it gets back, so the dock
  draws the same folds. A product implements it once — the Workspace adapter asks
  `get_settings`, the browser's asks the channel (`/settings` → mojom
  `GetSettings`) — and the dock itself never guesses. A dock that keeps its own
  filtered copy of the messages silently loses the thinking and the tool results
  the advanced view is made of: hand `Thread` the whole list and let `turns.ts`
  decide which view draws what.
  The agent half is `subagents::transcript` + `commands::agent_transcript` →
  `AgentInspector.tsx`; it reads the child conversation's own messages, so there
  is no second transcript store. Hidden messages and tool results must stay in
  history and be filtered only at render time — `visible()` in the store keeps
  them for exactly this reason.
- **Sub-agents (the replacement for the direct coding-agent chat):**
  `subagents.rs` (`SubAgentManager`, `spawn/send/wait/stop`, `turn_finished`,
  `parent_turn_finished`, `overview`/`transcript`) → `engine_turn::run` (the same
  turn a chat uses; a child that finishes calls `subagents::turn_finished`) →
  `ChatMeta.agent` (parent, task, title, machine, state, summary, depth,
  `parent_owned`) → `commands.rs` (`agents_overview`, `agent_transcript`,
  `stop_chat_agents`) → `bridge.ts` / `types.ts` / `mock.ts` →
  `useChatStore` (`agents`, `inspectAgent`) → `AgentTree`, `AgentBoard`,
  `AgentInspector`. `agents.spawn` runs where the script runs; a spawn inside a
  `code.run` on another machine creates the child there with
  `parent_owned = false`, so that host never wakes the parent's copy. `wait`
  blocks the sandbox thread, not the runtime. A child is an ordinary chat: it
  syncs, it can be read on the phone, and deleting its parent deletes it.
  The old `ChatMeta.kind`/`remote` fields are migration input only; do not add a
  writer.
- **Entitlement change:** there is one entitlement and it is **credits**
  (`server/credits.mjs`), not a plan. `server/plans.mjs` is only the
  account-wide sync switch now; the old free-plan gates (sync, remote control,
  the relay, coding agents, the 24-hour message window, the daily picture
  window) are gone, and `plan` is a label recorded on `usage_events` and
  `client_events` that nothing branches on. Do not reintroduce a gate on it: if
  something must be paid for, it goes through `creditRefusal`, and if it must be
  counted, it is a ledger row. The one exception is `PICTURES_PLANS` in
  `server/images.mjs` — a pictures rollout switch on the free tier, to be deleted
  when pictures launch for everyone. It is not a tier and must not be joined by
  a second one.
  The pieces a change here touches: `server/plans.mjs` (`syncRefusal`,
  `remoteRefusal`) → `server/{sync,provider,git,devices,relay,preview-tunnel}.mjs`
  (the callers) → `auth.rs` (`plan`, `cloud_sync`) → `sync.rs` (`policy_for`,
  the minute `/me` poll, `SyncView.available`/`reason`) → `provider.rs`
  (`ProviderTarget`) → `settings.rs` (the personal provider) → `commands.rs` +
  `generate_handler!` → `bridge.ts` / `types.ts` / `mock.ts` → `SettingsSheet`
  (all three products) and `ChatRow`'s cloud mark. The server enforces; the
  window only explains, and a local check must never be looser than the
  server's. `syncRefusal()` and `policy_for()` are the two halves of one rule
  and must be changed together.
- **Charging for a model (credits):** `server/providers/*.json` (the price, and
  when it is peak) → `server/modalities.mjs` (the one reader of what a `/models`
  card says a model takes: `modalities.input`, `input_modalities`,
  `architecture.*`, the boolean flags — and `image/png` counts, not only the
  bare word) → `server/providers.mjs::liveCapabilities` (one request per keyed
  provider, cached, warmed at boot, never fatal; an endpoint's answer overrules
  the file's declared `vision`, and a provider that says nothing keeps it) →
  `server/providers.mjs` (`priceFor`, `costMicros`,
  `minimumMicros`) → `server/credits.mjs` (the ledger, `creditRefusal`,
  `charge`, `GET /api/credits`) → `server/deepseek.mjs`: resolve the request's
  `model`, refuse before the fetch with `creditRefusal`, charge in the `finally`
  that already records usage → `scripts/waitlist-admin.sh --credits` /
  `--credits-add` → `docs/plans.md`. A balance is a sum of integer micro-USD
  rows, never a column; a model with no published price is refused, never billed
  at a guess; and the prompt plus the model's **whole output ceiling** is the
  minimum a request may start with. Enforcement is off until `HOOK_CREDITS=enforce`
  (`HOOK_CREDITS=enforce ./scripts/deploy-waitlist.sh`, which recreates the
  container because the proxy reads it at boot), so deploying the code never stops
  a deployment that has not handed out credits. Pictures are not metered because
  they are not sold: `PICTURES_PLANS` in `server/images.mjs` is a rollout switch
  that answers the free tier with "coming soon" and serves everyone above it,
  and it is the one place a plan is still read.
  **A deployment can sell several providers, one credential each.** Every
  `server/providers/*.json` names its vendor's key (`DEEPSEEK_API_KEY`,
  `OPENCODE_GO_API_KEY`, `OPENCODE_API_KEY`), and `providers.mjs::keyed` is what
  decides whether the picker and `/v1/models` offer it at all: a provider with no
  key is not a choice, because every ref it sells answers `upstream_unavailable`.
  `deepseek.mjs::ownGatewayIsDeepseek` is the other half of the rule:
  `DEEPSEEK_BASE_URL` is the chat upstream and redirects the `deepseek/…` rows
  **only** when the deployment's own model belongs to that provider. A deployment
  whose own model is OpenCode Go sends `deepseek/…` to `api.deepseek.com` with
  DeepSeek's key; getting that backwards sent `deepseek-flash` to a gateway that
  had never heard of it, and the chat showed the gateway's 400.
  **The deployment's own model has to be priced.** `DEEPSEEK_MODEL` names the id
  the gateway speaks (`deepseek-v4.1-flash` on OpenCode Go, `deepseek-flash` on
  DeepSeek's API), and `deepseek.mjs::ownModel` resolves it through
  `providers.mjs::refForId` to the one catalogue row that sells it. Miss that row
  and turning `HOOK_CREDITS=enforce` on refuses the default model — what every
  request gets when it names no model — as `model_not_priced` for *every*
  account, credits or not: an outage that looks like enforcement. A new gateway
  is a new file in `server/providers/` before it is a new `DEEPSEEK_BASE_URL`.
  The proxy does all of it now: `resolveRoute(body.model)` picks the upstream from
  the ref (`DEEPSEEK_BASE_URL`, when set, still overrides the `deepseek` provider's
  URL so mock and self-hosted builds keep working), `creditRefusal` runs before
  the fetch and `charge` in the `finally` that records `usage_events`, at the rate
  in force when the request started. The old free-plan gates in the proxy only
  apply while credits are off.
- **A model in the picker, or a chat remembering its model:** the catalogue
  (`server/providers/*.json` → `providers.mjs::catalogueForClient`, which drops
  every model without a price and every provider left with none) →
  `GET /api/providers` (`server/catalogue.mjs`) → `commands::model_catalogue`
  (which returns an empty list without an account, because Hook serves no model
  without one) → the store's `loadModels` → `packages/chat/src/ModelPicker.tsx`
  (`modelGroupsFrom` + `modelPrice`: the user's own endpoints first, Hook's
  second) → the composer's `modelControl` slot → `commands::set_chat_model`
  (`ChatMeta.model`) and `Settings::model`, which `AppState::model_for` reads and
  `ProviderTarget::resolve_for` resolves. A ref is `provider/model`; a personal
  one goes straight to that endpoint with that key, Hook's goes to the proxy. A
  model with no price must never appear in the list — an option that cannot be
  paid for is a trap, not a choice. Where the picker sits is the host's call:
  the chat window and Workspace's dock use `Composer layout="stacked"`: the
  full-width draft sits above attachments, model and Send inside one frame.
  Its grid keeps Stop beside Send while a turn is running. The phone
  uses the same arrangement with its own touch sizing. `modelPlacement` still
  supports `inline` (inside the frame) and `under` (a legacy block hung off the
  input's bottom-left corner). `under` measures the
  room against the input box, not the block, so the list clears the input when
  it opens upwards. A caller using `under` must leave room for the block's
  overhang below the composer.

  **Whether a model can be handed a picture is that model's own answer, and it
  comes from its card.** `provider::VisionBook` is `host|model` → vision, read
  from `/models` at startup and whenever an endpoint or model changes
  (`refresh_capabilities`: Hook's whole catalogue in one request, each personal
  endpoint in one more). Hook's service sells a catalogue, so it is asked for
  the card of one model (`/models?model=<ref>`) — matching the build's own model
  name against the list never found a card, so no picture reached any catalogue
  model; and one flag for the process meant a personal endpoint that saw images
  silenced them for Hook's models and the reverse. A card that promises vision
  while the endpoint refuses image parts is remembered per model
  (`VisionBook::refuse`) and retried without them. `engine_turn::engine_history`
  turns each attachment into an `image_url` part for the models that say yes,
  and a note (`[older image omitted]`) for one that says no — so a picture is
  never silently dropped. The picker draws `model.vision` beside the price,
  because "why can't it see my screenshot" is a question the list can answer
  before the reply has to.

  **Three answers, and silence is not a no.** A card that lists its modalities
  (`["text"]`) is obeyed; a card that lists none is recorded as *nothing*
  (`provider::stated_vision` → `None`), and `VisionBook::sees` answers **yes**
  for a model nobody described. That is one rule in `hook-core`, not a phone
  rule: the chat window, Workspace's dock, Hook Browser's dock and the phone all
  send through `turn.rs` and read the same book, and a sub-agent is told the
  same answer through `models.json` / `HOOK_VISION`. A frontend only draws
  `model.vision`; it never decides. Most endpoints that publish no modalities —
  OpenAI's, Anthropic's, Gemini's and Together's `/models` are all id lists —
  still serve models that read pictures, so withholding there meant a vision
  model never received one. The cost is paid only when an endpoint hard-rejects
  image parts: the same turn is retried without them and that model is refused
  from then on. A server-side rule mirrors it for Hook's own catalogue:
  `server/modalities.mjs` answers `null` for silence and
  `providers.mjs::liveCapabilities` records only what an endpoint stated, so a
  provider file's `vision` is the declared fallback and never a guess.
- **A second (or twentieth) model provider:** `settings.rs` (`providers:
  Vec<CustomProvider>`, `MAX_PROVIDERS`, unique ids, `mirror_primary`) →
  `commands::{save_provider, delete_provider, provider_models}`
  + `generate_handler!` → each product's bridge → `SettingsSheet`'s list and form
  → `sync.rs` pushes each endpoint on its own stamp, so the phone gets all of
  them. `custom_provider` is a mirror of `providers[0]` for the readers that
  predate the list; do not write it directly — `mirror_primary` keeps the two in
  step. `packages/chat/src/ModelProviders.tsx` is the prop-driven provider form
  shared by desktop and phone; each product supplies its store and bridge.
  Both discover models when Add provider is submitted and
  save the returned list for the chat picker; only failed/empty discovery asks
  for comma-separated model names (trimmed and deduplicated, first is the
  default, all appear in the picker). Each row has an explicit Edit action. Connection edits query
  `custom_models` with the draft endpoint/key and optional `provider_id` (a blank
  key reuses only that provider's saved key); the lookup never persists a draft.
  Mobile uses `save_provider` / `delete_provider` too, not the legacy
  single-provider commands. Its fallback dialog claims the Android dialog Back
  layer, and touch-sized fields/actions use `providers.css`'s phone layout.
  OpenCode endpoints are recognized by their parsed `opencode.ai` host (including
  subdomains), independently of the provider's display name. `provider.rs` adds
  `x-opencode-session` with an opaque hash stable per chat and a Hook User-Agent;
  compaction uses that same chat id. Agents use the same hash through
  `$HOOK_OPENCODE_SESSION` in `models.json`, set per process rather than written
  into the shared file. Other providers receive neither OpenCode header.
- **Using Hook without an account:** `settings.rs` (`local_only`) → `auth.rs`
  (`local`, `AuthView.local`, `account_available`) → `boot.rs` seeds it →
  `commands::auth_use_locally` (and `leave_local_only` on sign-in/out) +
  `generate_handler!` → each product's `bridge.ts`/`api.ts` → `types.ts` →
  `mock.ts`/`demo.ts` → the login screen's second button and the Settings
  account row → the store's `useLocally` and its `signedIn || local` guards
  (`inApp`). The backend already behaves: sync, the relay and analytics are
  gated on a token there is none of, and the update check takes a `local_only`
  flag. `AuthStore::account_available` is what hides the account-only tools
  (pictures) — add a tool that needs the account and it must ask that, not
  `cfg.auth.required`.
- **Deleting an account:** `server/auth.mjs` (`DELETE /api/auth/account`) →
  `server/sync.mjs::purgeAccountData` (`deleteAccount: true`) removes the
  account row (which cascades tokens, devices, chats, memory, providers,
  reports, client events and credits), `usage_events`, the Workspace projects
  the account owns and its memberships/comments/assignments elsewhere, then the
  media, git and workspace-picture files; `presence.closeSubject` closes its
  relay sockets. `auth.rs::delete_account` is the gate (a failed call keeps the
  session), `commands::auth_delete_account` wipes the local store, memory,
  provider keys, model and project notes, and returns the signed-out view →
  `generate_handler!` → `apps/mobile/src/lib/api.ts` →
  `useMobileChat.deleteAccount` → the typed-DELETE dialog in
  `SettingsSheet.tsx` → `public/privacy.html` (Removing your data). Keep
  `DELETE /api/sync/account` as the non-destructive data reset; the two are not
  interchangeable.
- **New analytics event:** a kind in `KINDS` (`crates/hook-core/src/analytics.rs`)
  *and* in `server/events.mjs` (the server rejects anything else), then
  `analytics::track(state, kind)` at the call site. Only the kind, plan, product
  and app version travel: no message, path, endpoint or key. `--events` in
  `scripts/waitlist-admin.sh` reads them. Unknown kinds are silently dropped,
  including in debug builds: analytics must never panic inside an IPC command.
  The analytics tests check both server compatibility and call-site registration.
- **New slash command:** one entry in `COMMANDS` (`slash.rs`) and one arm in
  `slash::run`. Nothing else: `slash_commands` filters by advanced mode, the
  composer renders whatever it returns, and `send_message` accepts exactly what
  the registry declares. A command that changes a chat answers like a message
  (`send_message` returns the chat id) and emits the same `StreamEvent`s, so the
  window needs no branch of its own. Commands are advanced-mode only and the
  backend refuses them even when a stale window offers one (the window's gating
  is cosmetic). `/compact` runs `turn::kick_compact` on the conversation; every
  turn, sub-agent or not, compacts through the same engine. A synced child whose
  turn lives on another machine is refused by `send_message` before a command
  runs, so the owner's engine is never bypassed.
- **New chat-agent function (code mode):** one schema (in
  `crates/hook-api/src/schemas/` — `local.rs`, `tools.rs`, `workspace.rs`,
  `memory.rs`, `subagents.rs` or `pictures.rs`), one path in
  `api::path_for_tool` (and the reverse in `tool_for_path`), and one
  implementation: `local_tools::execute` for a machine-local function, or
  `tools::run`/`execute_async` for a Hook tool. The API section of the prompt is
  generated from the schemas, so there is no prompt edit; a function is
  advertised on every product, and one a machine cannot serve returns a clear
  error. Give it an activity label (`local_tools::activity` or
  `turn::activity_label`); a test fails when an advertised tool has none. Do
  not add a `machine` parameter: `execute_code` names the machine for the whole
  script, and `EngineHost` injects it into the old dispatcher. A function that
  opens a picture returns `ToolOutcome.images`/`picture`; the sandbox's
  `Host::take_images` carries it into the user frame after the tool result,
  because a `tool` message is text-only for every provider. The engine host calls
  the same `run`/`execute_async`; there is no second bridge.
- **The agent asking the user something:** `question.rs` (`Question`,
  `Questionnaire`, `parse`, `ask_tool`, `envelope`, the statuses) → the tool
  schema in `tools.rs` (`question_definition`) and the `## Asking the user`
  prompt section in `turn.rs` → `run_tool` in `turn.rs` (the turn's own token is
  what Stop cancels) and `EngineHost::call` (the sandbox's turn token is the
  same one) → `commands.rs` (`answer_question`, `decline_question`) +
  `generate_handler!` → `bridge.ts` / `types.ts` / `mock.ts` →
  `packages/chat/src/{QuestionItem.tsx,Thread.tsx,turns.ts,types.ts}` (its own
  block in *both* views, because the turn is parked on it) → the product adapters
  (`apps/chat`, `apps/mobile`, `ChatTransport.answerQuestion` for the docks).
  A sub-agent's question is a question message in its own chat; the answer goes
  through the same `answer_question` command. Every new question kind is a change in
  four places, and `docs/questions.md` lists them. A question message is never
  replayed to the model (`engine_history` has no arm for it): the *tool result*
  is the envelope, and the answer is in it.
- **New kind of memory, or a change to how it reaches a chat:**
  `memory.rs` (store, caps, frames) → `turn.rs` (`ensure_memory_frames`,
  `activity_label`, the `## Memory` prompt section) → the tool schemas in
  `memory.rs` → `commands.rs` + `generate_handler!` → `bridge.ts` → `types.ts` →
  `mock.ts` → `SettingsSheet.tsx` / `MemorySection.tsx` → `server/sync.mjs`
  (`/memory`, the `/changes` union) → `server/api.mjs` (`sync_memory`) →
  `server/sync.test.mjs`. Keep the frames append-only and the caps enforced;
  `pinned_budget_chars` is what stops memory from eating the prompt.
- **Personal model endpoint sync (the account copies of the BYOK keys):**
  `settings.rs` (`CustomProvider::updated_at` / `synced_at`, `deleted_providers`,
  `unsynced_providers`, `mark_provider_synced`, `adopt_providers`) →
  `sync.rs` (`sync_provider` / `push_provider` / `pull_provider`, which run inside
  the ordinary cycle and are gated by the same policy) → `server/provider.mjs`
  (AES-256-GCM with `HOOK_PROVIDER_SECRET`, metadata and secret on separate
  routes, `syncRefusal` on every one, one row per endpoint) → `server/api.mjs`
  (`account_providers`, plus the migration that carries an old
  `account_provider` row over as `custom`) → `server/provider.test.mjs`. The key
  is a credential: never log it, never put it in a `/changes` payload or an
  analytics event, never return it from the metadata route, and keep a clear a
  tombstone with the fields emptied. Each endpoint merges on its own stamp, so a
  device changing one never has to know the rest of the list; an older stamp
  never wins, and a tombstone is what tells a device an endpoint it still has is
  gone (its absence could not). A key belongs to the account that typed it
  (`custom_provider_account`): when a different account signs in on the same
  machine the endpoints are neither pushed nor pulled, so one person's keys
  cannot cross into another's cloud account. A server without the secret stores
  nothing — do not add a plaintext fallback.
  The metadata route carries a tombstone as an entry (`deleted: true`), which is
  why `pull_provider` reads that list before deciding it has nothing to adopt.
- **Remote control / a new machine operation:** `docs/relay-protocol.md` →
  `server/{devices,relay}.mjs` (+ `server/api.mjs` migrations) →
  `crates/hook-core/src/{devices,relay,remote}.rs` → `hook-api` (the function in
  the universal API) and the prompt's **Machines** section → `commands.rs` +
  `generate_handler!` → `bridge.ts` / `types.ts` / `mock.ts` →
  `MachinesSection` and the agent board. A controller sends an RPC; the host
  executes it. The controller's process never runs the host's agent. Project
  creation is a host RPC too (`projects.create`); the caller supplies a name,
  never a path. A directory path is the one thing a controller may name, and it
  reaches it through `folders.browse` (one level per call, directories only,
  never a file's contents; the chat agent's `list_folders` is the same listing)
  — the host still canonicalizes and validates it. A remote sub-agent is a
  `code.run` whose script calls `agents.spawn`; the child is created on the host
  with `parent_owned = false`, so the host never wakes the parent's copy.
  `can_host` means "can run agents", so a family whose target is not an agent
  host names its own rule: `browser.*` reaches a device whose capabilities
  include `browser` (`server/relay.mjs`), which is what lets a page read target
  Hook Browser on a controller. Do not widen `can_host` for it.
- **Remote sub-agents:** `remote.rs::code_run` marks the controller's chat as
  watched, then runs the script on the host with `EngineHost`; `agents.spawn`
  inside it creates a child on the host with `parent_owned = false`, so that
  host updates the child's state and syncs its conversation but never wakes the
  parent's copy on another machine. `remote.rs` (`agent.stop`) stops a child from
  another device; `commands.rs` (`stop_remote_agent`) sends it. The child's
  `ChatMeta.agent` is ordinary account data; its transcript travels by sync.
  A child started on the controller itself runs there and wakes its parent
  normally. Old `coding.*` and `agent.start/steer/stop` methods are historical.
- **Starred remote folders (historical):** `settings.rs` still has the
  `pinned_folders` list and `remote.rs` still answers `folders.browse`/`folders.pin`
  for an old client. The phase 5 UI has no folder picker; do not add a new
  caller. A path exists on one machine, so the star was per-host.
- **Remote preview:** the host publishes a `preview` event (the same
  `PreviewView`); `relay.rs` mints a ticket through `POST
  /api/remote/preview/ticket`, `server/preview-tunnel.mjs` serves the subdomain,
  and `preview.rs::fetch` answers the tunneled request from the active preview's
  folder. The page's own folder is the root; keep `fetch` path-contained.
- **Project instructions for agents:** `projects.rs`
  (`append_agent_note` / `agent_notes`, the marked block in `AGENTS.md`) → the
  `remember_in_project` tool in `tools.rs` → the prompt's **Projects** section.
  Only the marked block is Hook's; never rewrite the rest of the file.
- **New product:** `apps/<id>/` (package.json, index.html, vite.config.ts,
  `src-tauri/` with its own identifier) → `Product` + `Capabilities` in
  `crates/hook-core/src/lib.rs`, plus its own version passed to
  `hook_core::builder(product, capabilities, env!("CARGO_PKG_VERSION"))` → an
  entry in `scripts/products.mjs` → root scripts → its own `msix/<id>/`. The
  relay validates the product a host announces (`PRODUCTS` in
  `server/relay.mjs`), so a product that opens a relay connection has to be
  named there too: one that is not is refused as an unknown product, and its
  machine never appears in `list_machines`. Every
  *desktop* product is built and published by
  `pnpm release` (`scripts/release.sh`); add its `package.json` to the manifest
  copies in `Dockerfile` so a workspace install still resolves. A product with
  `kind: "mobile"` is different on purpose: it needs
  `crate-type = ["staticlib", "cdylib", "rlib"]`, `tauri android init` /
  `tauri ios init` once, and it ships through App Store Connect and the Play
  Console. `scripts/release.sh` keeps its own list and does not build it.
  "Product" in this repo means a business product sharing the account — Hook,
  Hook Workspace, Hook on a phone, and Hook Browser — not every `apps/*`
  directory. A product with no window is not an `apps/<id>` Tauri crate:
  `crates/hook-host` is the browser's, and it links `hook-core` with
  `default-features = false`.
- **Browser channel change (the dock's link to a running Hook host):**
  `crates/hook-core/src/channel.rs` (route, token, descriptor, the JSON shape) →
  `browser/overlay/src/hook/browser/channel/hook_channel.{h,cc}` (the browser
  process makes the call) → `hook_page_handler.cc` (JSON → mojom) →
  `common/hook.mojom` → `browser/ui/transport.ts` (the `ChatTransport`) →
  `pnpm browser:smoke --channel` with Hook running. A route that a host must offer
  is also a line in `docs/browser-host.md`: the browser may start that host, so a
  missing route has to read as "this host is too old", not as a broken turn. The
  token is a credential:
  never log it, never send it to a page, and keep the routes read-and-send only —
  a channel that can rename or delete is a second window into the account. The
  descriptor sits beside the account file and is named per product
  (`browser-channel.<slug>.json`, from `Product::slug()`), because two hosts
  running at once is normal: `hook_paths::ChannelDescriptorFiles()` lists what the
  browser reads, in order, and a file that exists but cannot be parsed stops the
  search. Hook Browser's launcher names both folders for the host it starts
  (`HOOK_SHARED_DIR` and `HOOK_DATA_DIR`), so a debug host publishes where the
  browser reads, and `--channel` follows the installed app, not `pnpm app`
  (`browser/README.md`, **The channel**). A
  `chrome://` renderer cannot make these requests itself (Chromium kills it for
  "Incorrect scheme"), so the call stays in the browser process, and the
  descriptor (`channel/hook_descriptor.{h,cc}`) is read on a thread pool because
  the page asks during startup, where blocking work is a DCHECK. `Check` probes
  **every** descriptor in preference order and uses the first that answers, not the
  first that exists: a host killed while the app runs leaves a dead file in front
  of a live one, and "the first file wins" then reports "Hook is not answering"
  with a working channel one line below it. That is also why `--host` refuses to
  run while *any* channel answers.
- **Browser host launch change:** `browser/overlay/src/hook/browser/host/hook_host.{h,cc}`
  (which switch turns it off, how long it waits, what it kills on exit) → the
  `hook_host_path` GN arg in `browser/overlay/src/hook/browser/BUILD.gn` and how
  `browser/tools/build.mjs` fills it (release binary first, then debug; written
  into `out/Dev/args.gn` at `gn gen`, so building Hook after the browser needs
  `build.mjs --gen-only` again) → `pnpm browser:smoke --host`. The executable
  path is resolved at build time and never from a page, a preference or the
  environment, the descriptor is accepted only when its `pid` is the child's, and
  every smoke flag but `--host` passes `--hook-no-host` so a check leaves nothing
  running. The launch sets `HOOK_DATA_DIR` to `<shared>/app.hook.browser`
  (`kHostProductFolder`), because a *debug* host would otherwise publish its
  channel under `%APPDATA%\hook-dev\` where the browser never looks — a host whose
  data folder is not beside the account the gate reads is a host this browser
  cannot use. The binary is `hook-host` (`crates/hook-host`), searched beside
  `chrome.exe` and then at `hook_host_path`; `--host` also asserts `/health`
  reports the `browser` product and that `browser-channel.browser.json` is the
  file that answered. `hook --headless` still exists as the chat app with no
  window, which is what `--channel` borrows, but nothing in the launch depends on
  it. Two rules keep that launcher alive, and both were learned by crashing a
  browser that had passed every earlier check (`--hook-no-host` hides them):
  it is a process-wide singleton with **no thread of its own**, so its state lives
  on the UI thread, `Ask` hands a request over from the pool, each waiter is
  answered on the sequence that asked, and it holds `base::Unretained` — a
  `WeakPtr` created on a pool thread may not be dereferenced on the UI thread;
  and `hook::account::RequestSignedIn` **may answer inline** for a fresh cache, so
  a navigation throttle must consult `SignedInIfKnown()` and answer without
  deferring, because `Resume()` from inside `WillStartRequest` is a CHECK
  (`navigation_throttle_registry_impl.cc`). `pnpm browser:host` builds the
  release binary; `browser:smoke --host` is the check that both hold.

- **New picture, or anything that draws one:** `server/images.mjs` (the account
  route, its plan rule in `plans.mjs`, the key in the server's `.env`) →
  `crates/hook-core/src/imagegen.rs` (the account call, the naming, the copy on
  disk; `Target` carries the service base and the token, never a key) → `[image]`
  in `harness.config.toml` and `docs/configure.md` → the tool in `tools.rs`
  (`definitions()`, `IMAGE_TOOLS`, and `activity_label` in `turn.rs`, which a test
  enforces; `references` are resolved by `resolve_references` — `#N` is the
  chat's Nth *visible* picture, `chat_pictures` is the one definition of that
  order, and a path is read into a data URL the service accepts inline) →
  `turn.rs` (`run_tool`) → `EngineHost` (the picture becomes a `role: "picture"`
  message and the sandbox's user frame for the current turn). The thread draws
  it (`turns.ts` → `MessageItem` → `renderExtras`) and the engine's history
  replays it as a user frame where it sits. Never put pictures on a `tool`
  message for the user to see: it is hidden, so nothing draws it, and the next
  turn would attach the same picture twice.
- **Anything that shows, stores or moves a picture:** the id is the address and
  it is computed, never assigned — `pictures::id_from_bytes` in
  `crates/hook-core/src/pictures.rs` is the one rule (three places compute it:
  there, `server/pictures.mjs` and `apps/workspace`, and they must agree; the
  test in `pictures.rs` and `pictures.test.ts` pin it).
  1. `crates/hook-core/src/pictures.rs` — the store, `load` (this machine, then
     the account), the `pictures` tool.
  2. `store.rs::save_image` / `image_file` / `write_remote_image` — a chat
     attachment records the id; the bytes are in `pictures/`, not in the chat's
     folder. `write_remote_image` refuses bytes that do not answer to their id.
  3. `commands.rs` (`picture_data_url`, `picture_upload`, `picture_save`) →
     `generate_handler!` → each product's `bridge.ts` / `api.ts` →
     `setPictureLoader` in the product's `main.tsx`. A product that forgets the
     loader draws every reference as its caption.
  4. `workspace.rs::upload_picture` / `fetch_picture` (raw bytes, 120 s) →
     `server/pictures.mjs` + the two routes in `server/workspace.mjs` (the
     upload route's `raw()` is what makes a picture a body, not JSON) +
     `server/workspace.test.mjs`.
  5. `packages/markdown/src/pictures.ts` (`pictureRef`, the cache,
     `ensurePictures`, `usePictureSource`) and `PictureImage.tsx`; the read view,
     `Markdown.tsx` (a reply), the formatted editor's widget and the PDF export
     all go through them. `urlTransform` must pass a reference through
     unchanged, or the `<img>` gets an empty `src` before the component sees it.
  6. `docs/pictures.md` and the Images section of `docs/document-markdown.md`
     (the reference the model reads through the `document_markdown` tool).
  7. **An image's size is its title.** `images.ts` (`parseImageWidth`,
     `imageWidthTitle`) is the grammar for `![alt](src "w=60")`, a share of the
     text column. The formatted editor's image widget draws a corner handle and
     writes that title on release (`DocumentEditor.tsx`); the read view, a chat
     reply, the phone and the PDF read it back (`DocumentMarkdown.tsx`,
     `PictureImage.tsx`, `Markdown.tsx`). No title means natural size.
  A `data:` picture in an older document is still drawn; nothing new writes one,
  because a document is 512 KB and a picture must not live inside it.
- **New import format:** a reader in `import.rs` returning `Parsed` (plus a unit
  test in that file) → `commands.rs` (`import_scan` / `import_apply`) →
  `generate_handler!` → `bridge.ts` / `types.ts` → `mock.ts` → `ImportSection.tsx`.
  Ids must stay derived from the source's own ids, or a re-import duplicates
  every conversation instead of updating it.
- **Sync identity rules:** project ids live in each product's `projects.json`,
  while both products open the same projects folder. Before changing
  `ProjectsStore::bind` or `push_projects`, know that a folder is the same
  project even when two windows call it by different ids: `bind` adopts the
  account's id for a folder it already owns, and a push that comes back
  `duplicate_name` adopts `conflictId` instead of retrying forever. A folder at
  the project's own name that no note claims is that project's copy, so it is
  adopted too, whether or not it holds work: suffixing it is what made ten
  renamed copies of one project (the other window listed "name (2)" as a
  project of its own and pushed it as a new one). One project
  the account refuses (a >64-character or reserved name) is skipped locally and
  logged — never allowed to 400 the batch. A project is deleted by removing its
  folder, through `delete_project` (the sidebar, or the agent's tool over IPC or
  `projects.delete` on the machine that holds it): the folder moves into that
  product's trash (`trash/projects/<id>` plus `trash/projects.json`, seven days
  — `TRASH_DAYS`), the note goes, and the sync engine sends `{deleted: true}` —
  without that tombstone the account's row survives and the next pull creates
  the folder again. `restore_project` (`projects.restore`, and `projects.trash`
  for the list) moves the folder back and cancels the tombstone while it is
  queued, or re-sends the project so the row and its repository come back with
  the same id; a copy already purged leaves an empty folder for
  `prepare_projects` to pull the commits into, which is why a delete is never a
  loss of the pushed history. `list` still drops a note whose folder is gone and
  hands it to `take_dropped`, the way a folder removed in Explorer is deleted. A
  deletion on one computer keeps another computer's copy, which pushes the
  project back.
- **A turn that seems to never answer:** run the app with `HOOK_DEBUG_TURN=1`
  and watch stderr — every step (placeholder saved, calling the model, model
  returned) is logged. `%APPDATA%\app.hook.chat\panic.log` catches panics (a
  debug build keeps it in `%APPDATA%\hook-dev\app.hook.chat\panic.log`).
  `finish()` converts any message still marked `streaming` into an error, so a
  dead turn can no longer leave the window spinning.
- **Git/sync behavior:** `server/sync.mjs` + `server/git.mjs` (limits, merge
  rules, endpoints) → `crates/hook-core/src/{sync,git}.rs` → the engine's `shell.run`
  and the agent's own `git` → Settings status →
  `docs/sync.md` and `infra/README.md`. **Project repositories are switched
  off.** One flag on each side, and they have to agree: `git::ACCOUNT_SYNC`
  (`crates/hook-core/src/git.rs`, default `false`) removes the credential, the
  clone in `sync.rs::prepare_projects` and the `configure_git` token;
  `HOOK_GIT_SYNC=1` (`server/git.mjs::gitSyncEnabled`) mounts `/api/git` and
  `/auth/git-token` for real instead of answering `git_sync_disabled`. The
  prompt tells the agent not to promise a pull or a push while this is off. Nothing
  else about git changes — the bundled MinGit, `GIT_CONFIG_GLOBAL` and
  `GIT_TERMINAL_PROMPT=0` still apply, so an agent commits to the user's own
  repository as before. A Hook project reads Hook's managed
  gitconfig (`GIT_CONFIG_GLOBAL`, `GIT_CONFIG_NOSYSTEM`, no credential helper,
  a git-scoped header for `/api/git`); a folder that is inside a repository and
  is not a Hook project reads the user's own config instead and runs their
  `git`, not the bundled copy (`git::uses_user_config` + `user_git_available`,
  `HOOK_USER_GIT`), so their helper and SSH keys work as in a terminal — the
  bundled MinGit has no system config, which is where Windows Git declares its
  credential manager. `GIT_TERMINAL_PROMPT=0` always: a shell command has no
  terminal to answer a credential prompt. Add to `server/sync.test.mjs`
  / `server/git.test.mjs` and the sync unit tests in `sync.rs`. Message order is
  transcript order, never `createdAt` order: a tool result has to sit directly
  after the assistant message that called it, while the memory frame is written
  at the top of a chat although it is created later. Sorting by time once put
  the frame between a call and its result, and the endpoint then refused every
  later message in that conversation with "an assistant message with
  'tool_calls' must be followed by tool messages". `engine_turn::engine_history`
  replays each call together with its results and drops a call whose result is
  missing, so one bad row cannot poison a conversation.
- **Phone product change:** `apps/mobile/src` (the phone's chrome and
  `mobile.css`) → `packages/chat` if the shared surface needs a prop → the
  Capabilities it passes in `apps/mobile/src-tauri/src/lib.rs`. A phone has no
  project folder, so `projects`, `coding_agents` and `preview_pages` stay off:
  `fs`, `shell` and `cwd` return "this machine has no project folder" and the
  phone is never advertised as a host. The prompt and API stay universal — do not
  add a phone branch to a component that already lives in `packages/chat`. Store builds
  come from Xcode and Gradle, never from `pnpm release`; `scripts/products.mjs`
  marks the product `kind: "mobile"` for that reason.
  `plugins/mobile-shell` also owns `pick_images`, the phone's native Camera
  and Photos commands. Its Swift PHPicker/camera and Kotlin photo-picker
  contract/camera intent return oriented 1600px images, preserving PNG, with
  cancellation as an empty list. The composer opens an anchored popover;
  never route Photos back through a WebView file input on a native phone, which
  opens a second source chooser on iOS. File inputs are the browser fallback.
  The capability grants `mobile-shell:default`; Android capture uses a private
  temporary FileProvider URI with no whole-library/storage permission.
  The Android window also has a native fix in `plugins/mobile-shell`, which
  pads the shell by the IME inset (targetSdk 35+ no longer resizes an
  edge-to-edge app for the keyboard, and the system pans the whole screen
  otherwise). The back gesture is `src/lib/back.ts` plus
  `core:app:allow-exit`; registering a `back-button` listener turns off the
  app plugin's own close, so every press must be answered.
- **The iOS project is generated too.** `src-tauri/gen/apple` is disposable: run
  `pnpm --dir apps/mobile exec tauri ios init`, restore the Hook icons
  (`pnpm --dir apps/mobile exec tauri icon src-tauri/icons/source.png`), then
  choose the Personal Team in Signing & Capabilities. `pnpm mobile:ios` is the
  Vite dev-server loop; a standalone device build is
  `pnpm --dir apps/mobile exec tauri ios build --debug --target aarch64`, which
  embeds the frontend and renews a free 7-day profile. See `docs/mobile.md`.
- **The Android project is generated, and two of its defaults are wrong.**
  `src-tauri/gen/android` is disposable: run `tauri android init`, then
  `pnpm tauri icon src-tauri/icons/source.png`, then build. Init copies the
  *template's* launcher icon, so skipping the icon step ships Tauri's mark under
  a Hook name. And init must be invoked through `npx` (or `pnpm tauri`), never
  `node scripts/tauri.mjs`: the CLI writes `BuildTask.kt` from how it was
  launched, and through the wrapper it writes `node tauri`, which cannot resolve
  and fails every Gradle build ([tauri#9536](https://github.com/tauri-apps/tauri/issues/9536)).
  `apps/mobile/package.json` carries the `tauri` script that the `npx` form
  needs. 16 KB page alignment (Android 15 refuses 4 KB libraries) is requested
  in `src-tauri/build.rs`, not in a cargo config file — `cargo-ndk` sets
  `CARGO_TARGET_*_RUSTFLAGS`, and an environment value beats the config.
- **Workspace entity or permission change:** `server/workspace.mjs` +
  `server/workspace.test.mjs` → the shared client and tool family in
  `crates/hook-core/src/workspace.rs` → the `ws_request` command →
  `apps/workspace/src/lib/bridge.ts` → store/components → `docs/workspace.md`.
  A new entity needs its own row in the changes feed, or a
  device will never learn about it. A task's `assignees` list holds each
  member's subject, or the address of someone invited who has not accepted —
  accepting the invitation rewrites every matching entry — and the legacy
  `assignee` column mirrors the first person for older readers. Anything that
  writes assignees must go through `assigneesFrom` / `resolveAssignees`, and
  anything that lists people needs the `pending` half.
- **Identity, or anything the agent says about who it is serving:**
  `turn.rs::identity_frame` (name, address, subject and plan, in the trailing
  context frame — never in the cached instructions) → the Workspace window's
  context push (`apps/workspace/src/App.tsx`, the caller's role per project) →
  `workspace.rs` (`mark_you` on `workspace_members`, `me` in a person filter
  and as an `assignee`) → `docs/workspace.md`. There is one answer per request
  and it is built in `hook-core`, which is what keeps the desktop, the dock,
  the browser's dock and the phone from disagreeing; do not add a second
  whoami that can drift from it, and never infer the reader from the data.
- **Board views and filters:** `apps/workspace/src/lib/types.ts`
  (`BoardFilterRule`, `BoardView`, `Board.views`/`defaultView`, `BoardPrefs`) →
  `apps/workspace/src/lib/boardFilters.ts` (the one evaluator the window uses:
  title is the only free-text field, rules AND, values OR, date tokens and the
  week-start preference) → `server/workspace.mjs` (`parseViews`/`parseFilters`/
  `pruneViews`, `ws_board_prefs`, `GET/PATCH /boards/:id/prefs`,
  `ws_user_prefs`, `GET/PATCH /me/prefs`, the `views`/`default_view` columns,
  and the board branch of the changes feed) →
  `apps/workspace/src/components/{BoardViewsMenu,BoardDisplayMenu,BoardFilter}`
  and `BoardView.tsx` (personal working state auto-saves; saved views are
  snapshots; All tasks is personal and wins over the board default) →
  `crates/hook-core/src/workspace.rs` (`workspace_boards` view actions with
  `scope: "personal" | "project"`, `share_view` and `set_view_visibility`, `workspace_tasks` `list`
  with `view`/`filters`/`search`/`weekStart`, and the board preview; the Rust
  evaluator must keep the same rules as the TS one) →
  `packages/chat/src/preview` (`view`/`total` on a board preview) →
  `docs/workspace.md`. A filter field is a column id or `title`; a personal or
  shared view stores `filters`, `hiddenColumns`, `columnOrder`, one `sort`,
  `groupBy` and `layout`. `ws_board_prefs` is keyed by subject and board and has
  a `rev`; never put it in the board row or the project changes feed. Shared
  views/defaultView stay on `ws_boards`; editors manage shared views and only a
  manager/owner sets the default. Column widths are device-local. The server
  gives every view an immutable `owner`; only that account changes visibility
  or deletes it. `PATCH /boards/:id/views/:viewId` moves the same id atomically,
  not a copy. Legacy shared views without a creator are adopted to the project
  owner once. Never allow a raw board/prefs write to claim another private id.
  It validates a view against the columns written in the same request and prunes
  rules for removed columns/options; keep that or an agent gets a filter that
  can never match. The agent's reads default to the whole board, not the
  person's active view.
  Saved views are tabs with an adjacent plus; right-click, Shift+F10 or touch
  long-press opens each saved view's management menu. Display owns
  layout/sort/group/column visibility, and
  Board settings owns the shared property schema. The toolbar's title search
  is temporary and never saved into a view (explicit title filter rules still
  are). `useBoardPreferences.ts` / `boardPreferenceWriter.ts` serialize saves,
  coalesce drafts, flush on leave and ignore acknowledgements of older edits.
  Compact Save/Update and Reset controls appear only after semantic settings
  changes (`sameWorking` ignores JSON key order, rule ids and any-of ordering).
  Explicit shared updates use the prefs request's `viewChanges` outbox, applied
  atomically with the personal state; visibility actions wait for its writer.
  Tasks wait for both the list and personal prefs; `boardTasks.ts` orders ties
  by creation time and id, enriches older feeds only for the visible loaded
  board and preserves hidden rows on
  filtered drags. Manual drag is disabled under a property sort.
  Never fetch every task's parent during cold-start hydration: historical
  tasks can reference removed boards. Optional task ordering metadata must
  not block the account feed or hide unrelated documents/folders/boards.
- **Board templates and property types:** a template is configuration in
  `apps/workspace/src/lib/boardTemplates.ts`; it may only suggest a name, a set
  of board columns (properties), a default view and example rows, and it creates
  an ordinary board. Never add a template-specific entity, endpoint or table.
  A new property type goes through `ColumnType` in `types.ts`, `parseColumns` +
  `validateFields` in `server/workspace.mjs`, the cell editor in `BoardTable.tsx`
  (and the type menu in `BoardPropertiesDialog.tsx`), then can be used by any
  template. Task values stay in `fields`; status and assignees remain the two
  first-class task columns.
- **New landing-page route or field:** `server/*.mjs` router → `waitlist/` UI →
  `server/*.test.mjs`. Keep old rows readable — tests deliberately seed an
  older schema.
- **New visual token or primitive:** `packages/ui/src/tokens.css`. The window is
  frameless and the glass is pure CSS, not an OS backdrop material. Plain CSS,
  no Tailwind utilities: the products keep hand-authored class names. A token
  declared **only** in `@theme` does not exist for a product that does not run
  the Tailwind plugin — the phone does not, so `--font-sans` was undefined there
  and every message rendered in Times. Declare it in `:root` and repeat it in
  `@theme` for the utility build.
- **The palette, or anything that paints a surface:** `packages/ui/src/tokens.css`
  (the `[data-theme="dark"]` block, `--paper-rgb`, `--shade-rgb`, the print
  reset and `ThemeChoice`) → `packages/ui/src/theme.ts` (`cachedTheme`,
  `applyTheme`) → each product's `main.tsx` paints the cache before the
  first read and its settings read applies the backend answer →
  `settings.rs` (`theme`, `set_theme`) → `commands::set_theme` and
  `SettingsView.theme` → each product's `bridge.ts` / `types.ts` / mock → the
  Settings surface. A new light-looking literal (`rgba(255, 253, 249, …)`) is a
  dark-mode bug: use `var(--paper-rgb)`; a shadow that is light on dark paper
  uses `var(--shade-rgb)`. Print/export must keep the light palette, so leave
  the `@media print` reset in place.
  Dark surfaces are neutral charcoal, with green reserved for primary actions,
  focus and small selected details. `--accent-soft` is neutral in Dark Mode
  because legacy consumers also use it for panels and table headers. Semantic
  status colours live in the shared dark token block, not component literals.
  Filled CTAs use `--action` / `--on-action` (forest green / white); the lighter
  `--accent` is for readable links and focus indicators on charcoal.
  Canvas charts read those tokens in `ChartBlock.tsx`, redraw on a theme change,
  and use the light `chartConfig` defaults for print.
- **AI reporting / Store policy 11.16, and reporting people:** `ReportDialog.tsx`
  + `MessageItem.tsx` → `bridge.ts`/`types.ts` → `commands::report_message` →
  `reports.rs` → `server/reports.mjs` → the `ai_reports` table →
  `scripts/ai-reports.sh`. Keep the "include the whole conversation" toggle
  opt-in. A *content* report (a task comment or a document someone else wrote,
  seen in the preview) is the same queue with `subject_kind = 'content'` and a
  `target` JSON column: `ReportContentDialog.tsx` → `commands::report_content`
  → the same row. Both stores require the second kind, not just the first.
- **New release/update behavior:** `scripts/products.mjs` →
  `server/releases.mjs` → `update.rs` →
  `src/lib/types.ts` → `bridge.ts` → the update store/component →
  `server/releases.test.mjs` and the `update.rs` tests. The release path is
  `scripts/release.sh` plus `scripts/release-gate.mjs` and
  `scripts/merge-release-index.mjs`; the checks that run on every push live in
  `.github/workflows/checks.yml`. One index per product:
  `/api/releases` (chat, historical) and `/api/releases/<product>`. The index
  carries versions, floors and the Store listing, never bytes — the server has
  no installer route, and `update.rs` installs only from an absolute `url` a
  self-hosted index names.
- **Store/update channel changes:** `msix/<product>/AppxManifest.xml` +
  `msix/<product>/identity.json` + the AppList icon set
  (`apps/<product>/src-tauri/icons/Square44x44Logo.targetsize-*`, regenerated by
  `pnpm msix:icons`; keep the `_altform-unplated` variants and a real
  `BackgroundColor`, or Windows plates the taskbar icon in the accent colour)
  → `scripts/build-msix.mjs` (the display name and file name are
  `storeName` from `scripts/products.mjs`) → `scripts/msix.test.mjs` →
  `update.rs` channel detection, `open_store_for_update` and
  `store_id_for` (one listing id per product: `[update] store_ids` in the
  harness config, with the legacy `store_id` only as HookChat's fallback) →
  the Store branches in `UpdatePrompt`, the update store and `SettingsSheet`
  → `release.config.json` `store` fields (`productId` → `server/releases.mjs`
  `storeListing` → `/api/waitlist/status` → the signed-in screen in
  `waitlist/OnboardingPanels.tsx`, which links the Store and never an
  installer) → `docs/microsoft-store.md` (**Updating a Store install**, **The
  taskbar icon**, **Store listing draft**).
- **New dependency (npm or crate):** run `pnpm test:licenses` before you commit.
  It fails on strong copyleft, source-available licenses and anything
  unrecognised, because Hook is `AGPL-3.0-only` and dual-licensed — a dependency
  it cannot ship would decide Hook's license for it. Add an entry to
  `THIRD_PARTY_NOTICES.md` when the license is anything other than plain
  MIT/Apache/BSD. An exception lives in `EXCEPTIONS` in
  `scripts/check-licenses.mjs` *and* in the notices file, with a reason. The
  About panel (`apps/chat/src/components/AboutSection.tsx`) is where a user
  reads the result, so a component that is actually redistributed as a binary
  belongs in its `BUNDLED` list too.

## Hard constraints

- **The license is `AGPL-3.0-only`, and it is load-bearing.** Hook is dual-licensed
  (AGPL + commercial), which is why every non-trivial contribution needs a CLA.
  Never change the license, never drop a copyright or license notice, and never
  remove the attribution of a bundled component. A new dependency must be checked
  against `THIRD_PARTY_NOTICES.md` before it is merged — nothing copyleft, nothing
  unlicensed. The bundled MinGit is GPL-2.0-only and is safe **only** as a
  separate, unlinked executable: never link against it or copy its source into
  `hook-core`.
- `harness.config.toml` is gitignored and `include_str!`d into `hook-core` — a
  missing file is a compile error. Never commit it or a real provider key. The
  key lives server-side; the renderer must never see a secret.
- **Git credentials are scoped.** The desktop mints `scope='git'` tokens; the app
  token (`scope='app'`) is what reads chats and spends model credits. Never put
  the app token in a project, URL or agent environment. The git token lives in
  `agent-home/gitconfig` and is rotated per device.
- **A picture has one id, and it is computed from its bytes.** `pic_` plus the
  first 96 bits of the SHA-256 (`pictures::id_from_bytes`); `server/pictures.mjs`
  and the document editor compute the same thing, and they must keep agreeing.
  Never assign an id, never keep the same bytes under two of them, and never put
  picture bytes in a document: a document is 512 KB of Markdown and names
  `hook:picture/pic_…`. A picture a document shows belongs to the document's
  project on the account (`ws_pictures` + `WORKSPACE_PICTURES_ROOT`), because
  the people it is shared with have to be able to fetch it.
- **The account file is shared.** `%USERPROFILE%\.hook\account.json` on Windows
  (`~/Library/Application Support/app.hook/account.json` on macOS) is read by
  every product; writes go through `auth.rs` (atomic, unique temp name) and a
  sign-out must clear the session for all of them. Never write a product-specific
  token there. A personal model key is exactly that kind of thing: it lives in
  the product's `settings.json`, never in the account file, and it leaves this
  computer only for the endpoint it names — plus the encrypted account copy
  below. The `memory\` folder beside it is the same kind of shared,
  account-scoped data: one file per account, atomic writes with a unique temp
  name, and never uploaded to a different account (the file name is a hash of
  the account).
  **The shared folder is not derived from a product's data folder.** It used to
  be `<parent of the data folder>\app.hook`, which is also where an MSIX package's
  writes under `AppData` get redirected per package — the exact reason the two
  Store products could not share a sign-in. `lib.rs::shared_dir()` names it
  explicitly and a debug build gets `.hook-dev` for the same reason its data
  folder is nested: a dev build beside an installed one must not join its
  account, device id or memory. `HOOK_SHARED_DIR` overrides it. Do not put the
  shared folder back inside `AppData`: that brings `unvirtualizedResources` back
  with it, and the capability is refused.
- **A personal model key is a credential, and the account keeps only ciphertext.**
  It reaches another product only through `server/provider.mjs`: AES-256-GCM with
  the account subject as additional data, the key derived from
  `HOOK_PROVIDER_SECRET`, `no-store`, metadata and secret on separate routes, and
  cloud sync required. Every signed-in account may sync its endpoints, whatever
  its label says. Never log it, never include it in
  `/api/sync/changes`, `/api/auth/me`, an analytics event, an error message or a
  support report, and never fall back to storing it in the clear when the
  deployment has no secret. A clear is a tombstone whose fields are emptied, so a
  stale push cannot resurrect a key the user removed.
- **Never rewrite the request prefix.** Providers cache a request by its longest
  common prefix with an earlier one, so anything that changes the *start* of a
  turn's message list throws away the whole cached conversation. The leading
  system message is the instructions and the generated API, and they are pure
  functions of the build: no device, no account, no host. Coding-agent notes and
  memory frames are hidden `system` messages appended when they happen and
  replayed in place by `engine_history`
  path); the live hint and window context are one trailing frame rebuilt per
  request. The user's device travels on the user message, the machine that ran a
  tool on its result, so the same prefix is valid on every host. Memory is never
  re-retrieved per turn for the same reason.
  `cache_hit_tokens` in `usage_events` (written by `server/deepseek.mjs`) is how
  to check that a change did not break this.
- **Sync is account-scoped, and off means off.** Chats/pictures push and pull in
  the background while the account has the account-wide switch on. The server
  refuses an account with the switch off (`sync_disabled`) on the sync routes,
  and only that switch: no plan gates it. A project's **files** are not in that
  set any more — `/api/git` answers
  `git_sync_disabled` until `HOOK_GIT_SYNC=1` — so "sync" now means
  conversations, memory, pictures and project metadata. The switch is account state,
  not a product setting: do not move it into `settings.json`. The server merges,
  never the client. A chat that is streaming is never uploaded or overwritten,
  and a copy the account sends back is never applied when the file is newer than
  it (`sync.rs::local_wins`, both on the push response and on the pull): a push
  can stay in flight for seconds while a picture uploads, and the merge it
  returns predates the reply the turn wrote meanwhile. The chat stays dirty, so
  the next cycle merges both sides. A different account on the same machine
  quarantines the previous chats under `accounts/<id>/`; never upload one
  account's history to another. Every engine conversation uploads, including a
  sub-agent's; its `ChatMeta.agent` carries only the task, state and summary,
  never a path. The old `kind`/remote/stub fields are read by the boot migration
  and then never written; `push_remote_stubs` has no new source.
- **A sub-agent is the signed-in user's own work.** It calls the same host
  functions through `EngineHost` and the same endpoint as its parent; no
  credential is handed to the sandbox. `agents.spawn` is user-initiated (a wake
  turn does not start one), the child cannot reach another conversation's agent,
  and a relayed spawn cannot wake the parent's copy on another machine. The
  model a child calls is its conversation's model, resolved like any other.
- **Workspace permissions are server-side.** Viewer/editor/manager/owner is
  checked on every request; the UI's gating is cosmetic. The chat agent acts as
  the signed-in user and gets the same checks.
- **Git quotas are server-side.** 200 MB per project, 1 GB per account, 100 MB
  per push (`server/git.mjs` + `server/git-policy.mjs`). Do not remove the
  pre-receive hook; a push must be rejected before anything is written.
- Never edit generated or bundled trees: `target/`, `apps/*/src-tauri/gen/`,
  `apps/*/src-tauri/resources/git/` (restored by `pnpm git`), `dist/`,
  `dist-waitlist/`, `release/`.
- **A `deploy-*` tag on the tip of `main` deploys production.** A push to `main`
  only runs the checks. `deploy-waitlist.yml` refuses a tag that main has moved
  past, so a merge cannot deploy by accident and an old commit cannot roll the
  site back; `./scripts/deploy-waitlist.sh` is the same deploy without a tag, for
  an emergency. An installer is published by `pnpm release`, which uploads the
  versioned file and swaps the index last. Do not tag, release or deploy unless
  the user asked for that release.
- **Never edit a version by hand.** Run `pnpm version:bump patch|minor|major`
  (add `--product workspace` for the second product); it updates that product's
  `package.json`, `Cargo.toml`, `Cargo.lock` and `tauri.conf.json` together. The
  release gate fails if they disagree, and refuses to republish an existing
  version with different source. `crates/hook-core/Cargo.toml` is not one of
  those files: its version is not a release number and is never bumped. A build
  reports whatever its product passes to `hook_core::builder`, so never read the
  version from `env!("CARGO_PKG_VERSION")` inside that crate — that is 0.2.1 in
  every release, which made Store builds show the wrong version and offer an
  update the Store had already installed.
- **Publishing must stay non-breaking.** Installers are immutable and versioned;
  a product's index is swapped last. Never delete or overwrite the installer the
  current index points at. The chat app's index keeps its historical URL.
- **The Store channel is separate.** A packaged (MSIX) build must never run the
  direct installer: it updates through the Store. `store.latest` is set only
  after Microsoft certifies that version. Store submissions are uploaded
  unsigned (`makeappx` without a cert), and the package is built locally
  (`pnpm app:msix`, or `pnpm release -- --store`) from the commit that was
  published — CI does not package it. The MSIX manifest opts out of AppData
  virtualization for its own `%APPDATA%\app.hook.<product>`; keep that so the two
  channels share data instead of forking it. MSIX also refuses to service a
  package in use (`ERROR_PACKAGES_IN_USE`, `0x80073D02`, which the Store reports
  as a bare "try again"), so the manifest sets
  `uap17:UpdateWhileInUse=defer` (Windows 11 24H2+, ignorable before it) and
  `open_store_update` closes Hook before opening the Store page. Keep both, the
  namespace in `IgnorableNamespaces`, and `scripts/msix.test.mjs` green. The
  Store product name for the chat app is **HookChat** and for the second
  product **HookWorkspace** (one word: Partner Center validates the DisplayName
  against the reservation, and "Hook Workspace" with a space was refused); both
  are `storeName` in `scripts/products.mjs`,
  which fills the manifests. A rename changes `storeName` and the manifest's
  `DisplayName`, never `Identity.Name`: Partner Center keeps a package's
  identity, so HookChat is still `BenTimor.HookCode` with the old Store id and
  its 0.6.7 updates the 0.6.3 install in place. The app UI stays Hook, and the
  data folder stays `app.hook.chat`, so a renamed listing reads what the old one
  wrote. Each product's listing id is its own (`[update.store_ids]`), because a
  packaged Workspace that opened the chat app's page would offer an app the
  reader does not own.
- **Store policy 11.16 is mandatory.** Live generative AI needs: the Report
  action on assistant replies, the AI disclosure in the listing, the Partner
  Center declaration, and a way to review reports (`scripts/ai-reports.sh`).
- **Never add a signing certificate or secret to the repo.** MSIX packages are
  re-signed by Microsoft; direct Windows signing, when added, belongs in CI
  secrets. An endpoint key that a product needs is the *server's*, in
  `/opt/hook-web/.env` behind an account route: the image key (`OPENROUTER_API_KEY`,
  `server/images.mjs`) and the model key (`DEEPSEEK_API_KEY`) are both reached
  that way, never compiled into a binary and never sent to a renderer.
- Persistence is atomic on purpose (temp file + rename). Go through `store.rs`.
- Preview serving is loopback-only and path-contained (`preview.rs`); keep that
  when adding routes or file kinds. The remote tunnel is the only other way in:
  it reads through `PreviewManager::fetch` under the same root, never a second
  file server.
- **The Chromium overlay is new paths only.** `browser/overlay/src/hook/` must not
  contain a copy of an upstream file — `pnpm browser:verify` fails if it does,
  because a copy silently recreates the merged fork one stale file at a time.
  Upstream edits go in `browser/patches/series`, one reviewable hunk at a time,
  and they are expected to fail loudly when the tag moves.
- Two traps only appear in packaged builds (`strip_verbatim`, resource directory
  mapping). Both are documented and tested — keep the tests.

## Docs

`README.md` is the landing page; `docs/README.md` is its index, and the deep
reference lives in `docs/`. Read the document instead of guessing:

- Invariants and architecture → `docs/architecture.md`
- The engine that replaces `pi` — one agent, one `execute_code` tool, no
  chat/coding split: phases 0–5 are built, including sub-agents and the `pi`
  removal; the browser runtime is phase 6 → `docs/agent-engine.md`
- Agent tool reliability and per-conversation scratch — built: shell choice and
  the structured `shell.run` result, `fs.search`, scratch values and a temp
  folder per conversation → `docs/agent-tool-reliability.md`
- One account and several products → `docs/account.md`
- The old coding-agent runtime (historical) → `docs/coding-agents.md`;
  machines and `code.run` → `docs/machines.md`; sub-agents → `docs/agent-engine.md`
- Plans, the free limits, the account sync switch and personal endpoints →
  `docs/plans.md` (now **credits, the model catalogue and your own provider**;
  the file name is historical)
- Config keys and what is compiled in → `docs/configure.md`
- Version bumping, releasing an installer, updates → `docs/releasing.md`
- AI reporting for users and reviewers → `docs/reporting.md`
- Microsoft Store setup/submission, MSIX, Store update cadence →
  `docs/microsoft-store.md`
- Google Play release of the phone product → `play/mobile/README.md` (listing,
  screenshots, signing and the Play Console checklist)
- Local data layout (`%USERPROFILE%\.hook` for the shared folder,
  `%APPDATA%\app.hook*` for product data, `~/Library/Application Support/app.hook*`)
  → `docs/data-layout.md`
- What syncs, merges and is refused → `docs/sync.md`
- Landing page, OAuth → `docs/waitlist.md`; the container, deploy and model
  proxy → `docs/server.md` and `docs/model-proxy.md` (+ `infra/README.md`)
- Pictures: one id, where the bytes live, what a document stores, the agent's
  tool → `docs/pictures.md`
- Coverage → `docs/tests.md`
- Hook Browser (designed, not built) → `docs/browser-architecture.md`,
  `docs/browser-poc-plan.md`, `docs/browser-os-decoders.md` (the OS decoder path:
  designed, sized, not started), `docs/browser-host.md` (the browser's own host
  process: designed, sized, not started), `docs/browser-branding.md` (the name,
  the icon, Google's AI and Google's services, with what each removal costs)
- License, what a fork may do, bundled third-party terms → `docs/license.md`,
  plus `LICENSE`, `TRADEMARK.md`, `THIRD_PARTY_NOTICES.md`, `CONTRIBUTING.md`
  and `CLA.md`

**Keep docs in sync.** When a change alters commands, config keys, file layout,
data paths, runtime behavior or a user-visible flow, update this file and the
matching document under `docs/` (and `infra/README.md` for server config) in the
same commit. Prefer a pointer to the code over a copy that will drift. A new
section belongs in the right `docs/` file and in `docs/README.md`, not back in
the root README.
