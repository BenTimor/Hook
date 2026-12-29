# The agent engine

> **Status: phases 0–6 are built.** The engine replaces
> `pi` and collapses the chat agent and the coding agent into one loop; the
> desktop turn runs on it, and sub-agents are ordinary child conversations with
> their own tree and inspector. `pi`, its guard, bridge, supervisor, session
> driver and runtime are gone. A script runs in a browser Worker as well as in
> QuickJS, and `pnpm web:dev` opens a tab that is a real Hook: the same loop, the
> same prompt, the same API, its own storage, and — verified in a browser — a
> script that logs, returns a value and has `fs` refused. A browser is also a
> machine: a script sent to Hook Browser runs in its page's Worker, and another
> device can read or drive a tab. Phase 7 (extracting the crates) is optional and
> not built. The phases at the end say what is done and what is not.

## Built so far

Phases 0–6 are in the tree.

| Piece | Where |
| --- | --- |
| The loop, messages, model/runtime traits, events, cancellation | `crates/hook-engine` |
| The `oxc` transform, the QuickJS sandbox, host calls, limits, source-mapped errors | `crates/hook-code` |
| The universal API and its `.d.ts` | `crates/hook-api` (re-exported as `hook_core::api`) |
| The desktop turn: provider adapter, host, persistence, compaction | `crates/hook-core/src/engine_turn.rs` |
| `fs`, `shell`, `cwd` | `crates/hook-core/src/local_tools.rs` |
| A conversation's own scratch and working folder | `crates/hook-core/src/scratch.rs` |
| Machine targeting over the relay (`code.run`, 50 s) | `engine_turn.rs`, `remote.rs` |
| Sub-agents: `agents.spawn/list/send/wait/stop`, child chats, completion notes and wakes | `crates/hook-core/src/subagents.rs` |
| Cleanup code registered in a turn and run when it ends (`cleanup.add/list/remove`) | `crates/hook-core/src/cleanup.rs`, `hook-api`'s `schemas/cleanup.rs`, `wrapper.rs` |
| One universal system message | `prompt.rs::system_prompt` + `api::bootstrap_declaration` + `api::docs` |
| The code box | `packages/chat/src/WorkSteps.tsx`, `chat.css` |
| The agent tree and inspector, now fed by sub-agent conversations | `apps/chat/src/components/{AgentTree,AgentInspector}.tsx` |
| The browser sandbox: the Worker, the wire protocol, and the one table both runtimes are held to | `crates/hook-code/src/{wire,worker,wrapper}.rs`, `packages/sandbox` |
| Hook in a tab and Workspace in a tab | `crates/hook-web`, `apps/web`, `apps/workspace-web`, `packages/account` |
| Hook Browser's host, and page reading from another device | `crates/hook-host`, `crates/hook-core/src/{browser,browser_run}.rs` |

The engine is the only path. The old JSON-tool loop, `pi`, `agent.rs`,
`coding.rs`, `bridge.rs`, `guard.rs` and `runtime.rs` are deleted; the legacy
`ChatMeta` fields are read only by a boot migration that turns old direct chats
into ordinary conversations. `turn.rs::build_history` remains as an unreachable
serializer with its tests; it should go once that coverage is ported to
`engine_history`.

Not built: git and preview functions. The browser's own wiring is built
(phase 6): the tab is a machine with the phone's abilities, and a page's tab can
be read and driven from another device — see "The browser is a machine as well"
below.

## The question

> This describes the split the design replaced. Phase 5 removed the second
> engine and all three `pi` drivers; the current code is `engine_turn.rs` and
> `subagents.rs`.

Hook had two engines and three drivers:

- `crates/hook-core/src/turn.rs` — the chat agent: model → JSON tool calls →
  tools → answer.
- `crates/hook-core/src/agent.rs` — a supervisor for `pi` subprocesses, spoken
  to over JSONL on stdin/stdout.
- `crates/hook-core/src/coding.rs` — the conversation a person has with `pi`
  directly, assembled from `pi`'s RPC records.
- Plus `hook-guard.mjs`, `bridge.rs` and `runtime.rs`, which exist only to give
  a foreign Node process access to Hook's own tools and data.

The split costs more than it buys. A "coding conversation" is a second kind of
chat in the store (`ChatMeta.kind`), a second entry in the New chat menu, a
filter in the sidebar, a gate in advanced mode, a different composer, a
different sync rule, a different delete path, a second machine vocabulary on
the relay, and a loopback HTTP bridge with a token per chat. The agent the user
is talking to cannot read the files the agent next door is editing, so the chat
agent has to brief it and speak for it, and the user watches a checklist
instead of a conversation.

It is also what keeps `pi` in the product: a Node runtime, a guard extension
that has to run inside someone else's loop, a process tree to reap, and a
`models.json` written per start.

One agent removes all of it. The same loop answers a question, reads a file,
edits a project and calls a machine — because in code mode those are all
functions.

## Decisions

| Decision | Choice |
| --- | --- |
| Agent model | **One agent.** No chat/coding split, no `ChatMeta.kind`, no second prompt. A conversation has a working directory per machine; that is state, not a kind. |
| Tool surface | **One model tool: `execute_code`.** The model writes TypeScript; the functions it calls are Hook's tools. No JSON tool-call fallback. |
| Language | **TypeScript**, type-stripped with `oxc` before it runs. |
| Runtime | A `CodeRuntime` trait. Native and mobile: QuickJS (`rquickjs`, interpreter — iOS forbids JIT). Web: a Worker. Tests and CI: a scripted mock. The two real ones are one sandbox in two places, and `tests/conformance.json` is what keeps them one. |
| Host boundary | The sandbox has no ambient filesystem, network or process. Every host access is an injected function behind one `call(name, args)`. Credentials stay in the host, never in the sandbox. The machine named on `execute_code` is the one that runs the script and answers its calls. |
| Prompt | **One universal system message**: behaviour and the hot API plus `api.search`/`api.read`, identical on every host and in every product. The rest of the API is discovered on demand; nothing about the device is in it. See **Prompt layering**. |
| Machine | `execute_code` names the machine the whole script runs on, always explicitly, by a name from `machines.list()`. There is no "here": a word that means a different computer depending on who reads it is the ambiguity this design removes. |
| `set_title` | Always available. It is a function in the API, callable whenever the model decides a rename is warranted. |
| Working directory | Per conversation and per machine: the directory a script runs in there, kept in that machine's `settings.json`. `cwd.set` moves it for the machine the code is running on. |
| Capabilities | What a machine can do is data, reported by `machines.list`, not a filter on the prompt or the API. A function a machine cannot serve returns a clear error. |
| Errors | Shaped for the model as the tool result: type, message, line, last host call. The full execution record stays in memory for the caller. The user sees the box. |
| Output | A default cap per execution; the model may raise it per call up to a configured hard cap. |
| Timeout | Required on every `execute_code` call, as the bash tool's `timeout` is today. No ceiling on the machine running the script. A `background` script keeps its own timeout; Stop moves a running script to the background rather than killing it, and the job's own stop (the panel, `jobs.stop`) or closing the app ends it. A remote call is capped at 50 seconds by one relay RPC. |
| Sync | Every conversation syncs. A user message records the device it was sent from, and a tool execution records the machine and directory it ran in, so a host switch is appended context and the transcript is honest about where each result came from. |
| UI | The transcript stores the code and its output; `packages/chat` draws a card inside the turn's one work fold. Every call carries a required `title` (three to eight words, the model's own), which is the card's heading and what the status line says while it runs; `progress.note` replaces that line mid-script. The card is closed until the reader opens it, and the fold itself closes when the turn ends — nothing keeps it open because it ran code. `EngineEvent::ToolStarted` freezes the live reasoning and narration behind that script, so the next thought lands after the code card; the stored message draws the same order after the turn. |
| Security | The boundary is respected from the first commit; hardening is a later project and is not in scope here. |
| Sub-agents | `agents.spawn({ task, cwd?, title? })` starts another conversation of the same engine where the script runs, with its own task and working directory. `agents.list/send/wait/stop` drive it; a completion appends a note and wakes the parent. |
| Cleanup | `cleanup.add({ name, code } \| { name, fn })` registers a step for the end of the turn; the board lives on the machine running the turn (`cleanup.json`), runs from `turn::finish` last-registered first with its own timeout, reports as a hidden system note, and is recovered at the next start if the app quit first. |
| `pi` | Deleted in phase 5 with `agent.rs`, `coding.rs`, `bridge.rs`, `guard.rs`, `runtime.rs`, `hook-guard.mjs` and `resources/pi-runtime`. |
| Repository | Both generic crates live in this repo first. Extracting them to their own repository is phase 7, and is a move rather than a refactor. |

## The shape

```
                ┌────────────────────────────────────────┐
  one agent  =  │  model → execute_code → result → loop  │   hook-engine
                └───────────────────┬────────────────────┘
                                    │ machine + code + timeout
                ┌───────────────────▼────────────────────┐
                │  one universal API, the same on all    │   hook-core (policy)
                │  fs · shell · cwd · scratch            │
                │  workspace · memory · machines         │
                │  browser · web · pictures              │
                │  set_title · ask                       │
                └───────────────────┬────────────────────┘
                                    │ the named machine runs it
                ┌───────────────────▼────────────────────┐
                │  this device · another machine · browser │  hook-core (host impls)
                └────────────────────────────────────────┘
```

Three crates, and the split is the whole point:

| Crate | Contains | Must not contain |
| --- | --- | --- |
| `crates/hook-engine` | Message types, the model trait, the loop, events, cancellation | `std::fs`, `std::process`, `std::net`, `tokio`, `reqwest`, any Hook type |
| `crates/hook-code` | The `CodeRuntime` trait, the QuickJS implementation, the TypeScript transform, output capture, limits, the execution record | Hook's tools, policy or any I/O |
| `crates/hook-core` | The universal API, policy, host implementations, the prompt, the store, sync, the relay, the adapter to `StreamEvent` | A second agent |

`hook-engine` takes one system message, history and a host, and returns the
turned messages. It does not know what a chat file is, and it does not spawn.
The host drives the future, so no spawner or timer abstraction is needed in v1.

What does not change: the store and its atomic writes, the sync engine and its
merge rules, compaction, memory frames, the relay, the account, and
`StreamEvent` as the contract the window draws.

## The loop

```
request = one system message   (instructions + hot API + discovery; identical everywhere)
        + history

loop:
    completion = model.stream(request, tools = [execute_code])
    if completion.tool_calls is empty:
        return the answer
    for each call in order:              (sequential; one call is the normal case)
        result = runtime.run(call.machine, call.code, call.timeout, host)
        append tool result
    continue
```

The transcript stores what the model wrote and what came back — the code and
its output — so reopening a conversation replays it without re-running
anything. A tool result is the same message shape `engine_history` already
replays: assistant message with one call, tool result with its id. The
append-only rules in `turn.rs` do not change; there are simply fewer moving
parts (one tool name, one accumulator slot).

## Steering, Stop and background jobs

A turn is a chain of long awaits — a model stream, a script, another stream —
and what the person types while it runs must not wait for the turn to end.
Three things follow from that and they share one mechanism.

- **A new message steers the running turn.** `send_message` (and the browser
  channel's send) writes the message into the chat where the reader saw it and
  pushes it down the turn's inbox (`state.steers`: a `hook_engine::Steer` plus
  the ids of the messages written mid-turn). The engine races each step against
  that inbox: a model stream is cut short through its round's own
  `Cancellation` and the adapter hands back what had been said so far as a
  `StopReason::Interrupted` completion (the partial answer stands as its own
  row); a script that is still running is handed to the host as a background
  job. The next model call carries the partial answer, the tool result saying
  where the script went, and the new message. A host that cannot be steered
  (Hook Web, a test with no inbox) gets `TurnInput::steer: None` and keeps the
  old rule: a second message waits for the turn to end.
- **A message from another window steers the same turn.** A turn is owned by a
  process, not just a computer: the chat's lease names the device and the
  instance (`docs/relay-protocol.md`). A window that is not the owner — Hook
  Chat while Hook Browser's own host runs the turn on the same machine, or any
  other device — claims, is refused `lease_held`, pushes its copy of the chat
  and asks the owner's instance `turn.start`. The owner is already mid-turn, so
  instead of answering `busy` it steers the last unanswered user message into
  the running turn's inbox (the row sync already wrote is not inserted again)
  and the engine reads it at its next step. Two engines never run on one chat.
- **Stop is immediate here and truthful everywhere.** `stop_stream` pulls this
  process's stream token before it reads anything. With no local stream it reads
  the chat's lease (`turn.lease`): nothing live, or a lease this process holds
  with nothing streaming, answers `{stopped: false}` so the window clears its
  spinner and says so; a lease held by another process or machine sends it
  `turn.stop` — the relay delivers that to the connection whose instance holds
  the lease — and its answer comes back as `{stopped, owner}`. A sub-agent's
  host is told `agent.stop`. A Stop while a script is running moves the script
  to the background instead of killing it; only the job's own stop ends it. The
  composer's stop button spins (`stopping`) until the turn settles (and stops at
  once when the answer is `stopped: false`). Hook Browser's dock gets the same
  answer through `POST /chats/<id>/stop` (`StopMessage`).
- **`execute_code` can run in the background.** `background: true` starts the
  whole script as a job off the turn and the tool result is a job id at once.
  `Host::background(spec, run, stop)` is how a script still in flight is handed
  over: `hook-core`'s `EngineHost` records it in `jobs.rs` and drives `run`
  to its end on the runtime. `stop` is the script's own signal, made per
  execution by `Host::for_execution`, so neither the turn's Stop nor a new
  message reaches a job that was already detached. A host that cannot keep a
  script running (`supports_background` false: Hook Web) refuses `background`
  and keeps cancelling scripts on Stop.
- **A finished job wakes the conversation.** Its result is formatted with the
  same `hook_engine::format_execution` the tool result would have used and
  delivered as a hidden system note: down the running turn's inbox when the chat
  is mid-turn (so it interrupts the stream the way a new message does), or as a
  new turn when the chat is idle. `jobs.list`, `jobs.get`, `jobs.wait` and
  `jobs.stop` are host functions inside `execute_code`
  (`hook-api`'s `schemas/jobs.rs`), scoped to the conversation that started the
  job; `jobs.wait` lets the agent wait for a script it moved to the background
  the way it used to wait inline, bounded by its own `timeout`. `jobs.wait`
  and `jobs.list` are in the hot set of the prompt; the rest is found through
  `api.search`.
- **The panel.** `StreamEvent::Jobs { jobs }` carries a conversation's whole job
  list (oldest first) whenever it changes; the window draws it above the
  composer with `packages/chat/src/JobsPanel.tsx` (title, machine, live clock,
  the script in an inspector, a Stop per job and Stop all) over `list_jobs`,
  `stop_job` and `stop_all_jobs`. The panel draws only running jobs: a job
  leaves it the moment it settles, and with nothing running the panel and its
  heading are not drawn at all. Jobs are in memory only — a job is a running script,
  and a process that ended is running nothing — and they belong to the chat that
  started them (deleting the chat stops them; signing out cancels every job).
- **Jobs follow the turn's owner.** A job lives in the process that ran the
  chat's turn, but it is visible and stoppable from any window looking at the
  chat. A window asks the owner of the chat's live lease: `list_jobs`,
  `stop_job` and `stop_all_jobs` answer from this process's own board when it
  has the chat's jobs, is running its turn, or holds the lease itself;
  otherwise they send `jobs.list`, `jobs.stop` or `jobs.stopAll` to the owner
  over the relay (`remote.rs`, calling the same `jobs` functions), addressed
  by the lease's instance when it names one so another process on the same
  computer — Hook's window while Hook Browser's host runs the turn — is
  reached. With no live lease a non-owner's `list_jobs` answers `null` so the
  window keeps the list it learned from the live `jobs` stream events instead
  of overwriting it with its own empty board; a finished job's note is already
  in the chat.

## Cleanup at the end of a turn

An agent changes a machine to test something — marks a window always-on-top to
click it, writes a temporary file, starts a server, toggles a setting — and the
change outlives the turn unless something puts it back. Waiting for the agent to
remember is not enough: the turn can end first (Stop, an error, a new message).
So the agent registers the undo inside the same script:

```ts
await cleanup.add({ name: "restore window topmost", code: "..." }) // or { name, fn }
await cleanup.list()        // pending steps, last-registered first
await cleanup.remove({ name })
```

`cleanup.add` is a host function under `cleanup.*` (`hook-api`'s
`schemas/cleanup.rs`, in the hot set; the prompt has a **Cleanup** section).
`fn` cannot cross the JSON host boundary, so the wrapper
(`hook-code/src/wrapper.rs`) turns a function into its own source text
(`return await (fn)()`): it runs as its own script later and sees no variables
from the scope that registered it; `code` is script text in the same dialect
and can inline the values it needs.

**The board lives on the machine running the turn** (`hook-core/src/cleanup.rs`,
`state.cleanup`): the pending steps, persisted in `<data>/cleanup.json`, keyed
by conversation and step name (a second registration with the same name
replaces the first). A script on the machine running the turn answers
`cleanup.*` from this process's board (`EngineHost` route `Local`). A script
on another machine reaches the same board over the relay: `code.run` carries
the turn's origin device and process instance (the `origin`/`originInstance`
params, from `hook-engine`'s `CodeRunRoute`), and that host forwards
`cleanup.add`/`list`/`remove` as `cleanup.register`/`cleanup.list`/
`cleanup.remove` RPCs to the origin (`remote.rs`, route `Remote`). Cleanup
code itself runs with route `Running`: it cannot register or cancel cleanup.

**When it runs.** `turn::finish` — the one door every way out of a turn goes
through: the final answer, Stop, a failed model call, the step limit, a panic
in the spawned turn — calls `cleanup::finish_turn`, after the reply's
`Done`/`Error` event is out and the chat is handed back. The steps are claimed
once (last-registered first) and run in a spawned task, never holding up the
reply. Each step gets its own `RunRequest` with a fresh `Cancellation` (a
stopped turn still puts back what it changed), its own timeout (default 20 s, at
most 120 s) and the same host functions the turn had (`cleanup_host`, route
`Running`): locally on the machine's own runtime (`local_runtime`: the
browser's Worker on Hook Browser's host, QuickJS elsewhere), or for a step that
was registered on another machine back over the relay as a `code.run` with
`cleanup: true` and no origin, to the same device the turn used. A failing or
hanging step is reported and the rest still run; a step is dropped from the file
only after it ran, so a crash mid-run retries it at the next start.

**Visible.** The results (`done`, `failed` with the error, `timed out`,
`not run` with the reason) become a hidden system note in the conversation —
the same shape a finished background job's note takes — written after the steps
and synced like any message; the model reads it next turn and `chats.read`
returns it. The window gets `Done` so an open thread refreshes, and
`turn::trace` logs each step.

**Not kept across restarts as live state — and never lost silently.**
`boot::start` calls `cleanup::recover` after `turn::recover_streams`: a step
still on disk (the app quit before the turn ended, or crashed mid-step) runs at
the next start — a remote one over the relay if its machine is reachable — and
one that cannot run (its machine offline, no relay) is reported as *not run* in
its conversation instead of being left pending forever.

The always-on-top acceptance case is an ignored Windows test in `cleanup.rs`
(`the_always_on_top_example_is_restored_even_when_the_turn_is_stopped`, run
with `-- --ignored`): a real off-screen window, a real `SetWindowPos` through
`shell.run` from the sandbox, the `cleanup.add` undo, the turn's cancel token
pulled and `turn::finish` called — and `WS_EX_TOPMOST` read back from
outside as cleared.

## The sandbox

The one model-facing tool is deliberately plain:

```json
{
  "machine": "string, required — a name from machines.list()",
  "code": "string, TypeScript",
  "timeout": "number, seconds, required — at least 1, no maximum",
  "max_output_bytes": "number, optional",
  "max_output_lines": "number, optional",
  "background": "boolean, optional — run the whole script off the turn as a job"
}
```

The whole script runs on the machine it names, in that machine's runtime. The
name comes from `machines.list()`, which includes this device by name; there is
no implicit "here", so every call says where it runs. The result is tagged with
the machine that answered.

`runtime.run(machine, code, host, limits)`:

1. **Transform.** `oxc` strips the types. A syntax error becomes a tool result
   with the diagnostic and a line number; the model gets it and retries.
2. **Fresh context.** One QuickJS context per execution. Nothing survives
   between executions except what the host persisted.
3. **Injected globals.** The universal API, plus `console`
   (`log`, `info`, `warn`, `error`), `sleep`, and the standard JavaScript
   built-ins. No `fetch`, no `require`, no `process`, no filesystem.
4. **Async host calls.** A function call may await the network, the relay or a
   person answering a question. The script runs on a worker and waits there; the
   async runtime and the window are never blocked. This is the one requirement
   that rules out evaluating the script on the UI thread.
5. **Limits.** The call must name a `timeout` in seconds, exactly as the bash
   tool does today: the model picks the smallest that comfortably covers the
   work, and there is no ceiling on the machine running the script. A remote
   call is carried by one relay RPC, so the transport caps it at 50 seconds
   today. A call without a `timeout` is refused before any code runs, and the
   instructions repeat the rule once, the way the bash guideline does today.
   Output bytes and lines have a default and a per-call override; memory and the
   host-call count are fixed caps.
6. **Cancellation.** Each execution has its own stop signal. The interrupt
   handler stops the current execution; every host call checks the token before
   and after work, and `sleep` throws when the stop (or the deadline) arrives —
   so a stopped script stops at the line it is on instead of racing through the
   rest of its loop. A script that catches that error still ends as `Cancelled`
   with no value: a stopped run has a result, not an answer. On a host that can
   keep a script running, Stop or a new message moves a running script to the
   background instead (see **Steering, Stop and background jobs**), and only the
   job's own stop cancels it.
7. **Result.** `{ value, stdout, stderr, error }`. `console.log` and the returned
   value are what the model sees; nothing else is. That is how intermediate data
   stays out of the context window.

### One sandbox, two runtimes

There are two implementations, and only one of them knows anything:

| Piece | Whose it is |
| --- | --- |
| The API, the bindings, the prologue | `wrapper.rs`, in Rust. The browser receives the **wrapped source** and never parses a binding, so adding a function to the API touches no JavaScript at all. |
| Policy, argument validation, dispatch | `Host::call`, in Rust, on both machines. A host call in a Worker is one message, and the answer is the very same envelope the native sandbox builds — which is why a script's `try`/`catch` behaves identically. |
| Memory and stack ceilings | QuickJS only. A browser's heap is not ours to cap, so a runaway gets the deadline and a terminated Worker instead. |
| Strip the types, evaluate, capture the console, shape the outcome | `packages/sandbox`. This is the whole of the second implementation. |

`wire.rs` is the protocol: `run`, then `call`/`return` for each host call, then
`done`. One execution owns one channel — a Worker is created for a script and
terminated when it ends — which is how "nothing survives between executions
except what the host persisted" stays true without a reset step. It is also the
only way to stop a script that never yields: `while (true) {}` blocks a Worker's
own event loop, so no timer inside it can ever fire.

Two spellings cross that wire and neither is a style choice. `ScriptErrorKind`
has no rename rule, so a kind travels as `"Timeout"`; `HostErrorKind` is
snake_case, so a refused call travels as `"denied"` and a script reads it as
`error.name`. `Execution` is already deserialized from another machine in
`engine_turn.rs`, so the first spelling is a wire format between Hook builds:
changing it would break a conversation with a host running an older Hook.

`crates/hook-code/tests/conformance.json` is the table both are held to. Each
entry's `source` is the output of `wrapper.rs`, the native test fails if it ever
stops being that, and `pnpm test:sandbox` runs the same entries through the
Worker sandbox. A rule that changes on one side and not the other fails on one
side or the other; there is no quiet divergence.

The execution record is returned to the caller. Writing it to a file under
`<product data>/logs/` — the code, both streams, every host call with its
arguments and timing, the limits in force and the outcome — **is not built yet**.
When it lands it is for maintainers: never sent to a model and never drawn in the
window.

## The host boundary

Every function is one dispatch path:

```
call(name, args):
    parse and validate args against the schema   → a clear error, not a panic
    policy(name, args)                            → allow | deny(reason) | ask
    locality(name)                                → local | account | remote
    execute                                       → sync work on the blocking pool,
                                                    network/relay awaited
    shape the result or the error
```

`deny` returns a reason to the model as a failed tool call, which is what lets
it adapt instead of aborting. The policy is where today's rules move:
memory is only written from something the user said; a force-push, a branch
delete or a mirror is refused; a destructive function can ask first; a function
a machine cannot serve returns a clear error, because the API is the same
everywhere.

`ask` is the existing `question.rs`: writing the question as a message, parking
the call, and throwing inside the sandbox if the turn is stopped or the
script's deadline passes (the question is then expired at once and the timeout
says it was not answered). A question the agent cannot continue without is
written into its own message as a fenced `question` block instead — see
`docs/questions.md`.

Every call also records **where it ran**: the machine's name, that machine's
platform, and the directory the paths resolved against. It is stored as a field
on the tool result and rendered into the history the model reads:

```
[ran on Ben's laptop · C:\Users\me\Documents\Hook]
[ran on studio · /home/me/app]
```

Always the machine's name, never "this computer": the transcript syncs, and a
relative word would be wrong on the device that reads it. The device a message
was sent from is named on that message, so the model can compare. The window can
draw "this computer" at display time by comparing ids; the stored text does not.

The difference matters as soon as a conversation is continued somewhere else:
the model wrote `read("src/main.rs")` in both cases, and only the tag says
whether the file it saw is the one on this laptop.

## The API

The API is **universal**: every function exists in every build, and the generated
schemas are one build-wide registry. The system message carries only the hot
set (`api.search`, `api.read`, `extensions.call`, a few file/shell/turn
functions) plus the discovery functions. It is identical on a phone, a laptop,
the browser and a host, so the same conversation has one prefix wherever it is
read.

Everything else is found through `api.search({ pattern })` — a
case-insensitive regular expression over function names, descriptions,
parameter names and the function's own documentation (result shape, errors and
surface notes) — and read with `api.read({ path })`, which returns the typed
declaration, parameters, full description, the exact result shape, the errors
it can throw and what differs on another machine or surface. Those results are
ordinary host results in history, so the prefix stays stable while extension
tools and the long tail come and go. Extension tool docs join the
same registry and are called through `extensions.call`. Built-in guides share
that registry too (`guide.extensions`); `api.search` matches their text and
`api.read` returns the Markdown. Extension management (`extensions.list`,
`extensions.install`, `extensions.set_enabled`, `extensions.remove`) is also in
the universal API, so the agent can build, install, reload and test an extension
when the user asks.

It is a crate of its own (`crates/hook-api`) for that reason. The prefix rule
forbids a product from advertising a different API, and a browser tab runs the
engine in wasm where `hook-core` cannot be linked at all — so the list, the
schemas and the instructions have to be buildable without any I/O. `hook-core`
re-exports the crate as `crate::api` and keeps the code that *runs* a function,
where the data is. `stability::the_declaration_does_not_change_by_accident`
pins a digest of the declaration, so a change to what models are offered is
deliberate and visible rather than a side effect.

A function is a list entry:

```
path          "workspace.tasks.list"
summary       one line
parameters    JSON Schema (already written for every tool today)
documentation { returns | actions, errors, notes }
```

The documentation is static data beside the schema — every schema entry in
`crates/hook-api/src/schemas/` carries a top-level `documentation` object:
`returns` is the exact result shape (field names, types, what is null or absent
when there is nothing), or `actions` holds one result shape per `action`
value; `errors` quotes the error wording the handler answers; `notes` records
what differs on a phone, in Hook Web, on a named machine or through the relay.
`api.read` serves it and `api.search` searches it (a documentation hit carries
`matched: "returns" | "actions" | "errors" | "notes"`).
`every_function_documents_its_result_shape` in `docs.rs` fails when a declared
function or action has no shape, or when the documented actions drift from the
schema's enum. The shapes are documentation, not a TypeScript check of the
script: the sandbox still runs what the model wrote.

Namespaces group by the first segment. The generated `.d.ts` is terse — types
collapse to the schema's shape, returns stay `Promise<unknown>` — because its
job is to be *callable*, not to be documentation prose; the result shape is in
`api.read`. `set_title` and `ask` are top-level verbs; domains are
namespaces.

**What a machine can do is not a property of the API.** `fs.read` exists
everywhere; on a phone with no filesystem it returns "this machine has no
filesystem" when the code runs there. `machines.list()` reports each machine's
platform and what it can host, so the agent can pick a capable one. This is what
replaces `Capabilities` trimming the prompt and the tool list: a capability is
data, not a different request.

That discovery layer is now built: a compact hot set in the prefix, regex
search over names and documentation, and on-demand reads. The full declaration
still exists for documentation and tests, but no longer occupies the prefix.
See [Agent tool reliability and scratch](agent-tool-reliability.md) and
[Extensions](extensions.md) for the decisions.

## Prompt layering

There is one system message:

```
[0] system   instructions + hot API + discovery   a pure function of the build; identical on every host and product
[1..]        history              user, assistant, tool results, memory frames, notes
```

Nothing about the device is in it. That is the rule that makes append-only work
across hosts: the same conversation read on a laptop, a phone and the browser
has the same prefix, so the provider's cache follows the person from device to
device instead of starting over.

The host reaches the model through the transcript, never through the prompt:

- A user message stores the device it was sent from — "Sent from Hook on
  iPhone · Ben's phone" — as a field, rendered into the text the model reads.
  When the person moves from the PC to the phone, the next message says so;
  nothing earlier changes.
- The files and folders the person pointed the agent at are the same kind of
  thing (`MessagePath` on the message): kept on the message, rendered into the
  text as a `[Pointed at]` block, and nothing but a path crosses. The stored
  content stays the words they typed, so the thread, Copy and Edit never show
  the block.
- A tool result stores the machine that ran it and the directory it ran in.
- Everything else about the moment — the active tab, the open board — attaches
  to the message that caused the turn. A wake carries its own note.

This replaces the three-way split of instructions, a per-host API block and
environment facts. It also
means `Capabilities` never trims the prompt or the tool list — the only thing
that changes between two requests in one conversation is the history itself.

The old build trimmed the tool list per capability, so the phone, Workspace and
Hook had different prefixes, and `system_prompt`'s `without_section` rewrote the
prompt per product. Both are gone: the declaration is one build-wide string, and
a capability is only a sentence a function returns when a machine cannot serve
it.

One consequence is worth naming, because it is a switch and switches tempt the
opposite: **a setting never removes a function.** Memory off, self-compaction
off and a personal endpoint all leave the API byte-identical and answer with
"this is turned off in Settings" when called. Hiding `context.compact` for an
account that switched it off would change the generated `.d.ts`, and with it the
cached prefix of every conversation that account signs into — for a preference
that can change twice in a minute.

### Compacting from inside a turn

The history a turn runs on is built once, at its start. That is what keeps the
prefix stable and the cache warm, and it is also why a long *run* used to hit the
end of the window with no way out: `compact::wanted` ran only between turns,
and `/compact` refuses while a turn is busy. The per-round hook below now folds
automatically at the threshold, and the agent's own `context.compact` lets it
fold itself first.

The self-fold is one new thing in the host contract: `Host::take_rewrite`, read by
the engine after every execution. When the agent calls `context.compact`, the
host first cuts the round that asked into its own row (`EngineSink::cut_round`),
so the thought that decided to fold and the scripts before it become rows in the
thread, then writes the same hidden `role: "compaction"` marker a turn-boundary
fold writes — with the summary the agent wrote, marked `by: agent` — right after
that row, and raises that flag. The flag is shared with the per-execution host
the script's calls run through; a flag of its own there would let the marker
land while the engine went on holding the context it replaced.

The cut is everything that happened before the call: older turns and the rounds
this turn has already written. (The `keep_turns` cut belongs to the
between-turns fold and `/compact`; an agent folding itself mid-run summarizes
the whole run so far.) Every row stays in the store as the history the summary
replaced — `chats.read` returns it, and deleting it here would only let the
account's merge of the two copies bring it back out of order. The next round
streams into the fresh placeholder after the marker, which the fold keeps as it
is rather than replacing it a second time. The call is never refused for coming
early. The loop then

1. asks its caller for the conversation again (`TurnInput::reload`),
2. drops the rounds it had accumulated for this turn, which are now inside the
   agent's own summary, and
3. continues the same turn from the rebuilt history, with one system line saying
   the context was folded.

`turn::engine_history` plus the trailing context frame is what `reload`
returns, so the rebuilt request is the one the next turn would have built from
the store. The tool result of the folding call is not replayed: an assistant
message with tool calls must be followed by its results, and the rounds it
belonged to are gone. The store keeps everything either way —
`chats.read` returns the messages that were folded away.

The engine keeps this hook generic: `hook-engine` knows a host *may* have
rewritten the conversation, and nothing about compaction, models or summaries.
A host that cannot rebuild (the browser tab, today) passes `reload: None` and
refuses `context.compact`.

### Automatic folding during a turn

`compact::wanted` still runs at the turn start, before the engine sees the
conversation. A turn that starts below the threshold used to grow past it inside
the same turn and keep going with nothing folding it until some later turn —
which is why a long chat could sit above 70% with the meter climbing and no
compaction. `engine_turn` now installs a per-round `TurnInput::before_round`
hook (`hook-engine` awaits it before every request). On each round after the
first it re-resolves `state.compact_rules(chat_id)` (so a Settings change is
obeyed mid-turn), reads the same live meter the window shows
(`EngineSink::used_tokens`), and asks `compact::wanted_at` whether the fold
mark is reached. `compact::wanted_at` measures with the same whole-percent
rounding the meter uses and records the live count as `tokens_before`.

When it fires, `compact::run` is called with `announce = false` (no
"Compacting" line and no started event from the summary call), and the hook
answers `RoundUpdate { reload: true }`. The engine rebuilds the history from
`TurnInput::reload`, drops the accumulated rounds, adds one system line saying
Hook folded the conversation, and emits a fresh `Round` checkpoint.
`EngineSink::checkpoint` re-anchors after the new marker, keeps any rows the
plan kept after it, and reseeds the live meter from the store. A fold can keep
the current turn's recent rounds, so `reload` removes only streaming
placeholders from the rows this turn owns — never completed rows the plan chose
to keep.

If the turn's final answer is what crosses the mark, there is no next round to
check at: after `turn::finish`, `engine_turn` checks `compact::wanted` and
runs `turn::kick_auto_compact` (the same `compact::run` with
`requested = false`, silent; it never shows the user-requested marker).
A compaction failure is no longer only a debug trace: it is written to stderr,
shown on the turn's status note, and retried on the next round (or the next
turn start). The marker is removed on failure exactly as before, so the
conversation is never damaged by a failed attempt.

### The turn-start hint and the near-threshold reminder

A new turn whose conversation is over 30% of the window opens with one trailing
frame saying how full it is and suggesting the agent consider folding itself
before it continues. It is the agent's decision: the line never forces a fold,
and it is added once when the turn's history is built (and rebuilt after the
agent folds itself), not on every round. Nothing is remembered between turns —
the next turn that starts above 30% carries it again. It is a trailing frame,
never the prefix, so it is cache-safe and switching the feature off changes no
cached byte.

Ten percentage points before the fold mark (`compact::REMIND_BEFORE_POINTS`,
60% at the default 70%) the stronger near-threshold reminder takes over from
that general hint: `compact::consider_hint` returns `None` inside the band,
so the two never stack. The same per-round hook calls
`compact::ReminderState::check` with the live meter and returns the text as
`RoundUpdate::trailing`, which the engine appends to that one request only —
it is never added to the history, the chat or the outcome, so earlier messages
are not rewritten and the prefix cache stays intact. The text states the
current percentage and tokens, the threshold and how many points away it is,
that Hook will enforce an automatic compaction at the threshold if the agent
does not, and that the agent can wrap up the current step and call
`context.compact` if appropriate. It fires once per crossing: it resets after a
compaction or when usage drops below the band, a changed threshold in Settings
starts a new band, and it is silent when either automatic folding or
self-compaction is turned off. It never forces a fold; the automatic fold at
the threshold still happens if the agent ignores it. When an endpoint refuses
the request as too long anyway, the turn ends with that answer and Hook folds
the conversation once it is over — not a silent retry, because the script the
failed request carried may already have run.

There is no "attach a folder" event in Hook and there will not be one. The
device either has a filesystem or it does not; where it is working is the
working directory on the machine the script names.

## The working directory and local tools

`cwd` is per conversation **and per machine**, kept in that machine's
`settings.json` rather than in the synced chat — a path on this machine means
nothing on another. Default: the configured projects folder. `cwd.set(path)`
moves it on the machine the script is running on; `cwd.get()` reads that
machine's directory. The tool result tag shows the directory each execution
used.

See [Agent tool reliability and scratch](agent-tool-reliability.md) for how
`shell.run` and `fs` say what actually happened (the `shell` choice, the
structured result and `fs.search`).

`fs` and `shell` behave like a coding agent in a terminal: relative paths
resolve against `cwd`, absolute paths are accepted, and the sandbox is not the
filesystem boundary — the *code* has no ambient authority, the host functions
do. That is deliberate: the agent can work anywhere on the machine the script
names, and policy decides what it may do with that reach.

`scratch.*` is the other half of "nothing survives between scripts except what a
host function saved": a per-conversation store of JSON values and a folder for
working files, device-local and unsynced like `cwd`, removed with the
conversation. A sub-agent is its own conversation and inherits nothing.

## What syncs

Every conversation that runs on the engine syncs. The old split — a coding
chat's content never leaves the machine — existed because `pi` owned the session
file and the folder named a machine; with our own engine the chat is the session,
so the reason went with `pi`. A direct `pi` chat written by an older build is
migrated into an ordinary conversation at boot: its folder becomes its working
directory, and its next message runs on the engine.

What replaces it is provenance, not withholding: a user message stores the device
it was sent from, a tool result stores the machine it ran on, and the history the
model reads says both. A transcript opened on another computer is complete and
honest about which parts happened where, and a switch from the PC to the phone
and back is visible in order. The working directory stays device-local
(`settings.json`) because a path on this machine means nothing on another; a
conversation opened elsewhere falls back to the projects folder.

## Sub-agents

A sub-agent is another conversation of the same engine. The parent calls
`agents.spawn({ task, cwd?, title? })` inside `execute_code`; the child is created
on the machine that runs the script, with its own task, working directory and
`ChatMeta.agent` — who spawned it, what it was asked to do, its state, and its
summary. Its messages, title and model sync like any other conversation, so the
sidebar tree and the read-only inspector draw it on every device.

- `agents.spawn` returns immediately. Several children can run at once; the
  process caps them at `[engine] max_subagents` (4) and nests them at most
  `max_subagent_depth` (3) deep.
- `agents.list()` shows this conversation's children and their states.
  `agents.wait({ id, timeout? })` waits for one; `agents.send({ id, message })`
  follows up with a finished child; `agents.stop({ id })` ends it. The child owns
  its transcript, so a send is a new user turn, not a steering RPC.
- When a child finishes, the host appends a hidden system note to the parent and
  wakes the parent if it is idle. The note carries the child's final answer, not
  its tool log. A parent that is already in a turn sees the note on its next
  turn; one waiting in `agents.wait` gets the result directly and the queued wake
  is dropped. However many children finished during the turn, the parent wakes
  once: one turn for every note still in its context, and a note a fold already
  put into a summary wakes nobody.
- A child started by a script **relayed to another machine** has
  `parent_owned = false`: it runs and syncs there, and its host never wakes the
  parent's copy. The parent's own device remains the one that answers. A script
  that needs the answer should `agents.wait` in that remote script.
- `ask` and `set_title` belong to the conversation. A child's question is a
  message in the child chat; its title is the child's. Both reach the person
  through sync, and `question.answer` reaches the host that owns the parked turn.
  End-of-turn questions in a child's reply are answered by the parent's next
  ordinary message to the child, so they need no extra hop.
- The tree groups children under the conversation that started them. A child is
  not a coding chat and has no `kind`: it is the same loop with a narrower
  conversation. Deleting the parent deletes its children; stopping the board
  stops the children of that conversation, locally or by `agent.stop` on the
  host that owns them.

## Remote and the browser

A machine is an execution target, not a vocabulary:

```ts
// runs on studio; every call inside is studio's
const tasks = await workspace.tasks.list({ board: "Roadmap" });
```

The call is `execute_code({ machine: "studio", title, code, timeout })`. The code travels
over the relay, runs in studio's runtime, and its result comes back tagged with
studio. The model never sees an RPC. This replaces `resolve_machine` and the
per-function `machine` argument on every agent and browser tool.

The title is required and lives in the call's JSON, so the stored transcript
keeps it: a card reopened a month later still says what that script did.
`progress.note({ text })` is a host function with no machine of its own — it
emits `StreamEvent::Note` for the chat, which is how a script says what it is
doing without touching the conversation's data. `set_title` likewise emits
`StreamEvent::Title` the moment the store holds the new name, so the rename
reaches the window (and any controller over the relay) before the turn ends.

The relay gives one RPC 60 seconds; `code.run` caps the sandbox at 50 and the
error says which limit ended the run. Streaming a long remote run back frame by
frame is the next step, not a promise.

`machines.list()` is how the agent learns the names, the platforms and what each
machine can host; the list includes the device the person is writing from, so a
script meant for it names it. A phone runs account-only code on itself by name and
hands a script to a PC when the work needs a filesystem or a shell; a PC that is
offline returns a clear error. Hook Web is a controller with a machine of its
own, and the two work the same way there: a script naming another device is a
`code.run` RPC over the tab's relay socket, one naming Hook Web runs in the tab
with the tab's account-only tools.

None of that is per product. `hook-engine::machines` is the one copy of the
machine model: the device row a product renders, the sentence for a machine that
is on no account or is off, the "Which machine? a, b" question for an ambiguous
name, the refusal for a device that cannot host, the `[Sent from …]` suffix a
user message carries, the identity frame and the title hint. What a product
supplies is the transport — one `Relay` trait, `rpc(host_id, method, params,
wait)` — and `RemoteCodeRuntime` turns its answer into an `Execution`
(`timeout` becomes a timeout, anything else an unavailable machine, an unreadable
answer an internal error) and races the call against the turn's cancellation. The
desktop's `StateRelay` wraps its account client; the tab's `BackendRelay` asks
the page. A second implementation of those sentences is how a phone, a desktop
and a tab start telling the model different things about the same machine.

`ask` and `set_title` belong to the conversation, not to the computer. When a
script runs on a PC and the person is on a phone, the question is a message in
the chat and the title is the chat's, so both reach the phone through sync; the
answer travels back by `question.answer`. End-of-turn questions in a reply are
plain message content: the phone draws them and answers with its next message.

In Hook Browser the runtime is a Worker; from another device the browser's host
is just another machine name. The same engine crate, a different `CodeRuntime`:
`hook-core/src/browser_run.rs` queues the script through the same `BrowserTasks`
a page read uses, the page runs it in `packages/sandbox`, and each API call comes
back on `POST /browser/runtime/<id>/call` to be answered by the `Host` that
started the run. So a script's `fs.read` is refused by the browser product's
capabilities, in Rust, not by JavaScript.

`pnpm browser:check --code` is the exit: a fake host queues three cases from
`crates/hook-code/tests/conformance.json`, the page runs them, and the value,
stdout, stderr and error kind must be the ones QuickJS produces. What it caught
that no other check could is worth keeping: the channel reads a top-level
`{"ok":false}` as "this request was refused", so a script's own envelope has to
travel *inside* the route's (`{ok:true, answer:…}`) — and a `chrome://` page
needs a name on the `trusted-types` allowlist before it can build a Worker at
all, or `eval` inside one.

## Hook Web: the tab as an instance

A tab runs the loop where the person is, because "it works with my computer off"
is the point of a web build. That is why `crates/hook-web` exists and why it
contains the *real* `hook-engine` rather than a second one:

| Piece | Where |
| --- | --- |
| The loop, `execute_code`, events, cancellation | `hook-engine`, unchanged |
| The API and the prompt | `hook-api`, so the prefix matches every other product |
| The request and the streamed answer | `hook-web::model` over an injected `Transport` |
| SSE framing, deltas, tool-call accumulation | `hook-web::sse` |
| Running a script | `hook-code`'s `WorkerRuntime` and `packages/sandbox` |
| The abilities | `Capabilities::web()` — `mobile()` exactly |
| IndexedDB, the session, the Worker's URL | the page (`apps/web/src/lib`) |

Run it with `pnpm web:dev` (:1432) against `pnpm mock` on :8787 — the mock
answers a message containing "run code" with an `execute_code` call, so the
sandbox path is exercised without a token or a bill.

**A tab is a controller, and a machine on the account.** `apps/web/src/lib/relay.ts`
asks `POST /api/relay/ticket` with the session token and opens
`wss://…/api/relay?ticket=…`, because a WebSocket handshake cannot carry an
`Authorization` header. The ticket is good for a minute and names the device id
the tab keeps in `localStorage` (`web_…`, one browser profile per device). Its
`hello` says `{kind:"web", name:"Hook Web", platform:"web", product:"chat",
role:"controller", canHost:false}`, so the relay puts the tab on the account's
presence like any other device: it appears in Settings → Devices as **Browser
tab**, and drops off when the tab closes. The page hands the relay's view and an
`rpc` to the Rust side (`relayView` / `relayRpc` on `hook-web::host::Backend`,
wrapped as `hook-web::relay::BackendRelay`).

`WebSession::machine_book` builds the engine's book from that view: the tab
itself — its own name and id, both spellings resolving to the tab's local runtime
— and every other device as a `RemoteCodeRuntime` over the relay, or an
`UnavailableRuntime` carrying the shared refusal when it cannot host. The tab's
`machines.list` is the relay's list plus the tab's own row at the front
(`this_computer: true`, `can_host: false`, `can_read_pages: false`); signed
out it shows only the tab. The host's table (`host.rs`) forwards the
machine-scoped calls instead of answering them — `projects.*`, `folders.list`
and `browser.*` (`relay::machine_scoped`) name a target, defaulting through the
shared `pick_device` to the one device that fits, and a browser call needs a
device whose Hook Browser is running; the `machine` argument is dropped before
the call crosses. A call naming the tab itself is answered with the tab's own
sentence ("This machine has no browser to drive. Ask for a machine that runs Hook
Browser."), since a tab has no browser of its own to drive.

**A message from a tab says where it came from, and who is listening.** A user
message the tab sends stores `extra["origin"] = "Hook on Hook Web"`, and the
engine's history serializer appends `[Sent from Hook on Hook Web]` when the
model reads it — on this host and on any other machine the conversation is
continued on, so a chat carried between desk, phone and tab keeps its provenance.
When the tab is signed in, the request ends with one trailing system frame
(`session.rs::context_frame`): the identity frame (`## Who you are talking to`
with the account's name, email, subject and plan — `machines::identity_frame`)
and, on the first message of an untitled conversation, the reminder to call
`set_title`. The frame comes after the history, never inside it: the prefix is
the same as the desktop's for the same conversation. Signed out, there is no
identity to state, and the tab's title hint still applies.

**A tab is not a filesystem.** `fs`, `shell`, `cwd` and `scratch` answer "this
machine has no project folder" (or, for `scratch`, its own sentence: a tab
keeps no working files), the same refusal the phone and Hook Browser's host
return (`engine_turn.rs`), because a tab genuinely has no folder the person can
open. Storage the product needs for itself — chats, settings, memory, drafts,
picture bytes — is IndexedDB behind the store, never an API surface: OPFS is
available to a browser, and using it would create a second `fs.*` whose answers
differ from the desktop's for the same path. That is the drift the universal API
exists to prevent.

**The two browser-specific pieces are traits, on purpose.** `Transport` sends one
request and streams bytes; a page implements it with `fetch`, a test with a
recorded stream. The host's backend answers the universal API; a page implements
it over IndexedDB and HTTP, a test over a map. Everything that decides what a
model sees — the history serializer, the framing, the deltas — is therefore in
plain Rust with tests, and `cargo test -p hook-web` runs without a browser.

**The model adapter is not a second serializer.** `hook_engine::history` builds
the message list from `Message`s the same way for the desktop and the tab, and
`hook_engine::request` builds the rest of the request — the per-request headers
(Hook's attribution, OpenCode's `x-opencode-session`) and the body (tools,
`tool_choice`, `stream_options`, the reasoning field). Both moved out of
`hook-core` precisely for this: two serializers is how a cached prefix quietly
stops matching, and a provider rule written into one transport is how an OpenCode
model worked in the window and answered `400 missing x-opencode-session` in the
browser. The prefix is what makes a conversation portable between a phone, a
laptop and a tab.

## What gets deleted

This was the phase 5 target; the files are gone. The legacy `ChatMeta` fields
are read only by the boot migration that turns old direct chats into ordinary
conversations.

| Gone | Replaced by |
| --- | --- |
| `turn.rs`'s JSON-tool loop | `hook-engine`'s loop, one call (`ToolCallAccumulator` still parses the provider's streamed calls for the adapter) |
| `agent.rs` (supervisor, plans, batches, transcript) | `subagents.rs` and the child conversations |
| `coding.rs` (records → messages, create, folder, recover) | the engine writes the messages; creating a chat and moving its `cwd` are ordinary chat operations |
| `bridge.rs`, `tools.json`, per-chat bridge tokens | in-process host calls |
| `guard.rs`, `hook-guard.mjs`, `tests/guard_policy.rs` | policy at `call`, prompt sections |
| `runtime.rs`, `resources/pi-runtime`, Node | QuickJS inside `hook-code` |
| `ChatMeta.kind`, `projectPath` as identity, `sessionId` | a working directory on an ordinary conversation; the fields are migration input only |
| `resolve_machine` and the per-function `machine` argument | one `machine` on `execute_code` |
| `Capabilities` trimming the prompt and the tool list | one universal API; a machine reports what it can do |
| the relay's `coding.*` and the host/project picker | `machine` targeting, and sub-agents |

## Migration

Each phase ends with a check, not a demo.

**Phase 0 — boundaries. Built.** `hook-engine` and `hook-code` hold the types
and traits, a mock runtime and a scripted model. Both compile for
`wasm32-unknown-unknown`; the CI job checks that, which is also what catches a
native dependency growing in either.

**Phase 1 — the sandbox. Built.** `rquickjs` behind the native target, the `oxc`
transform, the host bridge, console capture, limits, cancellation and error
shaping. The tests cover two host calls, a filtered 10,000-row array, a syntax
error, a runtime error, a timeout, cancellation, the host-call cap and both
output caps.

**Phase 2 — the API. Built.** Local tools, Hook's tools and the Workspace and
memory families are one namespaced list; the `.d.ts` is generated once per build
and is the API section of the system message. `api::tests` checks every tool has
a path, no function asks for a machine of its own, and the declaration is stable.

**Phase 3 — wire the turn. Built.** `run_turn` hands the turn to `engine_turn`;
events map to `StreamEvent`; a tool result records the machine and directory that
answered; `ToolStarted` carries the call so `WorkSteps` draws the code card inside
the turn's work fold while the script runs, and `ToolFinished` fills its output.
The card's title and the turn's standing note arrive as `StreamEvent::Note`, so
the status line says what the agent says it is doing. The window freezes the
live reasoning and narration into a step at each `ToolStarted`, so the live
transcript has the same order as the stored one. The provider adapter is tested
against a local SSE server with a real tool round.
*At that point:* a manual pass
with `pnpm mock` and the desktop window was still to do, and a Stop during a
remote run leaves the remote script to its own 50-second limit.

**Phase 4 — local tools and machines. Built, with two gaps.** `fs`, `shell` and
`cwd` are in `local_tools.rs`; `code.run` lets a controller run a whole script on
a named Hook host over the relay, with a 50-second transport budget. A
conversation started on a PC can continue from a phone that names the PC, for a
script that finishes inside that budget. Not built: git and preview functions,
and the `reloaded-code-core` spike (the tools are written here). Moving direct
`pi` chats to the engine was phase 5, and is done.

**Phase 5 — sub-agents, then delete `pi`. Built.** `agents.spawn`, background
runs, the tree and inspector fed by child chats, completion notes, wake and stop;
the managed path and the files in the deletion table are gone. A boot migration
turns old direct coding chats into ordinary conversations (their folder becomes
the working directory) and drops remote caches without tombstoning the owner's
chat. *Exit:* `cargo test` needs no Node, no `pi` binary or guard is shipped, and
the documents that describe the old split are rewritten or marked historical.

**Phase 6 — the browser. Built.** `hook-code`'s wasm32 target is a real runtime:
`worker.rs` drives a Worker over `wire.rs`, the wrapper is assembled in Rust, and
`packages/sandbox` strips, evaluates and shapes — held to QuickJS by one
conformance table. `crates/hook-web` is the tab's half of the engine: the real
loop, a model adapter over an injected transport (so `fetch` is the only
browser-specific part and the framing is tested without one), and
`Capabilities::web()`, which is the phone's shape because a tab has the phone's
absence of a filesystem. `apps/web` is the conversation, over `hook-web` (host
routing, storage, one turn) and the same Worker.

The browser is a machine as well. `browser_run.rs` hands a script to the page
over `BrowserTasks`, `hook.mojom`'s `CodeRunner` carries it there, the page runs
it in the Worker, and `hook_page_handler` plumbs every call back to the host that
started the run — so a browser script's `fs.read` is refused by the product's
capabilities, in Rust. `pnpm browser:check --code` runs three cases from the
conformance table through the channel and holds the browser to QuickJS's answers.
What a browser pass caught here is worth keeping in mind for the next change:
a `chrome://` page needs a name on the `trusted-types` allowlist before it can
build a Worker *or* `eval` inside one, and the channel reads a top-level
`{"ok":false}` as "this request was refused", so a script's envelope has to travel
inside the route's.

`@hook/account` shares the landing site's Google browser session between Chat
and Workspace. A tab exchanges the host-only cookie on `hookcode.io` for a token
held in memory before engine boot. The browser account endpoints have a fixed
origin allowlist. `server/cors.mjs` covers the separate bearer API.

**A signed-in tab is a device, so it syncs.** `hook-web::sync` is the account
half, and it follows the same rules `crates/hook-core/src/sync.rs` does: push what
this tab changed, take what the account has, and let the server merge (newest
`meta.updatedAt` wins, a delete is a tombstone, an answer to an older edit never
clears a newer one). It runs on boot, after a turn, after a rename or a pin, and
when the window is looked at again — never on a timer, because a chat app is idle
most of the time. Two consequences shaped the code:

- **The tab stores the desktop's document.** `hook-web::store::Chat` is
  `{ meta, messages }` in camelCase with `status` on a message and an id of its
  own, because the account service wants exactly that (`normalizeChat`) and the
  desktop reads the answer back. A private shape here was why a tab could not
  sync at all. Two fields have one exact form: a tool call's `arguments` is the
  JSON text the provider sent (`hook_engine::history::arguments_text`), not the
  engine's parsed value — the desktop's `ToolCallRecord` holds a string, and a
  chat carrying the value failed `serde_json::from_value::<Chat>` in the
  desktop's pull, which logged "skipping an unreadable synced chat" and moved
  its cursor past it; and an unnamed chat's title is `Untitled`
  (`hook_core::store::DEFAULT_TITLE`), never `""`, because the desktop draws
  `meta.title` raw and its title hint and anti-unname guard key on that string.
  The desktop's reader now also accepts the parsed value, `store::repair`
  rewrites an old tab copy and queues it for the account, and the server's
  `normalizeChat` heals either on push. A message's `id` has to be non-empty
  and unique (`normalizeChat` refuses the whole chat with a 400 when one is
  not, and the failed push left the chat queued and rejected on every cycle):
  `session.rs::assign_row` gives each new row of a turn an id of its own — the
  row a checkpoint streamed into passes to the first finished row and is spent,
  never shared and never empty — and `store::repair` replaces an empty,
  malformed or duplicated id with a fresh one before queueing the chat.
- **One document per conversation, like the desktop.** `hook-web::chats` keeps
  the tab's conversations the way `hook-core` keeps its files: the `chats`
  document is the index the sidebar draws (each chat's `meta`, no messages) and
  `chat/<id>` is one conversation with its messages. Opening a chat
  (`session.rs::history`, `context_used`) reads that one document; searching,
  the footprint and the model's `chats.find` are the only readers that load
  every conversation. The first shape kept everything in `chats`, so a click on
  a sidebar row read, stringified and parsed the whole history twice on the
  page's thread — and got slower as the account grew. `chats::index` splits an
  old one-document copy into documents on the first read, and
  `SyncState::layout` records the one cycle that runs `store::repair` over every
  stored conversation (a row is written valid, so later cycles only repair what
  they push or pull).
- **Unknown fields round-trip.** A conversation that came from a desktop carries
  `agent`, `deviceId`, `usage`, `attachments`, `compaction` and a question card on
  its messages. The tab draws none of them and keeps all of them (`#[serde(flatten)]
  extra`), because a copy that dropped them and pushed itself back would strip a
  compacted chat's summary off every device.

The account also owns settings a tab draws, so sync adopts them: advanced mode,
cloud sync and the three compaction values from `/api/auth/me`, with a change
pushed to `/api/auth/preferences` only when it changed (or a theme save would
flip the phone's view), and the personal endpoint
(`/api/provider/secret`, adopted only when this browser has none, because the
key typed here belongs to this tab and is pushed to `/api/provider` when saved).
Chats are not the only synced thing: memory entries travel the same way.

**A turn is live because a message says so.** `turns.ts` only draws the work
fold — the reasoning as it arrives and each script's card while it runs — for a
turn whose last assistant message is `status: "streaming"`. The desktop gets that
message from its store, which the engine writes before the first token. A tab has
no store in between, so `apps/web` appends the placeholder itself when a turn
starts, and freezes the round's reasoning and narration into `streamSteps` when
`tool_started` arrives (that order is what keeps a second round's thinking below
the first code card instead of growing the block above it). Without the
placeholder the thread has no live turn to attach anything to and the whole turn
appears at once when it is stored — which is exactly how it looked before this
was fixed.

**A new chat is in the sidebar from the minute it exists.**
`WebSession::send` saves the chat, queues it and calls `Backend::chat` with
`store::row` before it runs the turn; the page receives it as
`{ kind: "chat", chat: row }` (`apps/web/src/lib/engine.ts`) and upserts the
row — and the heading's chat id — so an untitled conversation shows as
`Untitled` while its first reply streams. Without that event the page first
heard the chat's id from the `TurnSummary` when the turn ended, and a mid-turn
`title` event could only patch a row in the list, never add one. The desktop's
`started` event plays the same part.

**The tab's Settings is the desktop's Settings.** `apps/web` renders the shared
page directory and the same section components in `@hook/chat` that the chat
window draws (`GeneralSettings`, `CompactionSection`, `AccountSection`,
`CreditsSection`, `ModelProviders`, `MemorySettingsSection`,
`CloudSyncSettings`, `ImportHistorySection`, `MachinesSettingsSection`,
`ExtensionsSettingsSection`, `UpdatesSection`, `AboutSection`) inside
`@hook/ui`'s `SettingsLayout`, and imports the chat product's own
`window.css`/`tailwind.css` for the shell — a second stylesheet is how the tab
looked like a different product. The tab can do what its browser supports:
memory is editable, its personal endpoint is one `ModelProviders` row, devices
come from its relay view, and Import/Extensions explain that those run in Hook
on a computer.

**What a tab can and cannot do is one table**, `hook-web::host::route`, and it is
checked against `hook_api::paths()`: every function in the universal API has an
answer — this tab answers it, the account service answers it, or the model is
told why not. A new function fails the test until someone decides. That is the
anti-drift rule this repo keeps relearning, made mechanical.

**Phase 7 — extract (optional). Not built.** Move `hook-engine` and
`hook-code` to their own repository as a submodule. Nothing in them names Hook,
so this is a move.

## A turn that is cut off is continued, not lost

The loop reports every finished round to its sink (`EngineEvent::Round`, the
message list so far). `engine_turn.rs` checkpoints that list into the chat as a
finished transcript with a fresh streaming placeholder after it, reusing one row
id per message across checkpoints and the turn's own end, so what the reader saw
while the turn ran is what the chat keeps. Each checkpoint also announces the
chat as it now stands (a `done` whose messages still hold a streaming
placeholder), so the window's rows match the ones just written instead of the
rows it was streamed into; a question's `ask` cuts its round the same way
before the card is written, so the card stands under the work that asked and the
reply after the answer streams below it. A reply a suspended app or a quit
stops between two rounds is therefore stored with the rounds it did finish and a
row in the `interrupted` status — `turn::recover_streams` settles the leftover
streaming placeholder at boot. `turn::continue_chat` (the `continue_turn`
command) marks the chat as continuing and starts the turn again; the hidden
`continue` user frame — saying the reply was interrupted and the finished work
must not be repeated — is written by the turn that actually runs
(`engine_turn::run`), once it holds the chat, and by no other machine. A
continue asked for on a device that stands down for another machine's lease
therefore leaves nothing behind: no frame in the conversation, and nothing to
push to the other devices. `user_is_waiting` treats that frame (or the pending
continue before it is written) as the user's word, so scripts that only run
because the user asked for them still run. The frame is the last message of the
request, so the prefix before it is the one the cut-off request carried and the
provider's cache is reused. A turn with no finished round yet has nothing to
continue from and stays an error to send again; an endpoint refusal (an overflow)
stays an `error` too, because sending again after the fold is the answer. A
model call that fails to connect is retried twice with a short backoff before
the turn reports it — the request never reached the endpoint, so nothing runs
again — and when it still fails after finished rounds, the interrupted row
carries its `error` and the thread draws that reason under the reply beside
**Interrupted · Continue**, instead of hiding it in a tooltip.

**A tab does the same.** `hook-web/src/session.rs` wraps the tab's model in
`CheckpointModel`: every `EngineEvent::Round` the engine emits while a model
call streams is captured by `RoundSink` and written to the tab's storage before
the next round is asked for — the turn's finished rows plus a fresh `streaming`
placeholder, under the same row ids across checkpoints and the final save.
`continue_turn` (exported to the page as `continueTurn`) settles a reply left
`streaming` by a closed tab, appends the hidden `continue` user frame and runs
the turn again; the engine's history conversion skips that frame as a user
message (the storage keeps it), and `history()` reports each message's
`status`/`error` so the shared thread draws the same **Interrupted · Continue**
the desktop and phone do. The tab's `local_is_newer` also obeys `leaseEpoch`,
the same merge rule the desktop and `server/sync.mjs` follow.

## Testing

- **The loop** is tested with a scripted model and a mock runtime: tool rounds,
  cancellation, a failed script, a model that calls nothing, a model that calls
  twice, and a machine the runtime cannot serve. The sink test also checks that
  `ToolStarted` carries the call (id, name, arguments, machine, title) and that
  `ToolFinished` carries the shaped output, which is what the live code card
  reads.
- **Sub-agents** share the engine tests. The tree and inspector read stored
  child conversations, and the `needs_input` state a parked question shows is
  unit-tested. The spawn → note → wake path and a live two-machine spawn are not
  covered end to end yet.
- **The sandbox** is tested with fixed scripts: two host calls, a filtered
  result, a syntax error, a runtime error, a timeout, cancellation, both output
  caps and a source-mapped line.
- **The two sandboxes against each other** is `tests/conformance.json`, run by
  `cargo test -p hook-code` for QuickJS and by `pnpm test:sandbox` for the Worker.
  The table carries the wrapped source so the browser side needs no Rust
  toolchain, and the native test refuses a table whose source is stale. The
  deadline, Stop, the host-call cap and the call record are the *runtime's*, not a
  sandbox's, so they stay in `tests/sandbox.rs`.
- **The provider adapter** is tested against a local SSE server: a tool call, a
  real `MockRuntime` round and a final answer (`engine_turn::integration_tests`).
- **The generator** is tested for stability, shape and path round-trips; a
  changed signature is a visible diff, not a surprise in production.
- **Prefix stability** is `the_prefix_grows_only_by_appending` in the engine
  tests, and `the_prompt_is_one_universal_message` for the system message. A
  byte-level snapshot of the provider request is still open.
- **Token accounting** is still open: a small harness over three stored
  conversations, comparing the old request with the code-mode one.
- **Hook Web** is tested in plain Rust: `cargo test -p hook-web` covers the SSE
  framing, the request body, a streamed answer, a tool call that ends the round,
  cancellation, a connect failure, the host's routing table (every API path has
  an answer), the refused filesystem, memory, the title rule, one turn through
  the real `Engine`, a stored conversation round-tripping its tool call ids and
  the desktop fields it does not draw, and sync: a signed-out tab's sync sends nothing,
  a push adopts the merged copy, a newer local chat is queued instead of being
  replaced, a deletion travels as a tombstone, and the account's settings are
  adopted without overwriting the key typed in this browser.
  The wasm surface is a **compile** check (`cargo build -p hook-web --target
  wasm32-unknown-unknown`), and `pnpm web:dev` is the only thing that runs it.
- **A browser pass is not optional for the tab.** Four defects that no check
  could see were found this way and are documented above; the pass is: boot,
  send a message, send "run code", reload and check both conversations are
  there, then — signed in against a stub of the account service — open Settings,
  check the catalogue lists a model with its price, watch a conversation arrive
  from the account and one leave for it, and send a message that makes the model
  think and then run a script: the fold must be open with the reasoning inside it
  *before* the answer, and a code card named by the model's title while the script
  runs.
- **wasm32** is a compile check in CI for the engine crates and `hook-web`.
- Nothing above touches the network; `pnpm mock` is for the one integration
  test that needs a provider, and for the browser pass.

## Open questions

None blocking. The output caps in `[engine]` are 64 KB / 2,000 lines by default
and 8 MB / 20,000 lines at most; change them if a real conversation needs it.
The timeout has no ceiling by design, and there is no implicit "here": every
`execute_code` names its machine.

## Non-goals

- Hardening the sandbox. The boundary is built correctly; the threat model
  comes later.
- A JSON tool-call fallback. The model floor is accepted.
- A per-host prompt, a per-host API, or capabilities that trim the tool list.
- A UI redesign. The box is the UI for now.
- A separate repository before phase 7.