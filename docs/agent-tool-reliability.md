# Agent tool reliability and per-conversation scratch

> **Status: built** (§1–§3). This records an investigation during a long
> read-only board audit in chat, the decisions Ben and the agent reached, and
> what those decisions became. §4 is still an idea only.

## What prompted it

A long investigation (auditing roughly 112 Hook Roadmap tasks from an
`execute_code` script) exposed four weaknesses in the tool surface:

1. `shell.run` behaved differently from what a caller assumes, especially for
   quoting on Windows, and could return an empty result that looked like a clean
   "no matches".
2. An empty result had no reliable provenance: success, no matches, a broken
   command and missing output were not clearly separated.
3. Data fetched in one script could not survive into the next script without
   re-fetching it or writing a temporary file by hand.
4. The full API declaration in the system prompt is large; a smaller index with
   on-demand documentation may eventually be worth it.

A separate incident also occurred: a turn stopped after a `shell.run` call with
no error or limit reported. Its cause was **not investigated**. §1's changes
make a hung command end on time, which is one of the shapes that incident could
have had, but that is a side effect rather than a diagnosis.

## 1. `shell.run` is predictable

Schema: `crates/hook-api/src/schemas/local.rs`. Implementation: `shell()` and
`run_shell` in `crates/hook-core/src/local_tools.rs`.

- **`shell` chooses the interpreter**: `cmd`, `powershell`, `sh` or `bash`. With
  no `shell`, the platform default still applies — `cmd` on Windows, `sh`
  elsewhere — so an existing call behaves as it did. `cmd` is refused on a POSIX
  system with a sentence that names the alternatives; `powershell` is `pwsh`
  there. A missing executable is a spawn error that names the shell, not an
  empty result.
- **`cmd` and `powershell` read a temporary script file**, not a command line.
  `cmd` is invoked as `cmd /D /S /C call <script>` — `call` is what makes a
  script path with a space in it work, and `C:\Users\John Smith\…` is the
  ordinary case, not an edge one. `powershell` is invoked with `-NoProfile
  -NonInteractive -ExecutionPolicy Bypass -File <script>`. The caller's text is
  the script body, so quotes, pipes, `&`, `%VAR%` and multi-line commands mean
  exactly what they say. The script is written under the system temp folder in
  a per-run directory, and a `Drop` guard removes it however the run ends —
  including a timeout or a cancel.
- **PowerShell's exit status is repaired.** `-File` exits 0 for a script whose
  command was not found, which is precisely the "looks like a clean nothing"
  this work exists to stop. Two lines after the caller's own code ask `$?`, and
  exit with `$LASTEXITCODE` when there is one or 1 when there is not. A native
  command's own code still wins; `cmd` and a POSIX shell return 9009/127.
- **`sh` and `bash` keep `-c`.** A POSIX shell takes the command as one `execve`
  argument already, so it needs no file and gets none.
- **A direct `argv` form was considered and not added.** Without a shell there is
  no quoting to get wrong, but it is a second way to say what `shell.run` says,
  and nothing measured so far needs it. `fs.*` already covers the commands an
  agent reaches for most.
- **The result says what ran and how it ended**:
  ```
  {
    shell, shellPath, command, cwd,
    exitCode, ok,
    stdout, stderr,
    stdoutTruncated, stderrTruncated,
    timedOut, cancelled, durationMs
  }
  ```
  `ok` is the one thing a caller should not have to infer: the command exited 0
  and was neither timed out nor cancelled. `shellPath` is the resolved
  executable, so two different `bash`es on `PATH` cannot be confused. Truncation
  is per stream. `stderr` is always returned, including when the exit code is 0.
- **A killed command comes back promptly.** The pipes are drained into a shared
  buffer; after the child ends, the readers get a short grace and then whatever
  arrived is the answer. Before this, a `cmd` that left a grandchild alive
  (`ping`, a `timeout`) held the pipes open, so a 200 ms timeout took as long as
  the command did.

Tests in `local_tools.rs` cover quotes, pipes, `&`, `%VAR%`, a script path with
spaces, `cwd`, a missing command on every runnable shell, a timeout (and how
long it takes), and that the temporary directory is empty afterwards.

**API note:** adding an optional parameter is a deliberate change to the
declaration digest in `hook-api`; it was updated with this work.

## 2. Empty output is trustworthy

- The structured result above is the answer: `ok`/`exitCode` separate "ran and
  found nothing" from "failed", the two streams are separate, and the shell that
  read the command is named.
- "Command not found" is non-zero on every shell, and tested on each one this
  machine can run (see §1).
- **`fs.search`** exists so a common search does not depend on shell quoting:
  ```
  fs.search({ path?, glob?, regex, ignoreCase?, maxResults? })
    -> { path, matches: [{ path, line, text }], filesSearched, truncated }
  ```
  An explicit empty `matches` with `filesSearched > 0` means "searched, no
  matches" — the one thing a shell's empty output could never promise. It walks
  the folder, skips symlinks, binary files (a NUL in the first 8 KB), files over
  2 MB, and `.git`, `node_modules`, `target`, `dist`, `build`, `vendor`,
  `__pycache__`, `.venv`, `venv`, `.next`, `.nuxt`, `.tox` and `coverage`.
  `glob` supports `*`, `?` and `**`, matched against the file name, or against
  the path under the search root when it contains a `/`. Results are capped
  (200 by default, 1 000 at most) and the scan is capped at 20 000 files;
  `truncated` says either cap was reached. A matching line is shortened to 400
  characters, so a minified file cannot dump itself into the conversation. The
  answer is sorted by path and line, so the same tree answers the same way every
  time.
- **`fs.edit`** is the counterpart for changing a file: `fs.write` replaces the
  whole text, which means the caller has to send all of it back and one wrong
  line loses the rest. `fs.edit({ path, edits: [{ old, new, occurrence? }],
  ifUnchangedSince? })` replaces exact runs of text instead. Every edit is
  checked against the text before anything is written: an anchor that is missing,
  or that matches more than once and names no `occurrence`, is refused with the
  lines that are close (`Line 12 has the same text with different spacing.`) and
  the file stands as it was. Line endings need not match — a plain newline in
  `old` or `new` is matched and written in the file's own (LF or CRLF) — and
  nothing else in the file is rewritten. The write is a temporary file beside the
  target, then a rename over it, with the file's mode copied first so editing a
  script keeps it executable. `ifUnchangedSince` takes the `modified` number
  `fs.stat` and `fs.edit` return and refuses the edit when the file has changed
  since, so a writer the agent did not see is never overwritten. The answer is
  `{ path, edits, changes: [{ line, linesRemoved, linesAdded }], bytes,
  modified }`. Hook Web refuses it with the rest of the local family (`NO_FOLDER`);
  the tests in `local_tools.rs` cover the edit itself, a missing and an ambiguous
  anchor, the near-miss line, edits in order with nothing written when one
  fails, CRLF, an empty `new`, a stale stamp and the file mode.

## 3. Per-conversation scratch and a working folder

`crates/hook-core/src/scratch.rs`; dispatched through `local_tools::execute`.

- `scratch.set(key, value)`, `scratch.get(key)`, `scratch.list()`,
  `scratch.delete(key)`, `scratch.clear()` and `scratch.dir()`. Values are any
  JSON value and are never injected into the system prompt.
- **Per conversation.** It survives between `execute_code` calls and restarts,
  and two conversations do not see each other's values.
- **Sub-agents inherit nothing.** A child is an ordinary conversation with its
  own store and its own folder; anything shared is passed in the spawn task, or
  through a file both sides chose to read. That matches the conversation tree
  instead of creating hidden shared mutable state.
- **`scratch.dir()` is the conversation's own folder** for files one script
  leaves for the next, created on first use. It lives under the product's data
  folder (`scratch/<chat id>/files/`; see [Where the data lives](data-layout.md))
  and is removed with the conversation: `Store::delete` is the one place that
  happens, so a sub-agent's deletion takes its scratch too.
- **Device-local and unsynced, like `cwd`.** A value may be a path on this
  machine or a large piece of working data, and sync carries the conversation,
  not agent working state. A conversation's scratch on one machine and on
  another are separate. This is not secret storage.
- **Limits**: 64 KB per value, 1 MB and 200 keys per conversation. `set` is
  refused, with sizes, before anything is written; `list` returns each entry's
  type and size, the totals and the limits. A refusal never loses data.
- **A tab refuses.** Hook Web has no desktop filesystem, so `hook-web::route`
  answers every `scratch.*` path with its own sentence (`NO_SCRATCH`) rather than
  an unknown-function failure; `every_function_has_an_answer` and
  `a_tab_answers_every_scratch_path_with_its_own_sentence` enforce it. A phone
  refuses it with the rest of the local family: no project folder, no scratch.

Tests: round-trip across a reopened store, missing key, conversation isolation,
both caps, `clear` removing values and files, folder creation, key and chat-id
validation, and deletion with the conversation.

## 4. API surface

Built: the system prompt carries only the hot set, and every other function is
found through `api.search` and read with `api.read` as an ordinary append-only
tool result. Each schema entry carries its own `documentation` object with the
exact result shape, the error wording and per-machine notes, so `api.read`
answers what a call returns as well as what it takes; see
[the agent engine](agent-engine.md). The optional idea of type-checking the
script against these shapes before running it is not built — the sandbox runs
what the model wrote and the shapes are documentation.

## Order the work was done in

1. `shell.run` shell choice, script-file execution and the expanded result;
   tests for quoting and failure modes.
2. `fs.search`.
3. Scratch store, `scratch.dir()`, cleanup and sub-agent isolation.
4. The API-surface task is still only a task.
