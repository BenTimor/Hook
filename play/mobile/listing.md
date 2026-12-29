# Hook on Google Play — listing copy

Copy these into **Play Console → Grow → Store presence → Main store listing**.
The package name is `app.hook.mobile`; it is permanent after the first upload.

| Field | Value |
| --- | --- |
| App name | Hook - AI chat & Workspace |
| Short description | Bring your own AI key — chat, agents and Workspace in your pocket. |
| Full description | see below |
| App category | Productivity |
| Tags | AI chat, AI agent, workspace, productivity |
| Contact email | support@hookcode.io |
| Website | https://hookcode.io |
| Privacy policy | https://hookcode.io/privacy |
| Data deletion URL | https://hookcode.io/privacy#removing (see `data-safety.md`) |

The Play Console limits are 30 characters for the app name, 80 for the short
description and 4,000 for the full description. The strings below are inside
those limits.

## App name (26 characters)

```text
Hook - AI chat & Workspace
```

## Short description (66 characters)

```text
Bring your own AI key — chat, agents and Workspace in your pocket.
```

## Full description

```text
Hook is the phone beside your computer: the same conversations, the same Workspace, and the same agent you use at your desk. And it is bring-your-own-key: connect the model provider you already use and pay that provider directly. There is no Hook subscription and no plan to upgrade to.

BRING YOUR OWN KEY
Hook works with any OpenAI-compatible provider that supports tool calling — a hosted API, a local model server, or a gateway of your own. The key is stored on this phone and sent only to the provider you chose, which bills you directly. Pick a model for each conversation; the picker shows its price and whether it can see pictures. Attach a photo from the camera or library; Hook sends it only to a model that accepts pictures.

The first time you open Hook it asks for a provider: connect with OpenRouter, pick a preset, or paste an endpoint and key. Skip for now and the app still opens; the composer asks for a provider before your first message, and Settings → Models adds one later.

HOOK'S OWN MODELS ARE OPTIONAL — PREPAID, NOT A SUBSCRIPTION
If you would rather not manage a key, Hook serves models of its own. They are paid per request from a prepaid credit balance, shown in Settings → Account & Credits. There is no monthly charge, and nothing is locked behind a plan.

NOTHING ELSE IS FOR SALE
Workspace, sync between your devices, running work on a computer you name, sub-agents and the relay belong to every Hook account. Cloud sync is a switch you own, not a plan you buy.

YOUR WORKSPACE, IN YOUR POCKET
See tasks from your Hook Workspace projects with the board and status they belong to. Open a task to read its description, status and fields. A board, task, document, roadmap or brainstorm that an agent prepares opens in the same preview the desktop draws.

THE SAME AGENT, WHEREVER THE WORK IS
Hook on a phone runs the same agent engine and the same account as the desktop. It can answer, search, remember and work in your Workspace on the phone itself, and start sub-agents for that work. When a job needs a project folder, a shell or a file on a computer, name the computer and the agent runs it there; the phone can watch the same conversation and answer a question the agent asks. A sub-agent's turn stays on the machine that owns it. A message you send while the agent works steers it, Stop is immediate, and a reply interrupted mid-run keeps its finished rounds and offers Continue; another Hook computer can take the turn over from there.

LONG CONVERSATIONS AND ADVANCED MODE
Hook folds older turns into a summary before a chat fills the model's context. Settings › Conversations chooses how full the window gets before it folds (40–95%, 70% by default) and whether the agent may fold its own context during a run. Advanced mode shows the model's thinking and every tool call, adds a thinking-level control beside the model, the turn's average speed under a finished reply and a live context meter under the composer.

LOCAL WHEN YOU WANT IT
Continue without an account, add your own provider, and your conversations and settings stay on this phone. Sign in to bring chats, memory, pictures and project metadata across Hook on your computers.

PRIVATE BY DESIGN
No ads. Usage counts (product, version, provider setup and turns) are sent by default to improve Hook, never a message, file, folder path, provider address, model name or API key; turn them off in Settings › Data & Sync. Uncaught errors go to Sentry with the app version and account or install id, never a message or key. Chats are not used to train models. A request goes to the provider you chose, or to Hook's relay when you spend credits; that provider's privacy policy applies. Every reply has Report, so offensive output can be flagged without leaving the conversation.

AI can be wrong. Check important answers, especially for code, money, health or the law.

Hook is free software under the AGPL-3.0. The desktop app, Hook Workspace and Hook on a phone share one account and one backend.
```

## Release notes for 0.1.3 (Play Console → Release → Release notes)

```text
Connect a provider: sign in with OpenRouter, pick a preset (OpenAI, Anthropic, Google, DeepSeek, Ollama and more), or paste any OpenAI-compatible endpoint. Saving keeps setup open for another; Continue starts the chat. Skip for now opens the app, and the composer says what to add until a provider or Hook credits exist.

Chats open on their newest messages and load older history as you scroll. Long conversations fold at your threshold, and the agent is reminded before the window fills.
```

### 0.1.2

(Shipped to Production on 28 Dec 2026.)

```text
Start with your own key: the first screen now asks you to connect your own model provider and API key. Skip it and Hook still opens — the chat asks for a provider before your first message.

Hook is bring your own key: Hook's own models are optional and paid per request from a prepaid balance — no subscription, no plan. Settings → Account & Credits matches the desktop.

Long turns fold at your chosen threshold, and the agent is reminded before a conversation fills the window.
```

### 0.1.1

(Shipped to Production on 24 Dec 2026.)

```text
New agent engine on the phone: Hook now runs its agent on the device for search, memory and Workspace, and asks a computer you name for files or a shell.

Steer a reply while it runs, stop at once, and Continue an interrupted answer from its last finished round. Advanced mode adds a thinking level, turn speed and a live context meter. Choose how long chats fold in Settings > Conversations.

Usage analytics can be turned off in Settings > Data & Sync.
```

### 0.1.0

```text
First Play Store release.

Chat with Hook's models or your own OpenAI-compatible provider, attach photos, and pick a model per conversation. Sign in to see your Workspace tasks and previews, and to ask a computer to run work that needs its files. Hook also works on this phone on its own, with nothing synced.

Advanced mode shows the thinking, each tool call and the code the agent ran. Every reply can be reported.
```

## What not to say

- Do not promise that every model is open-weight. The catalogue and a personal
  endpoint both change over time.
- Do not say the phone has a project folder, a shell or a filesystem. It does
  not; work that needs one runs on a computer you name.
- Do not say the phone runs no agent locally: it runs the same engine on the
  device for account work, while files, a shell and sub-agents need a computer
  you name.
- Do not call Cloud Sync free or paid. It is an account switch, not a plan.
- Do not say Hook provides medical, legal or financial advice.
- Do not call Hook a subscription, a plan or a tier, and do not say it is free
  in the sense that every model is free: your own provider bills you, and Hook's
  own models are paid from a prepaid balance.
- Do not tell people to buy credits on the website from the Play listing; the
  app has no purchase flow and digital goods sold for use in the app fall under
  Play's Payments policy.
- Do not say the key is sent to Hook: it goes only to the provider it is for.