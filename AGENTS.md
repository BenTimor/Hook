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
computer that never signs in keeps its conversations and files local; it sends
only anonymous usage analytics (on by default, opt-out in Settings › Data &
Sync) to hookcode.io and nothing else. `docs/credits.md` is the whole rule.

| Product | Code | Dev | Build | Deploy |
| --- | --- | --- | --- | --- |
| **Hook** (one window: an app rail switches the Chat space and the Workspace space) | `apps/chat/` | `pnpm app:dev` | `pnpm app:build` / `pnpm app:portable` | `pnpm release` |
| Workspace UI — a space inside Hook. The standalone desktop shell is retired from releases (build it by hand with `--product workspace`) | `apps/workspace/` | `pnpm workspace:dev` | `pnpm workspace:app:build` | — (ships inside Hook) |
| **Hook Workspace** (browser) | `apps/workspace-web/` | `pnpm workspace-web:dev` | `pnpm workspace-web:build` | the same tag: `scripts/deploy-waitlist.sh` uploads it to **workspace.hookcode.io** |
| **Hook** (phone: chat + Workspace, no project folder) | `apps/mobile/` | `pnpm mobile:android` / `pnpm mobile:ios` | `pnpm mobile:build` | App Store Connect / Play Console |
| Landing page | `waitlist/` | `pnpm waitlist:dev` → :5173 | `pnpm waitlist:build` → `dist-waitlist/` | `.github/workflows/deploy-waitlist.yml`, on a `deploy-*` tag |
| **Hook Web** (chat in a tab, no install) | `apps/web/` | `pnpm web:dev` → :1432 | `pnpm web:build` → `apps/web/dist` | the same tag: `scripts/deploy-waitlist.sh` uploads it to **chat.hookcode.io** |
| Account service | `server/` | `pnpm waitlist:start` | Docker image | `scripts/deploy-waitlist.sh` |

The homepage opens with "Your models. Your workspace." and a live composer, then
scrolls through Mobile, Workspace, and Browser (Soon). Its header links directly to the
Chat and Workspace web apps, which handle Google sign-in through the shared
account session. The Workspace showcase has timed tabs above its preview, and
the Browser teaser illustrates a question about selected text across two tabs.
The web apps' desktop links lead back to `/#chat` and `/#workspace`.

Hook (desktop), standalone Workspace by hand, and both browser products share
the **Welcome to Hook** onboarding component in `packages/chat/`. The phone keeps its own sign-in screen
and provider stages (`apps/mobile/src/components/Onboarding.tsx`) over the same
readiness and skip policy in `@hook/chat/onboarding`. Google sign-in, continuing
without an account and provider setup stay on that one first-run surface. A
complete provider — or Hook's own models paid from credits — opens the app; an
empty local list first awaits account provider sync when enabled. Provider setup
is the shared `ModelProviders` launchpad, in onboarding and in Settings › Models
on every product. On desktop, the provider stage starts with **Import from this
computer** when the scan finds something — each row's button
toggles Select / a green Selected check, with separate **Import selected (N)**
and **Import all (N)** buttons. Successful import completes setup and opens the
app. **Add my own provider** switches to manual setup, which also opens directly
when the scan is empty. Manual setup shows **Connect with OpenRouter** (OAuth PKCE —
loopback in a desktop window, a pasted code in a phone or browser tab;
`crates/hook-core/src/provider_oauth.rs`) above an **OR** divider and a searchable
grid of branded presets from `packages/chat/src/providerCatalog.ts`
(OpenAI-compatible base URLs, key pages, local Ollama/LM Studio). The grid starts
with six presets and expands in place. Manually adding a provider keeps
setup open to add more (OpenRouter, a preset, a custom endpoint) until
**Continue** finishes it, and its heading switches from "Connect a provider" to
"Want to add another provider?" once one is saved. Settings › Models shows the
same pieces as sections on one page instead of steps. The import scan
(`provider_imports` in `crates/hook-core/src/provider_import.rs`) reads OpenCode,
Cline, Codex, Pi, Kimi, Qwen, Continue, Claude Code gateways, Gemini CLI,
OpenClaw, Aider and the user's environment — read-only, API keys only;
OpenClaw/Claude Code OAuth tokens are skipped. Desktop Chat, mobile and both
browser products show a progress strip above provider setup. **Skip for now**
opens a centered checklist on the new chat screen (desktop and phone) or on
Workspace Web Home. **Continue to chat** dismisses it without sending. Desktop
Chat, mobile and Hook Web focus the composer, and Workspace Web opens a fresh
Hook Web chat using the account's synced provider.
The composer and dock stay disabled while neither a personal provider
nor Hook models exist. Other chat surfaces use the shared `ProviderNeeded`
banner whose buttons reopen the interactive provider
stage and Settings › Models (`SettingsLayout initialPage="models"`). Skip is
device-local and scoped to the product and account. Workspace projects still
require sign-in; local mode offers only chat. `docs/hook.md` and
`docs/mobile.md` describe the flow.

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
packages/account/    the shared Google browser session, its in-memory token and the HTTP client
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
pnpm app:msix                     # Hook Chat MSIX for the Microsoft Store (unsigned)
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

# Desktop welcome: provider readiness and account/local setup paths
pnpm test:onboarding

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
pnpm web:dev                       # the tab on :1432, against `pnpm mock` or your own endpoint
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
shared file kept there would give Hook Chat and Hook Workspace one copy each: two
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

Never assume which shell a command runs in: it can change from one run to the
next (`cmd.exe`, PowerShell or bash), so write a command that works in the one
you actually got, or pass the shell explicitly and check what ran. A redirect
to `nul` is the tell — `nul` is the null device in `cmd.exe` only, so from bash
it creates a file named `nul`, and `nul` is a reserved device name on Windows.
A stray `nul` at the repo root is that mistake: delete it, never commit it.

**Never kill processes by image name.** `taskkill /F /IM node.exe /T`,
`pkill -f node` or `Stop-Process -Name node` matches every Node process on the
machine — the dev servers, the desktop app, and the agent (or whatever
harness) you are running inside. Killing your own process tree ends the task
mid-command and can leave a dev server, a lockfile or a half-written build
behind. Stop the process you actually started: run it with a PID you kept
(`cmd & echo $!`), or kill the port it owns
(`netstat -ano | grep :1420`, then `taskkill //F //PID <pid>`). This is the same
class of mistake as `>nul`: a Windows habit that is silently destructive when
the shell is not the one you assumed.

## The tree, in one screen

The detail per file is in [the repository map](docs/repo-map.md); this is the
shape an agent needs before deciding which section to open.

```
apps/chat/           Hook: the chat product, and Workspace on macOS
apps/workspace/      Hook Workspace: projects, boards, tasks, documents
apps/workspace-web/  Workspace in a tab, mounting that same UI
apps/web/            Hook in a tab: the engine compiled to wasm
apps/mobile/         Hook on a phone
crates/hook-core/    the backend every product links
crates/hook-engine/  the one agent loop, messages, traits (wasm32)
crates/hook-code/    the sandbox: oxc + QuickJS, or a Worker on wasm32
crates/hook-api/     the universal prompt and API (wasm32)
crates/hook-web/     the tab's half of the engine (wasm32)
crates/hook-host/    Hook Browser's host: hook-core, no Tauri, no window
packages/ui/         tokens.css, window chrome, primitives, SettingsLayout
packages/chat/       Thread, Composer, ChatDock, Markdown, preview, images
packages/markdown/   the document dialect: rules, parser, live editor, export
packages/account/    the account half both web tabs share
packages/sandbox/    the browser side of hook-code's Worker runtime
server/              the account service: auth, sync, Workspace, proxy, relay
waitlist/            the landing page (hookcode.io)
browser/             Hook Browser's overlay, patches, GN args and tools
docs/                the documentation; docs/README.md is the index
```

## Changing one side of a boundary

Changing one side of a boundary and forgetting the other is the most common way
to break this repo. [The change map](docs/change-map.md) has a recipe for each
kind of change — a new IPC command, a new chat-agent function, a Workspace
entity, a sync change, a new product, a release — in the order the pieces have
to agree. Read the matching entry before you start.

Three shapes cover most of them:

- **IPC:** `commands.rs` → `generate_handler!` in `lib.rs` → the product's
  `bridge.ts` → `types.ts` → `mock.ts` → store/component. Both `isTauri()`
  branches must work.
- **A chat-agent function:** one schema in `crates/hook-api/src/schemas/`, one
  path in `api::path_for_tool` (and the reverse), one implementation in
  `local_tools::execute` or `tools::run`/`execute_async`. The schema entry
  carries a `documentation` object with the exact result shape (`returns`, or
  `actions` for an action-dispatch tool), the error wording and per-machine
  notes; `api.read` serves it and `docs.rs` fails a function without one. The
  API section of the prompt is generated; there is no prompt edit. A capability
  never trims it.
- **A synced document:** the server is the only merger, the client never
  resolves a conflict, and anything a device writes carries its own stamp.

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
  **A browser tab's own key also goes through `server/byok.mjs`.** A page cannot
  read most providers' answers directly (their CORS policy refuses our origin),
  so an https personal endpoint is called through the BYOK relay on
  `byok.hookcode.io`: the key arrives in `authorization`, is forwarded verbatim
  and streamed back. The relay holds no credential of ours, never logs the key,
  answers only `byokOrigins` (another `Origin` is refused, not merely left
  without CORS headers) and only calls public https hosts. It forwards only the
  headers it names — `authorization` and `x-opencode-session` — never an
  arbitrary one. The model picker and Settings say the key leaves the browser —
  keep that true.
- **Never rewrite the request prefix.** Providers cache a request by its longest
  common prefix with an earlier one, so anything that changes the *start* of a
  turn's message list throws away the whole cached conversation. The leading
  system message is the instructions and the generated API, and they are pure
  functions of the build: no device, no account, no host. Project notes and
  memory frames are hidden `system` messages appended when they happen and
  replayed in place by `engine_history` (the append-only path); the live hint and
  window context are one trailing frame rebuilt per request. The user's device travels on the user message, the machine that ran a
  tool on its result, so the same prefix is valid on every host. Memory is never
  re-retrieved per turn for the same reason.
  `cache_hit_tokens` in `usage_events` (written by `server/deepseek.mjs`) is how
  to check that a change did not break this.
- **The rest of the model request is shared too.** The message list is
  `hook_engine::history`, and everything else a chat-completions call carries —
  the per-request headers (Hook's attribution, OpenCode's `x-opencode-session`)
  and the body (tools, `tool_choice`, `stream_options`, the reasoning field) —
  is `crates/hook-engine/src/request.rs`. Both transports (`hook-core`'s
  `provider.rs` and `hook-web`'s `model.rs`/`session.rs`) build from it, and the
  server derives the same OpenCode session id (`providers.mjs::opencodeSession`).
  Do not write a provider-level header or body field into one transport: the
  desktop and the tab drifted exactly that way, and an OpenCode model that
  worked in the window answered `400 missing x-opencode-session` in the browser.
- **So is what a product says about a machine.**
  `crates/hook-engine/src/machines.rs` is the one copy of the machine model: the
  device row `machines.list` shows, the sentence for a machine that is unknown or
  offline, "Which machine? a, b", the refusal for a device that cannot host, the
  `[Sent from …]` line a user message carries, the identity frame and the title
  hint. A product implements `Relay::rpc` — the desktop's `StateRelay`, the
  tab's `BackendRelay` — and `RemoteCodeRuntime` turns its answer into an
  `Execution`; `hook-core` re-exports `DeviceView` from it. Hook Web is a
  controller on those rules *and* a machine of its own (`kind: "web"`,
  `can_host: false`), joined with a one-minute ticket from `POST
  /api/relay/ticket` and forwarding `projects.*`, `folders.list` and
  `browser.*` over the relay (`crates/hook-web/src/relay.rs`). Add a sentence
  there, not in a product: two copies is how the desktop, the phone and the tab
  start telling the model different things about the same machine.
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
- **The website offers Microsoft Store and command installation.** hookcode.io shows
  `irm https://hookcode.io/install.ps1 | iex` (and `install-workspace.ps1` for
  Workspace), static files in `public/` copied into `dist-waitlist`. The script
  reads the release index, downloads the installer from the public
  `GET /api/download/windows` route, checks its SHA-256, clears the mark of the
  web and runs it silently for the current user; running the command again is
  how that install updates. `waitlist/WindowsDownload.tsx` pairs each command
  with its product's Microsoft Store button. Store URLs live in
  `waitlist/publicContent.ts`; Android links to Google Play and iOS stays coming
  soon. The header menu is the same for a guest and a signed-in account.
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
  Store product name for the chat app is **Hook Chat** and for the second
  product **Hook Workspace**; both are `storeName` in `scripts/products.mjs`,
  which fills the manifests. The reservations were `HookChat` and
  `HookWorkspace` from 0.6.7 to 0.6.12 ("Hook Workspace" with a space had been
  refused then); "Hook Chat" and "Hook Workspace" were reserved in Partner
  Center's Manage app names on 29 Dec 2026 and set as the dashboard and listing
  names. A rename changes `storeName` and the manifest's `DisplayName`, never
  `Identity.Name`: Partner Center keeps a package's identity, so Hook Chat is
  still `BenTimor.HookCode` with the old Store id and its 0.6.13 updates the
  0.6.12 install in place. The app UI stays Hook, and the data folder stays
  `app.hook.chat`, so a renamed listing reads what the old one wrote. Each
  product's listing id is its own (`[update.store_ids]`), because a packaged
  Workspace that opened the chat app's page would offer an app the reader does
  not own.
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

`README.md` is the landing page; `docs/README.md` is the index, and the deep
reference lives in `docs/`. Read the document instead of guessing.

- The tree, file by file → `docs/repo-map.md`
- The checklist for a change that crosses a boundary → `docs/change-map.md`
- Invariants and architecture → `docs/architecture.md`
- The one agent: loop, `execute_code`, the API, sub-agents, Hook Web →
  `docs/agent-engine.md`
- Developing and installing extensions, their sandbox, tools, commands, hooks
  and permissions → `docs/extensions.md`
- The account, sign-in and what every product shares → `docs/account.md`
- The chat window, Settings and the design system → `docs/hook.md`,
  `docs/design.md`
- Workspace, the phone and the machines list → `docs/workspace.md`,
  `docs/mobile.md`, `docs/machines.md`
- Credits, the model catalogue and your own endpoint → `docs/credits.md`
- What syncs, merges and is refused → `docs/sync.md`
- Memory and imports → `docs/memory.md`, `docs/import.md`
- Local data layout → `docs/data-layout.md`
- Config keys and what is compiled in → `docs/configure.md`
- Releasing, updates and the Store → `docs/releasing.md`,
  `docs/microsoft-store.md`
- The document dialect → `docs/document-markdown.md`; its editor and PDF
  boundary → `docs/change-map.md`
- Pictures → `docs/pictures.md`; the agent asking questions →
  `docs/questions.md`
- Hook Browser: architecture, build record, host, codecs and branding →
  `docs/browser-architecture.md`, `docs/browser-poc-plan.md`,
  `docs/browser-host.md`, `docs/browser-os-decoders.md`,
  `docs/browser-branding.md`; the dev loop is `browser/README.md`
- The account service, proxy, relay and landing page → `docs/server.md`,
  `docs/model-proxy.md`, `docs/relay-protocol.md`, `docs/waitlist.md`
- Tests and the dependency/license rules → `docs/tests.md`, `docs/license.md`,
  `THIRD_PARTY_NOTICES.md`
- Sentry error reporting across the four surfaces → `docs/observability.md`
- The phone and Google Play → `docs/mobile.md`, `play/mobile/README.md`

**Keep docs in sync.** When a change alters commands, config keys, file layout,
data paths, runtime behavior or a user-visible flow, update this file, the
matching document under `docs/` (and `infra/README.md` for server config), and
`docs/README.md` in the same commit. Prefer a pointer to the code over a copy
that will drift. A new section belongs in the right `docs/` file and in
`docs/README.md`, not back in the root README.
