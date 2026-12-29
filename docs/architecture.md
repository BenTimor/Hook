# How it is put together

The crate map, the one agent and its sub-agents, streaming, cancellation, persistence and the window chrome.

![Architecture: four products on shared packages and one Rust core, talking to one account service](assets/architecture.svg)

```
crates/hook-web/src/           Hook in a browser tab: the real loop, a model
  model.rs      over an injected Transport, SSE framing, Capabilities::web()
  sse.rs
  host.rs       the routing table: every API path, answered here, over HTTP,
                or refused with the sentence the model reads
  session.rs    one turn, one store, the memory frame, the model it resolves
  store.rs      what a tab keeps (chats, settings, drafts) -- not a filesystem
  memory.rs     what it remembers, and the frame a chat is told about it
  web.rs        the wasm surface (wasm32 only): boot, send, stop, history
crates/hook-api/src/           the universal API and prompt: no I/O, so a
  lib.rs        browser can build them too. Paths, the .d.ts, the digest test
  schemas/      one file per family: what each tool takes and returns
  prompt.rs     DEFAULT_SYSTEM_PROMPT, then the API it heads
crates/hook-core/src/          the backend every product links
  config.rs     include_str! the TOML, expose typed config
  provider.rs   OpenAI-compatible SSE client + streamed tool_calls, and the
                per-model /models cards: eyes, window, and the model a name
                resolves to
  chatdb.rs     the SQLite layer of the conversation store (chats, message
                rows, order, revs, dirty flags)
  store.rs      the conversation store on chats.db: meta index, tail and
                backward paging, row diffs, pin/delete/restore/search, the
                hook://chat-rows change emitter, pictures
  engine_turn.rs  the desktop half of the engine: provider adapter, host,
                  store write-back, compaction, and the machine book
  local_tools.rs  fs, shell and cwd — host functions, not sandbox powers
  scratch.rs    a conversation's own JSON values and working folder
  turn.rs       the turn driver, streaming, cancellation and compaction's
                entry points; the prompt itself is `hook-api`
  subagents.rs  the `agents.*` functions, child conversations, completion
                notes and parent wakes; the tree and inspector read these chats
  browser.rs    `list_tabs`/`read_page`/`find_in_page`/`wait_for_text`/`browser_fill`/
                `browser_type`/`browser_upload`/`open_tab`/`show_tab`/`screenshot_tab`/
                `run_js`/`browser_cdp`
  browser_run.rs  one script sent to a page over the browser channel
  question.rs   `ask_user_question`, the parked turn and its answer
  pictures.rs   one computed id per picture, its bytes, and the `pictures` tool
  compact.rs    folding a long conversation into a summary: the rules from the
                account, the cut, the agent's own fold, the turn-start hint
  history.rs    `chats.list`/`find`/`read` — the conversations, searchable, and
                the way back into what a fold hid
  slash.rs      the composer's commands (a registry, the parser, the runner)
  tools.rs      tool implementations; hook-api declares them
  preview.rs    the loopback preview server and the remote tunnel's reader
  update.rs     release index, update policy, checksum-checked installer
  settings.rs   projects folder, memory switch, light/dark palette,
                advanced-mode fallback, the personal endpoint and its change
                stamp
  projects.rs   folder scanning, stable account ids, descriptions, containment
  git.rs        bundled git (Windows) or system git, managed config,
                repository preparation
  sync.rs       background sync of conversation rows (v2: meta feed, per-chat
                deltas/windows, row pushes, the v1 reconcile), pictures, projects,
                memory and the personal endpoint
  auth.rs       device flow and the account file shared by every product
  commands.rs   the IPC surface (feature `desktop`: the only Tauri-typed module)
  boot.rs       start(StartOptions): the backend without a window, for both
  events.rs     EventSink — what replaced AppState.app
  rt.rs         the process's tokio handle; rt::spawn needs no reactor
  state.rs      AppState; session.rs the operations IPC/channel/relay share
  lib.rs        Product + Capabilities, the builder a window calls
crates/hook-engine/            the one agent: messages, Model + RuntimeBook,
                               the loop, events, cancellation (no Hook types,
                               compiles for wasm32)
crates/hook-code/              the sandbox: oxc, QuickJS, Host::call, limits,
                               errors, source maps (no Hook tools, wasm32)
crates/hook-api/               the universal API and prompt: no I/O, so a
                               browser can build them too
crates/hook-web/               Hook in a browser tab: the real loop, a model
                               over an injected Transport, SSE framing,
                               host routing, one turn, sync, Capabilities::web()
crates/hook-host/              Hook Browser's host (no Tauri, no window):
                               the same backend, `%APPDATA%\app.hook.browser`
apps/chat/                     the chat product (and Workspace, on macOS)
  src/WorkspaceView.tsx  the Workspace product's own tree, in the chat window
  src/lib/bridge.ts  typed invoke wrappers + app-wide event bus
  src/store/         zustand: chats, per-chat streams, agents, settings
  src/components/    Sidebar, Thread, Composer, AgentBoard, AgentTree,
                     AgentInspector, SettingsSheet…
  src/styles/        this product's layout (the foundation lives in packages/ui)
apps/workspace/                Hook Workspace; `App.tsx` exports the tree the
                               chat window mounts (`onChat`, `windowControls`)
apps/workspace-web/            Workspace in a tab, mounting that same tree over
                               `/api/ws` (workspace.hookcode.io)
apps/web/                      Hook in a tab (chat.hookcode.io): the wasm module,
                               IndexedDB storage, the device flow, sync
apps/mobile/                   Hook on a phone (no local folder; it can drive a
                               host on another machine)
  src/components/    AppHeader, ChatDrawer, Home, Conversation,
                     WorkspaceTasks, PreviewSheet, SettingsSheet
  src/mobile.css     the phone's re-skin of the shared thread and composer
packages/ui/                   tokens.css, window chrome, primitives, SettingsLayout
packages/account/              the account half the two web tabs share
packages/chat/                 Thread, Composer, ChatDock, Markdown, greeting…
  src/preview/       a board, a task, a document, a roadmap and a brainstorm,
                     drawn from preview JSON
packages/markdown/             the document dialect: rules, parser, live
                               editor, export, pictures
packages/sandbox/              the browser half of hook-code's Worker runtime
```

The account service holds the modules every product talks to:
`server/sync.mjs` (cursor, chat merge, project metadata, content-addressed media),
`server/provider.mjs` (the account's personal model endpoint, AES-256-GCM at rest,
metadata and secret on separate routes), `server/workspace.mjs` (projects, boards,
tasks, documents and permissions), `server/pictures.mjs` (the pictures a document
shows) and `server/relay.mjs` (presence, remote commands and live frames).
`server/git.mjs` is still mounted, but project repositories are switched off:
the route answers `git_sync_disabled` until `HOOK_GIT_SYNC=1`. Git is mounted
before any JSON parser because a push is a binary stream.

Details worth knowing:

- **The renderer never sees the key.** All network calls happen in Rust.
- **One agent.** Every turn runs on `engine_turn.rs` over
  `hook-engine`/`hook-code`; there is no JSON loop, no `pi` and no second kind
  of chat. A sub-agent is an ordinary child conversation run by the same engine
  (`subagents.rs`), with a `ChatMeta.agent` for its parent, task and state.
- **A conversation names itself.** It is `Untitled` until the agent's first reply
  calls `set_title` inside its first `execute_code`: the model writes a few words about what the
  conversation is for, rather than Hook deriving one from the user's message
  (and a sub-agent's task saying what the work is about). The
  rule is `Chat::set_agent_title` (clean it up and store it), the answer is
  `tools::title`, and both halves apply it through `Store::update`, on the chat
  as it is on disk — never on a copy loaded earlier, which is what used to
  write `Untitled` back over a name already on screen. Nothing enforces "first
  reply only": the prompt asks for the name there and for a rename only when
  the user asks, so a conversation can always be renamed by asking. Until the
  first reply names it, the request ends with one line reminding the model
  (`title_hint`), and the tool stays in the list for the whole conversation:
  dropping it between turns would change the request in front of the messages.
  A successful rename is announced at once as `StreamEvent::Title` (and a
  `title` frame over Hook Browser's channel, an event in Hook Web), so the
  sidebar and header show the agent's name while the turn is still running
  instead of waiting for `Done`; the closing meta carries the same title.
- **Streaming** arrives on one app-wide `hook://chat` event (user turns and
  agent-woken turns alike); deltas are coalesced per animation frame in the store
  so React re-renders at most ~60×/s, and several chats can stream at once.
- **Cancellation** is cooperative (`CancelToken` → `tokio::select!`), so a
  stopped reply is still persisted with its partial text and `aborted` status.
- **Persistence** is atomic (write temp file, then rename), so a crash can't
  leave a half-written chat, and serialised per chat: `Store::update` holds a
  lock across load → change → save, because a conversation has several writers
  (the reply turn, a tool call, the composer, the sync merge) and a plain
  load-and-save lets the last one put the others' work back.
- **Window chrome** is frameless with a custom titlebar and native rounded
  corners on Windows. macOS keeps its native traffic lights in an overlay title
  bar (`tauri.macos.conf.json`); the Windows buttons are not drawn there and the
  top-left strip is inset for the system controls. The glass surfaces (sidebar,
  composer) are pure CSS — no dependency on OS backdrop materials, so the
  content looks the same on every machine.

---

[Documentation](README.md) · [Hook](../README.md)
