# Tests

What each suite proves, and which commands run them.

```bash
cargo test                                      # the whole workspace: no Node, no network
cargo test -p hook-core --no-default-features    # the backend without Tauri: what `hook-host` links
cargo test -p hook-api                          # the declaration, paths and prompt
cargo test -p hook-engine                       # the one agent: loop, messages, runtime book
cargo test -p hook-code                         # the sandbox: oxc, QuickJS, limits, errors
cargo test -p hook-web                          # the tab: SSE, routing, one turn, sync
cargo build -p hook-host                        # the browser's windowless host still links
cargo check -p hook-api --target wasm32-unknown-unknown
cargo check -p hook-web --target wasm32-unknown-unknown
cargo check -p hook-code --target wasm32-unknown-unknown
cargo check -p hook-engine --target wasm32-unknown-unknown
cargo test -p hook-core -- --ignored             # live tests against `pnpm mock`
pnpm typecheck                                  # the only static gate: every package + the site
pnpm waitlist:test                              # API, auth, proxy, credits, sync, git, devices, relay, preview, workspace
pnpm test:release                               # "is this tree already published?"
pnpm test:markdown                              # the document dialect: parser, live editor, renderer, reference
pnpm test:workspace                             # editor updates, reader zoom, tree/task ordering and board-view save races
pnpm test:onboarding                            # provider readiness, account sync waiting and local-only paths
pnpm test:greetings                             # greeting windows, boundaries, shuffle rotation and the first-name rule
pnpm test:usage                                # turn speed formatting and the context meter arithmetic
pnpm test:turns                                # which reply the thread draws as running, and what continues one
pnpm test:questions                            # end-of-turn question blocks, the Answers line and the unsent-answer draft
pnpm test:sandbox                               # the Worker against the same table as QuickJS
pnpm test:mobile                                # the phone's native appearance policy
pnpm browser:test                               # the browser tooling: pin, patch series, overlay rule
pnpm test:licenses                              # every dep still fits AGPL-3.0-only
pnpm test:cla                                  # the CLA gate's parsing rules
pnpm release                                    # build + publish the installers
```

GitHub Actions runs the checks on every push to `main` that can change a product,
and on every pull request (`.github/workflows/checks.yml`). The `verify` job runs
the license and CLA suites, the account-service tests, the release gate, the
document/workspace/mobile/onboarding/greeting/sandbox suites, the browser tooling tests,
`pnpm typecheck`, and the chat, Workspace, Workspace-tab and phone builds. The
`rust-test` job runs `cargo test` for `hook-core` (with and without the window),
`hook-api`, `hook-web`, `hook-code` and `hook-engine`, builds `hook-host`, and
compiles the four wasm32 crates, finishing with a release `hook-web` build
because the export table is what makes the module instantiable.
Nothing there builds an installer — `pnpm release` does that, locally, when you
decide to ship (see [Releasing](releasing.md)). The release profile is
`lto = "thin"` with parallel codegen units, and a product ships one `rlib` plus
its binary — not the
mobile `staticlib`/`cdylib` as well. `--no-default-features` is the windowless
build: it compiles out `commands.rs`, `update.rs` and every Tauri type, which is
what `crates/hook-host` ships, so a change that reaches for an `AppHandle` below
`lib.rs` fails there instead of in a review. `cargo test` covers SSE framing, UTF-8 splits, reasoning echo (the exact request
shapes thinking-mode APIs reject), image parts and the base64/header helpers,
path containment, the project store, the
code-mode loop, the sandbox (two host calls, a filtered 10,000-row array, a
syntax error with a source-mapped line, a timeout, cancellation, both output
caps), the universal API's path round-trips and `.d.ts`, the provider adapter
against a local SSE server, the sync engine against a local HTTP
server (push+merge, pull+announce), a second machine's git clone/push, the git
size hook, the update policy (version ordering, the minimum floor, and a
manifest whose floor is ahead of its newest build), and the two export readers
(ChatGPT's `mapping` tree and Claude's parent chain, citations, hidden messages,
RFC 3339 dates, and a re-import that updates, skips or keeps a locally edited
chat). No test starts a Node process or calls a model; the provider adapter is
the only one that opens a socket, and it reads a local SSE fixture.

`pnpm test:onboarding` checks the shared readiness policy the desktop welcome
and phone onboarding use: it waits for account providers, does not treat a
failed lookup as an empty account, skips network reads for a local or sync-off
window, only admits a complete provider, and isolates skip preferences per
product, account and local mode. The Rust sync tests also exercise the awaited
provider refresh, account adoption, and its network-failure and sync-off paths.

The workspace suite (`server/workspace.test.mjs`) drives the real router against a
temporary SQLite file: the role table, an invitation accepted in the product,
viewer/editor/manager limits, ownership transfer and its permanence, a removed
member's tombstone in the changes feed, flexible property types (select,
multi-select, checkbox, timeline and hidden properties) and a board's default
view, several assignees on one task, comment editing and deletion by author or
manager, an agent comment
that carries the conversation it came from, a stale document write that is refused
with the current copy, folder nesting and deletion that keeps its contents, and account deletion that
removes owned projects, memberships, comments and assignments while leaving
other people's projects standing.
`pnpm test:workspace` also covers cold-start document ordering from older feeds
without creation times: opening any document keeps the same order, metadata
loads are grouped by project, and failed loads leave the feed page unapplied.
It also checks stable task ties across feed/list responses, hidden rows during
filtered reordering, optional legacy metadata for the visible board, cold
starts with removed task parents and failed metadata lookups, and serialized board-preference
saves: delayed acknowledgements, debounced drafts on leave, failures and retry.
View equality also covers normalized JSON, filter ids, option order and real
assignee/sort/layout changes. The project-library tests verify complete listings,
depth-first tree order, nested folder paths, stable order after edits and safe
handling of missing or cyclic legacy folder parents.
The dock geometry tests cover saved wide preferences, minimum working space,
the drawer breakpoint, narrow windows and invalid stored dimensions. The
document zoom tests walk the reader's zoom ladder, the wheel and trackpad-pinch
accumulation that moves it a step at a time, and the remembered setting.
`pnpm test:mobile` checks native appearance policy against light/dark canvases,
sign-in transitions and validated RGB conversion. These host tests do not
render UIKit; verify the status bar, keyboard accessory and backing surfaces
on an iPhone after rebuilding native changes.
Server tests exercise same-id visibility moves,
immutable ownership (including project-owner denial), stale revisions, private
isolation and atomic explicit updates to shared view settings.
`server/relay.test.mjs` drives two real WebSocket clients against the hub:
presence, host/controller roles, RPC routing and timeout, per-chat fan-out,
removal and the sync-switch refusal. `server/preview.test.mjs` mints a ticket, tunnels a
request over the host's socket and checks the response. `server/releases.test.mjs`
covers the second product's index and its "not published yet" answer.
`server/errors.test.mjs` checks that tests and local dev never send to Sentry,
and that one error becomes a signed envelope carrying only the error, the
environment and the product tag — no request or user data.

## Simulations

The suites above prove the pieces. The simulations in `simulations/` run a
whole product — the real window or phone app — against a local account service
and a scripted model provider, and record the run as a video with a chapter
card per step:

```bash
pnpm sim                  # the list
pnpm sim chat-desktop     # one, built from the current tree and recorded
pnpm sim mobile --no-build
```

Run one while changing a flow and watch the result; they are not part of CI.
[simulations/README.md](../simulations/README.md) has the shape of a scenario,
what each product needs and where the video and report land.

---

[Documentation](README.md) · [Hook](../README.md)
