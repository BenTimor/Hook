# Hook relay protocol (v1)

The relay is how one of the user's devices drives work on another one. It is a
WebSocket hub at `/api/relay` on the account service. It routes **ephemeral**
frames: presence, commands, live chat/agent events and preview requests. It is
not a second store: conversations still travel through `/api/sync`, and a viewer
that missed frames catches up by reloading the chat.

The machine that actually runs an agent is the **host**. Every other device is a
**controller**. Hook's desktop app is the host (`Product::Chat` with
`coding_agents`), and `hook --headless` is the same backend with no window; Hook
on a phone, Hook Workspace, Hook Web and Hook Browser's `hook-host` are
controllers. A machine can have one host connection and
any number of controller connections — Hook and Workspace on the same computer
share one device id, and a command for that machine always goes to the host.

Hook Web — Hook in a browser tab — is both at once. It is a controller that runs
`code.run` on the account's other machines and forwards its project, folder and
browser calls to the machine that owns them (see *RPC* below). It is also a
**machine of its own** on the account: `kind: "web"`, `platform: "web"`,
`canHost: false`, named "Hook Web", present in `GET /api/devices` and in
Settings → Devices while a tab is open and gone when the tab closes. One browser
profile is one device: its id (`web_…`) lives in the tab's `localStorage`.

## Connecting

```
wss://hookcode.io/api/relay
Authorization: Bearer <app token>
x-hook-device: <device id from account.json>
```

The server resolves the token with `apiUser` (scope `app`), checks the account's
cloud-sync switch (`remoteRefusal`; every account may use remote control while
the switch is on), and verifies the
device id matches the token row when one is recorded. A refused connection is
answered before the upgrade with the usual JSON error shape.

A browser tab cannot set an `Authorization` header on a WebSocket handshake, and
a token in a URL would end up in every log on the way, so it joins with a
short-lived **relay ticket** instead:

```
POST /api/relay/ticket  { "deviceId": "web_…" }  ->  { "ticket": "…", "expiresAt": … }
wss://hookcode.io/api/relay?ticket=<ticket>
```

The route takes the ordinary Bearer app token and answers `503` when the server
has no session secret to sign with, `403` when the account refuses remote
control and `401 device_mismatch` when the token is already bound to another
device. The ticket is an HMAC over the account subject, the device id and an
expiry a minute out (`relay-ticket.mjs`); the relay accepts it only for an
approved account, and from there the connection is the ticket's device. Presence
and the device row work as they do for a native client.

The first frame must be `hello`:

```json
{
  "v": 1,
  "kind": "hello",
  "device": {
    "id": "dev_...",
    "name": "Ben's PC",
    "kind": "desktop",
    "platform": "windows",
    "arch": "x86_64",
    "appVersion": "0.4.0",
    "instance": "6f1c2a9e-4b7d-4f0a-9c3e-2d5b8a1f7c64",
    "product": "chat",
    "role": "host",
    "canHost": true,
    "capabilities": {
      "codingAgents": true, "projects": true, "previewPages": true,
      "previewWorkspace": true, "workspaceTools": true, "browser": false
    },
    "specs": { "cpuCores": 16, "projects": 4 }
  }
}
```

`instance` is a random id that one process launch generates (at most 64
characters). Every product on a computer shares the account file and so its
device id; the instance is what tells the processes apart. Ownership of a turn
is the pair (device, instance) — Hook in the tray and Hook Browser on the same
computer are two owners. It is not stored in the device row. An older client
sends no `instance`; the relay reads that as `""`, and every ownership check
falls back to the device id alone for it (see *Turn leases* below).

`role` is `host` only when the product can run agents (`chat` or `headless`).
Anything else is a controller. `name` is used only when the account has never
seen this device; after that the server is authoritative and the UI reads it
from `GET /api/devices`. A Hook Web tab sends `{ "kind": "web", "name":
"Hook Web", "platform": "web", "product": "chat", "role": "controller",
"canHost": false, "capabilities": {}, "specs": {} }`. A host that has remote control switched off is present
but refuses commands.

## Frames

Every frame is one JSON object, tagged by `kind`. The server caps a frame at
512 KB, a controller at 240 frames per minute and a host at 1200: a host is the
connection that mirrors a running turn, and it coalesces deltas (`turn::emit`,
one relay frame per 400 ms) so a fast model cannot outrun that budget. A
connection over its cap is closed with `1008` and the frames it never sent are
gone — the host reconnects, but the gap is not replayed.

Client → server:

| kind | shape | meaning |
| --- | --- | --- |
| `hello` | above | Register this connection. Must be first. |
| `subscribe` | `{chatId}` | Watch live events for one chat. Idempotent. |
| `unsubscribe` | `{chatId}` | Stop watching it. |
| `rpc` | `{id, to, method, params, instance?}` | Ask a process on a device to do something. `instance` (optional, at most 64 characters) names which process on that device should receive it. |
| `rpcResult` | `{id, ok, result?, error?}` | Answer an RPC addressed to this host. |
| `publish` | `{chatId, payload}` | Fan out a live event to this chat's subscribers. A host, or the connection whose (device, instance) holds the chat's live turn lease — a phone runs the turn of a message written on it. |

Server → client:

| kind | shape | meaning |
| --- | --- | --- |
| `ready` | `{device}` | The account and the row are accepted. |
| `presence` | `{devices:[...]}` | The account's devices changed, or one's state did. |
| `event` | `{chatId, payload}` | A live event from the chat's host. |
| `rpc` | `{id, from, fromInstance?, method, params}` | A controller asks this host to act. `fromInstance` is the caller's process instance (informational only; an older server omits it). |
| `rpcResult` | `{id, ok, result?, error?}` | The answer to an RPC this device sent. |
| `error` | `{code, message, id?}` | A frame was refused. `id` names the RPC when one exists. |
| `leaseExpired` | `{chatId, ownerDevice, ownerInstance, epoch}` | A turn lease expired without its owner renewing: hosts of the account are offered the chat. `ownerInstance` is the process that held it (`null` for a lease written by an older client). |
| `turn` | `{chatId, lease}` | Who holds a chat's turn, to its subscribers: on subscribing, and again whenever a claim changes the owner or epoch, a release happens, or a lease expires. `lease` is `{ownerDevice, ownerInstance, ownerName, epoch, expiresAt, live}` or `null`.

`payload` inside `event` is owned by the app, not the relay. It is the same
`StreamEvent` / agent update the local engine emits, so the
renderer does not learn that the run is remote.

### RPC

- **Turn leases** are answered by the relay itself, never by a host. A chat has
  one lease at a time — `{chatId, ownerDevice, ownerInstance, epoch, expiresAt,
  live}` — and the account service is only the referee; no turn runs there.
  The owner is a process, the (device, instance) pair: another process of the
  same computer (one account file, one device id) is another owner.
  `turn.claim` `{chatId, ttlMs?}` takes it (15 s by default, at most 60 s): granted
  when nobody holds a live lease, when the caller's own (device, instance)
  already holds it (renews under the same epoch), or when it expired — a
  hand-over bumps the epoch. A live lease held by another device *or another
  instance of the same device* is refused `lease_held` with the holder's lease
  (including `ownerInstance`) in the error. `turn.renew` `{chatId, epoch}`
  extends the caller's own lease and is refused `lease_lost` (with the current
  lease) once someone else claimed it; `turn.release` `{chatId, epoch}` gives a
  finished turn's lease up. Both match the caller's device **and** instance, so
  one process can neither renew nor release another's lease.
  `turn.lease` `{chatId}` reads it. The caller is always the connection's own
  device and instance; a `to` naming another device does not claim on its
  behalf. The epoch is monotonic per chat: a lease that was given up keeps its
  row (`expiresAt` reads `live:false`, the chat reads as unheld) so the next
  claim counts on from its epoch instead of starting at 1 again.
  **Compatibility:** a connection that sends no `instance` (`""`) and a lease row
  written before instances existed (`ownerInstance: null`) fall back to the old
  device-id comparison everywhere — the server can deploy before the apps
  update, and the strict rule applies once both sides carry instances.
- **`turn.stop`** `{chatId}` stops the turn the chat's lease says is running.
  It goes to the connection whose instance holds the lease, whatever its role —
  a phone that wrote the message is the one running its turn, a Stop pressed on
  the computer has to reach that phone's engine, and a Stop from another window
  of the *same* computer is delivered to the process holding the turn instead
  of being answered locally. The answer is `{stopped:false}` only when nobody
  holds a live lease or the calling connection is the holder itself (whose own
  backend cancels locally); an owner connection that is gone is
  `device_offline` (the sweep expires its lease within 15 s). A device-only
  lease (older client, `ownerInstance: null`) keeps the host-first choice of
  the whole device.
- **`turn.start`** `{chatId, from?}` asks a host to run (or carry on) a
  conversation's turn: the host continues from the last checkpointed round when
  the reply was cut off (`interrupted`, or a leftover `streaming` row it first
  settles), otherwise answers the last unanswered message, and mirrors the turn
  back to the caller. Its copy of the chat must already have arrived through sync.
  A host that is already running that conversation answers `busy`: the message
  the caller pushed is in the chat its turn is reading, and that turn answers it.
- **Watching a turn.** A chat's subscribers get a `turn` frame when they subscribe
  and whenever the holder changes, the lease is released, or it expires. The
  lease names the holder's device and process (`ownerDevice`, `ownerInstance`)
  and the device's display name (`ownerName`). No window draws a machine's name
  from it: which machine or process holds a lease is plumbing.
  The thread reads one thing from it — a live lease held by another device means
  the reply on screen is being written there, so the checkpoint this device holds
  (its in-flight reply travels as `interrupted`) is drawn as running and is not
  offered as one to continue. A frame that says no lease is live ends the
  activity line and note the turn it described left behind.
- **Mirroring.** The process running a turn publishes its stream — `started`,
  reasoning, deltas, steps, `done` — to the chat's subscribers whether it is a
  host or a controller: the lease is what entitles it to, and while the lease is
  live it gets the host's frame budget. The entitlement is the holding
  connection's (device, instance), so another process of the same computer
  cannot publish for the chat and falls back to the controller's frame budget;
  a lease with no `ownerInstance` or a connection with no instance falls back
  to the device id comparison. A phone (or a tab) that wrote the
  message therefore shows the same thinking and answer on the computer watching
  the chat. A single mirrored frame over 2 MB (a `started` or `done` carrying a
  huge conversation) is left to sync rather than sent.
- When a lease expires and its owner does not renew it (a locked phone, a quit, a
  crash), the relay offers the chat to the account's hosts as `leaseExpired`
  `{chatId, ownerDevice, ownerInstance, epoch}`, once. A host that joins the
  relay later is offered any turn orphaned in the last ten minutes again —
  except the orphan of its own instance, since that is the lease it might still
  be running. A restarted process has a new instance and is offered its
  machine's dead process's lease (the old rule excluded the whole device id);
  a host with no instance, or an orphan whose `ownerInstance` is `null`, keeps
  the device-wide exclusion.
- A host takes the chat over only if it holds this machine's own copy of the
  chat (it pulls the account's copy first), the copy's epoch is no newer than
  the expired one, and the copy holds a turn still waiting: an unfinished reply
  (`interrupted` or a leftover `streaming` row), or the person's own unanswered
  message — a phone that stopped within a second of sending synced the message
  and no reply row at all. It claims the lease itself. An unfinished reply is
  settled as `interrupted` and continued with a frame telling the model which
  machine went away, so whatever that machine's scripts did after the last
  recorded result is treated as unknown, never retried; an unanswered message
  is simply answered there.
- `to` is the target **device id**, not a connection. The server routes it to
  that device's host connection. If no host is online the caller gets
  `rpcResult {ok:false, error:{code:"device_offline"}}` immediately; v1 does not
  queue a command for a machine that is off.
- `instance` (optional, a string of at most 64 characters) names the **process**
  on that device. Every product on a computer shares the device id, and Hook in
  the tray and Hook Browser's `hook-host` can both be host connections, so the
  relay then routes the RPC to the open connection whose
  `hello.device.instance` matches — whatever its role or product. This is how a
  `turn.start` from a window reaches the process holding the turn. A process
  that is not connected answers `rpcResult {ok:false,
  error:{code:"device_offline", message:"That process is no longer connected."}}`
  rather than falling back to another connection of the machine. With
  `instance` absent or `""` the relay chooses exactly as before: the device's
  host connection, or its browser connection for `browser.*` methods. Targeting
  another connection of the caller's own device is allowed; only an RPC that
  would reach the caller's own connection is `self_target`. A present
  `instance` that is not a string or is longer than 64 characters is `bad_rpc`.
- The server adds `from` (the caller's device id) and, on the forwarded `rpc`
  frame, `fromInstance` (the caller's process instance, `""` for an older
  client). `fromInstance` is purely informational for the host; an older server
  omits it. The host answers with the same `id`; the server remembers which
  connection called and routes the result back there, so two controllers
  sharing a device id cannot see each other's answers.
- An unanswered RPC expires after 60 seconds and the caller gets `rpc_timeout`.
- `code.run` is the one execution method: `{chatId, code, timeoutMs,
  maxOutputBytes, maxOutputLines, memoryBytes, stackBytes, maxHostCalls,
  userInitiated, origin?, originInstance?, cleanup?}`. It runs the whole script
  on the host with the host's tools, caps the sandbox at 50 seconds, and returns
  the execution record. A sub-agent started inside that script is created on the
  host; it is not a separate RPC. `origin`/`originInstance` name the machine
  and process running the turn the script is part of, so a `cleanup.add`
  inside it is recorded there (below); `cleanup: true` marks the script itself
  as a cleanup step (it may not register more cleanup and has no origin).
- `cleanup.register`, `cleanup.list` and `cleanup.remove` are the one part of
  the relay that belongs to the machine running a turn rather than the machine a
  script runs on: a script on another computer forwards its
  `cleanup.add`/`list`/`remove` here with `{chatId, ...}`, and the origin
  keeps the step on its board (`cleanup.rs`) and runs it when the turn ends,
  back on the registering machine through `code.run` with `cleanup: true`.
  `register` carries `{chatId, name, code, timeoutSecs, machine, machineId,
  userInitiated}`; `remove` carries `{chatId, name}`.
- `agent.stop` is `{id}` (or the older `{agentId}`) and stops a child
  conversation the host is running.
- `projects.list`, `projects.create`, `projects.delete`, `projects.restore`,
  `projects.trash`, `folders.browse` and `folders.pin` are the project/folder
  surface the chat agent uses. Project paths are resolved by the host; a
  controller supplies a name or a path it reached through `folders.browse`.
- `agent.start`, `agent.steer`, `agent.answer`, `agent.status`, `agent.list`,
  `sessions.list` and every `coding.*` method are **historical**: phase 5
  removed the `pi` supervisor and the direct coding chat. An older client that
  sends one gets `unknown_method`; the server keeps the route only for old
  clients. `question.answer` / `question.decline` remain for a question whose
  turn is parked on a host, including a sub-agent's.
- `browser.tabs`, `browser.read`, `browser.find`, `browser.waitForText`,
  `browser.fill`, `browser.type`, `browser.upload`, `browser.open`, `browser.show`,
  `browser.focus`, `browser.close`, `browser.navigate`, `browser.eval`,
  `browser.cdp` and `browser.screenshot` are answered by a machine running Hook
  Browser. The first three read a tab; `waitForText` waits for visible text or a
  match to appear/disappear; `fill` replaces a field's whole content and
  `type` types into it character by character, while `upload` puts local files
  into a file input; a tab blocked by a JavaScript dialog is reported in
  `browser.tabs` and answered with `browser.cdp` `Page.handleJavaScriptDialog`;
  `screenshot` returns the named tab as a base64 PNG
  the caller puts in the conversation as a picture message; the rest open (a
  visible tab, or a hidden one with `hidden: true`), reveal, focus, close or
  navigate one, or act in it — `eval` runs a script with the page helpers
  installed and `cdp` sends one raw DevTools protocol command.
  The model-facing names are the API paths (`read_page`,
  `switch_tab`, `run_js`, `screenshot_tab`, …); `Op::method` is what crosses
  the relay. A tab argument is the short stable id from `browser.tabs`
  (`t3`), never a strip position. They target
  a device by *browser*, not by `can_host`, because a browser is a controller
  rather than a place agents run. Their own budgets are set to fit under the
  60-second RPC timeout below: a protocol call waits 50 seconds, and a script is
  stopped at 40.
- Hook Web is a controller whose machine calls are forwarded, not answered: the
  `projects.*`, `folders.browse` and `browser.*` methods it accepts from its
  own agent go over the relay to the device the user named — or to the one
  device that fits — and are served by that device's host (or, for `browser.*`,
  its Hook Browser). The tab itself is never a host.
- `projects.create` creates a folder on the host from a name and an optional
  description; `projects.delete` takes the name `projects.list` showed and moves
  the folder into the host's trash; `projects.trash` lists it and
  `projects.restore` puts it back within seven days.
- `folders.browse` walks the host's directories one level per call, so a
  controller can start a chat — or a run the chat agent drives — in a folder
  that is not one of the account's projects. `{path}` is a full path; an empty
  or missing `path` answers the places browsing starts from: the host's starred
  folders, then `Home`,
  `Projects`, and on Windows the drives. The answer is directories only:

  ```json
  {
    "path": "C:\\Users\\me",
    "parent": "C:\\Users",
    "entries": [
      { "name": "Documents", "path": "C:\\Users\\me\\Documents", "pinned": true }
    ],
    "truncated": false
  }
  ```

  `truncated` says the level held more folders than one answer carries, and
  `pinned` says the host has starred that folder. No method returns a file's
  contents, and the caller never has to build a path: `parent` and each entry's
  `path` are the host's own canonical strings.
- `folders.pin` stars one directory so every controller sees it first next
  time: `{path, pinned}` answers `{ "pinned": ["C:\\Users\\me\\work", …] }`,
  the host's whole list in its own order. The star is stored on the host (in its
  `settings.json`, at most 12), never on the account, because a folder exists on
  one machine or nowhere.

### Presence

`devices` is the account's device rows, merged with the live connection map:

```json
{
  "id": "dev_...",
  "name": "Ben's PC",
  "kind": "desktop",
  "platform": "windows",
  "arch": "x86_64",
  "appVersion": "0.4.0",
  "product": "chat",
  "canHost": true,
  "online": true,
  "hostOnline": true,
  "role": "host",
  "remoteAllowed": true,
  "lastSeen": "2026-11-22T09:45:14.000Z",
  "capabilities": {
    "codingAgents": true, "projects": true, "previewPages": true,
    "previewWorkspace": true, "workspaceTools": true, "browser": false
  },
  "specs": { "cpuCores": 16, "projects": 4 }
}
```

`online` means any connection for that device is open; `hostOnline` means the
machine can accept agent commands right now. A machine that is only running
Workspace is online but not a host, and the UI must not offer it as a target.

## REST

All routes are under `/api`, need an app token, and use the same signed-in +
sync-on gate as the socket.

| route | meaning |
| --- | --- |
| `GET /api/devices` | `{devices:[...]}` — online and offline, newest first. |
| `PATCH /api/devices/:id` | `{name?, remoteAllowed?}` — rename, or stop this machine accepting remote commands. |
| `DELETE /api/devices/:id` | Forget the device and revoke every token it held. |
| `POST /api/relay/ticket` | `{deviceId}` → `{ticket, expiresAt}`: a one-minute ticket for the relay socket, for a client that cannot send an `Authorization` header (Hook Web). |

The server never stores chat content in these routes. A device row is a name, a
shape, a version, a capability summary and a last-seen time.

## Direct coding-chat stubs (historical)

The `sync_remote_chats` route and the `remoteChat` change remain for clients
from before phase 5. A new client never creates a stub: a sub-agent is an
ordinary conversation and syncs in full, and a legacy direct chat is migrated
locally at boot. The server still refuses a full chat whose `meta.kind` is
`"coding"`, so an old client cannot upload one by accident; new clients never
set that field.

A stub push is best-effort: an account service that predates the route must not
stop ordinary chats from syncing. The client logs the failure and tries again on
the next cycle.

## Limits and failure

- A deploy restarts the process and drops every socket. Clients reconnect with
  jitter, re-send `hello` and their subscriptions, and re-fetch presence.
- Presence is in memory; `lastSeen` is in SQLite. A restart shows devices
  offline until they reconnect.
- Live frames are best-effort. A viewer that falls behind reloads the chat from
  `store`/sync instead of trying to replay a gap. That is also why a finished
  turn is never inferred from silence: the owner's transcript decides whether
  anything is still streaming.
- Nothing in a frame is logged. The relay logs connection counts and error
  codes only.