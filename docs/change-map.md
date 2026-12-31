# The change map

Changing one side of a boundary is the most common way to break this repo.
Each entry below is the checklist for one kind of change: the files that have to
agree, in the order they have to agree. Find the entry before you start, not
after. The file-by-file detail is in [the repository map](repo-map.md).

Contents:

1. [Workspace](#workspace)
2. [The IPC surface, PDF and native sign-in](#the-ipc-surface-pdf-and-native-sign-in)
3. [Documents and the formatted editor](#documents-and-the-formatted-editor)
4. [The chat surface and the agent's view](#the-chat-surface-and-the-agents-view)
5. [Credits, models and providers](#credits-models-and-providers)
6. [The account lifecycle](#the-account-lifecycle)
7. [Agent functions, questions and memory](#agent-functions-questions-and-memory)
8. [Remote machines, the browser and a new product](#remote-machines-the-browser-and-a-new-product)
9. [Pictures](#pictures)
10. [Import, sync identity and a turn that never answers](#import-sync-identity-and-a-turn-that-never-answers)
11. [The phone](#the-phone)
12. [The landing page, design and reports](#the-landing-page-design-and-reports)
13. [Release, the Store and dependencies](#release-the-store-and-dependencies)

## Workspace

- **Workspace account settings:** the rail ends with Settings; sign-out and
  the prepaid balance live in `WorkspaceSettings.tsx` under Account & Credits.
  The product's bridge calls the shared `credits_balance` IPC command used by
  Hook Chat, with a browser-preview balance. Sign-out is passed back to
  `Workspace` so standalone and embedded products update their auth state.
  The page directory and sections are `packages/chat/src/settings/` — the same
  components Hook Chat and Hook Web render; Workspace only supplies the
  `bridge.ts` adapters (and `apps/workspace-web/src/web.ts` answers them over
  the account's HTTP routes).

- **Project overview:** `apps/workspace/src/components/ProjectHome.tsx` is the
  complete searchable library for all five item types. `lib/projectOverview.ts`
  follows the sidebar tree order and builds folder paths; `lib/projectShortcuts.ts`
  keeps personal favorites/recent history on this device, including legacy
  board/document shortcuts. Favorite order is personal; folder moves use the
  shared `moveTreeItem` operation. See `docs/workspace.md` for the flow.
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
  `hook_engine::machines::identity_frame` (called from `turn.rs`; name,
  address, subject and plan, in the trailing context frame — never in the cached
  instructions) → the Workspace window's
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

## The IPC surface, PDF and native sign-in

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
  `waitlist_signups` row gets an approved one there; a revoked row stays
  refused. The Android OAuth client
  (package `app.hook.mobile` + the SHA-1 of the signing key) must exist in the
  same GCP project as the web client, or Google refuses to show the sheet; the
  server hands the client id to the app so nothing is baked into a build.

## Documents and the formatted editor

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

## The chat surface and the agent's view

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
  filesystem to point at. The folder half is compiled out there as well:
  `pick_folders` is `#[cfg(desktop)]` in `tauri-plugin-dialog`, because there is
  no `rfd` backend for Android, so `pick_paths` answers a folder request on a
  phone with an error. That gate is what lets `crates/hook-core` build for
  Android at all. Nothing on disk is copied or uploaded: a path is a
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
  page, and a single newline is a line break. Both read views and chat replies
  run `normalizeContainerFences` (`packages/markdown/src/fences.ts`) before
  parsing: same-length nested fences — a `:::rtl` wrapped around a
  `:::warning[…]` — pair one closer per block (`closesCount`, shared with
  `live.ts`) and the outer fence grows the colon it needs; clear markdown and
  protective extra colons are left untouched, and a stray closer stays literal. Only a reply goes through it: a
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
- **A compaction preference or the fold itself:**
  `server/api.mjs` (`compact_auto`/`compact_at`/`compact_self` columns) →
  `server/auth.mjs` (`compactAuto`/`compactAt`/`compactSelf` on `publicUser`, and
  the `/api/auth/preferences` validation, where `null` clears) → `auth.rs`
  (`StoredSession` fields, `compact_preferences`, `set_compact_preferences`) →
  `sync.rs::refresh_account` (seed a device that chose something, cache the
  account's answer) → `settings.rs` (the signed-out fallback) →
  `state.rs::compact_preferences` (the one answer every caller reads) and
  `state.rs::compact_rules` (that answer against one conversation's model) →
  `compact::Rules` → `commands.rs` (`SettingsView`, `set_compaction`) →
  `bridge.ts` / `types.ts` / `mock.ts` → the settings in the store →
  `SettingsSheet.tsx` (chat) and the phone's sheet. The three travel together
  because a threshold with the automatic fold off is a number nothing reads.
  `[compact] enabled` stays the build's kill switch and `[compact] at` the
  default for an account that never chose; a personal endpoint measures against
  its own window, which is why `compact::window` is byok-aware.
  The agent's own fold is the one path that writes history *during* a turn:
  `context.compact` in `schemas/history.rs` → `EngineHost::call` →
  `compact::apply` → `Host::take_rewrite` → `hook-engine`'s loop rebuilds from
  `TurnInput::reload` and drops the round. Do not make it write the store without
  the rebuild: the engine's history is in memory until the turn ends, and a fold
  that only takes effect next turn does nothing for the run that needed it.
  `chats.find`/`chats.list`/`chats.read` are the other half: they are why the
  fold is safe, and they must keep reading the store rather than the request —
  a compaction hides messages from the request, never from the file.
  The automatic fold mid-run rides the same rebuild: `engine_turn.rs` gives
  `hook-engine` a `TurnInput::before_round` hook (`RoundHook` / `RoundUpdate`)
  that checks `compact::wanted_at` against `EngineSink`'s live meter, runs
  `compact::run` with `announce = false`, and returns `reload: true`; the
  engine rebuilds from `TurnInput::reload`, drops the accumulated rounds and
  emits a fresh `Round`, where `EngineSink::checkpoint` re-anchors after the
  marker, keeps the rows the plan kept and reseeds the meter. A turn whose last
  answer crossed the mark calls `turn::kick_auto_compact` after `finish`. The
  near-threshold reminder is `compact::ReminderState` (ten points before the
  fold, once per crossing, silent when auto or self compaction is off) sent as
  `RoundUpdate::trailing` for one request only — never stored.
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
- **Steering a running turn and background jobs:**
  `hook-engine`'s `Steer` inbox (`steer.rs`) is in `TurnInput::steer`; the loop
  races each model round and each script against it (`StopReason::Interrupted`
  for a cut stream, `Host::background(spec, run, stop)` for a script still in
  flight) → `hook-core`'s `state.steers` (`TurnSteer`, registered and removed by
  `engine_turn::run`) → `engine_turn::steer` (writes the row with
  `turn::push_mid_turn` and pushes the engine message) ← `commands::send_message`
  and `session::send_chat_message` when the chat is busy → `jobs.rs`
  (`JobBoard`, `JobHandle`, `start`/`finish`/`deliver`, `jobs::call` for the
  `jobs.*` host functions) → `StreamEvent::Jobs` → `commands.rs`
  (`list_jobs`/`stop_job`/`stop_all_jobs`) + `generate_handler!` →
  `bridge.ts`/`types.ts`/`mock.ts` → `useChatStore` (`jobs`, `stopping`) →
  `packages/chat/src/JobsPanel.tsx` (above the composer in `apps/chat/App.tsx`).
  A host that cannot keep a script running answers `supports_background` false and
  `host.rs` in `hook-web` refuses `jobs.*`; every universal-API path needs its
  answer there. `schemas/jobs.rs` defines the four functions; `format_execution`
  is exported from `hook-engine` so a job's note reads exactly like its tool
  result would have. Stop is `commands::stop_stream`: local token first, relay
  only in a background task.
- **Cleanup code at the end of a turn:** `schemas/cleanup.rs` defines
  `cleanup.add`/`list`/`remove` (`hook-api`'s `FIXED` + `HOT`) → the
  wrapper (`hook-code/src/wrapper.rs`) turns a `fn` into its own source text →
  `EngineHost::call` (`engine_turn.rs`) routes `cleanup.*` to
  `cleanup::host_call` → `cleanup.rs`: the board (`state.cleanup`,
  `<data>/cleanup.json`), `finish_turn` called from `turn::finish`,
  `recover` from `boot::start`, and the relay side (`remote.rs`'s
  `cleanup.register`/`list`/`remove` plus `code.run`'s `origin`/`cleanup`
  params from `hook-engine`'s `CodeRunRoute`). A step runs through
  `local_runtime` and `cleanup_host` with `Route::Running`; Hook Web answers
  `cleanup.*` with `Answer::Refused`.

## Credits, models and providers

- **Entitlement change:** there is one entitlement and it is **credits**
  (`server/credits.mjs`), not a plan. `server/plans.mjs` is only the
  account-wide sync switch now; the old free-plan gates (sync, remote control,
  the relay, coding agents, the 24-hour message window, the daily picture
  window) are gone, and `plan` is a label recorded on `usage_events` and
  `client_events` that nothing branches on. Do not reintroduce a gate on it: if
  something must be paid for, it goes through `creditRefusal`, and if it must be
  counted, it is a ledger row. The one exception is `PICTURES_PLANS` in
  `server/images.mjs` — a pictures rollout switch on the `free` label, to be deleted
  when pictures launch for everyone. It is not a tier and must not be joined by
  a second one.
  The pieces a change here touches: `server/plans.mjs` (`syncRefusal`,
  `remoteRefusal`) → `server/{sync,provider,git,devices,relay,preview-tunnel}.mjs`
  (the callers) → `auth.rs` (`plan`, `cloud_sync`) → `sync.rs` (`policy_for`,
  the minute `/me` poll, `SyncView.available`/`reason`) → `provider.rs`
  (`ProviderTarget`) → `settings.rs` (the personal provider) → `commands.rs` +
  `generate_handler!` → `bridge.ts` / `types.ts` / `mock.ts` → `SettingsSheet`
  (every product) and `ChatRow`'s cloud mark. The server enforces; the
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
  `--credits-add` → `docs/credits.md`. A balance is a sum of integer micro-USD
  rows, never a column; a model with no published price is refused, never billed
  at a guess; and the prompt plus the model's **whole output ceiling** is the
  minimum a request may start with. Enforcement is off until `HOOK_CREDITS=enforce`
  (`HOOK_CREDITS=enforce ./scripts/deploy-waitlist.sh`, which recreates the
  container because the proxy reads it at boot), so deploying the code never stops
  a deployment that has not handed out credits. Pictures are not metered because
  they are not sold: `PICTURES_PLANS` in `server/images.mjs` is a rollout switch
  that answers the `free` label with "coming soon" and serves everyone above it,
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
  shared by every product; each product supplies its store and bridge, plus the
  optional `openUrl`, `openRouter`, `scanImports` and `onContinue`
  capabilities. Onboarding opens on Import from this computer when the scan
  finds something (rows toggle Select/Selected, with separate Import selected
  (N) and Import all (N) buttons), and a successful import calls `onContinue`.
  Add my own provider switches to the manual setup, also shown when the scan
  is empty. There, Connect with OpenRouter appears above a divider and a searchable
  preset grid with six initial choices. Manual saves keep setup open until
  Continue calls `onContinue`. Settings shows the same pieces as sections with
  the full grid. The launchpad
  offers "Connect with OpenRouter" (OAuth PKCE: `provider_openrouter_start` /
  `_poll` / `_complete` / `_cancel` in `hook-core/src/provider_oauth.rs`; loopback
  in a desktop window, headless paste-code on phone and web through
  `packages/chat/src/openrouter.ts`), a preset grid from `providerCatalog.ts`
  (OpenAI-compatible base URLs, key links, local servers) and, where the host
  can scan, "Import from this computer" (`provider_imports`, also the browser
  host's `providers-imports` action → `hook-core/src/provider_import.rs`: env,
  OpenCode, Cline, Codex, Pi, Kimi, Qwen, Continue, Claude Code gateways, Gemini
  CLI, OpenClaw, Aider and running Ollama/LM Studio; API keys only, no OAuth
  tokens, no `!command` execution). Presets and imports fill the same draft and
  run the same discovery/save path.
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
  subdomains), independently of the provider's display name. The rule lives once,
  in `crates/hook-engine/src/request.rs` (`request_headers`, `opencode_session`):
  the desktop (`hook-core/src/provider.rs`), the browser tab
  (`hook-web/src/session.rs`) and the server (`server/providers.mjs::opencodeSession`)
  all build from it, so one conversation is one OpenCode session whichever
  product or route (credits or a personal key through `server/byok.mjs`, which
  forwards the header by name) served the request. It adds
  `x-opencode-session` with an opaque hash stable per chat and a Hook
  User-Agent; compaction uses that same chat id. Agents use the same hash
  through `$HOOK_OPENCODE_SESSION` in `models.json`, set per process rather than
  written into the shared file. Other providers receive neither OpenCode
  header. The request body and tool list come from the same module
  (`chat_body`, `tool_schemas`): a provider-level header or body field belongs
  there, not in one transport.

## The account lifecycle

- **Desktop welcome and provider setup:** shared `ProviderOnboarding.tsx` keeps account choice,
  device approval and the shared `ModelProviders variant="onboarding"` on one
  surface in Chat and standalone Workspace (`WorkspaceOnboarding.tsx`).
  `useChatStore.prepareOnboarding` loads the local window and, if needed,
  awaits `onboarding_settings` through the desktop bridge. That command calls
  `SyncEngine::refresh_providers` under the account's existing sync policy and
  serializes against background provider sync. A complete provider — or Hook's
  own models in the catalogue (credits), read with `model_catalogue` when no
  provider is saved — enables chat; Skip admits the shell; a failed account read
  has its own retry state. Saved keys never travel back to the renderer. The
  phone's `Onboarding.tsx` and `useMobileChat.prepareOnboarding` use the same
  `@hook/chat/onboarding` helpers (`hookModelsAvailable`, `chatAvailable`,
  `onboardingEntry(settings, skipped, hookModels)`) and `onboarding_settings`
  command after its sign-in screen; the provider form is the shared
  `ModelProviders variant="onboarding"`. When neither a provider nor Hook models
  exist, the composer/dock is disabled (and `send`/`regenerate` guards use
  `chatAvailable`) under the shared `ProviderNeeded` banner above the box:
  "Set up a provider" reopens the provider stage (`openProviderOnboarding` /
  `setup.connect`), "Open Settings" opens Settings › Models through
  `SettingsLayout initialPage="models"` (`useChatStore.openSettings("models")`,
  the workspace dock, the phone's `SettingsSheet initialPage`, the web tab's
  `settingsPage`). `pnpm test:onboarding` covers account waiting, failure,
  existing providers, credits-only accounts, skip isolation and the
  local/sync-off paths.

- **Using Hook without an account:** `settings.rs` (`local_only`) → `auth.rs`
  (`local`, `AuthView.local`, `account_available`) → `boot.rs` seeds it →
  `commands::auth_use_locally` (and `leave_local_only` on sign-in/out) +
  `generate_handler!` → each product's `bridge.ts`/`api.ts` → `types.ts` →
  `mock.ts`/`demo.ts` → the login screen's second button and the Settings
  account row → the store's `useLocally` and its `signedIn || local` guards
  (`inApp`). The backend already behaves: sync and the relay are gated on a
  token there is none of, and the update check takes a `local_only` flag.
  Anonymous analytics is the one request a local window makes, keyed by a
  random install id and governed by the device-local Settings › Data & Sync
  switch. `AuthStore::account_available` is what hides the account-only tools
  (pictures) — add a tool that needs the account and it must ask that, not
  `cfg.auth.required`.
- **Account check on launch:** desktop Chat calls `refreshAuth` after
  `bootstrap` and on window focus; the phone (`useMobileChat.init` and
  `visibilitychange`) and the standalone Workspace window (`apps/workspace/src/App.tsx`)
  call `auth_refresh` on launch the same way. A deleted or revoked account
  therefore lands on the account choice rather than a provider stage. The
  phone's `refreshAuth` applies the view through `handleAuth`, and
  `handleAuth` treats a local-to-local answer as unchanged.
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
- **New analytics event:** a kind in `KINDS` (`crates/hook-core/src/analytics.rs`),
  `server/events.mjs` (the server rejects anything else) and `AnalyticsKind`
  (`apps/web/src/lib/analytics.ts`), then `analytics::track(state, kind)` — or
  `track(kind)` in the tab — at the call site. A kind that needs one qualifier
  takes a `detail` from its closed list in `DETAILS` on both sides
  (`analytics::track_detail(state, kind, Some(detail))`; the server answers
  `invalid_detail` outside the list); it lands in the `detail` column of both
  event tables. A window-driven event (the onboarding steps in `useChatStore`
  and `useMobileChat`) reaches the same registry through the `track_event`
  command. The shared provider form emits setup views and submissions that the
  native apps forward through the same command. The browser tabs use their
  analytics clients, and Hook Browser uses the `providers-analytics` settings
  action. Provider lookup and save failures send a closed reason code.
  `app_opened`
  and `app_resumed` have helpers of their own: `analytics::app_opened(state)`
  reports one launch — at boot as the account, the local install, or, on the
  sign-in screen, an anonymous `guest` — and `app_resumed` (called from the
  phone's run loop) reports a later foreground return, skipping the cold
  start's own first resume. Signed in, an event goes to
  `POST /api/events` and `client_events` with the account and plan label.
  Without an account (mode `local` from a local-only window, `guest` from Hook
  Web or from a window that has not signed in) it goes to
  `POST /api/events/anonymous` and `anonymous_events` with the product, app
  version and a random install id (`settings.analytics_id` on a computer,
  `hook.analytics.id` in a browser) — no account row, and no IP stored in the
  record. Only the kind, detail, product, version, plan (signed in) and mode
  travel: no message, path, endpoint, model name or key. Every report
  first checks the device-local `settings.analytics_enabled` switch (default
  on; Settings › Data & Sync asks for confirmation before turning it off), and
  a local preview build with no account service sends nothing. `--events` in
  `scripts/waitlist-admin.sh` reads both tables. Unknown kinds are silently
  dropped, including in debug builds: analytics must never panic inside an IPC
  command. The analytics tests check server compatibility and call-site
  registration.

## Agent functions, questions and memory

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
- **Extensions:** `crates/hook-core/src/extensions.rs` owns manifests, the
  QuickJS runtime, permission checks, tools, commands and hooks; Settings reads
  `ExtensionView` through `SettingsView.extensions`, and `docs/extensions.md` is
  the contract. Adding a host function still uses the normal API path; an
  extension can call it only with a matching permission.
- **New chat-agent function (code mode):** one schema (in
  `crates/hook-api/src/schemas/` — `local.rs`, `tools.rs`, `workspace.rs`,
  `memory.rs`, `subagents.rs` or `pictures.rs`) with its `documentation`
  object (`returns` or per-`action` shapes, `errors`, `notes` — the
  `every_function_documents_its_result_shape` test fails without it), one path
  in `api::path_for_tool` (and the reverse in `tool_for_path`), and one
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
- **The agent asking the user something:** there are two ways, and
  `docs/questions.md` is the whole story. **Mid-turn `ask`:** `question.rs`
  (`Question`, `Questionnaire`, `parse`, `ask_tool`, `envelope`, the statuses,
  the deadline reply) → the tool schema in `crates/hook-api/src/schemas/tools.rs`
  (`question_definition`) and the `## Asking the person` prompt section in
  `crates/hook-api/src/prompt.rs` → `run_tool` in `turn.rs` (the turn's own token
  is what Stop cancels; `EngineHost::call` hands it the script's deadline) →
  `commands.rs` (`answer_question`, `decline_question`) + `generate_handler!` →
  `bridge.ts` / `types.ts` / `mock.ts` →
  `packages/chat/src/{QuestionItem.tsx,Thread.tsx,turns.ts,types.ts}` (its own
  block in *both* views, because the turn is parked on it) → the product adapters
  (`apps/chat`, `apps/mobile`, `ChatTransport.answerQuestion` for the docks).
  The execution deadline ends the wait too: `quickjs.rs` keeps the host call's
  timeout sentence, and a dropped wait expires the card. **End-of-turn
  `question` block:** chat-only syntax parsed by `packages/chat/src/chatQuestions.ts`
  (same JSON and limits as `ask`), drawn inline by `AnswerBody.tsx` /
  `InlineQuestions.tsx` (interactive only in the last turn's last message), with
  picked answers in `questionDrafts.ts` (the `Answers` chip in `Composer.tsx` and
  the `Send answers` button in `Thread.tsx`) and sent as an ordinary user message
  starting `Answers:` — no Rust or sync change; each product's send path calls
  `composeOutgoing` (desktop, mobile, web, `ChatDock`). A sub-agent's question is
  a question message in its own chat; the answer goes through the same
  `answer_question` command. Every new question kind is a change in four places,
  and `docs/questions.md` lists them. A question message is never replayed to
  the model (`engine_history` has no arm for it): the *tool result* is the
  envelope, and the answer is in it.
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

- **A browser tab's own model endpoint (the BYOK relay):** a page cannot
  read most providers' answers directly — their CORS policy refuses our origin —
  so `server/byok.mjs` relays: `POST /api/byok/v1/chat/completions` and
  `GET /v1/models`, with `x-hook-upstream` naming the endpoint and
  `authorization` carrying the person's own key, streamed back byte for byte.
  Mounted in `platform.mjs` at `/api/byok` and at the container root
  (`waitlist.mjs`) for the host `infra/byok.caddy` serves, `byok.hookcode.io`,
  which needs its own DNS `A` record. `cors.mjs::byokOrigins` is the only
  allowlist, and a request from any other `Origin` is refused outright.
  `crates/hook-web` sends an `https` endpoint through it
  (`session.rs::endpoint_request`), and `apps/workspace-web` does the same for
  model discovery; the address reaches the page from `@hook/account::byokRoot`
  (`VITE_HOOK_BYOK` overrides the default). Only named headers cross the relay:
  `authorization` and `x-opencode-session` (derived by
  `hook-engine/src/request.rs`, allowed in the preflight). The model picker's
  footer and Settings say the key leaves the browser. Tests:
  `server/byok.test.mjs` and `crates/hook-web`'s `session.rs`.

## Remote machines, the browser and a new product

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
- **The shared machine layer, and Hook Web as a controller:** every sentence a
  product gives the model about a machine lives once in
  `crates/hook-engine/src/machines.rs`: `DeviceView` (re-exported by
  `hook-core::devices`), `device_row`/`machines_view` for `machines.list`,
  `no_such_machine`, `unavailable_message`, `pick_device` (exact id or name,
  then substring; an ambiguous name is "Which machine? a, b"), `agent_refusal`,
  `origin`/`with_origin` (the `[Sent from Hook on <machine>]` line), and
  `Identity`/`identity_frame`/`title_hint`/`context_frame`. A product
  implements one trait, `Relay::rpc(host_id, method, params, wait)` — the
  desktop's `StateRelay` over its account client, the tab's `BackendRelay` over
  the page — and `RemoteCodeRuntime` is the `CodeRuntime` on top of it
  (`code_run_params` clamps to the relay's 50 seconds, `execution_from_reply`
  maps a timeout, a refusal or an unreadable answer).
  `UnavailableRuntime` is the same refusal as a runtime. Change the words there,
  not in a product: the desktop, the phone, the browser's dock and Hook Web are
  meant to answer the same question with the same sentence.
- **Hook Web joining the relay, and being a machine of its own:**
  `server/relay-ticket.mjs` (HMAC over subject, device id, one-minute expiry) →
  `POST /api/relay/ticket` in `server/platform.mjs` (bearer token, sync gate,
  `device_mismatch` when the token is bound to another device) →
  `server/relay.mjs` (`verifyTicket` fallback in `onUpgrade`, `web` in
  `KINDS`, never a host) → `apps/web/src/lib/relay.ts` (ticket, socket,
  `hello` as `kind:"web"`, `name:"Hook Web"`, `role:"controller"`,
  `canHost:false`; id `web_…` in `localStorage`, one browser profile per
  device) → `crates/hook-web/src/relay.rs` (`state`, `machines_list` with the
  tab's own row at the front, `forward_request`/`machine_scoped`),
  `host.rs` (forwards `projects.*`, `folders.list` and `browser.*` to the
  device the user named; the tab never answers them itself), `session.rs`
  (`machine_book` treats the tab's own name and id as the local runtime and
  every other device as remote or unavailable; `extra["origin"]`;
  `context_frame`). A new machine-scoped method from the tab needs an arm in
  `relay::machine_scoped` and `forward_request`, a test in `host.rs`, and a
  line in `docs/relay-protocol.md`; the row appears in Settings → Devices with
  the tab and goes when the tab closes.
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
  `hook_core::builder(product, capabilities, <the product's own version>)` —
  never `hook-core`'s `CARGO_PKG_VERSION`, which is 0.2.1 in every release — → an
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
  settings the channel writes are this product's own: the model the dock's
  picker chooses (`GET /models`, `POST /chats/<id>/model`, `POST /model`, the
  write being `session::save_chat_model`) and, for the browser's Settings page
  (`chrome://hook-settings`, `browser/ui/settings.tsx`, `hook_settings_ui.*`,
  `resources/settings.html`, patches `0026`/`0027`), the product's preferences
  (`GET`/`POST /settings`: theme, advanced mode, compaction) and the settings
  actions (`POST /settings/action`: memory, cloud sync, model endpoints, provider
  analytics, sign out). The preference writes use `crates/hook-core/src/preferences.rs`, which
  are the same bodies the Tauri commands in `commands.rs` delegate to — they live
  outside `commands.rs` because `hook-host` links hook-core with
  `default-features = false` and `commands` does not exist there. A message's
  pictures travel by reference: `message_json` carries each attachment's id, mime
  and size and `GET /chats/<id>/images/<attachment>` answers one as a data URL
  for the dock's `MessageImages` (`transport.readImage`). The channel is also the
  dock's model source: `ChatSummary` carries the conversation's `model`, and
  each product's host answers `GET /models` from its own `Settings` plus the
  account's catalogue and credits. The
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
  the page asks during startup, where blocking work is a DCHECK. The browser's
  **own** descriptor is the one it wants: when it is missing or does not answer,
  `HookChannel` runs `host::EnsureRunning` and waits for the new descriptor, even
  if another product's channel answers — the dock used to adopt the chat app's
  host and so had that product's chats and no browser tools. Every candidate is
  probed with `/health` (a killed host leaves a dead file in front of a live
  one), a port that refused is remembered (`refused_`) so a request skips it,
  and another product's descriptor is only tried when the own host cannot be
  started at all. `--host` therefore runs its launch check even with a Hook app
  running (it logs the other host answering and proves its own anyway); only its
  "sandbox" check is skipped when the own host is already answering.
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

## Pictures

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
- **A picture the browser dock draws:** `channel.rs::message_json` carries
  `attachments` (id, file, mime, width, height, bytes, kind — never the bytes);
  `GET /chats/<id>/images/<attachment>` checks the attachment is in that
  conversation and answers its data URL (`preferences::read_image` →
  `Store::read_image`); `hook_page_handler.cc::ReadImage` converts it to mojom;
  `transport.ts` maps `attachments` onto the message and supplies `readImage`,
  which is what makes `ChatDock` pass `MessageImages` as `renderExtras`.
  Without the channel's attachments a picture message was an empty bubble.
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

## Import, sync identity and a turn that never answers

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
- **A field on the stored message document:** every product reads the same
  `Message` back through `serde_json::from_value::<Message>` — from a row of
  `chats.db` (hook-core), from a chat document in Hook Web's KV store, or from a
  row of `sync_chat_messages` on the account — so a shape only one product
  writes is a row only that product sees (an unreadable row is skipped with a
  log line, an unreadable chat document in the feed is skipped the same way). A tool call's `arguments` is the JSON text the provider sent
  (`ToolCallRecord` in `hook-core/src/store.rs`, written by
  `hook-web/src/session.rs::from_engine` through
  `hook_engine::history::arguments_text`); an unnamed chat's title is
  `Untitled` (`DEFAULT_TITLE`), never `""`. The desktop's reader accepts the
  parsed value as well, `hook-web::store::repair` rewrites an old tab copy and
  queues it, and `server/sync.mjs::normalizeChat` turns either into the text and
  an empty title into `Untitled`. A message's `id` is non-empty and unique
  (`/^[A-Za-z0-9_-]{1,64}$/`): the server refuses the whole chat when one is
  not, so `session.rs::assign_row` gives every new row of a turn its own id
  (the streaming placeholder row is handed to one row and spent) and
  `store::repair` replaces an empty, unsafe or duplicated id with `next_id("m")`.
  A tab keeps one conversation per document (`chat/<id>`, through
  `hook-web::chats`) with each chat's `meta` in the `chats` index — nothing else
  reads or writes `chats` — and its per-chat sync standing (rev, orderRev, which
  rows are dirty) in `chat/<id>/sync`; the desktop and phone keep the same
  state in `chats.db`. On the account a conversation is rows
  (`sync_chats` meta+order+rev, `sync_chat_messages` one row per message), and
  row bodies are canonical JSON (sorted keys, compact) on every side because the
  manifest hash is taken over them. Add the raw JSON a client writes to
  `hook-core`'s store tests and `server/sync.test.mjs` when a message grows a
  field, and remember the desktop's sidebar row appears when a turn starts
  because the store's `hook://chat-rows` (or `hook://sync`) carries `meta` — the
  tab's equivalent is `Backend::chat` → `apps/web`'s `"chat"` event.
- **A turn that seems to never answer:** run the app with `HOOK_DEBUG_TURN=1`
  and watch stderr — every step (placeholder saved, calling the model, model
  returned) is logged. `%APPDATA%\app.hook.chat\panic.log` catches panics (a
  debug build keeps it in `%APPDATA%\hook-dev\app.hook.chat\panic.log`).
  `finish()` converts any message still marked `streaming` into an error, so a
  dead turn can no longer leave the window spinning.
- **The chat sync protocol (rows):** one change crosses every layer:
  `server/sync.mjs` (the v2 routes `/api/sync/v2/changes`, `/chats`,
  `/chats/<id>/messages`, `/chats/<id>/window`; `mergeOrder`,
  `keepToolPairsTogether`; canonical JSON and `manifestHash`; the v1 adapter
  over the same rows) → `server/api.mjs` (`sync_chats` columns, the
  `sync_chat_messages` table, `migrateSyncV2`, `purgeAccountData`) →
  `crates/hook-core/src/chatdb.rs` (SQLite schema, `apply_window`,
  `apply_delta`, `push_payload`, `clear_sent`, `save_chat`'s diff) →
  `store.rs` (the Store API + the `hook://chat-rows` emitter) → `sync.rs`
  (`reconcile` manifest compare, `push_chats` v2, `pull` meta feed + open
  chats, `refresh_chat`, `pull_delta_from`, `page_before`,
  `ensure_complete`) → `commands.rs` (`open_chat`, `chat_before`,
  `send_message`'s `message_id`) → `apps/chat`, `apps/mobile` and
  `crates/hook-web/src/sync.rs` + `apps/web`. Keep the merge rules ONE set (the
  server's) and the v1 adapter covering old clients; tests live in
  `server/sync.test.mjs` and `sync.rs`/`store.rs` (the fake account in
  `sync.rs` tests speaks v2).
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

## The phone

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

- **A web tab on a phone:** below 760px (`COMPACT_QUERY` in
  `apps/web/src/App.tsx`, and the `@media (max-width: 760px)` blocks at the end
  of `apps/web/src/styles.css` and `apps/workspace/src/styles/index.css`) both
  web products take the phone layout the app uses: the chat list and the
  Workspace rail become drawers opened from the header (`.pane-menu` /
  `.sidebar-scrim` with `data-sidebar` in Hook Web; `.ws-rail-toggle` /
  `.ws-rail-scrim` with `data-rail` in Workspace, and `onNavigate` on `Sidebar`
  closes it on any move), the pane takes the full width, Settings is a
  full-screen sheet (the shared Dialog's width is inline, so the phone width
  has to override it) and a roadmap opens as its list view when no choice was
  saved (`readView` in `RoadmapPage.tsx`). Keep the breakpoint the same in the
  CSS and the matchMedia call, and leave the desktop layout above it alone.

## The landing page, design and reports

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

## Release, the Store and dependencies

- **New release/update behavior:** `scripts/products.mjs` →
  `server/releases.mjs` → `update.rs` →
  `src/lib/types.ts` → `bridge.ts` → the update store/component →
  `server/releases.test.mjs` and the `update.rs` tests. The release path is
  `scripts/release.sh` plus `scripts/release-gate.mjs` and
  `scripts/merge-release-index.mjs`; the checks that run on every push live in
  `.github/workflows/checks.yml`. One index per product:
  `/api/releases` (chat, historical) and `/api/releases/<product>`. The index
  carries versions, floors and the Store listing, never bytes — the installer
  is served by the public `GET /api/download/windows` route the website's
  install command calls (`public/install.ps1`, `public/install-workspace.ps1`,
  `waitlist/InstallCommand.tsx`), and `update.rs` installs only from an
  absolute `url` a self-hosted index names.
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

---

[Documentation](README.md) · [Hook](../README.md)
