# Hook on Google Play — listing copy

Copy these into **Play Console → Grow → Store presence → Main store listing**.
The package name is `app.hook.mobile`; it is permanent after the first upload.

| Field | Value |
| --- | --- |
| App name | Hook — AI chat & Workspace |
| Short description | AI chat, Workspace and agents — in your pocket. |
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
Hook — AI chat & Workspace
```

## Short description (47 characters)

```text
AI chat, Workspace and agents — in your pocket.
```

## Full description

```text
Hook is the phone beside your computer: the same conversations, the same Workspace, and the same agent you use at your desk.

CHAT WITH THE MODELS YOU CHOOSE
Use Hook's models, paid from a prepaid balance, or connect your own OpenAI-compatible provider and key. Hook's models need an account and a balance; your own provider works without one. Pick a model for each conversation; the picker shows its price and whether it can see pictures. Attach a photo from the camera or your library and ask about it. Hook sends an image only to a model that accepts one, and a model that cannot see it gets a note instead.

YOUR WORKSPACE, IN YOUR POCKET
See tasks from your Hook Workspace projects with the board and status they belong to. Open a task to read its description, status and fields. A board, task, document, roadmap or brainstorm that an agent prepares opens in the same preview the desktop draws.

THE SAME AGENT, WHEREVER THE WORK IS
Hook on a phone runs the same engine and the same account as the desktop. It can answer, search, remember and work in your Workspace, and it can start sub-agents for that work. When a job needs a project folder, a shell or a file on a computer, name the computer and the agent runs it there; the phone can watch the same conversation and answer a question the agent asks. A sub-agent's turn stays on the machine that owns it.

LOCAL WHEN YOU WANT IT
Continue without an account and your conversations and settings stay on this phone. Sign in to bring chats, memory, pictures and project metadata across Hook on your computers. Cloud sync is a switch you own, not a plan you buy.

PRIVATE BY DESIGN
No ads. No third-party analytics in the app. Chats are not used to train models. A request goes to the provider you chose, or to Hook's relay when you spend credits; that provider's privacy policy applies. Every reply has Report, so offensive output can be flagged without leaving the conversation.

AI can be wrong. Check important answers, especially for code, money, health or the law.

Hook is free software under the AGPL-3.0. The desktop app, Hook Workspace and Hook on a phone share one account and one backend.
```

## Release notes for 0.1.0 (Play Console → Release → Release notes)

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
- Do not call Cloud Sync free or paid. It is an account switch, not a plan.
- Do not say Hook provides medical, legal or financial advice.
