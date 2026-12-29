# Using Hook

The Settings dialog, appearance (light/dark), advanced mode (thinking, tool calls, commands), the compaction switches, and the keyboard.

## First launch

The desktop Chat and standalone Workspace windows first open on **Welcome to Hook**, with Google sign-in and
**Continue without an account**. Its logo, heading and BYOK sentence stay in
place while the area below transitions between account choice, browser approval,
provider loading and provider setup. A complete provider opens Hook immediately;
an account with no local provider first awaits its encrypted provider sync.
Local mode and accounts with sync off make no provider-sync request. A failed
lookup offers Retry or manual connection instead of assuming the account is empty.
The provider stage is two steps on one screen. **Step 1 — Import from this
computer** appears only when another tool here already has a provider (OpenCode,
Cline, Codex, Pi, Kimi, Qwen, Continue, Claude Code gateways, Gemini CLI,
OpenClaw, Aider, environment variables, or a running Ollama / LM Studio): one
row per provider whose button toggles between Select and a green Selected check,
with separate **Import selected (N)** and **Import all (N)** buttons and
**Continue without importing**. Importing moves on to step 2 and keeps the rest
of setup open — saving a provider never ends onboarding. With nothing to import
the stage opens on step 2 directly. **Step 2 — Connect** is two columns:
**Connect with OpenRouter** (OAuth in the browser, then Hook saves the key and
its models) beside a two-column grid of provider presets (OpenRouter, Anthropic,
OpenAI, Google Gemini, DeepSeek, Moonshot Kimi, Z.ai, Qwen, xAI, Groq, Mistral,
Cerebras, Together, Fireworks, NVIDIA NIM, MiniMax, OpenCode, Vercel AI
Gateway, Hugging Face, Ollama, LM Studio). Its heading reads **Add a provider**
until one is saved and **Want to add another provider?** after that, with a
matching subtitle. A preset prefills the name, endpoint and a “Get an API key”
link; the form discovers models, and saving keeps you on step 2 so more can be
added (OpenRouter, another preset, **Custom endpoint** or manual model entry)
until **Continue** makes the connected provider the default and opens chat. The
saved providers are listed above with Edit and Remove. Settings › Models renders
the same pieces as sections on one page — Import from this computer (when there
is something to import), then Connect a provider with the same two columns.
Hook Chat shows a progress strip above the provider form with **Connect
provider** highlighted as step 2 of 3. **Skip for now** opens the new chat
screen with a centered **Get started with Hook** checklist. Its **Connect a
provider** button returns directly to the provider stage. Once a model is
available, **Continue to chat** dismisses the card and focuses the composer.
It does not create a conversation or send a message. The card can be minimized.
The skip preference survives relaunch on this computer and is scoped to each
product and account.

Hook Web and Workspace Web use the same welcome screen, provider form and
checklist. In Hook Web, you can complete setup without an account and store the
provider in that browser. In Workspace Web, Google sign-in gives you access to
projects, and cloud sync makes the connected provider available to Hook Web.
After you skip setup, the checklist appears on Workspace Home. **Continue to
chat** closes it and opens the new-chat screen in Hook Web with an empty composer.

While neither a provider nor Hook models are available, the composer and
send/retry actions stay disabled. On chat surfaces without the checklist, the
provider banner links back to setup and Settings › Models. An account with
Hook models can chat on credits without adding a provider.
Removing the last provider disables chat again unless credits remain.
The shared component and readiness policy live in `packages/chat/`. The phone
uses the same readiness policy and provider form behind its own sign-in screen
(see [Hook on a phone](mobile.md)); the web settings page uses the same
component without the local import scan.

## The settings dialog

Hook Web opens Settings in the same bounded dialog as desktop, above the current
conversation, with a Close button in the header. Close, Escape or the backdrop
returns to that conversation with its draft and scroll position intact. Chat
shortcuts stay inactive while Settings is open. Workspace Web already uses the
desktop Workspace settings dialog and the same close behavior.

Settings (gear in the sidebar footer) is a two-pane dialog: grouped pages on the
left, one subject on the right. The page list is one shared directory in
`packages/chat/src/settings/pages.tsx`, so Hook, Hook Web and Hook Workspace
present the same names in the same order. The pages are **General** (Appearance
and Advanced mode), **Conversations** (how a long conversation is folded),
**Account & Credits** (the account and its prepaid balance), **Models**
(Hook's models and your own endpoints), **Memory**, **Data & Sync** (cloud sync
and Import history), **Devices & Projects** (the account's computers and the
projects folder), **Extensions** (installed local tools, commands and hooks)
and **About** (version, updates and the license). The page you chose is
remembered for the next time Settings opens.

Management screens are one click away instead of being always open: a model
provider is added or edited from **Models**, the project list from **Devices &
Projects**, and an import starts from **Data & Sync**. Provider and model
settings — and everything about the agent engine — stay compiled into the
build.

**Appearance** is this computer's palette, not the account's: a dark window in
one room and a light one on another machine are both reasonable. It is stored
as `theme` in this product's `settings.json`, applied to the window and the
embedded Workspace, and Hook Workspace has the same choice in its own Settings
dialog. The phone offers the same choice in Settings. Dark Mode uses neutral
charcoal surfaces, lighter raised panels and restrained Hook green for primary
actions and focus. Status colours remain separate from the brand accent. A
document still exports and prints on white paper.

## Advanced mode

![Advanced mode: what a turn did, and the plan of a live sub-agent](assets/hook-advanced.png)

Settings → **General** → **Advanced mode** turns on a debugging view of how answers are made. It is
off by default and belongs to the **account**, not to a machine or a product: a
phone should show what the computer shows, not its own idea of the view. The app
reads it from `/api/auth/me` and writes it through `POST /api/auth/preferences`
(`advancedMode`); a local `settings.json` value is what a signed-out or
local-preview build falls back to, and it is seeded to the account the first time
a window that already had the switch on signs in. It is a boolean, not content,
so every account may set it; nothing about the display is sold.

- **In a conversation**, a turn keeps the order it happened in: each message the
  model wrote, with one fold of thinking and tool calls between the messages.
  The newest fold stays open while the turn runs; when the turn ends it closes
  to one line (`Thinking · 2 tool calls`) and that line reopens it. Tool calls
  get a readable title and the argument that identifies the work (the command,
  the path, the query); expanding one shows the full arguments and the result.
  Nothing new is written for this: reasoning and tool calls were already in the
  chat file, and the history/prefix rules in
  [Memory → Why the prefix is append-only](memory.md#why-the-prefix-is-append-only)
  are unchanged.
  - **Thinking is read, not scrolled.** The reasoning block has no height of its
    own and no scrollbar: opened, it flows at its full length in the width of
    the message, and the conversation's scroller is the only one involved, so a
    long chain of thought scrolls the chat rather than a box inside it. A fixed
    height used to put a scroll inside the conversation, and the browser's
    scroll anchoring then kept re-pinning that box to the bottom while the model
    was still writing, so the line being read slid away mid-sentence. Code and
    formulas wrap inside the block instead of making the column scroll sideways.
    The label above it and the rule down its start edge mark where the thinking
    begins, ends and that it is not the answer, without relying on colour.
  - **The fold is the only thing that collapses.** Closed, it shows the first
    line of what was thought, so it reads as a summary. The reader's click is
    the last word: once a fold has been opened or closed by hand, the turn
    finishing or more thinking arriving never moves it again.
  - **Reasoning streams, and it never moves the reader.** It is drawn as it
    arrives — the fold already says the turn is working, and a thinking model's
    seconds of silence are better spent visible than blank. It only appends, so
    text above stays where it was; and the conversation is pinned to the bottom
    only while the reader is at the bottom — the same rule every other reply
    follows, and the reason the arrow back to the last message appears instead
    of the view being dragged down.
  - **Copy is the answer.** Copying a message copies what the model said, not
    what it thought: the reasoning sits in its own block with no actions of its
    own, so a pasted reply is usable prose rather than a transcript.
- **With Advanced off**, the conversation is the simple view: only the last
  message of each turn is drawn. Everything before it — earlier messages,
  thinking, tool calls — is hidden and belongs to Advanced. The prompt always
  says that the final message must contain the complete answer, so the same
  reply works in both views. Every product that draws a conversation follows the
  account's setting: `ChatDock` asks its transport (`advancedMode()`) each time it
  opens, Workspace answers from `get_settings`, and the chat window and the phone
  do the same. A sub-agent uses the same view as any other conversation, because
  it is the same engine.
- **The composer's thinking control belongs to Advanced.** Beside the model
  pill it offers the levels that model's `/models` card publishes, and the
  standard names (`none`, `low`, `medium`, `high`, `max`) when the card is
  silent. The choice is stored on the conversation and becomes this computer's
  default for the next one; **Provider default** clears both. With Advanced off
  the control is not drawn and no level is sent at all. `none` is sent as no
  level, which is how a thinking model is switched off. The values come from the
  `thinking_levels` command, which asks about the model the next request would
  name; `[model] thinking` in `harness.config.toml` remains the default for a
  conversation that never chose.
- **Compaction is drawn as what it is.** A long conversation is summarized rather
  than replayed forever (see [Configure](configure.md), `[compact]`, and Settings
  → Conversations for the switches); the summary is a hidden message, so the
  simple view shows only the thinking line while it is written. With Advanced on,
  the cut is drawn where it happened: one line — *37 messages folded into a
  summary · 312k → 9k tokens* — that expands to the summary itself, at the point
  in the conversation it covers. A fold the agent did itself reads *37 messages
  folded by the agent*, because a reader looking at a cut wants to know whether
  the conversation was stopped to make it. A sub-agent chat gets the same line,
  with the transcript itself untouched. Compaction is allowed at any point: a
  conversation shorter than the rule keeps folds what it has rather than
  refusing, and a single long turn folds its own older rounds. A fold the person
  asked for with `/compact` says so while it runs and the thread brings the cut
  into view when it lands, because in a long conversation the cut can be far
  above where they are reading.
- **Settings → Conversations** holds the three account-wide values: fold long
  conversations automatically, the share of the window that triggers it (a
  40–95% slider, 70% by default), and whether the agent may fold its own context
  during a run. They are account state like Advanced mode, so the phone folds a
  conversation the way the computer did. With the agent's switch on, a turn that starts above 30% of the
  window tells the model how full the conversation is and suggests it consider
  folding with `context.compact`; see
  [the agent engine](agent-engine.md#compacting-from-inside-a-turn).
- **Commands.** With Advanced on, typing `/` in the composer opens a menu of
  commands; the same registry (`crates/hook-core/src/slash.rs`) decides what the
  backend accepts, so a hidden command cannot be typed in. The catalogue is
  returned by `slash_commands` and is empty unless Advanced is on. Today:
  `/compact [what to keep]` — compact now instead of waiting for the share — in
  both an ordinary conversation and a sub-agent's conversation. Adding a command
  is one entry in `COMMANDS` and one match arm in `slash::run`.
- **The sidebar draws sub-agents under the conversation that started them.**
  A child that is still working, or that stopped (stopped, failed, interrupted)
  in the open chat within the last few minutes, has a row; older stopped runs and
  successful ones stay out of the tree, while the one you are inspecting stays
  even if it finishes, until you switch chats. Clicking a row opens a read-only
  inspector with the same rendering as the conversation — the brief, the agent's
  thinking, its narration, every script and its result — and keeps reading the
  child's own messages while the run is live. There are deliberately no steering
  controls: a child is a conversation, and the parent decides when to send it
  another message.
- **`execute_code` is drawn as code, not as JSON.** It sits inside the turn's
  one work fold, whose head counts the scripts ("Thinking · 2 code runs"); the
  newest turn opens itself when it contains one, and a click folds it away.
  The same card appears while the script is running and keeps its output when it
  ends. With Advanced off the box is hidden with the rest of the tool traffic,
  because the simple view draws only the answer.
- **A message sent while the agent works steers it.** With a turn running the
  composer keeps the Send button beside Stop (the hint reads "Enter to send ·
  your message interrupts the agent and it answers it next"): what you type is
  written under the work that was running and interrupts it — the model stream is
  cut short and what it had already said stays as its own message, a script that
  is still running moves to the background. Stop itself is immediate: the stop
  button spins until the turn settles (in the window and in a dock), and a Stop
  during a script leaves the script running as a background job instead of
  killing it.
- **Background jobs sit above the composer**, like the sub-agent board, and
  only while something is running: one card per script running off the turn,
  with its title, machine and live clock; opening a card shows the script; each
  card has a Stop, and the header has Stop all. A job leaves the panel the
  moment it settles (its result is already a note in the conversation), and with
  nothing running the panel and its "Background jobs" heading are gone. The panel is `packages/chat/src/JobsPanel.tsx`,
  shared by the products, and it draws whatever the backend's `jobs` stream
  event last sent (`list_jobs` / `stop_job` / `stop_all_jobs` are the
  commands behind it). A window whose own process is not running the chat's
  turn asks the process that owns it for the list and to stop a job, so a job
  started in Hook Browser's host shows and stops in Hook Chat too; with no
  turn running the list stays what the `jobs` events last sent. See
  [the agent engine](agent-engine.md#steering-stop-and-background-jobs).
- **A sub-agent is not a second kind of chat.** The chat agent starts one by
  calling `agents.spawn` inside a script; it runs on the machine the script
  named, in its own working directory, and syncs like any other conversation.
  There is no New chat menu entry for it and no folder picker. The person can
  read it on any device; continuing it is the parent's decision, not a second
  direct chat.

## Turn speed and the context meter

Two quiet readings belong to **advanced mode** (Settings → General): with it off
neither is drawn, so the simple view stays just the answers. They appear in
every product: the chat window, the Workspace dock, Hook Browser's panel, Hook
Web and the phone.

- **Under a finished reply: the turn's average speed**, e.g. `42.3 tok/s · 1.2k
  tokens`. The denominator is only the time the provider's streams were live
  (`streamMs`), summed over the turn's model rounds; scripts running between
  rounds are **not** counted, so a turn full of long scripts does not make the
  model look slow. The numerator is the output tokens the provider reported for
  the turn (`completionTokens`). Rounded to a tenth below 100 tok/s, whole numbers
  above. A turn that reported no usage or generated nothing draws no line. The
  hover title states the arithmetic ("600 output tokens in 12s of streaming ·
  50.0 tok/s average").
  - Where the numbers come from: `crates/hook-engine` sums `Completion::stream_ms`
    and keeps the last round's `input_tokens` as `TurnOutcome::context_tokens`;
    `hook-core` measures the stream in `provider::stream_chat` (and `hook-web`'s
    `WebModel` on the page clock) and stores one `usage` block on the turn's final
    assistant message: `promptTokens` and `completionTokens` for the turn,
    `contextTokens` for the last request's size, `streamMs` for its stream time.
    The browser's channel (`channel.rs::message_json`) and Hook Web's history
    carry the same block to the page.
- **Under the composer: the context meter**, a small reading (`70% · 70k / 100k`)
  on its own line below the input box, at the end of the composer's column. A
  short track filled to the share of the model's window this conversation would
  carry in its next request (`compact::estimate`), a tick at the share where
  automatic folding happens (the Settings → Conversations value, 70% by default),
  and the figures beside it. Hovering names the exact tokens, the window and the
  fold point. It is calm (`--sage`) below the fold mark, amber at it and red
  when the window is spent; with automatic folding off there is no tick and only
  the 90% warning. The window is the model's own card when the endpoint published
  one, else the build's fallback (see [Configure](configure.md)).
  - **It moves while the model works.** While a turn runs the backend pushes a
    `context` stream event (a new `StreamEvent::Context` in `turn.rs`), at most a
    few times a second: the estimate starts from the conversation's own size,
    grows with the streamed text, reasoning and tool results, and snaps to the
    provider's reported input at each round (`EngineSink`'s `LiveMeter`). Over the
    browser channel the same reading arrives as a `context` frame from
    `GET /chats/<id>/events`; Hook Web adds streamed characters to its own count
    and adopts each round's usage. The completed answer's `contextTokens` plus the
    reply itself is what a reopened chat reads back (`compact::estimate_from`).
    The meter and the fold share one rounding rule (`compact::percent_of`), so
    the 70% the meter shows is the mark `compact::wanted_at` fires at. A turn
    that crosses the mark between rounds folds before its next request
    (`TurnInput::before_round`), and one whose final answer crosses it folds
    right after the turn; ten points before the mark the agent gets one trailing
    reminder to wrap up and call `context.compact` itself.
    A conversation last answered before that field existed carries only the
    turn's spend (`promptTokens`), summed over its rounds; that is not a request
    size, so the reading is cut to the estimate of the conversation before that
    answer (`compact::request_size`, and the same rule in `hook-web`) and the
    first turn to run afterwards replaces it with the provider's own count. That
    is what a meter reading `12.4M / 1.05M` was: one 26-round turn's spend read as
    a single request.
  - Backend: the `chat_context` IPC command (desktop and phone) and the
    `GET /chats/<id>/context` channel route (Hook Browser) answer
    `{usedTokens, windowTokens, thresholdPercent, auto}` from the same
    `compact_rules` the turn obeys; Hook Web computes `usedTokens` in
    `WebSession::context_used` and reads the window from its catalogue card. A
    product that cannot measure it (old backend, mock) draws no meter rather than a
    made-up figure.
  - The formatting (`formatTps`, `shortTokens`, `contextPercent`, `contextLevel` …)
    lives once in `packages/chat/src/usage.ts` and is tested by `pnpm test:usage`.

## Keyboard

| Shortcut | Action |
| --- | --- |
| `Ctrl/⌘ + N` | New chat |
| `Ctrl/⌘ + K` | Search chats |
| `Ctrl/⌘ + B` | Toggle sidebar |
| `Ctrl/⌘ + V` | Paste an image into the composer |
| `Enter` | Send |
| `Shift + Enter` | New line |
| `Esc` | Stop generating |
| Double-click a title | Rename |
| Right-click a chat | Pin, rename or delete it |
| `Shift + F10` | The same menu from the keyboard |

---

[Documentation](README.md) · [Hook](../README.md)
