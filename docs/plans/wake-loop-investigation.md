# Wake loop after a self-compaction — investigation

**Chat:** `529cd209-992a-4b53-a917-b9f44d25370b` ("Top 10 tasks to tackle"), installed Hook on BMO.
**Incident:** 2026-12-29 00:14–00:16 UTC (store times are UTC).
**Status:** investigated, then fixed (2026-12-29): all four steps of the fix
proposal are in `crates/hook-core/src/subagents.rs` (`Wake { child, note }`,
`drain_wakes`, `settle_child`, the store-path wake drop in `wait`), with three
unit tests in its `mod tests` and the wake rule in `docs/agent-engine.md`.
`cargo test -p hook-core` is green.

## Verdict

The compaction is not the trigger and was not inside the user's turn. The wake-ups are
**leftover sub-agent completion wakes** in `SubAgentManager::wakes`
(`crates/hook-core/src/subagents.rs`), drained **one turn per queued child** by
`subagents::parent_turn_finished` (`subagents.rs:753-767`).

- The long AFK turn (user message `1082f777…` at 22:27:23.990Z → final answer `19b76230…`
  at **00:14:51.950Z**, no tool call on that answer) was running while **eight**
  child-completion notes were appended to the chat. Each finish queued a wake id for the
  parent, which was busy the whole time.
- The moment that turn ended, the tail of `engine_turn::run` called
  `subagents::parent_turn_finished` (`engine_turn.rs:910` at HEAD; 918 in this worktree),
  which popped one id and started a **new turn with no user message** at **00:14:52.232Z**.
  That first wake turn is where the agent, seeing the eight late-arriving notes and the
  "54% of the window, consider compacting" hint, called `context.compact` (stored
  00:15:24.031Z) and then answered at 00:16:19.281Z.
- The remaining seven wake ids became seven more text-only turns from 00:16:24.149Z to
  00:16:47.276Z, one per turn end, each answered with "standing by" — then the queue was
  empty and it stopped by itself.

Eight queued wakes → eight wake turns (the first one did the fold; the other seven were
empty). The fold only made the last seven content-free: all eight notes sit **before** the
compaction marker, so after the fold `engine_history` starts at the summary and the request
carries only the summary, the previous answer and the identity frame.

## What the store shows

`%APPDATA%\app.hook.chat\chats\529cd209-….json`:

- **Eight hidden `[Sub-agent "…" done on BMO.]` notes** were appended during the long turn:

  | # | note id | written | child (finish time from its own `meta.agent.finishedAt`) |
  |---|---|---|---|
  | 1 | `2cbd5b2e-…` | 22:52:14.323Z | `f920b405` Ask timeout + final questions (22:52:14.310Z) |
  | 2 | `a4d36a0e-…` | 22:55:14.295Z | `b79a9b70` PDF pagebreak, diagram, zoom (22:55:14.281Z) |
  | 3 | `05a7b81b-…` | 23:12:25.233Z | `28aeffb5` Browser fill/type + dialogs (23:12:25.204Z) |
  | 4 | `bb48360e-…` | 23:13:26.821Z | `47269115` Sentry on four surfaces (23:13:26.803Z) |
  | 5 | `04fedab5-…` | 23:33:39.099Z | `ddd43008` Agent cleanup at turn end (23:33:39.085Z) |
  | 6 | `a5dfc566-…` | 23:37:02.922Z | `b0bbd6bb` Host function docs — its own turn (23:37:02.701Z) |
  | 7 | `f036bccd-…` | 23:37:15.751Z | `b0bbd6bb` — *its* wake turn #1 (same loop, below) |
  | 8 | `8b9521a8-…` | 23:37:20.341Z | `b0bbd6bb` — *its* wake turn #2 |

- **The final answer ended the user's turn:** `19b76230-65fc-4293-8674-811ef54ffe94`
  (00:14:51.950Z) has no tool calls; its usage is the whole long turn's spend
  (`promptTokens 127373438`, `streamMs 891709`).
- **A new turn began 0.28 s later:** the memory delta frame `26430517-…`
  (`[memory rev 44] New since this chat started: …`, 00:14:52.232Z) is inserted by
  `turn::ensure_memory_frames`, which `engine_turn::run` calls only when a turn starts
  (`engine_turn.rs:331`). The memory change itself was saved earlier in the long turn
  (tool output `memory saved …`); the frame appears only at the next turn's start.
- **Wake turn #1** (started 00:14:52.232Z): the model's reasoning on the `context.compact`
  call (`88d954df-…`, 00:15:12.377Z) says *"The sub-agent notifications arrived
  (late-arriving summaries from the children I already handled). I already delivered the
  final answer. Now the system says the conversation is at ~54% and suggests compacting at
  a good moment…"*. The call's script first had a syntax error (`e9cd7d10-…`), was retried
  (`7219efdc-…`), and the compaction marker `5451034c-4a73-4048-91f9-ff3115d7c4ea` was
  stored at **00:15:24.031Z** (`by: "agent"`, `tokensBefore 567203`, `tokensAfter 1514`,
  `messages 835`). The engine reloaded its history; the next round's reasoning
  (`4d0f9750-…`) says *"The request only contains the summary and identity frame"*, then
  it ran 14 tool rounds (`chats.read`, updating `docs/plans/afk-2026-12-28.md`) and
  answered `e579f974-8e7b-4ab4-982b-bf1a197a2cdb` at **00:16:19.281Z**.
- **Wake turns #2–#8**, one per remaining queued id, no user message between them — each a
  fresh turn with `contextTokens` 26.9k–28.5k (summary + previous answer + identity frame),
  every one answered with a short "standing by" text:
  `d65d83c2` 00:16:24.149Z · `2c02826c` 00:16:27.837Z · `dca9136d` 00:16:36.927Z (one
  `chats.read` round) · `3f7178d7` 00:16:39.384Z · `8163b59c` 00:16:41.817Z ·
  `5fe7ac81` 00:16:44.175Z · `1d23f541` 00:16:47.276Z. Next row: Ben's real message at
  07:11:03.373Z.
- The eight notes (indices 826–833) sit **before** the compaction marker (index 838).
  `engine_history` (`engine_turn.rs:1016` at HEAD) starts at `compact::context_start`
  (`compact.rs:75`), so the rebuilt request is summary → previous answer → identity frame
  from `turn::context_frame` (`turn.rs:868`). The stored `createdAt` values are batched
  (everything before the fold shares 00:14:51.949/.950Z), which is why the fold looks like
  part of the same turn in the raw transcript.

## The code path

1. `subagents::finish` (`subagents.rs:681-749`): a child ends → the hidden note is
   appended to the parent chat (727-735) → the child id is pushed onto
   `state.subagents.wakes[parent]` (737-740) → `parent_turn_finished` is called (747).
2. `parent_turn_finished` (`subagents.rs:753-767`) returns early while the parent is busy
   (754). The parent's long turn was running for the whole 22:27–00:14 window, so all eight
   finishes just queued an id.
3. At the end of **every** turn `engine_turn::run` calls
   `crate::subagents::parent_turn_finished(&state, &chat_id)`
   (`engine_turn.rs:910` at HEAD), right after `turn::finish` released the turn
   (`engine_turn.rs:883`, `turn.rs:824-848`).
4. `parent_turn_finished` pops **one** entry (`list.remove(0)`, line 760) and
   `turn::kick`s a new turn (765) — with nothing new for the model to answer. That turn
   ends, the tail calls `parent_turn_finished` again, the next id pops, and so on. Eight
   ids → eight wake turns; after the eighth the `Vec` is empty and the chain stops.
5. Why the ids were still queued: `docs/agent-engine.md` says *"one waiting in
   `agents.wait` gets the result directly and the queued wake is dropped"*, but:
   - `wait` (`subagents.rs:518-582`) only drops the wake in the **parked** branch
     (`child.wait(timeout)` returns `Some`, lines 537-542). If the child already finished,
     `finish` removed it from `state.subagents.children` (710), so `children.get(id)`
     (535) is `None` and `wait` returns the stored summary (566-581) **without touching
     `wakes`**. That is the normal path for a parent that polls with `agents.list` and then
     `agents.wait`: the transcript's waits (e.g. `f920b405` after 22:52:14, `b79a9b70` after
     22:55:14, `28aeffb5` after 23:12:25, `47269115` after 23:13:26, `ddd43008` after
     23:33:39, `b0bbd6bb` after 23:37:02) all returned `state: done` + summary this way and
     left every wake id in place.
   - Even a parked wait races: `finish` calls `child.settle(...)` (711-715), which wakes
     the waiter, **before** it appends to `wakes` (737-740); the waiter's `retain` can run
     first and miss the entry.
   - Nothing drops queued wakes when a note is folded into a summary (`compact::apply`,
     `compact.rs:721`; `compact::run`, `compact.rs:560`) either.

**Amplification:** the child `b0bbd6bb` ("Host function docs") hit the same loop from its
two children (`02927764` finished 23:29:41.966Z, `46553765` finished 23:33:04.948Z — their
notes are in `b0bbd6bb`'s chat). Its long turn ended at 23:37:02.701Z, then it ran two wake
turns at 23:37:15.515Z and 23:37:20.174Z; each of those is a `turn_finished` → `finish` →
another note in `529cd209` (notes 7 and 8 above) and another queued wake for the parent.

## Did other chats hit it?

Yes — scanned every chat file in `%APPDATA%\app.hook.chat\chats`:

- **`5cad400f` "Investigating Play Store release bug"** — 9 child-completion notes during its
  long turn (15:42:56–16:31:31Z on 2026-12-28), final answer 16:45:04.658Z, then **five**
  wake turns 16:45:13.946Z → 16:45:32.238Z ("Nothing new came in with that…", "Still here —
  standing by…"). Its notes were *not* folded (its only compaction is 15:28:13Z, before the
  turn), so the loop fires without a fold too; the first wake turn re-answered notes it
  could already see.
- **`b0bbd6bb` "Host function docs"** (sub-agent) — 2 notes, 2 wake turns (23:37:15.515Z,
  23:37:20.174Z), as described above.
- No other chat shows the pattern.

The wake code in `subagents.rs` is unchanged since 2026-12-21, so every version since then
has it.

## Fix proposal (not applied)

Goal: a child finish wakes the parent **at most once**, and not at all when the parent
already has the result or the note was folded away. The jobs path already does this with a
one-entry set (`jobs.rs:161`, `jobs.rs:420-435`: `pending_wake: HashSet<String>`).

1. **`subagents::parent_turn_finished` (`subagents.rs:753`)** — drain *all* pending wakes
   for the parent and start **one** turn:

   ```rust
   let due = lock(&state.subagents.wakes).remove(parent).unwrap_or_default();
   if !due.is_empty() {
       crate::turn::kick(state.clone(), parent.to_string());
   }
   ```

   (keep the busy/queued guard at 754). Change `wakes` (`subagents.rs:131`) from
   `HashMap<String, Vec<String>>` to carry the note id beside the child id — e.g.
   `struct Wake { child: String, note: String }` — so step 4 can tell whether a wake is still
   meaningful. This alone turns N queued wakes into at most one wake turn per turn end.
2. **`subagents::wait` (`subagents.rs:518`)** — drop the child's wake on the store path too:
   when `children.get(id)` is `None` and `chat.meta.agent.state` is not `running`
   (lines 566-581), do the same `retain` as 540-542 before returning the result. (This is
   the rule `docs/agent-engine.md` already states.)
3. **`subagents::finish` (`subagents.rs:681`)** — push the wake entry **before**
   `child.settle(...)` (711-715) (or do the parent note + wake push before the
   `children.remove`), closing the race with a parked `wait`.
4. **Drop wakes whose note is no longer in the live context** — in `parent_turn_finished`
   (before kicking), load the parent chat and keep only wakes whose note id appears at an
   index ≥ `compact::context_start(&chat)` (`compact.rs:75`); drop any whose note is gone.
   A note folded into a summary has already been given to the model and must not wake it.
   (Alternatively/additionally clear the parent's wakes in `compact::apply` and
   `compact::run` when a fold lands.)

## Tests to pin it

In `crates/hook-core/src/subagents.rs`, `mod tests` (line 1215), using
`crate::state::test_state("…")`, a saved parent chat and a child chat whose `ChatMeta.agent`
is a `SubAgentMeta { parent, parent_owned: true, .. }`:

1. `a_wait_that_finds_the_child_already_finished_still_drops_its_wake`: hold the parent busy
   (`state.turns.begin(&parent)`), call
   `finish(&state, &parent, &child, TurnResult::done("ok"))`, assert `wakes[parent]` names the
   child; call `wait(&state, &parent, &child, Some(0))` (takes the store path) →
   `state == "done"`; assert `wakes[parent]` no longer names the child; release the parent
   and call `parent_turn_finished` → no turn is kicked.
2. `a_finished_turn_drains_every_pending_wake_into_one_turn`: queue three wake entries for one
   parent, call `parent_turn_finished` once → assert the parent's list is gone/empty (a
   second call starts nothing) and only one turn begins.
3. `a_wake_for_a_note_folded_into_a_summary_does_not_start_a_turn`: parent chat with a
   `role: "compaction"` marker after the note's row → `parent_turn_finished` starts no turn.

## Notes on the data

`createdAt` is a save time, not an event time: every row written before the compaction was
rewritten with 00:14:51.949/.950Z. The ordering evidence is row order, the compaction
marker, the notes' own timestamps (written at child-finish time) and each child's
`meta.agent.finishedAt`. The installed build predates the uncommitted worktree changes
(cleanup, ask timeout); `subagents.rs` and `compact.rs` are identical to HEAD `f176141`,
and the wake tail of `engine_turn.rs` (HEAD:907-915) is untouched by the uncommitted diff
(line numbers shifted by +8).
