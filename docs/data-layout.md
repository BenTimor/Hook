# Where the data lives

Every file Hook writes, what a debug build does differently, and where the Shared folder sits.

The tree below is Windows. macOS uses the same product-folder names and the same
nesting under `~/Library/Application Support/` — `app.hook.chat/` for a release
build, `hook-dev/app.hook.chat/` for a debug one, and `app.hook/` beside them for
the account, memory and the channel descriptor. Linux, where a product links the
same crate without a window, uses `$XDG_DATA_HOME` (or `~/.local/share/`).

**The shared folder is not in `AppData` on Windows.** It is `%USERPROFILE%\.hook`,
one level above `AppData`, because a packaged (Microsoft Store, MSIX) app's writes
under `AppData` are redirected into a private per-package folder: a shared account
file kept there would give Hook Chat and Hook Workspace one copy each — two
sign-ins and two device ids for one computer. A folder outside `AppData` is
written as an ordinary file by every package, which is what lets one sign-in
serve every product without asking Microsoft for the `unvirtualizedResources`
restricted capability. `lib.rs::shared_dir` is the one rule; macOS and Linux keep
theirs in the application-data root, which nothing virtualizes.

```
%USERPROFILE%\.hook\           the shared folder: one sign-in, one device id
  account.json             the signed-in account, read and written by every Hook
                           product on this machine (signing in to one signs in
                           all; signing out of one signs all out)
  memory\                  what the chat agent remembers, one file per account,
                           shared by every product (see docs/memory.md)
    owner.json             the account last in use, so the list does not empty
                           itself on sign-out
    <account>.json         the entries: text, kind, pin, source chat, revision
  browser-channel.<product>.json
                           where a running product serves Hook Browser's
                           channel; one file per product, because two hosts at
                           once is the normal case

%APPDATA%\app.hook.chat\      Hook's own data
  chats.db                 every conversation, in SQLite: one row per chat
                           (its meta JSON, account revision, dirty flags), one
                           per message (canonical JSON), and the chat's
                           message-id order. The sidebar reads only the metas;
                           opening a chat reads its newest page and pages
                           backwards. A child started as a sub-agent has an
                           `"agent"` block in its meta, and its messages sync
                           like any other chat. Files from before this store
                           (`chats\<id>.json`, trash\<chat id>.json) are read
                           into it once at boot and removed; a legacy
                           `"kind": "coding"` chat is migrated into an ordinary
                           conversation there
  trash\                   undoable deletions: a removed chat is kept in
                           chats.db (trashed, a week) and projects\<project id>\
                           is a removed project's folder, listed in projects.json
                           and deleted after seven days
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
  extensions\<id>\        installed extension folders (`hook-extension.json`
                           plus the bundled entry); code is never synced
  extensions.json          which extensions are enabled, their settings,
                           scoped storage and last status text
  settings.json            projects folder, memory switch, the light/dark
                           palette, the advanced-mode fallback, the device-local
                           usage-analytics switch and its random install id,
                           and a personal model endpoint and key if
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
  app.hook.chat\             the product folder, laid out exactly as above
%USERPROFILE%\.hook-dev\      only a debug build: the shared folder
  account.json, memory\, browser-channel.<product>.json
```

A **debug build** — `pnpm app`, `pnpm workspace:app`, `cargo run` — uses those
`hook-dev` folders instead (on macOS:
`~/Library/Application Support/hook-dev/app.hook.chat/` and
`~/Library/Application Support/hook-dev/app.hook/`), so it has its own sign-in,
device id, chats and sync cursor. Two live Hooks that shared a folder would
write over each other — the second one to start turns a running sub-agent's
reply into an error (`subagents::recover`), the sync cursor flips back and forth,
and the relay sees one machine connected twice. Signing in there registers a
second machine on the account under the same computer name, so rename the dev
one in Settings. `HOOK_DATA_DIR` picks the product folder explicitly, for a debug
build that does have to read the installed data, and `HOOK_SHARED_DIR` picks the
shared folder (Hook Browser's launcher sets it, so the host it starts publishes
its channel where the browser reads it). Delete `%APPDATA%\hook-dev\` and
`%USERPROFILE%\.hook-dev\` (macOS: both directories under
`~/Library/Application Support/hook-dev/`) to reset it.

Hook Workspace writes to `%APPDATA%\app.hook.workspace\` and reads the same
`%USERPROFILE%\.hook\account.json`, so no product asks for a sign-in
twice; its cached data and the service it talks to are documented in
[Hook Workspace](workspace.md).

Hook Browser's host (`crates/hook-host`, started by the browser) writes to
`%APPDATA%\app.hook.browser\`: its own chats, settings and agent home, the same
account, and its own `browser-channel.browser.json` in the shared folder beside
Hook's. Two products hosting a channel at once is why that descriptor is named
per product. The browser's history is its own until sync reconciles it with the
account, the same way Workspace's is.

The Microsoft Store (MSIX) build keeps its own `%APPDATA%` folder —
`app.hook.chat` or `app.hook.workspace` — virtualized, which is what MSIX is for:
the package owns it, and uninstall removes it. The shared folder is the one thing
that is not virtualized, because it is not in `AppData` at all, so a Store build
and any other build of a Hook product read one account and present one device id.
**Upgrading from a build that predates the move** (the shared folder used to be
`%APPDATA%\app.hook`, written unvirtualized by those packages) carries
`account.json` forward on first launch: an MSIX read falls back to the real
`AppData`, so the old file is found, copied to `%USERPROFILE%\.hook` and used from
then on. Those older packages also left their *product* folder real, so after the
upgrade the files already in it keep being edited in place while newly created
ones land in the package's virtual copy; sync reconciles that for conversations,
memory and any picture a document names. In-app updates download installers to
`%TEMP%\hook-update\`; nothing else is written outside these folders. A debug
build is not part of either channel; it uses the `hook-dev` folders above.

A macOS build uses the same product folder and never offers an in-app update
yet: the published release index names NSIS installers, so `hook-core` reports
`UpdateChannel::Manual` there and the window shows no banner. Replacing
`Hook.app` from a `.dmg` is the manual path until a macOS release channel exists.

## In a browser

A tab has no data folder. What it keeps is this origin's `localStorage` and
IndexedDB, and only these keys:

| Key | What it is |
| --- | --- |
| `__Host-hook_joined` | the HttpOnly session cookie on `hookcode.io`; Chat and Workspace exchange it for an in-memory API token |
| `hook.web.legacy-owner` | verified owner of the old Chat database, when migrating from a legacy browser sign-in |
| `hook.theme` | the last palette, written by `applyTheme` so the first frame is painted before the settings read answers |
| `hook.analytics.id` | the random per-browser id anonymous analytics counts a guest by; "Delete everything in this browser" forgets it |
| `hook.analytics.enabled` | the browser's usage-analytics opt-out (`on`/`off`), shared by a guest and any account signed in here; absent means on |
| `hook.web.open` | the chat tab's last open conversation, so a refresh lands where the person was (never the newest chat) |
| IndexedDB `hook-web` and account-specific databases | the chat tab keeps chats, drafts, memories and sync cursors separate by account. A signed-out tab keeps its data local. Inside: `chats` (the sidebar index — each conversation's `meta`), `chat/<id>` (one conversation with its messages), `chat/<id>/title`, `settings`, `memory`, `drafts`, `sync`. The Workspace tab reads its data from `/api/ws` |
| `hook.workspace.*` | Workspace's device-local view state: per-project shortcuts and history, the Settings page last open, board column widths, a brainstorm's layout. The shared things — saved views, filters, the default view — are account rows (`ws_board_prefs`), not these |

Nothing else is written and no cookie is read or written. A signed-out page
sends nothing except the anonymous guest analytics event (on by default, off
from Settings › Data & Sync), which carries no conversation, file, endpoint or
key.

---

[Documentation](README.md) · [Hook](../README.md)
