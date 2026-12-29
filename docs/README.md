# Hook documentation

Everything about Hook, by task. The repository root keeps the short
[README](../README.md); this folder is the reference behind it.

Working on the code? [AGENTS.md](../AGENTS.md) is the onboarding for coding
agents — commands, the constraints, and the map. The two reference documents
behind it are [the repository map](repo-map.md) and [the change map](change-map.md).

## Start here

| Document | What it answers |
| --- | --- |
| [Getting started](getting-started.md) | Prerequisites, `pnpm app`, the mock provider, a build, and the outputs it leaves |
| [Configure](configure.md) | `harness.config.toml`: the provider, the model, `[engine]`, `[coding]` (context window), `[memory]`, `[compact]` |
| [Using Hook](hook.md) | The shared desktop welcome, optional provider setup and disabled-chat recovery, desktop/web Settings dialogs, advanced mode (thinking, tool calls, commands), the compaction switches, the keyboard |
| [Hook appearance](design.md) | The palette's roles, dark mode, states and rendering. `packages/ui/src/tokens.css` is the source of truth |

## Products

| Document | What it answers |
| --- | --- |
| [Hook Workspace](workspace.md) | Desktop onboarding and local chat, projects, boards, tasks, documents, roadmaps, roles, the service behind them, and the same product in a browser tab |
| [Hook on a phone](mobile.md) | The same account and chat surface, first-run sign-in and provider onboarding, account-only code on the phone, no folder |
| [Your machines](machines.md) | Running work on another computer of the same account, and reading a page through Hook Browser |
| [Pictures](pictures.md) | One id per picture: where the bytes live, how a document references one, and the agent's `pictures` tool |
| [Questions](questions.md) | The agent asking two ways: a mid-turn `ask` that can time out, and end-of-turn questions inside the reply that come back as an `Answers:` message |

## How it works

| Document | What it answers |
| --- | --- |
| [Architecture](architecture.md) | The crate map, the one agent and its child conversations, streaming, cancellation, persistence |
| [The repository map](repo-map.md) | What each crate, app, package and service file is for — the detail behind AGENTS.md's one-screen tree |
| [The change map](change-map.md) | The checklist for each kind of cross-layer change, in the order the pieces have to agree |
| [Where the data lives](data-layout.md) | Every file under `%APPDATA%` (or `~/Library/Application Support`), and what a debug build does differently |
| [Sync between computers](sync.md) | What travels, what merges, what never leaves the machine |
| [Credits, models and your own provider](credits.md) | No plans: prepaid credits, the model catalogue and its prices, a personal endpoint, using Hook with no account at all |
| [Memory](memory.md) | What the agent remembers, how frames reach a chat, why the request prefix is append-only |
| [Importing from ChatGPT or Claude](import.md) | Turning a vendor export into ordinary chats |

## The account service

| Document | What it answers |
| --- | --- |
| [One account, several products](account.md) | One sign-in, one device id, one relay; the device flow and the phone's sheet |
| [Web waitlist](waitlist.md) | Microsoft Store and PowerShell installation, Google Play, product previews, the live Chat composer, and Google sign-in |
| [The account service](server.md) | The container on the VPS: deploy, environment, database, admin scripts, approvals |
| [Model proxy and web search](model-proxy.md) | The OpenAI-compatible proxy, what it meters, and the search tool |
| [Reporting AI output](reporting.md) | The Report action, content reports, and the review queue |

## Shipping

| Document | What it answers |
| --- | --- |
| [Updates and releasing](releasing.md) | How a copy learns about a new version; how an installer is built and published |
| [Microsoft Store (MSIX)](microsoft-store.md) | Partner Center, the package, the taskbar icon, Store updates, policy 11.16 |
| [Google Play](../play/mobile/README.md) | The phone bundle, upload key, listing copy, screenshots, Data safety and the Play Console checklist |

## Quality and legal

| Document | What it answers |
| --- | --- |
| [Error reporting](observability.md) | The four Sentry projects, what is sent and what is never sent, and how to disable it |
| [Tests](tests.md) | What each suite proves, and the commands that run them |
| [License](license.md) | AGPL-3.0-only, the trademark, bundled third-party programs, the CLA, commercial licensing |

## Reference

| Document | What it covers |
| --- | --- |
| [Document Markdown](document-markdown.md) | The Workspace dialect: rules, scope, what stays literal — the same file the model reads |
| [Relay protocol](relay-protocol.md) | The WebSocket contract between a controller and a host |
| [The agent engine](agent-engine.md) | One agent, one `execute_code` tool; phases 0–6 are built, including the browser runtime; phase 7 (extraction) is optional and not built |
| [Agent tool reliability and scratch](agent-tool-reliability.md) | **Built:** predictable `shell.run`, trustworthy empty output, `fs.search`, and per-conversation scratch values and working folder |
| [Extensions](extensions.md) | Developing and installing local extensions, the model-callable management API, sandbox, tools, commands, hooks, permissions and settings |

## Hook Browser

| Document | What it covers |
| --- | --- |
| [Browser architecture](browser-architecture.md) | The built fork: the three layers, why Chromium, what is reused, memory policy, security boundaries |
| [Browser POC plan](browser-poc-plan.md) | **Completed.** The order the first proof of concept was built in, kept as the build record and because source comments name its steps |
| [Browser host](browser-host.md) | The browser's own `hook-host` process: steps 1–4 are in; packaging (step 5) is left |
| [OS decoders](browser-os-decoders.md) | The Windows decoder path for H.264 and AAC: landed and verified on a codec-off build; stage 3 is conditional |
| [The browser's name, and what it carries](browser-branding.md) | Why anything gets removed (lean, not anti-Google), the name and icon, the services, Safe Browsing, Widevine |
| [Browser dev loop](../browser/README.md) | `browser/`: the checkout, the overlay, the patch stack, the tools |

## Repository root

| File | What it is |
| --- | --- |
| [README](../README.md) | The short version |
| [AGENTS.md](../AGENTS.md) | Onboarding for coding agents; commands, the tree, hard constraints |
| [CONTRIBUTING.md](../CONTRIBUTING.md) | How to send a change, and the CLA |
| [SECURITY.md](../SECURITY.md) | Reporting a vulnerability |
| [CLA.md](../CLA.md) · [CODE_OF_CONDUCT.md](../CODE_OF_CONDUCT.md) | Legal and community ground rules |
| [TRADEMARK.md](../TRADEMARK.md) | The names and the mark |
| [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) | Every bundled third-party program |
| [infra/README.md](../infra/README.md) | The server config the deploy uploads |

## Keeping this honest

A change that alters a command, a config key, a file layout, a data path or a
user-visible flow updates the matching document here in the same commit —
including [the repository map](repo-map.md) or [the change map](change-map.md)
when it moves a file or a boundary — and [AGENTS.md](../AGENTS.md) points at it.
The documents are meant to be read
instead of guessed from the tree — when one drifts, it is a bug.
