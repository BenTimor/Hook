# Plan: one host, one owner — fixing what broke in the Play Store release chat

**Status:** implemented · 28 Dec 2026 — W1–W5 and W7 done. W6: unit/integration tests and the browser smoke checks (`--host-lifecycle`, `--code`) pass on the dev and the packaged release builds; the signed-in replay on the reinstalled apps passes for the browser host (a slow host call keeps one host and `browser.*` answers; same-process Stop; sync across processes). Per-process ownership (W2) takes effect once the account service is deployed — the server half ships with this commit's deploy tag.
**Bug:** Hook → Hook Roadmap → *Bug: chat from Hook Browser stuck — Stop spins forever, thoughts/tools not streamed after reopening the panel, browser tools report Hook Browser not running* (`tk_-i4OtBs_9t31`)
**Where the analysis lives:** the chat "Investigating Play Store release bug" (28 Dec) and the release chat `e6166551-ed0c-4b6b-a4a3-7e92d5b9387c`. Source references are to `HEAD` `b9a7b58`.

## 1. What went wrong, in one paragraph

A chat started in Hook Browser's dock is run by the browser's own `hook-host` (pid 28448), a host that survived an earlier browser run. A script host call that legitimately took longer than 30 s (`shell.run` for the release build, then `jobs.wait`) hit the channel client's hard 30-second request timeout; the client recorded the host's port as refused and the next call launched a **second** `hook-host` (pid 26812) over the live one. The second host overwrote `~/.hook/browser-channel.browser.json`, the browser adopted it, and from then on the browser polled a host with none of the turn's state: every `browser.*` call timed out with "Hook Browser is not running on that machine". Stop could not reach the turn either — the lease is keyed by **device id**, and every product on one computer shares one; so Hook Chat believed it owned the turn (no local stream, nothing sent) and the relay's `turn.stop` short-circuits when the caller's device is the owner's. Hook Chat, opened mid-turn, got the status line (a `note`) but dropped every reasoning/delta/tool frame because the store only opens a live block on a `started` event it never received. The orphaned host kept the build job alive for 54 minutes after the apps were restarted, so the new processes knew nothing about it.

## 2. What must be true when this is done

| # | Invariant | Today |
| --- | --- | --- |
| I1 | **One browser, one host.** At most one browser `hook-host` serves a browser profile; a second is never launched while a live own host answers `/health`; a host the browser adopted is tracked and killed when the browser exits. | A survivor host is adopted untracked; a refused port launches a second one (hook_host.cc:120, 242) |
| I2 | **A slow request is not a dead host.** No request timeout invalidates the channel or starts a host; only a failed `/health` probe on the descriptor's port can. | `hook_channel.cc` 315, 338–340 |
| I3 | **Every host call may take as long as the host allows it.** No client ceiling below the host's own deadline (browser.cdp 50 s, run_js 40 s, waitForText 30 s, forwarded shell.run 50 s, jobs.wait up to 600 s). | 30 s on every request; a 1600 s job call |
| I4 | **A turn has one owner process.** A lease belongs to a (device, instance) pair; another process of the same computer cannot claim, renew, release or publish for it — it gets `lease_held`. | `leases.mjs` 71–101 (`owner_device` only), `relay.mjs` 297, 489 |
| I5 | **Stop reaches the process that runs the turn**, from any window; if nothing was stopped the caller is told, and the button stops spinning. | `commands.rs` 1182 (skipped for same device), `relay.mjs` 594, `channel.rs` 562 (discards the result) |
| I6 | **A window that opens a chat mid-turn sees the live stream** — thinking, scripts, status — and knows it is someone else's turn. | store drops deltas without a `started` event (`useChatStore.ts` 585, 591, 607); `mine` compares device ids (`relay.rs` 683) |
| I7 | **A message sent from another window while a turn runs is steered into that turn** (or refused plainly) — never a second engine on the same chat. | same-device claim is "a renewal" (`leases.mjs` 83) → two engines ran 13:00:27–13:00:46 |
| I8 | **A background job is visible and stoppable from any window looking at the chat**, and a job of a dead process never claims to be running. | `jobs.rs` in-memory per process; `list_jobs`/`stop_job` are local commands |

## 3. Workstreams

Each workstream is self-contained enough for one agent. Dependencies are in §4.

### W1 — Channel client and host lifecycle (browser overlay + hook-host)

**Today**

- `browser/overlay/src/hook/browser/channel/hook_channel.cc`: every `SendRequest` sets `SetTimeoutDuration(base::Seconds(30))` (315); on no reply the callback inserts the port into `refused_` and drops the descriptor cache (338–340). A timeout is treated exactly like "the host is gone".
- `HookChannel::WithDescriptor` → `EnsureOwnHost` (194–206): if `OwnAdoptable()` is false (own descriptor refused) it calls `host::EnsureRunning`. The Launcher (`host/hook_host.cc`) knows only hosts it launched itself: `state_ == kRunning && !ChildAlive()` → `kIdle`; `kIdle` → `Start()` (120–121). A host adopted from an earlier browser run is not tracked → a second host starts and overwrites the descriptor.
- `hook_host.cc` 242: the `AtExitManager` task that terminates the child exists only for the child this process launched.
- `crates/hook-core/src/channel.rs` `Channel::serve` writes `browser-channel.<product>.json` unconditionally — last writer wins.
- Packaging: the installed `hook-host.exe` (24/12 13:40, after `ef0aefb`) is older than the 28/12 browser binaries; `browser/tools/build.mjs:144` only checks that a release `hook-host` exists, not that it was built from the same tree.

**Change**

1. **Per-request timeout.** `HookChannel::Get/Post` take a timeout (default 30 s). The page's host-call route (`HookPageHandler::RunCall` → `POST /browser/runtime/<run>/call`) must not time out under the host's own answer: either no loader timeout, or the run's remaining budget + 15 s (the page knows `limits.timeout_ms`; it can pass the remainder in the call). The host already answers a call that ran past its deadline (`RunDesk.deadline` in `browser.rs`), so the client timeout is only a backstop.
2. **Failure ≠ refusal.** In the response callback do **not** insert into `refused_` on a network error or timeout. Only `Check`/`Probe` (`/health`) decides a host is not answering — on failure it marks the port refused as today, and only then may the own-host path launch. A slow request returns its error to that one caller; the channel stays on the host.
3. **Adopt means track.** Add `host::Adopt(pid)` to the Launcher; `HookChannel` calls it when it adopts the own descriptor whose `/health` answered. The launcher records the pid, goes to `kRunning`, and registers the same `AtExitManager` termination for it. `ChildAlive()` for an adopted pid opens the process (`base::Process::Open(pid)` → `IsRunning()`) on Windows.
4. **Launch only after a probe.** Before `host::EnsureRunning`, if an own descriptor exists that has not been probed (or whose last probe is old), probe `/health` with a short timeout; launch only if it fails. (This is what turns "the port is in refused_" into "the host really is not there".)
5. **Host singleton.** Before a host publishes its descriptor (`Channel::serve` or `hook-host`'s main), read the existing own descriptor; if its pid is alive and `/health` answers, exit 0 with a line to stderr and write nothing. Two browsers or a manual start can then never replace a live host.
6. **Fresh host binary.** Make `browser:build`/`browser:package` rebuild `hook-host` from the same tree (or fail when the release binary is older than `crates/hook-core`/`crates/hook-host` sources). Document it in `docs/browser-host.md`.

**Tests**

- `browser/tools/smoke.mjs --host` additions: (a) a host started before the browser is adopted and is not doubled; (b) a deliberately slow channel request (fake host delaying a response past 30 s, or a real `jobs.wait`) starts no second host and `browser.*` still answers; (c) starting a second `hook-host` against the same shared dir exits without replacing the descriptor; (d) closing the browser kills the adopted host.
- Rust: a unit test for the descriptor singleton in `channel.rs` (if it lives there).

**Done when** a host call that takes minutes leaves exactly one `hook-host.exe` and the next `browser.tabs` succeeds.

### W2 — Relay and leases: ownership by (device, instance) — server

**Today**

- `server/leases.mjs`: row is `(google_subject, chat_id)` with `owner_device`, `epoch`, `expires_at`. `claimLease` treats a live lease of the same `owner_device` as a renewal under the same epoch (83); `renew`/`release` match `owner_device` (128, 153); `recentOrphanedLeases` excludes the same device id (223).
- `server/relay.mjs`: `stopTurn` (588–623) returns `{stopped:false}` when `lease.ownerDevice === conn.deviceId` and otherwise sends to `open.find(role==="host") ?? open[0]` of the owner device — never to the connection that holds the lease (both same-device processes have role controller/host mixed). `publish` (489) and `frameBudget` (297) grant the turn to any connection of the owner device. `sendTurn`/`broadcastTurn` send `ownerDevice` only.
- No per-process identity exists: `devices.rs::profile` sends the shared device id for every product on the machine.

**Change**

1. `hello.device.instance`: a random id per process launch (uuid), sent in `hello`, validated (string ≤ 64, default `""` for older clients) and kept on the connection (`conn.instance`). Not written to the devices row.
2. `turn_leases.owner_instance TEXT` — `CREATE TABLE` in `api.mjs` line 1061 and an `ALTER TABLE` next to the other migrations. `leaseOf` returns `ownerInstance`.
3. `claimLease(db, subject, chatId, device, instance, {ttlMs})`:
   - "another owner" = different device **or** different instance;
   - live lease of another owner → `lease_held` with the lease (now including `ownerInstance`);
   - same owner live → same epoch (renew); any other claim → epoch + 1;
   - `renewLease`/`releaseLease` match device **and** instance (and epoch).
   - `recentOrphanedLeases`: exclude only this instance — a restarted process of the same computer must be offered its dead instance's lease (the current `owner_device != ?` never offers it).
4. `relay.mjs`:
   - `leaseRpc` passes `conn.instance`; `turn.lease` answer includes `ownerInstance`.
   - `stopTurn`: the owner is the connection among `presence.connections(subject, lease.ownerDevice)` whose `instance` is `lease.ownerInstance`. `stopped:false` only when that connection **is** the caller. Owner connection gone → `device_offline` (the sweep expires the lease within 15 s).
   - `publish` and `frameBudget`: holds the turn only when `lease.ownerInstance === conn.instance`.
   - `turn` frames (`sendTurn`, `broadcastTurn`): add `ownerInstance` (owner name logic unchanged — still the device's name).
5. **Compatibility.** Deploy the server first: a connection without an instance (`""`) or a lease row with NULL `owner_instance` falls back to the old device-id comparison everywhere. After the apps update, both sides carry instances and the strict rule applies.
6. Tests in `server/relay.test.mjs` (two connections, same device id, different instances):
   - second claim while the first is live → `lease_held`; after expiry → granted, epoch + 1;
   - `turn.stop` from the non-owning connection is delivered to the owning connection and its answer returns; from the owning connection → `stopped:false`;
   - a non-owner connection cannot `publish` for the chat; its frame budget stays the controller's;
   - a host that joins with a new instance is offered the expired lease of its device's dead instance;
   - old-client fallback: no instance behaves as today.
7. Docs: `docs/relay-protocol.md` (hello, lease shape, stop routing, publish rule, orphan offers).

### W3 — hook-core: the instance, stop to the owner, messages into the running turn

**Today**

- `crates/hook-core/src/devices.rs::profile` — no instance field.
- `crates/hook-core/src/lease.rs` — `Lease` has `owner_device`; `claim`/`renew`/`release` are RPCs the server answers against `conn.deviceId` (so no client change is needed to send the instance once the relay reads it from the connection).
- `crates/hook-core/src/commands.rs::stop_stream` (1147–1190): after the local cancel fails it reads `lease::current` and only calls `turn.stop` when `lease.live && lease.owner_device != me` — false for the browser host because `me` is the same device id. It also returns `Ok(())` before the RPC's answer is known.
- `crates/hook-core/src/relay.rs` `Inbound::Turn` (679–690): `mine = owner == self.device_id()`.
- `crates/hook-core/src/engine_turn.rs` 133–180: on `Ownership::Held` this process pushes the chat and calls `turn.start` on the holder; `remote.rs` `turn.start` answers `busy` when the holder is already running the chat — but nothing puts the caller's new user message into the holder's running turn (only local `steer` calls exist: `commands.rs` 941, `session.rs` 160, `jobs.rs` 361). The doc's promise "that turn answers it" is not implemented for a message that arrived by sync.

**Change**

1. `AppState.instance_id: String` (uuid v4 at boot, `boot.rs`); `DeviceProfile.instance` filled from it (`devices.rs::profile`).
2. `lease.rs`: `Lease` gains `owner_instance: Option<String>` (`serde(default)`); helper `lease.owned_here(state)` = `owner_device == local_id && (owner_instance.is_none() || owner_instance == instance_id)`; use it wherever "is this my turn" is decided.
3. `relay.rs`: `Inbound::Turn` → `mine` per the helper; pass `ownerInstance` through in the `hook://turn` payload. TS `TurnView` (`apps/chat/src/lib/types.ts`, `apps/mobile/src/lib/types.ts`, `bridge.ts`) gains `ownerInstance`.
4. `commands.rs::stop_stream`: no local stream → `lease::current` → if live and **not owned here** → await `session::remote_rpc(owner_device, "turn.stop", {chatId}, 10 s)` and return its outcome to the window (see W4 for the result shape; e.g. `Result<StopOutcome, String>`, `{ stopped: bool, owner: Option<String> }`). If live and owned here but there is no local stream → `{ stopped: false }` (nothing to stop). Keep the coding/agent branch as is.
5. `remote.rs` `turn_start`: when `state.turns.is_busy(chat_id)` → instead of only `busy`, steer the last unanswered user message into the running turn: load the chat, find the last visible user message after the last assistant reply (the same test `turn::user_is_waiting` uses), `engine_turn::steer(state, &chat_id, msg)`; if steer returns `false` (turn ended in between) → `turn::kick`. Answer `{started:true, steered:true}` (or keep `busy` for an old caller). This makes a message from another window, or from the phone, actually reach the running turn.
6. Tests (cargo): `lease.rs` unit tests for the new shape; `turn.stop` reaches a local token through `remote::handle`; `turn_start` while busy steers the last user message into the inbox; `stop_stream` logic covered through a helper that takes the lease view.

### W4 — UI: live stream, running elsewhere, Stop that tells the truth

**Today**

- `apps/chat/src/store/useChatStore.ts`: `reasoning`/`delta` return early without `streams[chatId]` (585, 591); `tool`/`toolDone` need it too (607, 637); the only place it is created is the `started` event (493) — which is emitted once at turn start and is even skipped by the relay mirror for a chat over 2 MB (`turn.rs` `MIRROR_MAX_BYTES`).
- `turns[chatId]` is deleted when `turn.mine` (988) and `mine` is device-based → a same-computer turn never reads as "running elsewhere".
- `stop`: sets `stopping[activeId] = true`, awaits `api.stopStream` and does nothing on success (1312–1315); `stopping` is cleared only by a `done` without a streaming row (734) or an `error`.
- `packages/chat/src/ChatDock.tsx`: `stopping` is cleared only by a `note:null`, `error`, or a non-running `done` (480–487, 547, 567); `transport.stop` is `handler.stopMessage(chatId)` — `void`, no answer (`browser/ui/mojom.ts`, `hook_page_handler.cc`). On open the dock infers "running" from `messages.at(-1).status === "streaming"` (579) even when the host says `busy: false`.
- `ChannelBackend::stop` (`channel.rs` 562) discards `stop_chat_turn`'s bool and answers `{"ok":true}` always.
- `apps/mobile/src/store/useMobileChat.ts` has the same `turn.mine` / `turns` reducer (710) and should follow.

**Change**

1. **The store opens the live block itself.** On the first `delta`, `reasoning`, `tool` or `note` for a chat with no `streams[chatId]`, create `{ messageId: <id of the streaming assistant row in messages, or null>, text: "", reasoning: "", steps: [] }` and apply the event as usual. `started` keeps its "adopt the placeholder" rule; `done` keeps its placeholder switch (it already handles a pre-existing entry). A `started` that arrives later simply updates the block. Same in `useMobileChat.ts`.
2. **"Mine" by instance.** `onTurnEvent`: `turn.mine` now comes from the relay per instance (W3); keep deleting `turns[chatId]` only when mine; a same-computer browser-host turn then shows as `runningElsewhere` in Hook Chat (Thread already hides Continue and draws the checkpoint as running). Clear `stopping` when a `turn` frame says no live lease remains.
3. **Stop reports its outcome.**
   - `commands.rs::stop_stream` returns an outcome (W3 §4) — `{ stopped, owner }` or an error sentence.
   - `useChatStore.stop`: `stopped:false` or an error → clear `stopping[activeId]` and say so (toast: e.g. "The turn is not running on this computer."); `stopped:true` → keep the spinner until the turn settles.
   - Browser: `/chats/<id>/stop` answers `{ok, stopped}` — `ChannelBackend::stop` returns `Result<bool, String>` (true when a local token was cancelled); the page handler's `stopMessage` becomes a callback returning `{ok, stopped, error}` (mojom change + `browser/ui/mojom.ts`, `transport.ts`); `ChatDock.stop` clears `stopping` (and the ref) when `stopped` is false and shows the reason.
   - `ChatDock.openChat`: trust the host's `busy` — a `streaming` row on a chat the host says is not busy is a checkpoint (settle it), do not show the spinner (`ChatDock.tsx` 579).
4. Tests: extend `browser/ui/transport-test.ts` (stop-refused path, stream-without-started); the store has no test runner yet — add a small case in the existing test setup if there is one, else keep to typecheck and the runtime checks in W6.

### W5 — Jobs follow the turn's owner (phase 2)

**Today:** `state.jobs` is a process-local `JobBoard` (`jobs.rs`); `list_jobs`/`stop_job`/`stop_all_jobs` (`commands.rs` 1201–1220) read/write only the calling process's board; the desktop's `refreshJobs` (`useChatStore.ts`) re-reads the local empty list on every `select` and overwrites the list the relay's `jobs` events gave it. With W1 fixed an orphan host cannot outlive the browser, so "forgotten after restart" becomes true by construction — what remains is a job in a host the window is not talking to (browser dock's host while Hook Chat watches the chat).

**Change (after W1–W4):**
- Do not overwrite a list learned from `jobs` stream events with this process's own (empty) `list_jobs` unless this process is the turn's owner (`lease::current` owned here, or the local `turns.is_busy`).
- Route a Stop on a job row to the owner instance — add `jobs.list` / `jobs.stop` to `remote::handle` (calling the same `jobs` functions) when the chat's lease is held elsewhere; `stop_job`/`stop_all_jobs` from the window ask the owner over the relay.
- If the lease is free and no local job exists: the jobs list is the last mirrored one; a finished job's note is already in the chat.
- Docs: `docs/agent-engine.md` or where jobs are described.

### W6 — Verification (run, don't just build)

Per AGENTS.md, a change is done when the real apps were looked at, not only typechecked.

**Commands**
- `cargo test -p hook-core -p hook-engine` (needs the new tests), `node --test server/relay.test.mjs` (or the repo's script — check `docs/tests.md`), `pnpm --dir browser ui:build` (the dock bundle), `node browser/tools/smoke.mjs --host`, `pnpm browser:check --code`, `pnpm typecheck`.
- Rebuild and reinstall Hook Browser's host (`pnpm browser:host` + package/install) so the installed `hook-host.exe` is from the same tree.

**Runtime checks on BMO (the incident replayed)**
1. Chat from the browser dock; in a script call `jobs.wait({ id, timeout: 300 })` on a slow job (or `shell.run` a `ping -n 45`): exactly one `hook-host.exe` stays alive, `browser.tabs` answers afterwards, the script returns its own result/timeout rather than "Hook Browser is not running".
2. In Hook Chat, open the same chat while the dock's turn runs: thinking and tool cards stream; "running elsewhere" shows; Continue is not offered.
3. Stop from Hook Chat while the dock's turn runs → the turn stops, both UIs settle, the spinner clears. Stop from the dock → same. Stop when nothing is running → a sentence, not a spinner.
4. Send a message from Hook Chat while the dock's turn runs → the running turn is steered; no second assistant row from a second engine.
5. Close the browser while a host is running → the host exits (no orphan); reopen → one host; the chat is not left looking like it is still running.
6. A second `hook-host.exe` started by hand exits and does not replace the descriptor.
7. Restart both apps mid-turn → the chat does not pretend to be running (W4 §3's `busy` rule), and Stop on a resumed turn works.

### W7 — Docs

- `docs/browser-host.md`: one host per browser (adoption tracked and killed with the browser), per-request timeouts, the singleton, the fresh-binary rule.
- `docs/relay-protocol.md`: `hello.device.instance`, lease `ownerInstance`, `turn.stop` to the owning connection, publish/frame-budget ownership, orphan offers by instance, compatibility.
- `docs/agent-engine.md` / `docs/architecture.md`: a turn's owner is a process (device, instance); a message from another window steers into the running turn.
- `docs/repo-map.md` / `docs/change-map.md` only if a file moves or a new boundary appears (e.g. the new RPCs).
- This plan is a working document, not indexed in `docs/README.md`; delete or fold it into the reference docs when the work lands.

## 4. Order and agents

```
W2 (server, backward compatible) ─┬─ W3 (hook-core: instance, stop, steer) ─┬─ W4 (UI) ─┐
                                   │                                            │          ├─ W6 (runtime verify)
W1 (channel + host lifecycle) ─────┴────────────────────────────────────────────┴─ W5* ───┘
(* W5 is phase 2, after W1–W4)
```

| agent | workstream | touches |
| --- | --- | --- |
| A | **W1** channel client + host lifecycle | `browser/overlay/src/hook/browser/channel/*`, `.../host/*`, `browser/overlay/src/hook/browser/ui/webui/hook_page_handler.cc` (RunCall timeout only), `crates/hook-core/src/channel.rs` (singleton guard only), `crates/hook-host/src/main.rs`, `browser/tools/*` |
| B | **W2** relay + leases | `server/leases.mjs`, `server/relay.mjs`, `server/api.mjs` (schema), `server/relay.test.mjs`, `docs/relay-protocol.md` |
| C | **W3** hook-core / hook-engine | `crates/hook-core/src/{state,boot,devices,lease,relay,commands,remote,engine_turn}.rs`, tests |
| D | **W4** UI | `apps/chat/src/{store/useChatStore.ts,lib/bridge.ts,lib/types.ts}`, `apps/mobile/src/{store/useMobileChat.ts,lib/types.ts}`, `packages/chat/src/ChatDock.tsx`, `browser/ui/{mojom.ts,transport.ts}`, `browser/ui/transport-test.ts` |

- **B first** (a few hours: server + tests). It accepts old clients, so it can deploy before the apps.
- **A in parallel with B** — it shares no wire with the lease work. The one shared file is `crates/hook-core/src/channel.rs`: A adds the singleton guard there, C does not need to touch it.
- **C after B** (or in parallel once the field names below are agreed): `instance` in hello, `ownerInstance` in leases and turn frames.
- **D after C's shapes are fixed** (StopOutcome shape, TurnView.ownerInstance); the stream-resilience half of D (W4 §1 and §3's dock part) is independent and may start at once.
- **W6 by the main agent**, after each workstream lands and again at the end — the incident replay needs both the rebuilt browser host and the installed apps. `pnpm app` (or the installed Hook) must be looked at, not only built.

**Agreed wire names** (so B, C and D do not drift): `device.instance` in `hello`; `turn_leases.owner_instance`; lease JSON adds `ownerInstance`; `turn` frame adds `ownerInstance`; `leaseExpired` adds `ownerInstance`; RPC `turn.stop` unchanged in shape; `/chats/<id>/stop` answers `{ok, stopped}`; `stop_stream` returns `{ stopped: boolean, owner?: string }` (a failure is an `Err(String)` as before).

## 5. Decisions to confirm before starting

1. **Instance-scoped lease** — add `instance` to `hello` and `owner_instance` to the lease row (server deploy first). The alternative, a separate device id per process, is rejected: the device is the computer in "Your machines" and in the machines list.
2. **Runtime-call timeout** — no client timeout on `/browser/runtime/<run>/call`, or the run's remaining deadline + 15 s passed down from the page? (Slight preference: pass the remaining budget; no timeout is acceptable.)
3. **A message from another window while a turn runs** — steer it into the running turn (recommended, matches the docs), or refuse it with "a turn is already running in this chat"?
4. **Stop that cannot reach the owner** (owner offline / nothing running) — show the sentence and clear the spinner (recommended), or leave a "Stopped" state?
5. **W5 (jobs) as phase 2** — OK?

## 5a. As built — what the agents added beyond this plan

- **Instance-addressed RPC.** Two processes on one computer share a device id, so the relay's default "first host connection" pick is not enough for an RPC that must reach a particular process. An `rpc` frame may now carry `instance` (the hello instance of the target); the relay delivers it to that connection and answers `device_offline` when it is gone. `relay.rs` has `rpc_to(device, instance, method, params, timeout)`. Used by the `Held` hand-off's `turn.start` and by `jobs.list` / `jobs.stop` / `jobs.stopAll`.
- **Jobs RPCs.** `remote.rs` answers `jobs.list`, `jobs.stop`, `jobs.stopAll`; the window commands `list_jobs`, `stop_job` (now with an optional `chat_id`) and `stop_all_jobs` ask the lease's owner instance when this process cannot answer. `list_jobs` returns `null` when no live lease names an owner, so the window keeps the list the `jobs` events brought.
- **Stop outcome through the channel.** `POST /chats/<id>/stop` answers `{ok, stopped, owner?}`; `StopMessage` in `hook.mojom` is a callback `(ok, stopped, owner, error)`; the dock's `transport.stop` returns it and `ChatDock` clears its spinner on `stopped: false`.
- **Smoke.** `node browser/tools/smoke.mjs --host-lifecycle` runs the four W1 scenarios in a shared folder of its own (adopted host not doubled and dying with the browser, a second `hook-host` exiting without touching the descriptor, a 32 s host call starting no second host).
- **Tests added for the invariants**: `server/relay.test.mjs` (instance leases, stop routing, publish/frame budget, orphan offers, old-client fallback, instance-addressed RPC), `crates/hook-core` (owned_here, stop routing, steer into a running turn without a duplicate row, jobs routing, singleton descriptor, channel stop route), `browser/tools/tools.test.mjs` (host freshness), `browser/ui/transport-test.ts` (stream without `started`, stop refused, stale streaming row settled).

## 6. Out of scope

- The Play Store release itself (the 0.1.2 bump was undone; the tree is at 0.1.1 — the release is a separate task).
- The mobile app's own runtime.
- `docs/browser-host.md`'s leftover items (MSIX package, default-browser registration, in-app updater).
