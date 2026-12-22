# Sync between computers

What travels, what merges, what never leaves the machine, and the gate in front of all of it.

![Sync: each device pushes to the account, the server merges, the other device pulls what is newer than its cursor](assets/sync.svg)

A signed-in account keeps the whole workspace in step without a button, unless
the account has switched cloud sync off (see
[Credits, models and your own provider](credits.md)). A computer using Hook with
no account does not sync at all — the same page says why.
Several independent mechanisms are at work:

- **Conversations.** Each device pushes changed chats to `/api/sync/chats` and
  pulls everything newer than its cursor from `/api/sync/changes`. The server is
  the only merger, so every machine converges on the same answer: messages are
  unioned by id in transcript order (a tool result stays next to the call that
  asked for it — creation time is not message order, because the memory frame
  is written at the top of a chat although it is created after the question),
  a finished copy beats a stale in-flight one, titles and pins
  follow the newer chat, a deletion is a tombstone, and an explicit restore
  revives it. **Ownership outranks the clock:** a chat written while a turn
  ran carries the turn lease it ran under (`leaseDevice`, `leaseEpoch`), and a
  copy with the higher epoch wins the merge whatever its `updatedAt` says — so a
  phone suspended mid-reply cannot push its stale rounds over the laptop that
  took the conversation on (see [the relay protocol](relay-protocol.md), turn
  leases). A copy with no lease yet loses to one that carries one. A chat that is streaming is never uploaded, and never overwritten:
  the check is on the copy **on this machine**, because the incoming copy cannot
  show a turn that has not been uploaded yet. A chat running under a turn lease
  is the exception: its finished rounds and its in-flight placeholder travel, the
  placeholder marked `interrupted` so another host can adopt the chat if this one
  goes away — which is why another device holding that copy draws the reply as
  interrupted until it hears that a turn is running. Before that fix, the account's
  older copy could land on top of a reply mid-stream, the reply would be lost,
  and the window waited forever for a message that no longer existed. Pictures travel by SHA-256 through `/api/sync/media`, so the same
  screenshot is stored once. A sub-agent's conversation is an ordinary chat and
  syncs the same way; `ChatMeta.agent` carries only its parent, task, state and
  summary, never a path. A direct `pi` chat from an older build is migrated into
  an ordinary conversation at boot. The desktop polls every 15 seconds and immediately
  after sign-in, window focus, a finished turn or a sub-agent note. Settings
  has the account switch, a small status line and a manual nudge for support.
  **Hook Web is one of those devices** (`crates/hook-web/src/sync.rs`): signed in
  at chat.hookcode.io, a tab pushes and pulls the same conversations, tombstones
  and memories against the same routes, and adopts the account's advanced mode and
  personal endpoint. It cycles on boot, after a turn, after a rename or pin, and
  when it is looked at again — not on a timer. It stores the **desktop's chat
  document** (and keeps the fields it does not draw), because two shapes for one
  conversation is two merge rules.
- **Code — switched off.** Hook used to keep one bare repository per project on
  the account (`/api/git/<project id>.git`), so an agent pulled before it
  started and pushed when it finished and a project begun on one computer
  arrived on the next. **It does not any more**: the account hosts no project
  repositories, so a project is only the folder on the computer that has it.
  The engine's `shell.run` uses the user's own `git`; Hook holds no project
  credential.
  Two flags bring it back together — `ACCOUNT_SYNC` in
  `crates/hook-core/src/git.rs` (the client: the credential, the clone in
  `agent-home`) and `HOOK_GIT_SYNC=1` on the account service (the server: until
  then `/api/git` and `/auth/git-token` answer `git_sync_disabled`). The policy
  is kept for that return: an account with cloud sync off keeps its projects
  local — no remote and no git token. The account stored one bare
  repository per project; a pre-receive hook rejected pushes that would take a
  project over 200 MB or an account over 1 GB, and a single push was capped at
  100 MB.

- **Memory.** One row per entry over `/api/sync/memory`, folded into the same
  `/api/sync/changes` cursor as chats and projects. Last write wins on the
  device's clock, and a forgotten memory is a tombstone, so a deletion on one
  computer does not come back from another. It is not one document per account
  on purpose: two devices editing different memories merge instead of
  overwriting each other.
- **The live relay.** `/api/relay` is a WebSocket, not a store: presence, remote
  commands and the live copy of a turn on another machine. It is gated by the
  sync switch, so an account that turned sync off cannot
  reach another device through it. A missed frame costs nothing; the viewer
  reloads the chat through the normal sync path.

Project identities belong to the account, not to an installation. Because both
Hook and Hook Workspace open the same projects folder on a machine, two windows
can see the same folder under two different local ids; the account's id wins. A
folder bound to an account project keeps its id and its place — including a
folder that already holds work — and a duplicate name coming back from the
server makes the local copy adopt the account's id rather than create a second
folder. A folder the account cannot accept — a name
over 64 characters, or one Windows reserves — stays on that machine and is
skipped by itself, so one impossible name cannot stop the rest of the account
from syncing.

Hook 0.3.0 got that wrong, and an install that ran it can still show the
result: `site`, `site (2)`, `site (2) (2)`, one level per sync round, because
each window listed the other's collision folder as a project of its own and
pushed it as a new one. `dev/cleanup-duplicates.py` repairs that: it keeps the
folder at the project's own name, deletes the empty copies and their account
rows (a dry run first, `--apply` to do it), and rewrites the products' notes to
the account's ids. **Remove** in Settings and the agent's `delete_project` do
the same one project at a time, and leave its folder in the trash for a week.

A project is deleted by deleting its folder or with **Remove** in Settings. Its
note goes and the account gets a tombstone, so the next pull cannot create the
folder again — the two together are what make a deletion stick. The folder is
not destroyed: it moves into that product's trash and stays there for seven
days, where **Restore** in Settings and the agent's `restore_project` bring it
back with its files. After the week the copy and its entry are deleted on the
next listing (the sweep runs at most hourly). Its files were never uploaded, so
after that the project is gone: the folder was the only copy. A restore whose
copy was already emptied by hand brings the project back as an empty folder.
The trash belongs to the product that did the deleting — the folder is on this
machine either way, so another product sees the project as deleted and asks no
further questions. A deletion on one computer removes the account's row;
another computer keeps its own folder, because nothing about its files was ever
uploaded.

On Windows, Hook runs the git commands it launches — a project's own repository,
an agent's `git` — without opening terminal windows.

Quotas: 250 MB of conversation JSON, 250 MB of chat pictures, 5,000 chats,
200 projects and 1,000 memories per account. Limits are server constants in `server/sync.mjs` and
`server/git.mjs`. A project folder that disappears takes its project off the
account with it (a tombstone, not a missing row); sign-out leaves the account's
data in place. `DELETE /api/sync/account` (app token)
removes the account's chats, pictures, memories, repositories and the Workspace
content it owns, plus its memberships, comments and assignments in other
people's projects; it keeps the account row and its tokens, and it keeps working
for an account whose sync is switched off. Deleting the **account**
is `DELETE /api/auth/account`, which uses the same purge and then removes the
account row (with its tokens, devices, reports, usage and credits) — see
[One account](account.md).

The policy itself is `syncRefusal()` in `server/plans.mjs`, applied by a gate on
every sync route except the account deletion, and mirrored client-side by
`policy_for()` in `sync.rs` — which also polls `/api/auth/me` every minute so a
sync switch or an advanced-mode change made in another product arrives without a
restart.

Signing a different account in on the same machine moves the previous account's
conversations to `accounts\<id>\` instead of uploading them anywhere. Project
folders are the user's own files and stay where they are.

An AI report (see [Reporting AI output](reporting.md)) is the one deliberate
exception to "sync everything": it contains what the user chose to send, never
the whole account.

---

[Documentation](README.md) · [Hook](../README.md)