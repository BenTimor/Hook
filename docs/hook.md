# Using Hook

The Settings dialog, appearance (light/dark), advanced mode (thinking, tool calls, commands), the compaction switches, and the keyboard.

## The settings dialog

Settings (gear in the sidebar footer) is a two-pane dialog: grouped pages on the
left, one subject on the right. The pages are **General** (Appearance and
Advanced mode), **Conversations** (how a long conversation is folded),
**Account & Credits** (the account and its prepaid balance), **Models**
(Hook's models and your own endpoints), **Memory**, **Data & Sync** (cloud sync
and Import history), **Devices & Projects** (the account's computers and the
projects folder) and **About** (version, updates and the license). The page you
chose is remembered for the next time Settings opens.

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
- **Compaction is drawn as what it is.** A long conversation is summarized rather
  than replayed forever (see [Configure](configure.md), `[compact]`, and Settings
  → Conversations for the switches); the summary is a hidden message, so the
  simple view shows only the thinking line while it is written. With Advanced on,
  the cut is drawn where it happened: one line — *37 messages folded into a
  summary · 312k → 9k tokens* — that expands to the summary itself, at the point
  in the conversation it covers. A fold the agent did itself reads *37 messages
  folded by the agent*, because a reader looking at a cut wants to know whether
  the conversation was stopped to make it. A sub-agent chat gets the same line,
  with the transcript itself untouched.
- **Settings → Conversations** holds the three account-wide values: fold long
  conversations automatically, the share of the window that triggers it (a
  40–95% slider, 70% by default), and whether the agent may fold its own context
  during a run. They are account state like Advanced mode, so the phone folds a
  conversation the way the computer did. With the agent's switch on, the model is
  told once per 15% how full the request is, and may answer with
  `context.compact`; see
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
- **A sub-agent is not a second kind of chat.** The chat agent starts one by
  calling `agents.spawn` inside a script; it runs on the machine the script
  named, in its own working directory, and syncs like any other conversation.
  There is no New chat menu entry for it and no folder picker. The person can
  read it on any device; continuing it is the parent's decision, not a second
  direct chat.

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
