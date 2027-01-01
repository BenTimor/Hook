# The repository map

The detail behind the one-screen tree in [AGENTS.md](../AGENTS.md): what each
crate, app, package and service file is for. Read the section for the area you
are touching. [The change map](change-map.md) is the matching list of
cross-layer recipes, in the order the pieces have to agree.

Contents:

1. [Rust crates](#rust-crates)
2. [Apps](#apps)
3. [Shared packages](#shared-packages)
4. [Design](#design)
5. [The account service](#the-account-service)
6. [The landing page](#the-landing-page)
7. [Hook Browser](#hook-browser)
8. [Scripts, release and the store](#scripts-release-and-the-store)

## Rust crates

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
  "Never rewrite the request prefix" in [AGENTS.md](../AGENTS.md) before touching
  `system_message`,
  `engine_history` or `ensure_memory_frames`. Compaction is the one deliberate
  exception: `compact.rs` folds the older turns into a hidden summary once the
  chat crosses `[compact] at`, and `engine_history` replays from it.
  `emit` is the one way an event reaches the window; for a chat a controller is
  watching it publishes to the relay too, coalesced to one frame per 400 ms.
  Never publish a delta per token: the server closes a host that outruns its
  frame budget, and the frames it missed are never replayed.
- `crates/hook-engine/` and `crates/hook-code/` — the one agent, split in two.
  `hook-engine` owns the message shape, the `Model` and `RuntimeBook` traits,
  the loop, events and cancellation, and `request.rs`: the OpenAI-compatible
  request every product sends — the history serializer, the tool list and body
  (`chat_body`, `tool_schemas`) and the per-request headers (`request_headers`:
  Hook's attribution, OpenCode's `x-opencode-session`), so the desktop transport
  and the tab's cannot drift. It must not name Hook or touch a file,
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
  `machines.rs` is the one machine model every product shares: `DeviceView` and
  the `machines.list` row a product renders, the sentences for a machine that is
  unknown, offline or cannot host, `pick_device` ("Which machine? a, b" for an
  ambiguous name), `origin`/`with_origin` (the `[Sent from …]` line on a user
  message), `Identity`/`identity_frame`/`title_hint`/`context_frame`, and the
  `Relay` trait a product implements (`rpc(host_id, method, params, wait)`)
  with `RemoteCodeRuntime`, `UnavailableRuntime`, `code_run_params` and
  `execution_from_reply` on top of it. `hook-core` re-exports `DeviceView`
  from here and implements `Relay` as `StateRelay`; the tab does it as
  `BackendRelay`.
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
  person's own endpoint first, then Hook's catalogue with a session), whose
  request URL and headers come from `hook_engine::request` with the chat id and
  message id of the turn (`TurnRef`), and the outcome is written back through
  the store.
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
  `relay.rs` is the tab's half of the shared machine model: `RelayState` built
  from the page's relay view, `machines_list` (the relay's devices with the
  tab's own row at the front, and only the tab when signed out), `BackendRelay`
  over the page's `relayRpc`, and `forward_request`/`machine_scoped` for the
  `projects.*`, `folders.list` and `browser.*` calls `host.rs` sends on to the
  machine that owns them instead of answering them in the tab. `session.rs`'s
  `machine_book` keys the tab's own name and id to its local runtime and every
  other device to a remote or unavailable one, and its `send` stamps
  `extra["origin"] = "Hook on Hook Web"` on a user message.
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
  it, an accidental one fails. `src/docs.rs` and `src/schemas/docs.rs` add
  `api.search` (case-insensitive regex over names, descriptions, parameter
  names and the per-function documentation), `api.read` (signature, schema,
  exact result shape, errors, per-machine notes, usage) and
  `extensions.call`. Every schema entry carries a `documentation` object
  (`returns` or per-`action` shapes, `errors`, `notes`) as static data;
  a test fails when a declared function or action has none. The prefix carries only `api::HOT`; extension tools join the
  same searchable registry.
- `crates/hook-core/src/extensions.rs` — installed extensions: manifests,
  discovery/install/enable/remove, QuickJS runtimes on their own threads, the
  permission-checked host bridge, contributed tools/commands/settings/status,
  `tool.before` / `tool.after` / `turn.start` / `turn.end` hooks, and scoped
  storage. Install code in `data_dir/extensions/<id>/`; state in
  `extensions.json`. See `docs/extensions.md`.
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
- `crates/hook-core/src/cleanup.rs` — cleanup steps a turn registers through
  `cleanup.add({ name, code } | { name, fn })` and the machine runs when the turn
  ends: the per-conversation board persisted in `<data>/cleanup.json` (`Step`),
  `host_call` for `cleanup.add/list/remove` (local board or relayed to the machine
  running the turn), `finish_turn` from `turn::finish` (last-registered first,
  once each, own timeout, one failing does not stop the rest, results as a hidden
  system note), `recover` at boot, and `run_remote` through `code.run` with
  `cleanup: true`. See `docs/agent-engine.md`.
- `crates/hook-core/src/local_tools.rs` — `fs` (read/write/edit/list/stat/mkdir/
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
  way to grep (path/line/text, `filesSearched`, `truncated`). `fs.edit` changes
  a file by the piece: exact anchors, one edit or several in order, refused with
  the near-miss lines when an anchor is missing or ambiguous, written through a
  temporary file beside it with the mode kept, and `ifUnchangedSince` (the
  `modified` stamp) refusing an edit over someone else's write.
- `crates/hook-core/src/scratch.rs` — `scratch.set/get/list/delete/clear/dir`,
  the conversation's scratch store (`scratch/<chat id>/values.json` and
  `files/`): device-local and unsynced like `cwd`, 64 KB a value, 1 MB and 200
  keys a conversation, removed by `Store::delete` with the chat. A sub-agent is
  its own conversation and inherits nothing. Hook Web refuses it with
  `NO_SCRATCH`; the phone refuses the whole local family.
- `crates/hook-core/compact.rs` — folding a long chat into a summary: the token
  estimate (over the stored chat and over the request body), `Rules::resolve`
  (the account's switches against this model's window — the one its `/models` card
  published, else `[compact] window`, else `[coding] context_window`, 1M by
  default), the share-of-window test,
  the cut (a user turn, or an assistant round when the conversation is one long
  turn, so no call is separated from its result and nothing is ever refused for
  being early), the turn-start hint above 30% suggesting the agent consider
  folding itself, the summary request, and
  the hidden `role: "compaction"` message both folds write — Hook's own in
  `run`, the agent's in `apply`, which marks it `by: agent` (a /compact the
  person asked for is `by: user`). `looks_like_overflow` names the
  refusals a window smaller than the estimate produces, and `engine_turn` folds
  the chat once a turn has failed that way so the next attempt fits. The
  message sits where the cut happened and is the one place the request prefix is
  rewritten on purpose; `engine_turn::engine_history` replays from it and starts every
  request with its summary. `context_start` is the single definition of "what
  the model still sees" — images and memory frames use it too.
- `crates/hook-core/src/slash.rs` — the composer's commands: the registry
  (`COMMANDS`), the parser, and the runner. `slash_commands` sends the list to
  the window (empty unless advanced mode), and `send_message` intercepts a message
  that parses, so typing a command the menu hides is impossible.
- `crates/hook-core/src/history.rs` — the conversation's own history:
  `chats.list` (newest first, paged, title filter), `chats.find` (a regular
  expression over the messages, the titles or both, all chats or the ids named)
  and `chats.read` (one chat, paged, or exact message ids). It reads the store,
  not the request, which is why a folded conversation is never lost: compaction
  hides messages from the request and leaves the file alone. Hook Web has its
  own copy over the tab's store (`crates/hook-web/src/store.rs::chats`), where
  the pattern is a plain substring because a page has no regex engine.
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
  in. The execution's deadline reaches the wait: when it passes first the card
  expires at once and the tool result says the question was not answered. An
  agent that cannot continue asks at the end of its turn instead, with a fenced
  `question` block inside its message (`packages/chat/src/chatQuestions.ts`).
  `docs/questions.md` is the whole story.
- `crates/hook-core/src/browser.rs` — reading a tab, from anywhere, and doing
  something to it. A page belongs to a machine, so the browser tools are machine
  operations like the agent ones and take a `machine`; the machine with the
  browser answers. `BrowserTasks` is that machine's half: the browser is a
  *client* of the channel, so the host leaves a task in this queue
  (`GET /browser/tasks`, `POST /browser/tasks/<id>`) and waits, and the browser
  polls it, runs it in its own process and answers. Only what a tool asked for
  crosses the wire — never a whole page — and slicing and searching happen on the
  machine that owns the tab. `list_tabs`/`read_page`/`find_in_page` are the fixed
  vocabulary for reading; `wait_for_text` waits in the page on the same composed
  text; `browser_fill` replaces a field's whole content (an input's value, or
  a contenteditable through the editing pipeline so newlines are real breaks),
  `browser_type` types into it character by character after what it holds, and
  `browser_upload` puts local files into a file input (upload through one
  attached CDP session); `open_tab`/`show_tab`/
  `switch_tab`/`close_tab`/`navigate` are the strip, and normal open/close/switch
  are protocol calls (`Target.createTarget`, `Page.close`, `Page.bringToFront`,
  `Page.navigate`) because a tab is the browser's to draw — `hidden: true` keeps
  a profile-owned WebContents out of the strip until `show_tab` inserts it;
  `screenshot_tab` captures the named tab with `Page.captureScreenshot` and
  returns the PNG base64, which `turn::screenshot_tab` saves into the
  conversation as a picture message (the model sees it, the user sees what it
  looked at); `run_js` evaluates a script with `AGENT_RUNTIME`
  (`resources/browser-agent.js`, installed into the page as `__hook`: shadow-DOM
  snapshots, top-layer dialogs, fill and per-character type, wait, state) and
  `browser_cdp` sends one raw DevTools protocol command, so a new capability is
  a change here and not a new tool. A tab blocked by a JavaScript dialog is
  named in `browser.tabs` and refused at once with the dialog's sentence, and
  `browser_cdp Page.handleJavaScriptDialog` answers it through the browser's own
  dialog manager (`browser/dialog/hook_dialog.cc`, patch 0032). Both keep the relay's 60-second RPC budget in mind: `CDP_WAIT` is 50s and
  a script is stopped at 40. `Capabilities::browser`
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
  `docs/relay-protocol.md` is the contract; `docs/machines.md` is the
  user-facing half.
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
- `crates/hook-core/src/observability.rs` — Sentry error reporting for every
  product's backend: the DSN per product, `init` (called once from
  `boot::start`), the account subject or anonymous install id as the user id,
  `report` for the few explicit failure points, and the `before_send` scrub that
  keeps events free of request data and content. See [Error reporting](observability.md).
- `crates/hook-core/src/auth.rs` — device flow, the shared
  `account.json` under `lib.rs::shared_dir()`, per-product mirrors, git-token
  rotation,
  and the account side of the account state: the plan label, the account-wide
  cloud-sync switch and the shared advanced-mode preference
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
  no rows yet, and nothing holds the lock across an `await` or re-enters the
  store from inside a change. Conversations live in `chats.db` (SQLite, see
  `chatdb.rs`): the list reads only the chat metas; a save diffs and writes only
  the message rows it changed; `tail`/`page_before` read the newest page and
  pages backwards; `apply_window`/`apply_delta` store what the account sent.
  Every local change to rows, order or meta is emitted as `hook://chat-rows`
  (`Store::on_change`, wired in `boot.rs`), so an open window applies the delta
  in place instead of reloading the chat. Rows are stored as canonical JSON
  (sorted keys) — the account's manifest hash is taken over them.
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
  `documentZoom.ts` is the reader's zoom of a document — the step ladder, the
  wheel/pinch accumulator and the localStorage setting — never part of the
  document's Markdown; `DocumentEditor` applies it as CSS zoom on the editor
  and `paged.ts` measures page heights at that zoom.
- `crates/hook-core/src/{provider,import,update,reports}.rs` — SSE client
  (`ProviderTarget` resolves each turn to Hook's proxy or the user's own
  endpoint), the ChatGPT/Claude export readers, the release index and update
  policy, AI reports.
- `crates/hook-core/src/{provider_import,provider_oauth}.rs` — the read-only
  local provider scan behind `provider_imports` ("Import from this computer")
  and the OpenRouter OAuth PKCE flow (`provider_openrouter_*`), with
  `packages/chat/src/providerCatalog.ts` (presets), `openrouter.ts` (headless
  browser/phone exchange) and `ProviderNeeded.tsx` (the disabled-chat banner).
- `crates/hook-core/src/commands.rs` — the whole IPC surface.

## Apps

`apps/chat` is **Hook**: one desktop app with two spaces, Chat and Workspace,
switched by the app rail at the leading edge of the window. `apps/workspace` is
the Workspace UI that app mounts (its old standalone desktop shell is retired
from releases — `--product workspace` still builds it by hand);
`apps/web` and `apps/workspace-web` are the same surfaces in a tab;
`apps/mobile` is the phone.

- `apps/chat/src/App.tsx` + `apps/chat/src/store/useShellStore.ts` — the window
  frame: `.app-frame` (the window card, tokens.css) holds the `AppRail` and the
  two `.space` containers. A space that was visited stays mounted; the hidden
  one is `visibility: hidden` + `inert` (`.space[data-hidden="true"]`), so
  switching keeps the open document, its caret, the draft and the scroll. The
  open space is remembered (`hook.shell.space`); Cmd/Ctrl+1 and +2 switch.
  `packages/chat/src/shell/AppRail.tsx` is the shared, prop-driven strip: the
  spaces on top, Settings and the account disc at the bottom. Settings is the
  one `SettingsSheet` of the window (Workspace's `WorkspaceSettings` is skipped
  when the host hands it `onOpenSettings`), and the account disc opens it on
  Account & Credits. The rail is the window's drag region on Windows and clears
  the traffic lights on macOS (`window.css`).
- `apps/chat/src/WorkspaceView.tsx` — the Workspace space. It imports
  `Workspace` from `apps/workspace/src/App.tsx` (boards, documents, properties,
  templates, the editor and its store), passes the chat window's auth,
  `windowControls={!isMac}`, `embedded` (the root is `.ws-space`, no second
  window card and no second Settings) and `onOpenSettings`. The chat app imports
  the Workspace stylesheet in `main.tsx`; the classes are namespaced except the
  shared `.shell`/`.ws-space`, which only repeats the same flex layout. The
  chat's product source hash includes `apps/workspace/src`, because that source
  is part of the chat installer.
- `apps/chat/src/lib/bridge.ts` — typed `invoke` wrappers and app-wide events
  (`hook://chat`, `hook://agents`, `hook://preview`, `hook://auth`,
  `hook://sync`, `hook://import`, `hook://update`).
- `apps/chat/src-tauri/tauri.{windows,macos}.conf.json` — the platform overrides
  of `tauri.conf.json`. Windows keeps the frameless custom chrome and bundles
  MinGit; macOS sets `app`/`dmg` targets, keeps native traffic lights as an
  overlay title bar, and bundles only the engine (system git). `main.tsx` marks
  the page `data-platform="mac"` so the chat CSS hides the Windows buttons and
  leaves the top-left to the system; `lib.rs` handles Dock reopen and the
  menu-bar tray. Workspace has its own `tauri.macos.conf.json` for the native
  macOS bundle; the phone has only `tauri.conf.json`.
- `apps/chat/src/store/useChatStore.ts` — all chat state; coalesces stream deltas.
- `apps/workspace/src/App.tsx` — `Workspace` is exported and takes
  `windowControls` (false on macOS, where the system traffic lights are the
  window's own), `embedded` (inside Hook's frame), `onOpenSettings` (the host's
  one Settings) and, for a hand-built standalone window, `onChat` (the old Chat
  row at the top of its rail, no longer passed by Hook). `workspace-web` /
  `apps/workspace` pass none of the embedded props and draw their own
  `.shell`.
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
- `apps/web/` — Hook in a browser tab. **It draws what the desktop draws**:
  `packages/chat/window.css` (the chat product's own stylesheet, which the window
  loads too) plus `packages/chat/src/shell/` — `ChatRow`, `ChatList`, `Hero`, prop
  driven over a `ShellChat` — and `@hook/ui`'s `SettingsLayout` over the shared
  `packages/chat/src/settings/` pages and sections for Settings. A
  tab with its own frame is a second product, and it looked like one. Everything
  that decides an answer is `crates/hook-web` compiled to wasm. The page's half is
  a handful of small modules: `lib/storage.ts` (one IndexedDB store, one key per
  document), `lib/api.ts` (the service root and the in-memory bearer token),
  `lib/relay.ts` (the tab's relay socket: the device id `web_…` kept in
  `localStorage` so one browser profile is one device, `POST /api/relay/ticket`,
  `hello` as `kind:"web"`/`name:"Hook Web"`/`role:"controller"`, presence
  view, and `rpc` answered as a promise — the page's half of
  `hook-web::relay`), `lib/sandbox.ts`
  (`new Worker(new URL(...))`, the one form Vite can bundle), `lib/sync.ts` (when
  a cycle runs: boot, after a turn, after a write, on focus — never a timer) and
  `lib/session.ts`, the single seam where Rust is told what the page has.
  `public/wasm/` is generated by `pnpm web:wasm` and not committed;
  `lib/engine.ts` declares the surface the page may call, so a typecheck never
  needs a build. The shared browser session is resolved before WASM starts. A
  session change reloads the tab into its account-specific store. What only a
  tab has sits in `App.tsx`'s frame: the guest's Sign in with Google is the
  pane header's top-right button (`components/SignInButton.tsx`, hidden while
  Settings is open) and the rail ends with `@hook/ui`'s
  `InstallCta` to `hookcode.io` in a new tab — `docs/design.md` has why.
  **A signed-in tab syncs like any other device**:
  `crates/hook-web/src/sync.rs` speaks the same sync v2 routes as hook-core
  (meta feed, per-chat window/delta, row pushes, tombstones, memory), keeping
  each chat's revision and dirty rows in its KV store
  (`chat/<id>/sync`), and the account's advanced mode and personal endpoint are
  adopted from `/api/auth/me` and `/api/account/providers/secret`.
  That is why `hook-web::store::Chat` is the *desktop's* document — `{meta,
  messages}`, camelCase, `status` on a message — and why it keeps the fields it
  does not draw (`#[serde(flatten)] extra`): a tab that invented its own shape,
  or dropped what it could not model, cannot merge safely with a desktop.
  `packages/account/` is the account half both tabs share: Google browser sign-in,
  the in-memory API token, and the HTTP client that keeps the response status.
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
- `apps/mobile/` — Hook on a phone. One shell (`AppHeader` + `ChatDrawer`),
  three views (a new chat, a thread, the Workspace task list) and the sheets
  (preview, settings) and anchored attachment/chat-action menus, with `mobile.css` as the phone's
  chrome. Before the shell, `Onboarding.tsx` owns first-run sign-in and the
  shared provider stages over `@hook/chat/onboarding`.
 `useMobileAppearance` synchronizes the web palette metadata and the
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

## Shared packages

The packages every product builds its surface from.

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
  `QuestionItem.tsx` is the mid-turn question card: its own thread block in both
  views (radio list, checkboxes, free text, a note per question, one Submit),
  because the turn is parked on it. `InlineQuestions.tsx` draws the end-of-turn
  `question` blocks inside the last turn's message (static on older ones), with
  the picked answers kept in `questionDrafts.ts` for the `Answers` chip and the
  `Send answers` button — see `docs/questions.md`.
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
  shared `MessageImages`/lightbox. Workspace uses the same image read/open/save
  commands and `pick_paths` file/folder picker as Hook Chat. `send` passes the
  images and paths to `send_message`, and restores the draft and attachments
  if sending fails. Retry on the latest reply calls `regenerate` in place.
  `ChatTransport.models` / `chooseModel` enable the shared `ModelPicker` in
  Workspace's dock: personal providers and Hook's priced catalogue, with the
  same `set_chat_model` / `set_model` commands as the chat app. Hook Browser's dock
  supplies them too, from its own host over the channel (`GET /models`,
  `POST /chats/<id>/model`, `POST /model`; `session::save_chat_model`), and the
  browser's own Settings page (`chrome://hook-settings`, `browser/ui/settings.tsx`)
  sets its preferences and account through the same channel. `CodeBlock` wraps
  Shiki's HTML in a TrustedHTML policy (`hook-code`) because a chrome:// page
  refuses a plain string assignment to innerHTML, which took the whole dock down
  with it. The conversation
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

## Design

One design system, one source of truth. [Hook appearance](design.md) explains
the roles; the tokens below are the values.

- `packages/ui/src/tokens.css` — the design foundation (tokens, base elements,
  window chrome, prose, buttons/inputs). Every product imports it first.
- `packages/ui/src/SettingsLayout.tsx` - the two-pane Settings shell every
  product shares: grouped categories on the left, one page on the right, and the
  chosen page remembered in `localStorage`. A host supplies the pages and a
  `storageKey`; account, sync and model behaviour stay in the product.
- `packages/ui/src/observability.ts` — the web frontends' Sentry setup
  (`@hook/ui/observability`): `initErrorReporting` with the project's DSN,
  release, environment and scrub, and `reactRootOptions` for React 19 render
  errors. `docs/observability.md` has the rule.
- `packages/chat/src/settings/` — the one Settings page directory
  (`pages.tsx`: groups, labels, icons, descriptions and order for General,
  Conversations, Account & Credits, Models, Memory, Data & Sync, Devices &
  Projects, Extensions and About) and the section components every product
  draws (`sections.tsx`, with `settings.css`). Hook Chat, Hook Web and Hook
  Workspace pass their backend adapters for the same pages instead of each
  keeping a second set of markup; the phone presents the same names as an
  index.

## The account service

- `server/plans.mjs` — what is left of plans: the two refusals that are not about
  money — `syncRefusal` (the account-wide switch, still read by `sync.mjs`,
  `git.mjs`, `provider.mjs` and the proxy) and `remoteRefusal` (the same switch
  for the relay) — plus `planOf`, the label. Nothing new belongs here: the
  entitlement is **credits**, in `server/credits.mjs` (the ledger, the balance,
  `creditRefusal`, `GET /api/credits`; enforcement behind `HOOK_CREDITS=enforce`)
  and **the model catalogue**, in `server/providers.mjs` + `server/providers/*.json`
  (one file per provider: upstream, key env, models, and prices with peak /
  off-peak and cache rates). A model with no published price is refused for
  metered use rather than billed at a guess. `server/events.mjs` accepts the
  client-side analytics kinds the proxy cannot see (personal endpoint, quota
  refusal, sync switch), for signed-in accounts and — through
  `POST /api/events/anonymous` into `anonymous_events` — local-only computers
  and browser guests, with no account row.
- `server/cors.mjs` — cross-origin access for the web product, which is the only
  client that lives in a browser: `WAITLIST_ORIGIN`, `https://chat.<site>` (where
  the tab is served, so a deployment need not repeat its own domain),
  `HOOK_WEB_ORIGINS` (comma list) and the tab's dev server when the site is local.
  In production the tab is same-origin anyway: `infra/chat.caddy` proxies `/api/*`
  to the container, and `apps/web`'s service root is the page it is on.
  `byokOrigins` is the same list plus `https://workspace.<site>`, for the relay
  below; `localDeployment` says whether the site is loopback (a dev box).
  `server/web-account.mjs` has a separate credentialed allowlist for exchanging
  the site's browser session and passing a homepage prompt to Chat.
- `server/byok.mjs` — Hook's BYOK relay (`byok.hookcode.io`, and `/api/byok` on
  the main site): `POST /v1/chat/completions` and `GET /v1/models`, with the
  endpoint's URL in `x-hook-upstream` and the person's own key in
  `authorization`, forwarded verbatim and streamed back byte for byte, plus
  `x-opencode-session` by name (OpenCode refuses a request without it; a cookie
  or any other header a page sends is not forwarded). No account and no
  credential of ours — it exists because a browser tab cannot read most
  providers' answers (their CORS policy refuses our origin). Only `byokOrigins`
  may call it (any other `Origin` is refused, not merely left without headers),
  it only calls public `https` hosts (a local deployment may call loopback; no
  redirects are followed) and it rate-limits per address. The key is never
  logged, stored or put in an error message.
- `server/errors.mjs` — Sentry error reporting for the account service
  (`hook-server`): the DSN and its override, a small envelope client over
  `fetch`, and `installProcessHandlers` for uncaught exceptions and unhandled
  rejections. Quiet outside a production container and in tests. See
  [Error reporting](observability.md).
- `server/platform.mjs` — mounts signup (the `waitlist_signups` row and its
  `/api/waitlist` routes keep that name; signing up creates an approved `free`
  account, and a first native Google sign-in does too, so there is no waitlist
  and `revoked` is the only status that keeps someone out), device login, the
  release index, sync,
  git, events, devices, the preview ticket route and the model proxy under
  `/api`. Its only download route is the public `GET /api/download/windows`,
  the installer behind the website's install command, which serves the file the
  published index names and nothing else. `/git`
  is mounted but answers `git_sync_disabled` until `HOOK_GIT_SYNC=1`
  (`server/git.mjs::gitSyncEnabled`).
- `server/devices.mjs` — the account's machine registry (`GET/PATCH/DELETE
  /api/devices`) and the in-memory presence map.
- `server/relay.mjs` — the WebSocket hub at `/api/relay`: host/controller
  connections, presence, RPC routing, per-chat fan-out, preview frames. A
  browser tab cannot set the handshake's headers, so it joins with a ticket
  (`?ticket=…`, verified by `verifyTicket` in `onUpgrade`) and is a
  `kind: "web"` controller that never hosts.
- `server/relay-ticket.mjs` — the one-minute ticket `POST /api/relay/ticket`
  (`server/platform.mjs`) issues to Hook Web: an HMAC with
  `WAITLIST_SESSION_SECRET` over the account subject, the device id and the
  expiry. The relay verifies it with the same function.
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

## The landing page

- `waitlist/LandingPage.tsx` — the one-screen landing hero, with a public
  Download link to Microsoft Store (the listing id comes from
  `release.config.json`). `waitlist/Waitlist.tsx` puts Google sign-in/sign-up
  in the header beside Info, separate from downloading.
  The Workspace link opens `/workspace` (`waitlist/WorkspacePage.tsx`), its
  one-screen product page with screenshots from `msix/workspace/store/screenshots/`
  and a Microsoft Store link built from the Workspace product id.
  The Mobile page moves the device animation to `/mobile` and shows the upcoming
  iOS and Android listings. `waitlist/SyncScene.tsx` draws a monitor and a
  phone standing square to the reader, both showing a real screenshot of the
  app (`waitlist/scene/*.jpg`, cut from `docs/assets/`). A message leaves the
  desktop's chat, shrinks on the way over and becomes the message the phone
  already shows; the answer flies back the other way. Both legs run on the Web
  Animations API and land on fixed devices. The screens face the reader
  directly to keep the screenshots sharp. The monitor's stand
  is drawn, not a photograph (`PcStand`): a slim neck in the frame's dark
  metal on a flat plate, hanging below the chin so nothing of it is ever on
  top of the screen.

  `waitlist/LandingChat.tsx` starts a new browser conversation. The text is kept
  in the landing tab through Google sign-in and passed to Chat through a
  short-lived, one-time id bound to the same browser session.

  `waitlist/ModelRail.tsx` runs a continuous marquee of
  open-weight models.
  `waitlist/publicContent.ts` holds the public product facts, setup steps and
  FAQ. `waitlist/prerender.tsx` uses those facts to render the site, JSON-LD,
  sitemap and llms.txt at build time. `public/robots.txt` carries crawler policy.
  `waitlist/content.json` holds the shared onboarding copy and interest definitions.

## Hook Browser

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
  upstream files that survive a rebase, and `tools/{sync,build,bundle,verify,patch,smoke}.mjs`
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
  toolbar button, and `0031-windows-identity` the Windows identity the installer
  registers — `Hook Browser` in Default Programs, the `HookHTML`/`HookPDF` ProgIDs,
  the `hook-browser` scheme — which is what let the default-browser prompt come
  back on: `0020-not-default-yet` is gone, and the installer writes the registration
  (and removes it on uninstall). **Nothing there was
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
  `browser/ui/webui/hook_settings_ui.*` is `chrome://hook-settings` (the Hook
  entry in `chrome://settings`, patch `0027`, opens it; patch `0026` hides the
  AI in Chrome settings section) and `browser/ui/settings.tsx` draws the shared
  Settings pages there on `resources/settings.html`,
  `browser/ui/webui/hook_newtab_ui.*` is the New Tab page (a new tab is ours via
  `ChromeUINewTabURLAsGURL`, patch 0009; patch 0029 is the address bar's side of
  it: a new tab focuses the omnibox and hides the URL, as an NTP does; its
  greeting is the generated copy of `packages/chat/src/greeting.ts`),
  `browser/service/hook_service.cc` is the task poller (one per profile,
  started at browser startup by
  `browser/startup/hook_extra_parts.cc`, patch 0021 — not by a page, because a
  read has to work with the side panel closed), `browser/tabs/hook_page.cc` reads
  a tab's visible text in an isolated world (with a 12-second reply timeout so
  a frozen tab cannot outlast the host's wait), `browser/cdp/hook_cdp.cc` attaches
  a `DevToolsAgentHost` to a tab and answers exactly one protocol command (the
  browser process is the only place a page can be driven from; nothing listens on
  a port), `browser/dialog/hook_dialog.cc` describes and answers the JavaScript
  dialog blocking a tab (`alert`/`confirm`/`prompt` through
  `TabModalDialogManager`, `beforeunload` through `AppModalDialogQueue`), and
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
  `browser` product, and the browser's own descriptor file), `--dialogs` for a
  tab's JavaScript dialog (named in `browser.tabs`, refused at once, answered by
  `Page.handleJavaScriptDialog`, and an in-flight `alert()` command cancelled
  with the dialog named), and `--channel`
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

## Scripts, release and the store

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
  AppData** ([Where the data lives](data-layout.md)), and `scripts/msix.test.mjs`
  keeps it that way. The display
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

---

[Documentation](README.md) · [Hook](../README.md)
