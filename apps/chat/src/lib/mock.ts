/**
 * In-memory backend used when the UI runs in a plain browser (`pnpm dev`).
 * It lets the interface be designed and reviewed without the Tauri shell, and
 * gives the real app a graceful no-runtime fallback.
 */
import { cachedTheme } from "@hook/ui";
// The version the window reports, read from the app's own package.json rather
// than typed here: the browser preview draws it in the footer, and a hardcoded
// copy went two releases stale (a Store screenshot showed 0.1.2 on a 0.6.6
// build). The backend answers the same number in the desktop app.
import { version as appVersion } from "../../package.json";
import type {
  CreditBalance,
  ModelCatalogue,
  AgentsOverview,
  AppInfo,
  AuthView,
  Chat,
  ChatMeta,
  ChatPage,
  ChatRowsEvent,
  ChatView,
  CustomProvider,
  DeviceView,
  DevicesView,
  ImportPreview,
  ImportSummary,
  JobView,
  MemoryEntry,
  MemoryView,
  AgentTranscript,
  Message,
  MessagePath,
  ChatContextView,
  PlanStep,
  PreviewView,
  Project,
  RemoteFolder,
  RemoteFolders,
  RemoteProject,
  RemoteTarget,
  SearchHit,
  InstalledExtension,
  SettingsView,
  TrashedProject,
  SlashCommand,
  StreamEvent,
  SyncView,
  UpdateInfo,
  WorkspaceMilestone,
  WorkspaceRoadmap,
} from "./types";

const HOUR = 3_600_000;
const DAY = 86_400_000;

let seq = 100;
const id = (prefix: string) => `${prefix}${++seq}-mock`;

const REPLY = `Here's how I'd think about it.

### Start with the seam

Put the transport behind a single async generator, so the UI never knows whether tokens came from a socket, a queue, or a test fixture:

\`\`\`ts
async function* streamChat(input: Request): AsyncGenerator<Delta> {
  const res = await fetch(input.url, { signal: input.signal });
  for await (const chunk of readSse(res.body!)) {
    yield parseDelta(chunk);
  }
}
\`\`\`

The important part is that **abort is a first-class input**, not a flag you remember to check.

### What to watch for

| Concern | Why it bites |
| --- | --- |
| Backpressure | React re-renders faster than the network drips tokens |
| Partial UTF-8 | Splitting a chunk mid-codepoint corrupts emoji |
| Reconnect | A dropped stream must keep the partial reply |

If you handle those three, the rest is styling.`;

const SHORT_REPLY = `Two things are fighting here.

1. Your grid track is \`1fr\`, which has an implicit minimum of \`auto\` — so a long unbroken string inflates the column.
2. The container has \`overflow: hidden\`, so the overflow is clipped rather than visible.

Use \`minmax(0, 1fr)\` and the layout collapses back to the width you expected.`;

const DEMO_REPLY = `A few directions worth exploring:

- **Frosted rail** — one translucent sheet, \`backdrop-filter: blur(28px)\`, no shadow inside.
- **Hairline separation** — a single 1px rule instead of drop shadows reads calmer.
- **Sticky active state** — the active row keeps a soft white plate, everything else stays flat.

I'd start with the rail, then add depth only where something is interactive.

:::tip[One trap]
A backdrop filter on a :red[scrolling] container repaints every frame. Keep it on the rail, and key the rest to :kbd[hover].
:::

For the maths, the blur radius in CSS pixels against the sheet's own width is $\\sigma = w / 28$, and the cost of the whole surface is:

$$
C = n \\cdot \\sigma^2 \\cdot 4 \\, \\text{bytes per pixel}
$$

So halving the rail's height is worth more than any other change.`;

/**
 * The card the demo asks when a message contains "question": one of each shape
 * the agent can ask for, so `pnpm dev` shows the whole surface — radio list,
 * free text, checkboxes, a note per question and the card's own note.
 */
const DEMO_QUESTION = {
  questions: [
    {
      question: "Which database should the cache use?",
      header: "Storage",
      options: [
        { label: "Postgres", description: "One server you already run; familiar tooling." },
        { label: "SQLite", description: "No server at all; one file per project." },
      ],
    },
    {
      question: "Anything the cache must keep when it restarts?",
      options: [],
    },
    {
      question: "Which parts ship first?",
      header: "Rollout",
      multiSelect: true,
      options: [
        { label: "Search", description: "The heaviest read path." },
        { label: "Boards", description: "Read on every board open." },
        { label: "Documents", description: "Read once, then edited." },
      ],
    },
  ],
};

/** What the demo says once the card is answered. */
const ANSWERED_REPLY =
  "Noted. I will put the cache behind a flag, start with Search, and keep the taxonomy tokens across a restart.";

function msg(role: "user" | "assistant", content: string, at: number): Message {
  return { id: id("m"), role, content, createdAt: at, status: "complete" };
}

/** A stand-in page so the panel can be designed in the browser preview. */
const PREVIEW_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 48px 36px 56px; background: #f5efe5; color: #24241e;
    font: 15px/1.5 Inter, ui-sans-serif, system-ui, sans-serif;
  }
  .eyebrow { font-size: 11px; letter-spacing: .14em; text-transform: uppercase; color: #736d60; }
  h1 { margin: 8px 0 6px; font-size: 34px; letter-spacing: -.03em; }
  p.lede { margin: 0 0 30px; color: #5f5a51; max-width: 44ch; }
  .cards { display: grid; gap: 14px; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); }
  .card {
    background: #fffdf9; border: 1px solid rgba(63,57,43,.1); border-radius: 18px;
    padding: 20px 18px; box-shadow: 0 1px 2px rgba(63,57,43,.04), 0 10px 28px -16px rgba(63,57,43,.22);
  }
  .card.dark { background: #283b31; color: #f5efe5; border-color: transparent; }
  .name { font-weight: 600; font-size: 13px; }
  .card p { margin: 8px 0 0; font-size: 12.5px; color: #5f5a51; }
  .card.dark p { color: rgba(245,239,229,.78); }
  .cta {
    display: inline-block; margin-top: 26px; padding: 10px 16px; border-radius: 10px;
    background: #283b31; color: #f5efe5; font-size: 13px; font-weight: 500;
  }
</style>
</head>
<body>
  <div class="eyebrow">New release</div>
  <h1>A calmer way to ship.</h1>
  <p class="lede">A live preview of the page the coding agent is building. Every save in the project refreshes this frame.</p>
  <div class="cards">
    <div class="card"><div class="name">Plan in plain language</div><p>The agent turns a brief into a short checklist you can watch and steer.</p></div>
    <div class="card dark"><div class="name">See it as it is built</div><p>The page reloads on every save, so the work is visible before it is finished.</p></div>
    <div class="card"><div class="name">Keep it on your machine</div><p>Projects, conversations and the coding engine stay on your PC.</p></div>
  </div>
  <span class="cta">See what's new</span>
</body>
</html>`;

const PREVIEW_URL = `data:text/html;charset=utf-8,${encodeURIComponent(PREVIEW_HTML)}`;

/**
 * A Workspace board, task, document, roadmap and brainstorm for the design-time preview
 * (`?preview=board`). The shapes are the ones `workspace_preview` returns, so
 * the panel can be laid out without a coding agent and without a signed-in
 * account.
 */
const DEMO_BOARD = {
  id: "board_demo",
  projectId: "prj_demo",
  name: "Q1 launch",
  description: "Everything that has to ship before the release.",
  columns: [
    {
      id: "status",
      name: "Status",
      type: "status",
      options: [
        { id: "todo", label: "To do" },
        { id: "doing", label: "In progress" },
        { id: "done", label: "Done" },
      ],
    },
  ],
};

const DEMO_TASKS = [
  {
    id: "task_1",
    projectId: "prj_demo",
    boardId: "board_demo",
    title: "Ship the pricing page",
    description: "Final copy, one screenshot of the studio, and the annual toggle.",
    status: "doing",
    updatedAt: Date.now(),
  },
  {
    id: "task_2",
    projectId: "prj_demo",
    boardId: "board_demo",
    title: "Write the release notes",
    description: "",
    status: "todo",
    updatedAt: Date.now(),
  },
  {
    id: "task_3",
    projectId: "prj_demo",
    boardId: "board_demo",
    title: "Fix the invoice totals",
    description: "",
    status: "done",
    updatedAt: Date.now(),
  },
];


const DEMO_ROADMAP: WorkspaceRoadmap = {
  id: "rm_demo",
  projectId: "prj_demo",
  folderId: null,
  name: "Launch roadmap",
  description: "The milestones between today and the public release.",
  position: 0,
  updatedAt: Date.now(),
  seq: 1,
};

const DEMO_MILESTONES: WorkspaceMilestone[] = [
  {
    id: "ms_demo_1",
    projectId: "prj_demo",
    roadmapId: DEMO_ROADMAP.id,
    title: "MVP",
    description: "The first end-to-end build the team can use.",
    dueDate: "2026-12-03",
    status: "active",
    position: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    seq: 1,
  },
  {
    id: "ms_demo_2",
    projectId: "prj_demo",
    roadmapId: DEMO_ROADMAP.id,
    title: "Public beta",
    description: "Invite the first group outside the studio.",
    dueDate: "2027-01-18",
    status: "planned",
    position: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    seq: 2,
  },
  {
    id: "ms_demo_3",
    projectId: "prj_demo",
    roadmapId: DEMO_ROADMAP.id,
    title: "Launch",
    description: "Ship it.",
    dueDate: "2027-03-02",
    status: "planned",
    position: 2,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    seq: 3,
  },
];

const DEMO_BRAINSTORM = {
  id: "bs_demo",
  projectId: "prj_demo",
  folderId: null,
  name: "Launch",
  description: "Everything the release could be about.",
  position: 0,
  updatedAt: Date.now(),
  seq: 1,
};

const DEMO_IDEAS = [
  ["bi_demo_1", "A quiet launch", 0],
  ["bi_demo_2", "One page that explains the whole thing", 1],
  ["bi_demo_3", "Invite-only week", 2],
  ["bi_demo_4", "A short film of the studio", 3],
  ["bi_demo_5", "Pricing that fits on a card", 4],
  ["bi_demo_6", "A launch page that loads fast", 5],
].map(([id, text, position]) => ({
  id: id as string,
  projectId: "prj_demo",
  brainstormId: DEMO_BRAINSTORM.id,
  text: text as string,
  position: position as number,
  createdAt: Date.now(),
  updatedAt: Date.now(),
  seq: (position as number) + 1,
}));

function build(): Record<string, Chat> {
  const now = Date.now();
  const chats: Record<string, Chat> = {};

  const add = (
    chatId: string,
    title: string,
    updatedAt: number,
    pinned: boolean,
    messages: Message[],
    pinnedAt?: number,
  ) => {
    const first = messages[0]?.createdAt ?? updatedAt;
    chats[chatId] = {
      meta: {
        id: chatId,
        title,
        createdAt: first,
        updatedAt,
        pinned,
        pinnedAt,
        messageCount: messages.length,
        preview: messages.filter((m) => m.role === "assistant").at(-1)?.content.slice(0, 160) ?? "",
      },
      messages,
    };
  };

  add("c8", "Build the launch page", now - 4 * 60_000, false, [
    msg(
      "user",
      "Build a launch page for the new release, then show me what it looks like.",
      now - 5 * 60_000,
    ),
    // Advanced-mode preview: a turn that thought, read a file and ran a
    // command before answering. Hidden in the simple view, folded in advanced.
    {
      id: "c8-a1",
      role: "assistant",
      content: "",
      reasoning:
        "The project is Astro with a shared layout. I should read the current page first so the launch page uses the same structure instead of inventing a second one.",
      createdAt: now - 4 * 60_000 - 20_000,
      status: "complete",
      hidden: true,
      toolCalls: [
        {
          id: "call_c8_build",
          name: "execute_code",
          arguments: JSON.stringify({
            machine: "This computer",
            title: "Building the launch page",
            timeout: 120,
            code: [
              "const page = await fs.read({ path: 'src/pages/index.astro' });",
              "const launch = page.content.replace('title=\"Site\"', 'title=\"Launch\"');",
              "await fs.write({ path: 'src/pages/launch.astro', content: launch });",
              "return await shell.run({ command: 'pnpm build', timeout_ms: 120000 });",
            ].join("\n"),
          }),
        },
      ],
    },
    {
      id: "c8-t2",
      role: "tool",
      content:
        "vite v5.4.2 building for production…\n✓ 41 modules transformed.\n✓ built in 3.18s",
      createdAt: now - 4 * 60_000 - 6_000,
      status: "complete",
      hidden: true,
      toolCallId: "call_c8_build",
    },
    msg(
      "assistant",
      "I'll set up the project, build the page and put a live preview on the right as it comes together.",
      now - 4 * 60_000,
    ),
  ]);

  add(
    "c1",
    "Streaming tokens into the UI",
    now - 9 * 60_000,
    true,
    [
      msg("user", "What is the cleanest way to stream model tokens into the UI, without a socket?", now - 12 * 60_000),
      msg("assistant", REPLY, now - 9 * 60_000),
    ],
    now - 2 * DAY,
  );

  add(
    "c2",
    "Designing a glassmorphic sidebar",
    now - 2 * HOUR,
    false,
    [
      msg("user", "The sidebar feels heavy. How do I make it lighter without losing structure?", now - 2 * HOUR - 60_000),
      msg("assistant", DEMO_REPLY, now - 2 * HOUR),
    ],
  );

  add(
    "c3",
    "Why does my CSS grid overflow?",
    now - 5 * HOUR,
    false,
    [
      msg("user", "My grid column is 1fr but the content pushes it wider than the container. Why?", now - 5 * HOUR - 40_000),
      msg("assistant", SHORT_REPLY, now - 5 * HOUR),
    ],
  );

  add("c4", "Streaming SSE parsing in Rust", now - 26 * HOUR, false, [
    msg("user", "Show me a robust way to parse SSE frames from a byte stream.", now - 26 * HOUR - 30_000),
    msg("assistant", "You need a byte buffer, not a string buffer — otherwise a multi-byte character split across chunks turns into mojibake. Keep the buffer, scan for a blank line, then decode each frame as a whole.", now - 26 * HOUR),
  ]);

  add("c5", "Weekly planning — Q4 priorities", now - 3 * DAY, false, [
    msg("user", "Help me cut this list from nine priorities to three.", now - 3 * DAY - 20_000),
    msg("assistant", "Nine is a list, not a plan. Rank by *cost of delay* rather than importance and the top three usually pick themselves.", now - 3 * DAY),
  ]);

  add("c6", "Explaining CRDTs to a designer", now - 8 * DAY, false, [
    msg("user", "How would you explain CRDTs to someone who designs interfaces?", now - 8 * DAY - 15_000),
    msg("assistant", "Think of it as the difference between a shared whiteboard and a document that merges edits. Everyone can write at once, and the merge rule is decided in advance rather than by a referee.", now - 8 * DAY),
  ]);

  add("c7", "Naming this app", now - 22 * DAY, false, [
    msg("user", "Give me ten short names for a local AI chat app.", now - 22 * DAY - 25_000),
    msg("assistant", "Short, one syllable, and easy to type: Hook, Loom, Drift, Slate, Quill, Nook, Riff, Pane, Trace, Ember.", now - 22 * DAY),
  ]);

  // A conversation longer than one window, so the scroll-up paging has
  // something to page: the newest thirty rows open with the chat and the rest
  // comes back from `chatBefore`, the way the backend reads history backwards.
  const journey: [string, string][] = [
    [
      "I want to walk the West Highland Way in May. Where do I start?",
      "With the calendar: seven days for the 96 miles is comfortable, and the first day out of Milngavie is the flattest, so start there fresh rather than arriving the night before.",
    ],
    [
      "Seven days it is. How far is each day?",
      "Roughly 12, 19, 13, 19, 19, 13 and 16 miles, ending at Fort William. Day two is the long flat one to Balmaha — the loch keeps you company and the going is easy.",
    ],
    [
      "Do I need to book accommodation now?",
      "Yes, May fills fast, especially the small places at Crianlarich and Kinlochleven. Book rooms you can cancel, because a wet April shifts everyone's plan.",
    ],
    [
      "What about the midges?",
      "In May they are awake but not at their worst. Take a head net for the evenings and keep the tent zipped at dusk — the camp sites near water are where they gather.",
    ],
    [
      "Tent or bothy?",
      "Walk with a tent and sleep in one bothy on the Loch Lomond stretch as a treat. Bothies are first come, first served, and a tent means you never depend on that.",
    ],
    [
      "What should I wear on my feet?",
      "Trail shoes with good tread. The route is mostly a path, and the one real bog south of Bridge of Orchy is short. Boots only if you roll your ankles.",
    ],
    [
      "How heavy should the pack be?",
      "Under nine kilos with water. Weigh everything once, then leave a third of the just-in-case behind — you pass shops at Tyndrum and Kinlochleven.",
    ],
    [
      "What food should I carry?",
      "Two days at a time. Oats and nuts for the mornings, cured sausage and cheese for lunch, and treat the pubs at Rowardennan and Crianlarich as planned stops.",
    ],
    [
      "Is the Loch Lomond section as slow as people say?",
      "The east shore is slower than the map suggests: roots, rocks and little climbs around the bays. Add an hour to whatever you planned, and enjoy it anyway.",
    ],
    [
      "Where does it get hard?",
      "The climb out of Kinlochleven to the Devil's Staircase is the day people remember. Start early, take it slowly, and the view back over the loch does the rest.",
    ],
    [
      "What is the Devil's Staircase actually like?",
      "A wide zigzag of a path, steep but never technical, with a cairn at the top and a long descent after it. Two hours up for most people with a pack.",
    ],
    [
      "What if it rains every day?",
      "The route stays walkable when wet — the rocks are the only hazard. A spare pair of socks and a dry layer for the evening saves the trip when nothing else does.",
    ],
    [
      "Can I take a day off in the middle?",
      "Take it at Tyndrum: there are trains south, shops, a pub and the Green Welly for a second breakfast. Resting there keeps the rest of the walk fun.",
    ],
    [
      "What is the best train back?",
      "The Caledonian Sleeper from Fort William to London, or a local train to Glasgow and on from there. Book the sleeper the moment your dates are fixed.",
    ],
    [
      "How do I get to the start?",
      "A train to Milngavie, then a short walk from the station to the official start. You can leave the city after breakfast and still make a gentle first day.",
    ],
    [
      "Do I need a map and compass?",
      "Carry the paper map as a backup, but the phone's offline download is what you will use. Signal drops in Glen Nevis, and the phone battery is what actually fails.",
    ],
    [
      "How do I keep the battery alive?",
      "A 10,000 mAh power bank and aeroplane mode in the glens. Charge in the evening where you sleep, and keep the phone warm in a pocket at night.",
    ],
    [
      "What about water along the way?",
      "Fill from burns and taps as you go; the dozens of streams are clean enough for most people. Carry a filter or tablets for anything that runs beside a village.",
    ],
    [
      "Any wildlife to watch for?",
      "Red deer on the moor past Bridge of Orchy, ravens overhead, and the occasional seal in the loch at Balmaha. Nothing that is a threat except a curious cow.",
    ],
    [
      "What do you wish you had brought?",
      "A second dry bag for the tent, and more patience for day two. Everything else you will either find in Tyndrum or carry without needing it.",
    ],
  ];
  const long: Message[] = [];
  journey.forEach(([ask, answer], index) => {
    const at = now - 9 * HOUR + index * 6 * 60_000;
    long.push(msg("user", ask, at));
    long.push(msg("assistant", answer, at + 25_000));
  });
  add("c9", "Planning a walking holiday in Scotland", now - 6 * HOUR, false, long);

  return chats;
}

let chats = build();
const trashed: Record<string, Chat> = {};
const cancelled = new Set<string>();
const info: AppInfo = { version: appVersion };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function rehash(chat: Chat) {
  chat.meta.messageCount = chat.messages.length;
  const last = [...chat.messages].reverse().find((m) => m.content.trim());
  chat.meta.preview = last?.content.slice(0, 160) ?? "";
}

function sorted(): ChatMeta[] {
  return Object.values(chats)
    .map((c) => c.meta)
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (a.pinned) return (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0);
      return b.updatedAt - a.updatedAt;
    });
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** How many rows `openChat` answers with, the backend's OPEN_TAIL. */
const MOCK_TAIL = 30;

/** Each chat's pretend server revision: it moves when its rows or order do. */
const MOCK_REVS: Record<string, { rev: number; orderRev: number }> = {};

/** Windows listening for hook://chat-rows in the browser preview. */
const rowListeners = new Set<(event: ChatRowsEvent) => void>();

/**
 * Announce the rows of a chat that just changed, the way the desktop backend's
 * hook://chat-rows does: the rows themselves, the ids that went, the chat's
 * whole order when that is the truth to follow, and the chat's meta.
 */
function announce(
  chat: Chat,
  change: { rows?: Message[]; removed?: string[]; order?: boolean } = {},
) {
  const rows = change.rows ?? [];
  const removed = change.removed ?? [];
  const rev = MOCK_REVS[chat.meta.id] ?? { rev: 0, orderRev: 0 };
  MOCK_REVS[chat.meta.id] = {
    rev: rev.rev + (rows.length || removed.length ? 1 : 0),
    orderRev: rev.orderRev + (change.order ? 1 : 0),
  };
  const event: ChatRowsEvent = {
    chatId: chat.meta.id,
    rows: clone(rows),
    removed: [...removed],
    ...(change.order
      ? { order: chat.messages.map((message) => message.id) }
      : {}),
    meta: clone(chat.meta),
  };
  for (const listener of rowListeners) listener(event);
}

function plain(input: string): string {
  return input
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[`*#>|_]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ");
}

/** Data URLs for pictures staged in the browser preview. */
const previewImages = new Map<string, string>();

/** Design-time account switches: `?sync=off`, `?credits=0`, `?byok=1`.
 * A credits balance of zero designs the state a new account sees: Hook's own
 * models are hidden until there is something to pay for them with. */
const mockParams = new URLSearchParams(window.location.search);
let MOCK_CLOUD_SYNC = mockParams.get("sync") !== "off";
/** A personal endpoint saved in this tab, for designing the Settings section. */
const EXAMPLE_PROVIDER: CustomProvider = {
  id: "example",
  name: "Example",
  baseUrl: "https://api.example.test/v1",
  model: "gpt-4o-mini",
  hasKey: true,
  models: ["gpt-4o-mini", "gpt-4o", "llama-3.3-70b-instruct"],
};
let MOCK_PROVIDER: CustomProvider | null = mockParams.get("byok") === "1" ? { ...EXAMPLE_PROVIDER } : null;
/** The model the browser preview answers with, and its pretend balance. */
let MOCK_MODEL: string | null = mockParams.get("model") ?? null;
/** The thinking level advanced mode's control wrote, or the model's default. */
let MOCK_THINKING: string | null = null;
/** Extensions are a desktop concern; the browser demo lists none by default. */
let MOCK_EXTENSIONS: InstalledExtension[] = [];
let MOCK_CREDITS = Number(mockParams.get("credits") ?? "12.40");

const mockAuth: AuthView = {
  signedIn: true,
  state: "signed_in",
  email: "preview@hookcode.io",
  name: "Preview",
  userCode: null,
  verificationUrl: null,
  message: null,
  plan: "free",
  cloudSync: MOCK_CLOUD_SYNC,
  local: false,
};

const demoLogin = () =>
  new URLSearchParams(window.location.search).get("login") === "1";

let currentAuth: AuthView = demoLogin()
  ? { ...mockAuth, signedIn: false, state: "signed_out", email: null, name: null }
  : { ...mockAuth };
// Preview device approval without opening a real account session.
if (mockParams.get("login") === "pending") {
  currentAuth = { ...mockAuth, signedIn: false, state: "pending", email: null, name: null, userCode: "ABCD-EFGH" };
}

/** The advanced switch, kept in the tab so the browser preview behaves like
 * the desktop one. `?advanced=1` starts with it on. */
let MOCK_ADVANCED =
  new URLSearchParams(window.location.search).get("advanced") === "1";
/** The compaction switches, kept in the tab the same way. A fresh mock install
 * folds at 70%, which is what the build defaults to. */
let MOCK_COMPACT_AUTO = true;
let MOCK_COMPACT_AT = 70;
let MOCK_COMPACT_SELF = true;
let MOCK_ANALYTICS_ENABLED = true;
let MOCK_THEME: "light" | "dark" =
  new URLSearchParams(window.location.search).get("theme") === "dark"
    ? "dark"
    : new URLSearchParams(window.location.search).get("theme") === "light" ? "light" : cachedTheme();

/** Coding projects, in the tab only. Removing one moves it to the tab's trash,
 * so the settings screen can be clicked through without the desktop shell. */
let MOCK_PROJECTS: Project[] = [
  {
    id: "pj_mock_invoice",
    name: "invoice-parser",
    path: "C:/Users/you/Documents/Hook/invoice-parser",
    description:
      "Python CLI that turns supplier PDFs into line items. pdfplumber plus a sqlite cache.",
    createdAt: Date.now() - 9 * DAY,
    updatedAt: Date.now() - 2 * DAY,
    isGit: true,
  },
  {
    id: "pj_mock_site",
    name: "site",
    path: "C:/Users/you/Documents/Hook/site",
    description: "Personal site: Astro, Tailwind, Cloudflare Pages.",
    createdAt: Date.now() - 30 * DAY,
    updatedAt: Date.now() - 5 * HOUR,
    isGit: true,
  },
];

/** Projects removed in this tab, newest first, with the day each copy goes. */
let MOCK_TRASH: TrashedProject[] = [];

const TRASH_DAYS = 7;

/**
 * Browser preview only. The desktop keeps memories in the shared account folder
 * and syncs them; this list never leaves the tab, but it lets the Settings
 * screen be designed and clicked without the desktop shell.
 */
let MOCK_MEMORY_ENABLED = true;

const MOCK_MEMORY: MemoryEntry[] = [
  {
    id: "mem-pnpm",
    text: "Prefers pnpm over npm, and hates unnecessary dependencies.",
    kind: "feedback",
    pinned: true,
    chatId: null,
    createdAt: Date.now() - 40 * DAY,
    updatedAt: Date.now() - 40 * DAY,
    age: "2 months ago",
  },
  {
    id: "mem-style",
    text: "Likes short answers without preamble, and British spelling.",
    kind: "user",
    pinned: true,
    chatId: null,
    createdAt: Date.now() - 12 * DAY,
    updatedAt: Date.now() - 12 * DAY,
    age: "1 week ago",
  },
  {
    id: "mem-stack",
    text: "Works in TypeScript and Rust; the invoice parser is Python.",
    kind: "project",
    pinned: false,
    chatId: null,
    createdAt: Date.now() - 3 * DAY,
    updatedAt: Date.now() - 3 * DAY,
    age: "3 days ago",
  },
];

function memoryView(): MemoryView {
  return {
    enabled: MOCK_MEMORY_ENABLED,
    available: true,
    entries: [...MOCK_MEMORY].sort(
      (a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt,
    ),
    pinned: MOCK_MEMORY.filter((entry) => entry.pinned).length,
    maxPinned: 40,
    maxEntries: 400,
  };
}

const MOCK_SELF_DEVICE = "dev-this-computer";

const MOCK_REMOTE_PROJECTS: RemoteProject[] = [
  { project: "hook", description: "The desktop and phone products", git: true },
  { project: "website", description: "Landing page", git: true },
];

/** The mock host's folders, so the browser can be walked in a plain browser. */
const MOCK_FOLDER_TREE: Record<string, string[]> = {
  "C:\\": ["Program Files", "src", "Users"],
  "C:\\Users": ["you"],
  "C:\\Users\\you": ["Documents", "Hook Projects", "src"],
  "C:\\Users\\you\\Documents": ["notes"],
  "C:\\Users\\you\\Hook Projects": ["hook", "website"],
  "C:\\Users\\you\\Hook Projects\\hook": ["crates", "packages"],
  "C:\\Users\\you\\src": ["api", "app"],
};

const MOCK_FOLDER_PLACES: RemoteFolder[] = [
  { name: "Home", path: "C:\\Users\\you", pinned: false },
  { name: "Projects", path: "C:\\Users\\you\\Hook Projects", pinned: false },
  { name: "C:", path: "C:\\", pinned: false },
];

/** What the mock host has starred; the browser walk shows the same list. */
let MOCK_PINNED_FOLDERS: string[] = [];

function mockFolderListing(path: string | null): RemoteFolders {
  const starred = (path: string) =>
    MOCK_PINNED_FOLDERS.some(
      (entry) => entry.toLowerCase() === path.toLowerCase(),
    );
  if (!path) {
    const shortcuts = MOCK_PINNED_FOLDERS.map((pinned) => {
      const name = pinned.replace(/\\+$/, "").split("\\").pop() || pinned;
      return {
        name: MOCK_FOLDER_PLACES.find((place) => place.path === pinned)?.name ?? name,
        path: pinned,
        pinned: true,
      };
    });
    return {
      path: null,
      parent: null,
      entries: [
        ...shortcuts,
        ...clone(MOCK_FOLDER_PLACES).filter((place) => !starred(place.path)),
      ],
      truncated: false,
    };
  }
  const trimmed = path.endsWith("\\") ? path.slice(0, -1) : path;
  const parent = trimmed.includes("\\")
    ? trimmed.slice(0, trimmed.lastIndexOf("\\"))
    : null;
  const separator = path.endsWith("\\") ? "" : "\\";
  return {
    path,
    parent: parent === "C:" ? "C:\\" : parent,
    entries: (MOCK_FOLDER_TREE[path] ?? []).map((name) => ({
      name,
      path: `${path}${separator}${name}`,
      pinned: starred(`${path}${separator}${name}`),
    })),
    truncated: false,
  };
}

const MOCK_DEVICES: DeviceView[] = [
  {
    id: MOCK_SELF_DEVICE,
    name: "This computer",
    kind: "desktop",
    platform: "windows",
    arch: "x86_64",
    appVersion: info.version,
    product: "chat",
    canHost: true,
    online: true,
    hostOnline: true,
    role: "host",
    remoteAllowed: true,
    lastSeen: new Date().toISOString(),
    capabilities: { codingAgents: true },
    specs: { cpuCores: 16, projects: 3 },
  },
  {
    id: "dev-studio",
    name: "Studio Mac",
    kind: "desktop",
    platform: "macos",
    arch: "aarch64",
    appVersion: info.version,
    product: "chat",
    canHost: true,
    online: true,
    hostOnline: true,
    role: "host",
    remoteAllowed: true,
    lastSeen: new Date().toISOString(),
    capabilities: { codingAgents: true },
    specs: { cpuCores: 10, projects: 2 },
  },
  {
    id: "dev-phone",
    name: "Ben's iPhone",
    kind: "mobile",
    platform: "android",
    arch: "aarch64",
    appVersion: info.version,
    product: "mobile",
    canHost: false,
    online: true,
    hostOnline: false,
    role: "controller",
    remoteAllowed: false,
    lastSeen: new Date(Date.now() - 4 * 60_000).toISOString(),
    capabilities: { codingAgents: false },
    specs: null,
  },
  {
    id: "dev-cloud",
    name: "Cloud Linux",
    kind: "headless",
    platform: "linux",
    arch: "x86_64",
    appVersion: info.version,
    product: "headless",
    canHost: true,
    online: false,
    hostOnline: false,
    role: "controller",
    remoteAllowed: true,
    lastSeen: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
    capabilities: { codingAgents: true },
    specs: { cpuCores: 4, projects: 1 },
  },
];

export const mock = {
  async appInfo() {
    return clone(info);
  },

  /** Demo findings so the import card can be previewed without a real machine. */
  async providerImports() {
    return [
      { source: "opencode", sourceLabel: "OpenCode", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", apiKey: "sk-or-demo", detail: "Saved in OpenCode" },
      { source: "pi", sourceLabel: "Pi", name: "DeepSeek", baseUrl: "https://api.deepseek.com", apiKey: "sk-demo", detail: "Saved in Pi" },
    ];
  },

  async checkUpdate(): Promise<UpdateInfo> {
    // Design-time preview: `?update=1` shows the optional banner,
    // `?update=required` the blocking dialog, `?update=store` the Store
    // banner, and `?update=store-required` the Store dialog.
    const demo = new URLSearchParams(window.location.search).get("update");
    const store = demo === "store" || demo === "store-required";
    const requiredDemo = demo === "required" || demo === "store-required";
    const idle = {
      current: info.version,
      latest: info.version,
      minimum: "0.0.0",
      channel: store ? ("store" as const) : ("direct" as const),
      available: false,
      required: false,
      notes: null,
      builtAt: null,
      commit: null,
      size: null,
    };
    if (!demo) return idle;
    return {
      ...idle,
      latest: "0.2.0",
      minimum: requiredDemo ? "0.2.0" : "0.1.0",
      channel: store ? ("store" as const) : ("direct" as const),
      available: true,
      required: requiredDemo,
      notes: "Updates install themselves now, and the task board keeps its place.",
      builtAt: new Date().toISOString(),
      commit: "abc1234",
      size: 29_400_000,
    };
  },

  async installUpdate(): Promise<void> {
    // The desktop app exits and hands over to the installer; the browser
    // preview stops at the progress state (see useUpdateStore).
    await sleep(30_000);
  },

  async openStoreUpdate(): Promise<void> {
    // Nothing to open outside the desktop shell; the preview only shows the
    // Store button and its copy.
  },

  async reportMessage(): Promise<void> {
    // The preview shows the dialog; sending it only needs a short pause.
    await sleep(250);
  },

  async reportContent(): Promise<void> {
    await sleep(250);
  },

  async authStatus(): Promise<AuthView> {
    // `?login=1` previews the sign-in window without the Tauri shell.
    return { ...currentAuth };
  },

  async authLogin(): Promise<AuthView> {
    currentAuth = { ...mockAuth };
    return { ...currentAuth };
  },

  async authCancelLogin(): Promise<AuthView> {
    currentAuth = { ...mockAuth, signedIn: false, state: "signed_out", email: null, name: null };
    return { ...currentAuth };
  },

  async authRefresh(): Promise<AuthView> {
    return { ...currentAuth };
  },

  async authLogout(): Promise<AuthView> {
    currentAuth = { ...mockAuth, signedIn: false, state: "signed_out", email: null, name: null };
    return { ...currentAuth };
  },

  async authUseLocally(local: boolean): Promise<AuthView> {
    // The preview only needs the two states to be distinguishable.
    currentAuth = local
      ? { ...mockAuth, signedIn: false, state: "local", email: null, name: null, local: true }
      : { ...mockAuth, signedIn: false, state: "signed_out", email: null, local: false };
    return { ...currentAuth };
  },

  async listChats() {
    return clone(sorted());
  },

  async getChat(chatId: string): Promise<Chat> {
    const chat = chats[chatId];
    if (!chat) throw "Chat not found";
    return clone(chat);
  },

  /**
   * The browser preview's hook://chat-rows: the backend emits these events
   * itself, so here the mock keeps the list of windows asking for them.
   */
  onChatRows(listener: (event: ChatRowsEvent) => void): () => void {
    rowListeners.add(listener);
    return () => rowListeners.delete(listener);
  },

  /**
   * The newest page of a conversation, as `open_chat` answers it: the last
   * thirty rows, with the older ones read backwards through `chatBefore`.
   */
  async openChat(chatId: string): Promise<ChatView> {
    const chat = chats[chatId];
    if (!chat) throw "Chat not found";
    const page = chat.messages.slice(-MOCK_TAIL);
    const rev = MOCK_REVS[chatId] ?? { rev: 0, orderRev: 0 };
    return {
      meta: clone(chat.meta),
      messages: clone(page),
      hasMoreBefore: chat.messages.length > page.length,
      rev: rev.rev,
      orderRev: rev.orderRev,
      ordered: true,
    };
  },

  /** The rows directly before `beforeId`, ascending, for the thread's scroll-up. */
  async chatBefore(
    chatId: string,
    beforeId: string,
    limit = 40,
  ): Promise<ChatPage> {
    const chat = chats[chatId];
    if (!chat) throw "Chat not found";
    const at = chat.messages.findIndex((message) => message.id === beforeId);
    if (at === -1) throw "stale_window: that message is not in this chat.";
    const older = chat.messages.slice(0, at);
    const page = older.slice(-Math.max(1, limit));
    return { messages: clone(page), hasMoreBefore: older.length > page.length };
  },

  /**
   * The browser preview's context meter. It answers with an estimate over the
   * chat's own messages so the design can be looked at; the real numbers come
   * from the backend's compaction estimate and the model's card.
   */
  async chatContext(chatId: string): Promise<ChatContextView> {
    const chat = chats[chatId];
    if (!chat) throw "Chat not found";
    const chars = chat.messages.reduce((sum, message) => {
      const reasoning = message.reasoning?.length ?? 0;
      const calls = (message.toolCalls ?? []).reduce(
        (total, call) => total + call.name.length + call.arguments.length + 12,
        0,
      );
      return sum + message.content.length + reasoning + calls + 4;
    }, 0);
    const usedTokens = Math.max(1, Math.round(chars / 4));
    // The demo catalogue's windows: the ref the chat is on, or the demo's default.
    const windows: Record<string, number> = {
      "deepseek/deepseek-flash": 1_000_000,
      "deepseek/deepseek-v4-pro": 1_000_000,
      "opencode/glm-5.1": 200_000,
    };
    const ref = chat.meta.model ?? MOCK_MODEL ?? "deepseek/deepseek-flash";
    return {
      usedTokens,
      windowTokens: windows[ref] ?? 131_072,
      thresholdPercent: MOCK_COMPACT_AT,
      auto: MOCK_COMPACT_AUTO,
    };
  },

  async renameChat(chatId: string, title: string): Promise<ChatMeta> {
    const chat = chats[chatId];
    if (!chat) throw "Chat not found";
    chat.meta.title = title.trim() || "Untitled";
    announce(chat);
    return clone(chat.meta);
  },

  async setPinned(chatId: string, pinned: boolean): Promise<ChatMeta> {
    const chat = chats[chatId];
    if (!chat) throw "Chat not found";
    chat.meta.pinned = pinned;
    chat.meta.pinnedAt = pinned ? Date.now() : undefined;
    announce(chat);
    return clone(chat.meta);
  },

  async deleteChat(chatId: string) {
    const chat = chats[chatId];
    if (chat) trashed[chatId] = chat;
    delete chats[chatId];
  },

  async restoreChat(chatId: string): Promise<ChatMeta> {
    const chat = trashed[chatId];
    if (!chat) throw "Chat not found";
    chats[chatId] = chat;
    delete trashed[chatId];
    announce(chat);
    return clone(chat.meta);
  },

  async searchChats(query: string): Promise<SearchHit[]> {
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    const hits: SearchHit[] = [];
    for (const chat of Object.values(chats)) {
      if (!chat.meta.pinned && hits.length > 20) break;
      const titleHit = chat.meta.title.toLowerCase().includes(needle);
      const contentHit = chat.messages.find((m) => m.content.toLowerCase().includes(needle));
      if (titleHit) {
        hits.push({ chat: clone(chat.meta), snippet: chat.meta.preview });
      } else if (contentHit) {
        const at = contentHit.content.toLowerCase().indexOf(needle);
        const start = Math.max(0, at - 46);
        const snippet =
          (start > 0 ? "…" : "") +
          plain(contentHit.content.slice(start, at + needle.length + 74)) +
          "…";
        hits.push({ chat: clone(chat.meta), snippet });
      }
    }
    return hits;
  },

  async readImage(_chatId: string, attachmentId: string): Promise<string> {
    return previewImages.get(attachmentId) ?? "";
  },

  /**
   * A browser has no native picker, and inventing one would be a path that is
   * not on this computer. The design preview answers with one plausible path so
   * the chips can be looked at; the desktop app calls the real dialog.
   */
  async pickPaths(kind: string): Promise<MessagePath[]> {
    return [
      kind === "folder"
        ? { path: "C:\\Users\\you\\Documents\\Dev\\Hook\\apps\\chat", kind: "folder" }
        : { path: "C:\\Users\\you\\Documents\\Dev\\Hook\\AGENTS.md", kind: "file" },
    ];
  },

  async stopStream(chatId: string): Promise<{ stopped: boolean }> {
    cancelled.add(chatId);
    return { stopped: true };
  },

  // The mock backend never runs a script in the background, so there is no job
  // to list or stop; the shape is here so the panel and the store compile
  // against the same API in a plain browser.
  async listJobs(_chatId: string): Promise<JobView[]> {
    return [];
  },

  async stopJob(_jobId: string, _chatId?: string): Promise<boolean> {
    return false;
  },

  async stopAllJobs(_chatId: string): Promise<number> {
    return 0;
  },

  async stream(
    command: string,
    args: Record<string, unknown>,
    onEvent: (event: StreamEvent) => void,
  ): Promise<string> {
    let chat: Chat | undefined;
    const chatId = typeof args.chatId === "string" ? args.chatId : null;
    let reply = REPLY;

    if (command === "send_message") {
      const text = String(args.text ?? "").trim();
      const images = Array.isArray(args.images)
        ? (args.images as { dataUrl: string; width: number; height: number }[])
        : [];
      const paths = Array.isArray(args.paths) ? (args.paths as MessagePath[]) : [];
      if (!text && images.length === 0 && paths.length === 0) throw "Message is empty";
      chat = chatId ? chats[chatId] : undefined;
      let created = false;
      if (!chat) {
        const freshId = id("c");
        chat = {
          meta: {
            id: freshId,
            title: "Untitled",
            createdAt: Date.now(),
            updatedAt: Date.now(),
            pinned: false,
            messageCount: 0,
            preview: "",
          },
          messages: [],
        };
        chats[freshId] = chat;
        created = true;
      }
      reply = /grid|css|overflow/i.test(text) ? SHORT_REPLY : REPLY;
      const attachments = images.map((image, index) => {
        const attachmentId = id("img");
        previewImages.set(attachmentId, image.dataUrl);
        return {
          id: attachmentId,
          file: `${attachmentId}.png`,
          mime: "image/png",
          width: image.width,
          height: image.height,
          bytes: Math.round((image.dataUrl.length * 3) / 4),
          kind: "user",
          index,
        };
      });
      const userMessage = msg("user", text, Date.now());
      // The window made the row's id before it sent, so the row stored here is
      // the very one already on screen — nothing to swap out when it catches up.
      const messageId = typeof args.messageId === "string" ? args.messageId : "";
      if (messageId) userMessage.id = messageId;
      if (attachments.length) userMessage.attachments = attachments;
      if (paths.length) userMessage.paths = paths;
      chat.messages.push(userMessage);
      chat.meta.updatedAt = Date.now();
      rehash(chat);
      // A new chat's order is the truth to follow, the way the backend's create
      // announces it; into a chat that exists the row is appended to the end.
      announce(chat, { rows: [userMessage], order: created });
    } else if (command === "regenerate") {
      if (!chatId) throw "Chat not found";
      chat = chats[chatId];
      if (!chat) throw "Chat not found";
      const lastAssistant = chat.messages.map((m) => m.role).lastIndexOf("assistant");
      if (lastAssistant === -1) throw "Nothing to regenerate yet.";
      const dropped = chat.messages.slice(lastAssistant);
      chat.messages = chat.messages.slice(0, lastAssistant);
      announce(chat, {
        removed: dropped.map((message) => message.id),
        order: true,
      });
      reply = REPLY;
    } else if (command === "continue_turn") {
      if (!chatId) throw "Chat not found";
      chat = chats[chatId];
      if (!chat) throw "Chat not found";
      const last = [...chat.messages].reverse().find((m) => !m.hidden && m.role === "assistant");
      if (!last || last.status !== "interrupted") throw "There is no interrupted reply to continue.";
      reply = REPLY;
    } else if (command === "edit_message") {
      if (!chatId) throw "Chat not found";
      chat = chats[chatId];
      if (!chat) throw "Chat not found";
      const messageId = String(args.messageId ?? "");
      const index = chat.messages.findIndex((m) => m.id === messageId);
      if (index === -1) throw "Message not found";
      const dropped = chat.messages.slice(index);
      chat.messages = chat.messages.slice(0, index);
      const edited = msg("user", String(args.text ?? ""), Date.now());
      chat.messages.push(edited);
      announce(chat, {
        rows: [edited],
        removed: dropped.map((message) => message.id),
        order: true,
      });
      reply = REPLY;
    } else if (command === "answer_question" || command === "decline_question") {
      if (!chatId) throw "Chat not found";
      chat = chats[chatId];
      if (!chat) throw "Chat not found";
      const messageId = String(args.messageId ?? "");
      const asked = chat.messages.find((message) => message.id === messageId);
      if (!asked || asked.role !== "question") {
        throw "That question is no longer waiting for an answer.";
      }
      asked.status = command === "answer_question" ? "answered" : "declined";
      if (asked.question && command === "answer_question") {
        asked.question = {
          ...asked.question,
          answers: args.answers as Message["question"] extends { answers?: infer A } ? A : never,
        };
      }
      // The card is one row of the chat and it just changed: the window is
      // told the row, not the conversation.
      announce(chat, { rows: [asked] });
      reply = ANSWERED_REPLY;
    }

    if (!chat) throw "Chat not found";
    const target = chat;
    const lastUser = [...target.messages].reverse().find((m) => m.role === "user")?.content ?? "";
    // A new conversation stays `Untitled` until its agent names it in the first
    // reply. The demo has no model and no `set_title` tool, so the first line of
    // the message stands in for the name it would write — announced mid-turn by
    // a `title` event, the way a real `set_title` is.
    const freshTitle =
      target.meta.title === "Untitled" && lastUser.trim()
        ? lastUser.trim().replace(/[\r\n]+/g, " ").slice(0, 60)
        : null;
    // Design-time path: a message containing "question" gets the real card, in
    // the state the backend asks it, so the surface can be looked at without a
    // model that decides to ask something.
    if (command === "send_message" && /\bquestion/i.test(lastUser)) {
      const card: Message = {
        id: id("m"),
        role: "question",
        content: "",
        createdAt: Date.now(),
        status: "waiting",
        question: DEMO_QUESTION,
      };
      target.messages.push(card);
      target.meta.updatedAt = Date.now();
      rehash(target);
      // The card is a row of the chat and it lands before the turn announces
      // itself, the way the backend writes it.
      announce(target, { rows: [card] });
      onEvent({ kind: "started", meta: clone(target.meta) });
      if (freshTitle) {
        target.meta.title = freshTitle;
        target.meta.updatedAt = Date.now();
        onEvent({ kind: "title", title: target.meta.title, updatedAt: target.meta.updatedAt });
      }
      onEvent({ kind: "activity", label: "Waiting for your answer…" });
      return target.meta.id;
    }

    const assistant: Message = {
      id: id("m"),
      role: "assistant",
      content: "",
      createdAt: Date.now(),
      status: "streaming",
    };
    target.messages.push(assistant);
    target.meta.updatedAt = Date.now();
    rehash(target);
    cancelled.delete(target.meta.id);

    // The streaming placeholder is a row before it is a stream: the window
    // draws the bubble from the row and its words from the deltas, exactly as
    // the backend writes it (hook://chat-rows, then the started event).
    announce(target, { rows: [assistant] });
    onEvent({ kind: "started", meta: clone(target.meta) });
    if (freshTitle) {
      target.meta.title = freshTitle;
      target.meta.updatedAt = Date.now();
      onEvent({ kind: "title", title: target.meta.title, updatedAt: target.meta.updatedAt });
    }

    await sleep(220);

    const shouldFail = /\bfail\b|\berror\b|\boffline\b/i.test(lastUser);

    // The demo's live context meter: the same estimate the mock's chatContext
    // answers, re-sent as the reply grows — the real backend measures the
    // conversation the same way while a turn runs.
    const contextFor = (draftReply: string) => {
      const chars = [...target.messages.filter((entry) => entry.id !== assistant.id), assistant]
        .reduce((sum, message) => sum + message.content.length + 4, 0) + draftReply.length;
      const windows: Record<string, number> = {
        "deepseek/deepseek-flash": 1_000_000,
        "deepseek/deepseek-v4-pro": 1_000_000,
        "opencode/glm-5.1": 200_000,
      };
      const ref = target.meta.model ?? MOCK_MODEL ?? "deepseek/deepseek-flash";
      return {
        kind: "context" as const,
        usedTokens: Math.max(1, Math.round(chars / 4)),
        windowTokens: windows[ref] ?? 131_072,
        thresholdPercent: MOCK_COMPACT_AT,
        auto: MOCK_COMPACT_AUTO,
      };
    };
    onEvent(contextFor(""));
    let tick = 0;
    const tokens = reply.match(/\s+|\S+/g) ?? [];
    let buffer = "";
    for (const token of tokens) {
      if (cancelled.has(target.meta.id)) break;
      buffer += token;
      onEvent({ kind: "delta", text: token });
      tick += 1;
      if (tick % 12 === 0) onEvent(contextFor(buffer));
      await sleep(token.trim().length > 6 ? 26 : 14);

      // Design-time failure path: send a message containing "fail" to preview
      // the error state (partial reply + inline error).
      if (shouldFail && buffer.length > 90) {
        assistant.content = buffer;
        assistant.status = "error";
        assistant.error =
          "Could not connect to api.example.com. Check the endpoint in the build config.";
        target.meta.updatedAt = Date.now();
        rehash(target);
        announce(target, { rows: [assistant] });
        onEvent({
          kind: "error",
          message: assistant.error,
          meta: clone(target.meta),
        });
        return target.meta.id;
      }
    }

    assistant.content = buffer;
    assistant.status = cancelled.has(target.meta.id) ? "aborted" : "complete";
    // Demo figures for the speed line under the reply: the demo streams about
    // 60–70 tokens a second, and the context is the whole chat's characters at
    // the same four-per-token rule the backend uses.
    const outputTokens = Math.max(1, Math.round(buffer.length / 4));
    const streamMs = Math.max(1, Math.round(outputTokens / 62 * 1000));
    const contextChars = target.messages.reduce(
      (sum, message) => sum + message.content.length + 4,
      0,
    );
    assistant.usage = {
      promptTokens: outputTokens,
      completionTokens: outputTokens,
      contextTokens: Math.max(1, Math.round(contextChars / 4)),
      streamMs,
    };
    target.meta.updatedAt = Date.now();
    rehash(target);
    // The settled row lands before the turn says it is over: the window draws
    // the finished reply from the row and only then drops its live line.
    announce(target, { rows: [assistant] });
    onEvent({ kind: "done", meta: clone(target.meta), running: false });
    return target.meta.id;
  },

  async slashCommands(): Promise<SlashCommand[]> {
    // The browser demo has no backend to run one, but the menu is part of the
    // surface, so advanced mode shows the same list the app would.
    if (!MOCK_ADVANCED) return [];
    return [
      {
        name: "compact",
        summary: "Summarize the older turns and continue from the summary",
        usage: "/compact [what to keep]",
        scope: "any",
      },
    ];
  },

  async getSettings(): Promise<SettingsView> {
    return {
      projectsDir: "C:/Users/you/Documents/Hook",
      advancedMode: MOCK_ADVANCED,
      compactAuto: MOCK_COMPACT_AUTO,
      compactAtPercent: MOCK_COMPACT_AT,
      compactSelf: MOCK_COMPACT_SELF,
      theme: MOCK_THEME,
      analyticsEnabled: MOCK_ANALYTICS_ENABLED,
      plan: "free",
      cloudSync: MOCK_CLOUD_SYNC,
      customProvider: MOCK_PROVIDER,
      providers: MOCK_PROVIDER ? [MOCK_PROVIDER] : [],
      model: MOCK_MODEL,
      thinking: MOCK_THINKING,
      projects: MOCK_PROJECTS,
      trashed: MOCK_TRASH,
      extensions: MOCK_EXTENSIONS,
    };
  },

  async onboardingSettings(): Promise<SettingsView> {
    // A short account lookup exercises the same-page loading transition.
    await sleep(350);
    if (mockParams.get("providerSync") === "error") throw new Error("Could not load your account's providers.");
    if (mockParams.get("byok") === "remote") MOCK_PROVIDER = { ...EXAMPLE_PROVIDER };
    return mock.getSettings();
  },

  async setProjectsDir(path: string): Promise<SettingsView> {
    const view = await mock.getSettings();
    return { ...view, projectsDir: path };
  },

  async deleteProject(id: string): Promise<SettingsView> {
    const project = MOCK_PROJECTS.find((entry) => entry.id === id);
    MOCK_PROJECTS = MOCK_PROJECTS.filter((entry) => entry.id !== id);
    if (project) {
      const now = Date.now();
      MOCK_TRASH = [
        {
          id: project.id,
          name: project.name,
          description: project.description,
          path: project.path,
          deletedAt: now,
          expiresAt: now + TRASH_DAYS * DAY,
          hasFolder: true,
        },
        ...MOCK_TRASH.filter((entry) => entry.id !== id),
      ];
    }
    return mock.getSettings();
  },

  async restoreProject(id: string): Promise<SettingsView> {
    const entry = MOCK_TRASH.find((project) => project.id === id);
    if (!entry) throw new Error("That project is not in the trash.");
    MOCK_TRASH = MOCK_TRASH.filter((project) => project.id !== id);
    MOCK_PROJECTS = [
      ...MOCK_PROJECTS,
      {
        id: entry.id,
        name: entry.name,
        path: entry.path,
        description: entry.description,
        createdAt: entry.deletedAt,
        updatedAt: Date.now(),
        isGit: entry.hasFolder,
      },
    ];
    return mock.getSettings();
  },

  async setAdvancedMode(enabled: boolean): Promise<SettingsView> {
    MOCK_ADVANCED = enabled;
    return mock.getSettings();
  },

  async pickExtensionSource(_kind: "folder" | "archive"): Promise<string | null> {
    return null;
  },

  async installExtension(_path: string): Promise<SettingsView> {
    return mock.getSettings();
  },

  async setExtensionEnabled(id: string, enabled: boolean): Promise<SettingsView> {
    MOCK_EXTENSIONS = MOCK_EXTENSIONS.map((extension) =>
      extension.id === id ? { ...extension, enabled } : extension,
    );
    return mock.getSettings();
  },

  async removeExtension(id: string): Promise<SettingsView> {
    MOCK_EXTENSIONS = MOCK_EXTENSIONS.filter((extension) => extension.id !== id);
    return mock.getSettings();
  },

  async setExtensionSetting(
    id: string,
    key: string,
    value: unknown,
  ): Promise<SettingsView> {
    MOCK_EXTENSIONS = MOCK_EXTENSIONS.map((extension) =>
      extension.id === id
        ? { ...extension, settings: { ...extension.settings, [key]: value } }
        : extension,
    );
    return mock.getSettings();
  },

  async setCompaction(
    auto: boolean,
    atPercent: number,
    selfCompact: boolean,
  ): Promise<SettingsView> {
    MOCK_COMPACT_AUTO = auto;
    MOCK_COMPACT_AT = atPercent;
    MOCK_COMPACT_SELF = selfCompact;
    return mock.getSettings();
  },

  async setTheme(theme: "light" | "dark"): Promise<SettingsView> {
    MOCK_THEME = theme;
    return mock.getSettings();
  },

  async setAnalyticsEnabled(enabled: boolean): Promise<SettingsView> {
    MOCK_ANALYTICS_ENABLED = enabled;
    return mock.getSettings();
  },

  async setCloudSync(enabled: boolean): Promise<SettingsView> {
    MOCK_CLOUD_SYNC = enabled;
    return mock.getSettings();
  },

  async setCustomProvider(
    baseUrl: string,
    apiKey: string,
    model: string,
  ): Promise<SettingsView> {
    if (!baseUrl.trim() || !model.trim()) {
      throw new Error("Enter an endpoint and a model name.");
    }
    if (!apiKey.trim() && !MOCK_PROVIDER?.hasKey) {
      throw new Error("Enter the API key for this endpoint.");
    }
    MOCK_PROVIDER = {
      id: MOCK_PROVIDER?.id ?? "custom",
      name: MOCK_PROVIDER?.name ?? "Custom",
      baseUrl: baseUrl.trim(),
      model: model.trim(),
      hasKey: true,
      models: MOCK_PROVIDER?.models ?? [],
    };
    return mock.getSettings();
  },

  async clearCustomProvider(): Promise<SettingsView> {
    MOCK_PROVIDER = null;
    return mock.getSettings();
  },

  async setChatModel(chatId: string, model: string | null): Promise<ChatMeta> {
    MOCK_MODEL = model;
    const chat = chats[chatId];
    if (chat) {
      chat.meta.model = model ?? undefined;
      announce(chat);
    }
    return chat?.meta ?? { ...Object.values(chats)[0].meta };
  },

  async setChatThinking(
    chatId: string | null,
    thinking: string | null,
  ): Promise<ChatMeta | null> {
    MOCK_THINKING = thinking;
    const chat = chatId ? chats[chatId] : null;
    if (chat) {
      chat.meta.thinking = thinking ?? undefined;
      announce(chat);
    }
    return chat?.meta ?? null;
  },

  /** The preview's endpoint publishes no levels, so the control offers the
   *  standard names — the same answer a silent real card gives. */
  async thinkingLevels(): Promise<string[] | null> {
    return null;
  },

  async setModel(model: string | null): Promise<SettingsView> {
    MOCK_MODEL = model;
    return mock.getSettings();
  },

  async modelCatalogue(): Promise<ModelCatalogue> {
    // The mirror of the server's rule: no balance, no list to spend it on.
    if (MOCK_CREDITS <= 0) {
      return {
        currency: "USD",
        default: null,
        providers: [],
        creditsRequired: true,
      };
    }
    return {
      currency: "USD",
      default: "deepseek/deepseek-flash",
      providers: [
        {
          id: "deepseek",
          name: "DeepSeek",
          pricing: {
            capturedAt: "2026-11-29",
            source: "https://api-docs.deepseek.com/quick_start/pricing",
            note: null,
          },
          models: [
            {
              id: "deepseek-flash",
              name: "DeepSeek V4.1 Flash",
              ref: "deepseek/deepseek-flash",
              context: 1_000_000,
              maxOutput: 384_000,
              vision: true,
              pricing: {
                peak: { input: 0.3, cachedInput: 0.006, output: 1.2 },
                offPeak: { input: 0.15, cachedInput: 0.003, output: 0.6 },
              },
            },
            {
              id: "deepseek-v4-pro",
              name: "DeepSeek V4 Pro",
              ref: "deepseek/deepseek-v4-pro",
              context: 1_000_000,
              maxOutput: 384_000,
              vision: true,
              pricing: {
                peak: { input: 1.32, cachedInput: 0.044, output: 3.96 },
                offPeak: { input: 0.66, cachedInput: 0.022, output: 1.98 },
              },
            },
          ],
        },
        {
          id: "opencode",
          name: "OpenCode Zen",
          pricing: { capturedAt: "2026-11-29", source: "https://opencode.ai/docs/zen/", note: null },
          models: [
            {
              id: "glm-5.1",
              name: "GLM 5.1",
              ref: "opencode/glm-5.1",
              context: 200_000,
              maxOutput: 128_000,
              vision: false,
              pricing: { peak: { input: 1.4, cachedInput: 0.26, output: 4.4 } },
            },
          ],
        },
      ],
    };
  },

  async creditsBalance(): Promise<CreditBalance> {
    return {
      currency: "USD",
      balanceMicros: Math.round(MOCK_CREDITS * 1_000_000),
      balance: MOCK_CREDITS,
      enforced: true,
    };
  },

  async saveProvider(input: {
    id?: string | null;
    name: string;
    baseUrl: string;
    apiKey?: string;
    model: string;
    models?: string[];
  }): Promise<SettingsView> {
    if (!input.baseUrl.trim() || !input.model.trim()) {
      throw new Error("Enter an endpoint and a model name.");
    }
    if (!input.apiKey?.trim() && !MOCK_PROVIDER?.hasKey) {
      throw new Error("Enter the API key for this endpoint.");
    }
    MOCK_PROVIDER = {
      id:
        input.id ??
        (input.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-") || "custom"),
      name: input.name.trim() || "Custom",
      baseUrl: input.baseUrl.trim(),
      model: input.model.trim(),
      hasKey: true,
      models: input.models ?? MOCK_PROVIDER?.models ?? [],
    };
    return mock.getSettings();
  },

  async deleteProvider(_id: string): Promise<SettingsView> {
    MOCK_PROVIDER = null;
    return mock.getSettings();
  },

  async providerModels(_id: string): Promise<string[]> {
    await sleep(200);
    return ["gpt-4o", "gpt-4o-mini", "llama-3.3-70b-instruct"];
  },

  async customModels(baseUrl: string, apiKey: string): Promise<string[]> {
    if (!baseUrl.trim()) throw new Error("Enter the endpoint first.");
    if (!apiKey.trim() && !MOCK_PROVIDER?.hasKey) throw new Error("Enter the API key first.");
    await sleep(300);
    if (mockParams.get("models") === "empty") return [];
    if (mockParams.get("models") === "error") throw new Error("The provider could not verify your API key.");
    return [
      "gpt-4o",
      "gpt-4o-mini",
      "llama-3.3-70b-instruct",
      "mistral-large-latest",
      "o3-mini",
    ];
  },

  async agentTranscript(agentId: string): Promise<AgentTranscript> {
    // Design-time preview: enough of a run to style the inspector. The real
    // transcript comes from the coding engine's session file.
    return {
      id: agentId,
      title: "Build the launch page",
      project: "site",
      state: "running",
      live: true,
      items: [
        {
          id: "t-user",
          kind: "user",
          text: "Build a launch page for the new release, and check it on a phone before you finish.",
        },
        {
          id: "t-think-1",
          kind: "thinking",
          text: "The site is Astro with Tailwind. I should read the existing layout first so the new page matches the rest of the site instead of inventing a second style.",
        },
        {
          id: "t-read",
          kind: "tool",
          name: "read",
          args: { path: "src/pages/index.astro" },
          output:
            "---\nimport Layout from '../layouts/Layout.astro';\n---\n<Layout title=\"Site\">…",
          status: "done",
        },
        { id: "t-text-1", kind: "text", text: "Let me look at how the current page is put together." },
        {
          id: "t-write",
          kind: "tool",
          name: "write",
          args: {
            path: "src/pages/launch.astro",
            content: "---\nimport Layout from '../layouts/Layout.astro';\n---\n<Layout title=\"Launch\">…",
          },
          output: "Wrote 42 lines to src/pages/launch.astro",
          status: "done",
        },
        {
          id: "t-bash",
          kind: "tool",
          name: "bash",
          args: { command: "pnpm build", timeout: 120 },
          output: "vite v5.4.2 building for production…\n✓ 41 modules transformed.\n✓ built in 3.18s",
          status: "done",
        },
        {
          id: "t-think-2",
          kind: "thinking",
          text: "The build passes. Next I want a narrow screenshot at 390px to be sure the headline and the cards stack without clipping.",
        },
        {
          id: "t-shot",
          kind: "tool",
          name: "bash",
          args: { command: "edge --headless --screenshot=launch-mobile.png --window-size=390,844 http://localhost:4321/launch" },
          status: "running",
        },
        { id: "t-note", kind: "text", text: "The page is built; I am checking the phone layout now." },
        { id: "t-now", kind: "thinking", text: "The headline wraps to three lines at 390px — I will tighten the type scale." },
      ] satisfies AgentTranscript["items"],
      truncated: false,
    };
  },

  async agentsOverview(): Promise<AgentsOverview> {
    // Design-time preview: `?agents=1` puts a working agent (with a checklist)
    // in the first chat, so the task board can be styled without the desktop
    // shell. `?agents=needs_input` previews the waiting state and
    // `?agents=done` the finished one.
    const demo = new URLSearchParams(window.location.search).get("agents");
    if (!demo) return { working: 0, live: 0, agents: [] };
    const now = Date.now();
    const waiting = demo === "needs_input";
    const finished = demo === "done";
    const startedAt = now - (finished ? 214_000 : 96_000);
    // The finished demo settles a little before "now", like a real run does.
    const settledAt = now - 41_000;
    const step = (
      title: string,
      status: PlanStep["status"],
      from: number,
      to?: number,
    ): PlanStep => ({
      title,
      status,
      startedAt: status === "pending" ? undefined : startedAt + from,
      finishedAt: status === "done" && to !== undefined ? startedAt + to : undefined,
    });
    const plan: PlanStep[] = [
      step("Setting things up", "done", 0, 18_000),
      step("Designing the launch page", "done", 18_000, 74_000),
      step(
        "Connecting it to the real services",
        finished ? "done" : "active",
        74_000,
        finished ? 138_000 : undefined,
      ),
      step(
        "Checking it on a phone",
        finished ? "done" : "pending",
        138_000,
        finished ? settledAt - startedAt - 12_000 : undefined,
      ),
      step(
        "Polishing the details",
        finished ? "done" : "pending",
        settledAt - startedAt - 12_000,
        finished ? settledAt - startedAt : undefined,
      ),
    ];
    return {
      working: finished || waiting ? 0 : 1,
      live: finished ? 0 : 1,
      agents: [
        {
          id: "ag_demo",
          chatId: "c8",
          title: "Build the launch page",
          // The checklist's own heading, which the card draws instead of the
          // conversation's name.
          planTitle: "Building the launch page",
          project: "site",
          state: finished ? "idle" : waiting ? "needs_input" : "running",
          steps: 18,
          createdAt: now - (finished ? 214_000 : 96_000),
          updatedAt: now,
          finishedAt: finished ? now - 41_000 : undefined,
          waiting,
          direct: false,
          plan,
        },
      ],
    };
  },

  async stopChatAgents(): Promise<AgentsOverview> {
    return { working: 0, live: 0, agents: [] };
  },

  /** Browser preview: a coding chat is an ordinary empty chat with the marker. */
  async createCodingChat(folder: string): Promise<ChatMeta> {
    const now = Date.now();
    const chatId = id("coding");
    const name =
      folder.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "Coding agent";
    const chat: Chat = {
      meta: {
        id: chatId,
        title: name,
        createdAt: now,
        updatedAt: now,
        pinned: false,
        messageCount: 0,
        preview: "",
        kind: "coding",
        projectPath: folder,
      },
      messages: [],
    };
    chats[chatId] = chat;
    announce(chat);
    return clone(chat.meta);
  },

  async setCodingChatFolder(chatId: string, folder: string): Promise<ChatMeta> {
    const chat = chats[chatId];
    if (!chat) throw "Chat not found";
    chat.meta.projectPath = folder;
    chat.meta.sessionId = undefined;
    announce(chat);
    return clone(chat.meta);
  },

  async createRemoteCodingChat(
    deviceId: string,
    target: RemoteTarget,
  ): Promise<ChatMeta> {
    const device = MOCK_DEVICES.find((entry) => entry.id === deviceId);
    if (!device) throw "That machine is no longer on this account.";
    if (!device.hostOnline) throw `${device.name} is not online.`;
    const name =
      target.folder?.split(/[\\/]/).filter(Boolean).pop() ??
      target.project ??
      "Coding agent";
    const now = Date.now();
    const chatId = id("coding");
    const meta: ChatMeta = {
      id: chatId,
      title: name,
      createdAt: now,
      updatedAt: now,
      pinned: false,
      messageCount: 0,
      preview: "",
      kind: "coding",
      deviceId,
      deviceName: device.name,
      remote: true,
      stubState: "idle",
    };
    const chat: Chat = { meta, messages: [] };
    chats[chatId] = chat;
    announce(chat);
    return clone(meta);
  },

  async fetchRemoteChat(chatId: string): Promise<Chat> {
    const chat = chats[chatId];
    if (!chat) throw "Chat not found";
    if (!chat.meta.remote) return clone(chat);
    if (!chat.messages.length) {
      const now = Date.now();
      const cached: Message = {
        id: id("m"),
        role: "assistant",
        content:
          "I am on the other machine, in that project. This is a cached copy of the conversation; the engine and the folder stay there.",
        createdAt: now,
        status: "complete",
      };
      chat.messages = [cached];
      chat.meta.updatedAt = now;
      chat.meta.messageCount = 1;
      announce(chat, { rows: [cached], order: true });
    }
    return clone(chat);
  },

  async remoteProjects(_deviceId: string): Promise<RemoteProject[]> {
    return clone(MOCK_REMOTE_PROJECTS);
  },

  async remoteFolders(
    _deviceId: string,
    path: string | null,
  ): Promise<RemoteFolders> {
    return mockFolderListing(path);
  },

  async pinRemoteFolder(
    _deviceId: string,
    path: string,
    pinned: boolean,
  ): Promise<string[]> {
    const known = MOCK_PINNED_FOLDERS.some(
      (entry) => entry.toLowerCase() === path.toLowerCase(),
    );
    if (pinned && !known) MOCK_PINNED_FOLDERS.push(path);
    if (!pinned) {
      MOCK_PINNED_FOLDERS = MOCK_PINNED_FOLDERS.filter(
        (entry) => entry.toLowerCase() !== path.toLowerCase(),
      );
    }
    return [...MOCK_PINNED_FOLDERS];
  },

  async createRemoteProject(
    _deviceId: string,
    name: string,
    description: string,
  ): Promise<RemoteProject> {
    const clean = name.trim();
    if (!clean) throw new Error("Write a project name first.");
    if (MOCK_REMOTE_PROJECTS.some((entry) => entry.project === clean)) {
      throw new Error(`A project named "${clean}" already exists.`);
    }
    const project: RemoteProject = {
      project: clean,
      description: description.trim(),
      git: false,
    };
    MOCK_REMOTE_PROJECTS.push(project);
    return clone(project);
  },

  async memoryList(): Promise<MemoryView> {
    return memoryView();
  },

  async memorySave(text: string, pinned: boolean): Promise<MemoryView> {
    const trimmed = text.trim();
    if (!trimmed) throw new Error("Write what to remember first.");
    MOCK_MEMORY.unshift({
      id: `mem-${Math.random().toString(36).slice(2, 10)}`,
      text: trimmed,
      kind: "user",
      pinned,
      chatId: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      age: "just now",
    });
    return memoryView();
  },

  async memoryUpdate(
    id: string,
    text: string | null,
    pinned: boolean | null,
  ): Promise<MemoryView> {
    const entry = MOCK_MEMORY.find((item) => item.id === id);
    if (!entry) throw new Error("That memory no longer exists.");
    if (text !== null) entry.text = text.trim() || entry.text;
    if (pinned !== null) entry.pinned = pinned;
    entry.updatedAt = Date.now();
    entry.age = "just now";
    return memoryView();
  },

  async memoryDelete(id: string): Promise<MemoryView> {
    const index = MOCK_MEMORY.findIndex((item) => item.id === id);
    if (index >= 0) MOCK_MEMORY.splice(index, 1);
    return memoryView();
  },

  async memoryClear(): Promise<MemoryView> {
    MOCK_MEMORY.length = 0;
    return memoryView();
  },

  async memorySetEnabled(enabled: boolean): Promise<MemoryView> {
    MOCK_MEMORY_ENABLED = enabled;
    return memoryView();
  },

  async devices(): Promise<DevicesView> {
    return {
      state: "online",
      message: null,
      error: null,
      selfId: MOCK_SELF_DEVICE,
      selfName: "This computer",
      devices: clone(MOCK_DEVICES),
    };
  },

  async renameDevice(deviceId: string, name: string): Promise<DeviceView> {
    const device = MOCK_DEVICES.find((entry) => entry.id === deviceId);
    if (!device) throw "That machine is no longer on this account.";
    device.name = name.trim().slice(0, 60) || device.name;
    return clone(device);
  },

  async setDeviceRemote(deviceId: string, allowed: boolean): Promise<DeviceView> {
    const device = MOCK_DEVICES.find((entry) => entry.id === deviceId);
    if (!device) throw "That machine is no longer on this account.";
    device.remoteAllowed = allowed;
    return clone(device);
  },

  async removeDevice(deviceId: string): Promise<void> {
    const at = MOCK_DEVICES.findIndex((entry) => entry.id === deviceId);
    if (at >= 0) MOCK_DEVICES.splice(at, 1);
  },

  async syncStatus(): Promise<SyncView> {
    const enabled = MOCK_CLOUD_SYNC;
    return {
      enabled,
      available: true,
      reason: !enabled ? "off" : null,
      state: enabled ? "idle" : "off",
      cursor: enabled ? 128 : 0,
      pending: 0,
      lastSyncAt: enabled ? Date.now() : 0,
      message: null,
    };
  },

  async syncNow(): Promise<void> {},

  /**
   * Design-time preview: the browser has no file system, so the same import card
   * shows a plausible answer instead of a native picker.
   */
  async importScan(path: string): Promise<ImportPreview> {
    const source = path.toLowerCase().includes("claude") ? "claude" : "chatgpt";
    return {
      source,
      vendor: source === "claude" ? "Claude" : "ChatGPT",
      file: path,
      conversations: 412,
      new: 380,
      updated: 24,
      unchanged: 8,
      keptLocal: 0,
      messages: 3184,
      warnings: [],
    };
  },

  async importApply(path: string): Promise<ImportSummary> {
    const source = path.toLowerCase().includes("claude") ? "claude" : "chatgpt";
    return {
      source,
      vendor: source === "claude" ? "Claude" : "ChatGPT",
      imported: 380,
      updated: 24,
      unchanged: 8,
      keptLocal: 0,
      messages: 3184,
      chatIds: [],
      warnings: [],
    };
  },

  async previewState(): Promise<PreviewView | null> {
    // Design-time preview: `?preview=1` opens the panel with a sample page,
    // `?preview=waiting` shows the state before the coding agent writes it,
    // `?preview=done` shows the panel after the run settled,
    // `?preview=board|task|document|roadmap|brainstorm` a Hook Workspace
    // entity, `?preview=brainstorm-empty` its empty state, and
    // `?preview=document-rtl` the same document right-to-left.
    const demo = new URLSearchParams(window.location.search).get("preview");
    if (!demo) return null;
    if (demo === "roadmap") {
      return {
        active: true,
        chatId: "c8",
        kind: "roadmap",
        roadmap: DEMO_ROADMAP,
        milestones: DEMO_MILESTONES,
        title: DEMO_ROADMAP.name,
        version: 1,
        open: true,
        waiting: false,
        live: false,
      };
    }
    if (demo === "brainstorm" || demo === "brainstorm-empty") {
      return {
        active: true,
        chatId: "c8",
        kind: "brainstorm",
        brainstorm: DEMO_BRAINSTORM,
        ideas: demo === "brainstorm-empty" ? [] : DEMO_IDEAS,
        title: DEMO_BRAINSTORM.name,
        version: 1,
        open: true,
        waiting: false,
        live: false,
      };
    }
    if (demo === "board") {
      return {
        active: true,
        chatId: "c8",
        kind: "board",
        board: DEMO_BOARD,
        tasks: DEMO_TASKS,
        title: DEMO_BOARD.name,
        version: 1,
        open: true,
        waiting: false,
        live: false,
      };
    }
    if (demo === "task") {
      return {
        active: true,
        chatId: "c8",
        kind: "task",
        task: DEMO_TASKS[0],
        comments: [
          {
            id: "comment_1",
            author: "Mallory",
            authorKind: "user",
            body: "Can we ship this on the 14th?",
            createdAt: Date.now() - 3_600_000,
          },
          {
            id: "comment_2",
            author: "Hook",
            authorKind: "agent",
            viaChatId: "c8",
            body: "Moved it to *In progress* and left a note on the page.",
            createdAt: Date.now() - 1_800_000,
          },
        ],
        title: DEMO_TASKS[0].title,
        version: 1,
        open: true,
        waiting: false,
        live: false,
      };
    }
    if (demo === "document" || demo === "document-rtl") {
      return {
        active: true,
        chatId: "c8",
        kind: "document",
        document: {
          id: "doc_1",
          projectId: "prj_demo",
          title: "Release checklist",
          // The whole dialect, so the panel can be looked at without a backend.
          // The right-to-left demo carries its direction in the Markdown.
          markdown: [
            ...(demo === "document-rtl" ? ["::meta{direction=rtl}"] : []),
            "# Release checklist",
            "",
            "Everything that has to ship before **Friday**.",
            "",
            "- [x] Pricing page",
            "- [ ] Release notes",
            "- [ ] Invoice totals",
            "",
            "> Ask Mallory about the 14th.",
            "",
            ":::warning[Before the release]",
            "The invoice totals are :red[still wrong].",
            ":::",
            "",
            "| Step | Owner |",
            "| --- | --- |",
            "| Copy | :green[Mallory] |",
            "| Pricing | :mark[Ben] |",
            "",
            "Run `pnpm release` once the page is :underline[approved] and the notes are :kbd[Ctrl+S] saved.",
          ].join("\n"),
          rev: 3,
          updatedAt: Date.now(),
        },
        title: "Release checklist",
        version: 1,
        open: true,
        waiting: false,
        live: false,
      };
    }
    const waiting = demo === "waiting";
    const live = demo !== "done";
    return {
      active: true,
      chatId: "c8",
      project: "site",
      file: "dist/index.html",
      title: "Launch page",
      url: waiting ? undefined : PREVIEW_URL,
      version: 1,
      open: true,
      waiting,
      live,
    };
  },

};
