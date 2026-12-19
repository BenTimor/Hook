# Hook

An ecosystem for people who run open models: a chat app with an agent that can code, on
your own keys or on prepaid credits, and the Workspace around the work. **Hook**
is the chat; **Hook Workspace** — projects, boards, tasks and documents — is the
second product; Hook also runs on a phone. On macOS, Hook's one window carries
both Chat and Workspace, one switch apart. Tauri 2 (Rust) + React 19 + TypeScript
in one pnpm + Cargo workspace.

Hook works **without an account**. Signing in is what puts your chats, settings
and model providers on your other devices; a computer that skips it keeps
everything local and sends nothing to our servers.

![License: AGPL-3.0-only](https://img.shields.io/badge/license-AGPL--3.0--only-283b31)
![Platform: Windows and macOS](https://img.shields.io/badge/platform-Windows%20%7C%20macOS-283b31)

![Hook's chat window: a conversation with a formatted answer and a code block](docs/assets/hook-chat.png)

Bring your own provider — any OpenAI-compatible endpoint, its key kept on your
machine and encrypted on the account — or spend **prepaid credits** on the models
Hook serves itself (DeepSeek and OpenCode Zen today). There are no plans: usage is
what you pay for, and a request is only served when the balance covers it. Chats,
settings and providers sync to the account so the same work continues on another
computer; with the account left out, nothing leaves the machine at all.

> Working on the code? Start with [AGENTS.md](AGENTS.md) — commands, the tree,
> and the constraints that are not obvious from it. The file-by-file map and the
> cross-layer recipes are in [docs/repo-map.md](docs/repo-map.md) and
> [docs/change-map.md](docs/change-map.md).

## What it does

- **A chat that keeps the key server-side.** The desktop talks to Hook's proxy,
  never to a provider; the signed-in account's token is all the binary carries.
  Bring your own OpenAI-compatible endpoint and the app talks to it directly.
- **One agent, real work.** The same agent that answers can read and edit a
  project on a machine you name, run TypeScript through `execute_code`, start
  sub-agents, and show the code it ran inside a collapsible work fold. There is no
  separate coding app or second engine to brief. The panel on the right shows the
  page or board it is building.
- **Hook Workspace.** Boards, tasks, documents written in a Markdown dialect,
  roadmaps and roles — all on the account, so the chat agent can do the same work
  on a machine where Workspace is not installed. On macOS it is also a switch
  inside Hook's window, not a separate download: the same Workspace UI and
  backend, one click from the conversation. It is also a web app of its own, at
  **workspace.hookcode.io**, mounting that same UI over the account — nothing to
  install, and the chat tab at chat.hookcode.io beside it.
- **The same conversation on a phone.** Hook on a phone runs the same engine with
  the agent's hands in Workspace. It can run account-only code on itself and
  drive work on your computers; a sub-agent's turn stays on the machine that
  owns it.
- **Local-first by default.** Chats and pictures are ordinary files on disk. An
  account may sync them, and the server is the only merger; a computer that
  never signs in keeps everything on the machine that made it.

## See it

![A ten-second demo: typing a question, the answer streaming in](docs/assets/hook-demo.gif)

Ten seconds of the real UI, driven against the mock backend (`pnpm dev`):
[`hook-demo.mp4`](docs/assets/hook-demo.mp4) (218 KB) is the same recording.

| Sub-agents, advanced mode | A Workspace board beside the chat |
| --- | --- |
| ![The plan, the thinking fold and the sub-agent tree](docs/assets/hook-advanced.png) | ![A board in the side panel](docs/assets/hook-preview.png) |

| Hook on a phone | A document in the preview panel |
| --- | --- |
| ![The phone's home screen](docs/assets/hook-phone.png) | ![A board, a callout and a checklist](docs/assets/hook-document.png) |

## Quick start

Prerequisites: Node 22.13 or newer, Rust stable and the native toolchain — MSVC plus the
WebView2 runtime on Windows, Xcode Command Line Tools on macOS. The chat app
builds on both; Hook Workspace also builds on macOS, and the phone app ships
through the mobile stores.

```bash
cp harness.config.ci.toml harness.config.toml   # required before any cargo build
pnpm install
pnpm app          # production backend, a real window, hot reload
pnpm app:dev      # local backend on 127.0.0.1:5174
pnpm workspace:dev # Workspace against the same local backend
```

The debug data folder is `%APPDATA%\hook-dev\` on Windows and
`~/Library/Application Support/hook-dev/` on macOS.

Without an approved account, point the app at the bundled mock provider:

```bash
cp harness.config.mock.toml harness.config.toml
pnpm mock         # terminal 1 — fake OpenAI-compatible endpoint on :8787
pnpm app          # terminal 2
```

`pnpm dev` runs the chat UI in a plain browser against the same mock. The full
dev loop, the build outputs and the two traps that only appear in an installed
app are in [Getting started](docs/getting-started.md).

## Documentation

| Start here | What it answers |
| --- | --- |
| [Getting started](docs/getting-started.md) | Run it, build it, what it leaves behind |
| [Configure](docs/configure.md) | `harness.config.toml` and what each key changes |
| [Using Hook](docs/hook.md) | Settings, advanced mode, commands, keyboard |
| [Hook appearance](docs/design.md) | The palette, dark mode, and the states a surface has |
| [Architecture](docs/architecture.md) | How it is put together |

| The rest | What it answers |
| --- | --- |
| [The agent engine](docs/agent-engine.md) · [Your machines](docs/machines.md) | The one loop, its `execute_code` API, and running work on another computer |
| [Hook Workspace](docs/workspace.md) · [Hook on a phone](docs/mobile.md) | The other two products |
| [Sync](docs/sync.md) · [Credits and models](docs/credits.md) | What travels, what merges, what costs money |
| [Memory](docs/memory.md) · [Data layout](docs/data-layout.md) | What is remembered, and every file it is written to |
| [Account service](docs/server.md) · [Model proxy](docs/model-proxy.md) | The container on the VPS |
| [Releasing](docs/releasing.md) · [Microsoft Store](docs/microsoft-store.md) | How an installer ships and how it updates |
| [Tests](docs/tests.md) · [License](docs/license.md) | The suites, and the terms |

Everything, including the reference documents, is indexed in
[`docs/`](docs/README.md).

## How it is put together

One Rust crate (`crates/hook-core`) is the backend every product links: the
agent engine, tools, memory, chats on disk, the sync engine, auth and the IPC
surface. A product passes `Product` and `Capabilities` to
`hook_core::builder`; the system message and API are one universal pair, and a
capability is data a function reports rather than a second prompt. The shared
packages (`packages/ui`, `packages/chat`, `packages/markdown`) are the other half
of "the same family", enforced by the build rather than by discipline.

[Architecture](docs/architecture.md) has the crate map and the details.

## License

Hook is **AGPL-3.0-only** — use it, modify it and self-host it, personally or
commercially. Running a modified version as a network service means publishing
your changes. A fork must also rebrand: the names and the mark sit outside the
code license, as do the bundled programs (MinGit). See
[License](docs/license.md), [LICENSE](LICENSE), [NOTICE](NOTICE),
[TRADEMARK.md](TRADEMARK.md) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

A signed [CLA](CLA.md) is needed before a non-trivial pull request can be
merged, because dual licensing requires the project to hold sufficient rights
over every contribution — you keep the copyright to your own work. See
[CONTRIBUTING.md](CONTRIBUTING.md). Commercial licensing: **support@hookcode.io**.
