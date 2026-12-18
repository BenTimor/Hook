# Where the data lives

Every file Hook writes, what a debug build does differently, and where the Shared folder sits.

The tree below is Windows. macOS uses the same names and the same nesting under
`~/Library/Application Support/` — `app.hook.chat/` for a release build,
`hook-dev/app.hook.chat/` for a debug one, and `app.hook/` beside them for the
account, memory and the channel descriptor. Linux, where a product links the
same crate without a window, uses `$XDG_DATA_HOME` (or
`~/.local/share/`). Nothing below the root changes between them.

```
%APPDATA%\app.hook\
  account.json             the signed-in account, shared by every Hook product
                           on this machine (signing in to one signs in all)
  memory\                  what the chat agent remembers, one file per account,
                           shared by every product (see docs/memory.md)
    owner.json             the account last in use, so the list does not empty
                           itself on sign-out
    <account>.json         the entries: text, kind, pin, source chat, revision

%APPDATA%\app.hook.chat\      Hook's own data
  chats\<id>.json          one readable JSON file per conversation; a child
                           started as a sub-agent has an `"agent"` block (parent,
                           task, state), and its messages sync like any other
                           chat. A legacy `"kind": "coding"` file is migrated
                           into an ordinary chat at boot
  trash\                   undoable deletions: a chat is <chat id>.json, and
                           projects\<project id>\ is a removed project's folder,
                           listed in projects.json and deleted after seven days
                           (the project's git repository on the account is what
                           holds its code after that)
  pictures\                every picture this computer holds, one file per
                           picture named by its id (`pic_….png`); a chat, a
                           document and a tool call all name the same file
                           (see docs/pictures.md)
  images\<chat id>\        pictures of a chat written before they had one home;
                           still read, never written
  scratch\<chat id>\       what the agent kept for this conversation between
                           scripts (`values.json`) and the folder it wrote
                           working files in (`files\`). Device-local and never
                           synced, like the working directory; removed with the
                           conversation (see agent-tool-reliability.md)
  settings.json            projects folder, memory switch, the light/dark
                           palette, the advanced-mode fallback, and a personal
                           model endpoint and key if
                           one was entered (0600 on Unix). An account with
                           cloud sync on also has one encrypted copy on the
                           account, so the other products adopt it.
  projects.json            the notes the agent keeps about projects
  auth.json                a mirror of the shared account, so a downgrade works
  device.json              this installation's id (git tokens rotate per device;
                           machine names and presence live on the account)
  sync.json                the sync cursor, pending uploads and account owner
  accounts\<id>\           conversations moved aside when a different account
                           signs in on this machine (never uploaded)

%APPDATA%\hook-dev\          only a debug build: `pnpm app`, `cargo run`
  app.hook\                  account.json, memory\ and the browser channel
  app.hook.chat\             the product folder, laid out exactly as above
```

A **debug build** — `pnpm app`, `pnpm workspace:app`, `cargo run` — uses those
`hook-dev` folders instead (on macOS:
`~/Library/Application Support/hook-dev/app.hook.chat/`), one level deeper, so
it has its own sign-in, device id, chats and sync cursor. Two live Hooks that shared a folder would
write over each other — the second one to start turns a running sub-agent's
reply into an error (`subagents::recover`), the sync cursor flips back and forth,
and the relay sees one machine connected twice. Signing in there registers a
second machine on the account under the same computer name, so rename the dev
one in Settings. `HOOK_DATA_DIR` picks the folder explicitly, for a debug build
that does have to read the installed data; delete `%APPDATA%\hook-dev\` (macOS:
`~/Library/Application Support/hook-dev/`) to reset it.

Hook Workspace writes to `%APPDATA%\app.hook.workspace\` and reads the same
`%APPDATA%\app.hook\account.json`, so the two products never ask for a sign-in
twice; its cached data and the service it talks to are documented in
[Hook Workspace](workspace.md).

Hook Browser's host (`crates/hook-host`, started by the browser) writes to
`%APPDATA%\app.hook.browser\`: its own chats, settings and agent home, the same
account, and its own `browser-channel.browser.json` in the shared `app.hook\`
folder beside Hook's. Two products hosting a channel at once is why that
descriptor is named per product. The browser's history is its own until sync
reconciles it with the account, the same way Workspace's is.

The Microsoft Store (MSIX) build writes to the same `%APPDATA%\app.hook.chat`
folder: its manifest opts out of AppData virtualization so Store and direct
installs share chats and sign-in. In-app updates download installers to
`%TEMP%\hook-update\`; nothing else is written outside this folder. A debug build
is not part of either channel; it uses `%APPDATA%\hook-dev\` above.

A macOS build uses the same product folder and never offers an in-app update
yet: the published release index names NSIS installers, so `hook-core` reports
`UpdateChannel::Manual` there and the window shows no banner. Replacing
`Hook.app` from a `.dmg` is the manual path until a macOS release channel exists.

## In a browser

A tab has no data folder. What it keeps is this origin's `localStorage` and
IndexedDB, and only these keys:

| Key | What it is |
| --- | --- |
| `hook.web.token` | the session, put there by a completed device flow and removed by Sign out — one key per origin, so `chat.hookcode.io` and `workspace.hookcode.io` sign in once each |
| `hook.theme` | the last palette, written by `applyTheme` so the first frame is painted before the settings read answers |
| `hook.web.open` | the chat tab's last open conversation, so a refresh lands where the person was (never the newest chat) |
| IndexedDB `hook-web` | the chat tab's chats, memories and sync cursor: a signed-out tab keeps them here and sends nothing, a signed-in one syncs them with the account. The Workspace tab has no local store — `/api/ws` is its data |
| `hook.workspace.*` | Workspace's device-local view state: per-project shortcuts and history, the Settings page last open, board column widths, a brainstorm's layout. The shared things — saved views, filters, the default view — are account rows (`ws_board_prefs`), not these |

Nothing else is written, no cookie is read or written, and a signed-out page
sends nothing anywhere.

---

[Documentation](README.md) · [Hook](../README.md)
