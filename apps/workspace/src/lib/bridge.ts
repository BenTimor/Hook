import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { cachedTheme, isTauri } from "@hook/ui";
import type {
  DevicesViewInfo,
  ImportPreviewInfo,
  ImportProgressInfo,
  ImportSummaryInfo,
  InstalledExtensionInfo,
  MemoryViewInfo,
  OpenRouterFlow,
  ProviderImportCandidate,
  ProviderSetupEvent,
  SettingsProjectInfo,
  SettingsTrashedProjectInfo,
  UpdateInfoLike,
} from "@hook/chat";
import { startOpenRouterHeadless } from "@hook/chat";
// The demo answers with the app's own version, not a typed copy: the footer of
// a browser preview is what a Store screenshot shows.
import { version as appVersion } from "../../package.json";
import { placeTreeItem, projectTreeItems, type TreeKind } from "./workspaceTree";

import type {
  Board,
  BoardPrefs,
  BoardPrefsResponse,
  BoardView,
  Brainstorm,
  BrainstormIdea,
  ChangesPage,
  Column,
  Comment,
  DocumentMeta,
  Folder,
  Invite,
  Member,
  Milestone,
  Project,
  Roadmap,
  Task,
  WeekStart,
  WorkspaceUserPrefs,
} from "./types";

/**
 * What the window needs to draw the login screen or the account row.
 * Mirrors `AuthView` in hook-core.
 */
export interface AuthView {
  signedIn: boolean;
  state: "signed_out" | "pending" | "signed_in" | "local";
  email?: string | null;
  name?: string | null;
  userCode?: string | null;
  verificationUrl?: string | null;
  message?: string | null;
  /** A label from the account service. Nothing gates on it. */
  plan?: string | null;
  /** The account-wide cloud-sync switch. */
  cloudSync?: boolean | null;
  /** This computer runs without an account (see `Settings::local_only`). */
  local?: boolean;
}

/** A model endpoint the user brought themselves, for this product only. */
export interface CustomProvider {
  id?: string;
  name?: string;
  baseUrl: string;
  model: string;
  hasKey: boolean;
  models?: string[];
}

export interface SettingsView {
  projectsDir: string;
  projects: SettingsProjectInfo[];
  trashed: SettingsTrashedProjectInfo[];
  advancedMode: boolean;
  compactAuto: boolean;
  compactAtPercent: number;
  compactSelf: boolean;
  theme: "light" | "dark";
  analyticsEnabled: boolean;
  plan: string | null;
  cloudSync: boolean;
  localOnly?: boolean;
  customProvider: CustomProvider | null;
  providers?: CustomProvider[];
  model?: string | null;
  thinking?: string | null;
  extensions?: InstalledExtensionInfo[];
}

export interface SyncView {
  enabled: boolean;
  available: boolean;
  reason: "off" | null;
  state: "off" | "idle" | "syncing" | "error";
  cursor: number;
  pending: number;
  lastSyncAt: number;
  message: string | null;
}

/** The account's prepaid balance, from the same command as Hook Chat. */
export interface CreditBalance {
  currency: "USD";
  balanceMicros: number;
  balance: number;
  enforced: boolean;
}

/** The browser preview's account, for the Settings dialog. */
const previewParams = new URLSearchParams(window.location.search);
let demoAuth: AuthView = previewParams.has("login")
  ? { signedIn: false, state: "signed_out" }
  : { signedIn: true, state: "signed_in", email: "you@example.com", name: "You", cloudSync: true };
let demoCloudSync = true;
let demoAnalyticsEnabled = true;
let demoTheme: "light" | "dark" = cachedTheme();
let demoProvider: CustomProvider | null = null;
let demoModel: string | null = null;
let demoAdvancedMode = false;
let demoCompactAuto = true;
let demoCompactAt = 70;
let demoCompactSelf = true;
let demoWeekStart: WeekStart = "auto";
const demoBoardPrefs = new Map<string, { state: BoardPrefs; rev: number }>();
const demoMemory: MemoryViewInfo = {
  enabled: true,
  available: true,
  entries: [],
  pinned: 0,
  maxPinned: 24,
  maxEntries: 200,
};

function demoProviders(): CustomProvider[] {
  return demoProvider
    ? [
        {
          ...demoProvider,
          id: demoProvider.id ?? "example",
          name: demoProvider.name ?? "Example",
          models: demoProvider.models ?? [demoProvider.model],
        },
      ]
    : [];
}

function demoSettingsView(): SettingsView {
  return {
    projectsDir: "",
    projects: [],
    trashed: [],
    advancedMode: demoAdvancedMode,
    compactAuto: demoCompactAuto,
    compactAtPercent: demoCompactAt,
    compactSelf: demoCompactSelf,
    theme: demoTheme,
    analyticsEnabled: demoAnalyticsEnabled,
    plan: "pro",
    cloudSync: demoCloudSync,
    localOnly: Boolean(demoAuth.local),
    customProvider: demoProvider,
    providers: demoProviders(),
    model: demoModel,
    thinking: null,
    extensions: [],
  };
}

export interface AppInfo {
  version: string;
  product?: "chat" | "workspace";
}

const DEMO_PROJECT: Project = {
  id: "wp_demo",
  name: "Website redesign",
  description: "The project you are looking at, for developing the UI.",
  owner: "local-preview",
  mine: true,
  role: "owner",
  createdAt: 0,
  updatedAt: 0,
  seq: 1,
};

/** A second project, so Home and the rail read like an account with work in it. */
const DEMO_SECOND_PROJECT: Project = {
  id: "wp_launch",
  name: "Q1 launch",
  description: "The campaign around the first public build.",
  owner: "local-preview",
  mine: true,
  role: "owner",
  createdAt: 0,
  updatedAt: 0,
  seq: 2,
};

/** A browser build (`pnpm workspace:dev`) has no backend; keep it browsable. */
let demoClock = 1_700_000_000_000;
let demoSeq = 10;
const demoId = (prefix: string) => `${prefix}_${(demoSeq += 1).toString(36)}`;
const demoNow = () => (demoClock += 1_000);
/** A date relative to today, so the demo board never reads as stale. */
const demoDate = (days: number) =>
  new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

const DEMO_COLUMNS: Column[] = [
  {
    id: "col_status",
    name: "Status",
    type: "status",
    options: [
      { id: "opt_todo", label: "To do", color: "amber" },
      { id: "opt_doing", label: "In progress", color: "blue" },
      { id: "opt_done", label: "Done", color: "green" },
    ],
  },
  { id: "col_assignee", name: "Assignee", type: "person" },
  { id: "col_due", name: "Due", type: "date" },
  { id: "col_effort", name: "Effort", type: "number" },
  { id: "col_progress", name: "Progress", type: "progress" },
  {
    id: "col_tags",
    name: "Tags",
    type: "multiselect",
    options: [
      { id: "opt_design", label: "Design", color: "purple" },
      { id: "opt_build", label: "Build", color: "blue" },
      { id: "opt_copy", label: "Copy", color: "green" },
    ],
  },
];

/**
 * One row on a demo board. The browser preview is what a screenshot of the app
 * shows, so the sample project reads like work instead of two empty rows: every
 * property type the board supports has a value on at least one task.
 */
function demoTask(
  projectId: string,
  boardId: string,
  id: string,
  title: string,
  status: string,
  person: string | null,
  position: number,
  fields: Record<string, unknown> = {},
): Task {
  return {
    id,
    projectId,
    boardId,
    title,
    description: "",
    status,
    assignee: person,
    assignees: person ? [person] : [],
    fields,
    position,
    createdBy: "local-preview",
    createdAt: 1_700_000_000_000 + position * 1_000,
    updatedAt: 1_700_000_000_000 + position * 1_000,
    seq: 100 + position,
  };
}

/**
 * The demo document. It uses the whole dialect on purpose ג€” a page size, a
 * callout, colour, keys, a formula, a checklist and a chart ג€” because the
 * browser preview is what the documentation and the Store screenshots show.
 */
const DEMO_DOCUMENT = `::meta{pages=a4}
# Brand brief

Quiet, warm, a little literary. The page should feel like paper that happens to be :mark[on a screen].

:::note[What we are selling]
A place to think, together. Not a productivity system, and never a dashboard.
:::

## Type and colour

| Use | Choice |
| --- | --- |
| Headings | Inter, semibold |
| Body | Inter, 16px |
| Quotes | A serif, for the editorial voice |
| Accent | Forest green, used sparingly |

Press :kbd[Ctrl+K] to reach anything from anywhere.

## The opening line

The area of a circle is $\\pi r^2$, so a full-bleed circle at 320px holds about 80,000 pxֲ².

> Make room for another idea.

- [x] Agree the line
- [x] Agree the tone
- [ ] Agree what happens after the click

::pagebreak

## After the click

The quietest possible next step: a short, kind email. No modal, no confetti, no countdown.
`;

/** In-memory stand-in for the workspace API, so the UI is clickable in a browser. */
const demo = {
  projects: [DEMO_PROJECT, DEMO_SECOND_PROJECT],
  boards: [
    {
      id: "bd_demo",
      projectId: DEMO_PROJECT.id,
      folderId: "fd_demo",
      name: "Sprint 1",
      description: "",
      columns: DEMO_COLUMNS,
      position: 0,
      updatedAt: demoNow(),
      seq: 4,
    },
    {
      id: "bd_launch",
      projectId: DEMO_SECOND_PROJECT.id,
      folderId: null,
      name: "Launch checklist",
      description: "",
      columns: DEMO_COLUMNS,
      position: 0,
      updatedAt: demoNow(),
      seq: 40,
    },
  ] as Board[],
  tasks: [
    demoTask(DEMO_PROJECT.id, "bd_demo", "tk_demo1", "Pick a type stack", "opt_done", "mira", 0, {
      col_due: demoDate(-6),
      col_effort: 2,
      col_progress: 100,
      col_tags: ["opt_design"],
    }),
    demoTask(DEMO_PROJECT.id, "bd_demo", "tk_demo2", "Draw the empty states", "opt_doing", "mira", 1, {
      col_due: demoDate(3),
      col_effort: 3,
      col_progress: 60,
      col_tags: ["opt_design"],
    }),
    demoTask(DEMO_PROJECT.id, "bd_demo", "tk_demo3", "Wire the pricing table", "opt_doing", "tomas", 2, {
      col_due: demoDate(5),
      col_effort: 5,
      col_progress: 40,
      col_tags: ["opt_build"],
    }),
    demoTask(DEMO_PROJECT.id, "bd_demo", "tk_demo4", "Rewrite the hero", "opt_doing", "local-preview", 3, {
      col_due: demoDate(1),
      col_effort: 2,
      col_progress: 45,
      col_tags: ["opt_copy"],
    }),
    demoTask(DEMO_PROJECT.id, "bd_demo", "tk_demo5", "Shoot the studio photos", "opt_todo", "mira", 4, {
      col_due: demoDate(9),
      col_effort: 4,
      col_progress: 0,
      col_tags: ["opt_design"],
    }),
    demoTask(DEMO_PROJECT.id, "bd_demo", "tk_demo6", "Ship the 404 page", "opt_done", null, 5, {
      col_due: demoDate(-2),
      col_effort: 1,
      col_progress: 100,
      col_tags: ["opt_build"],
    }),
    demoTask(DEMO_PROJECT.id, "bd_demo", "tk_demo7", "Check the contrast ratios", "opt_todo", "tomas", 6, {
      col_due: demoDate(7),
      col_effort: 1,
      col_progress: 10,
      col_tags: ["opt_design", "opt_build"],
    }),
    demoTask(DEMO_PROJECT.id, "bd_demo", "tk_demo8", "Publish the changelog", "opt_todo", null, 7, {
      col_due: demoDate(12),
      col_effort: 2,
      col_progress: 0,
      col_tags: ["opt_copy"],
    }),
    demoTask(DEMO_SECOND_PROJECT.id, "bd_launch", "tk_launch1", "Book the studio", "opt_done", "tomas", 0, {
      col_due: demoDate(-3),
      col_effort: 1,
      col_progress: 100,
      col_tags: ["opt_copy"],
    }),
    demoTask(DEMO_SECOND_PROJECT.id, "bd_launch", "tk_launch2", "Write the announcement", "opt_doing", "local-preview", 1, {
      col_due: demoDate(4),
      col_effort: 3,
      col_progress: 55,
      col_tags: ["opt_copy"],
    }),
    demoTask(DEMO_SECOND_PROJECT.id, "bd_launch", "tk_launch3", "Prepare the first-week metrics", "opt_todo", "mira", 2, {
      col_due: demoDate(10),
      col_effort: 2,
      col_progress: 0,
      col_tags: ["opt_build"],
    }),
  ] as Task[],
  comments: [] as Comment[],
  documents: [
    {
      id: "dc_demo",
      projectId: DEMO_PROJECT.id,
      folderId: null,
      title: "Brand brief",
      markdown: DEMO_DOCUMENT,
      bytes: DEMO_DOCUMENT.length,
      rev: 1,
      updatedBy: "local-preview",
      createdAt: demoNow(),
      updatedAt: demoNow(),
      seq: 7,
    },
  ] as DocumentMeta[],
  roadmaps: [
    {
      id: "rm_demo",
      projectId: DEMO_PROJECT.id,
      folderId: "fd_demo",
      name: "Release roadmap",
      description: "The path to the first public build.",
      position: 0,
      updatedAt: demoNow(),
      seq: 8,
    },
  ] as Roadmap[],
  milestones: [
    {
      id: "ms_demo1",
      projectId: DEMO_PROJECT.id,
      roadmapId: "rm_demo",
      title: "Brand direction locked",
      description: "Type, colour and the opening line, agreed.",
      dueDate: demoDate(-14),
      status: "done",
      position: 0,
      createdAt: demoNow(),
      updatedAt: demoNow(),
      seq: 90,
    },
    {
      id: "ms_demo2",
      projectId: DEMO_PROJECT.id,
      roadmapId: "rm_demo",
      title: "First public build",
      description: "The site, the changelog and the 404 page.",
      dueDate: demoDate(14),
      status: "active",
      position: 1,
      createdAt: demoNow(),
      updatedAt: demoNow(),
      seq: 91,
    },
    {
      id: "ms_demo3",
      projectId: DEMO_PROJECT.id,
      roadmapId: "rm_demo",
      title: "Launch week",
      description: "Invite-only, then open.",
      dueDate: demoDate(35),
      status: "planned",
      position: 2,
      createdAt: demoNow(),
      updatedAt: demoNow(),
      seq: 92,
    },
    {
      id: "ms_demo4",
      projectId: DEMO_PROJECT.id,
      roadmapId: "rm_demo",
      title: "What we learned",
      description: "Read the first week back to ourselves.",
      dueDate: demoDate(52),
      status: "planned",
      position: 3,
      createdAt: demoNow(),
      updatedAt: demoNow(),
      seq: 93,
    },
  ] as Milestone[],
  brainstorms: [
    {
      id: "bs_demo",
      projectId: DEMO_PROJECT.id,
      folderId: null,
      name: "Name",
      description: "What should the product be called?",
      position: 0,
      updatedAt: demoNow(),
      seq: 10,
    },
  ] as Brainstorm[],
  brainstormIdeas: [
    {
      id: "bi_demo1",
      projectId: DEMO_PROJECT.id,
      brainstormId: "bs_demo",
      text: "Hook",
      position: 0,
      createdAt: demoNow(),
      updatedAt: demoNow(),
      seq: 11,
    },
    {
      id: "bi_demo2",
      projectId: DEMO_PROJECT.id,
      brainstormId: "bs_demo",
      text: "Heimdall",
      position: 1,
      createdAt: demoNow(),
      updatedAt: demoNow(),
      seq: 12,
    },
    {
      id: "bi_demo3",
      projectId: DEMO_PROJECT.id,
      brainstormId: "bs_demo",
      text: "Ladybugs",
      position: 2,
      createdAt: demoNow(),
      updatedAt: demoNow(),
      seq: 13,
    },
    {
      id: "bi_demo4",
      projectId: DEMO_PROJECT.id,
      brainstormId: "bs_demo",
      text: "Longhand",
      position: 3,
      createdAt: demoNow(),
      updatedAt: demoNow(),
      seq: 14,
    },
    {
      id: "bi_demo5",
      projectId: DEMO_PROJECT.id,
      brainstormId: "bs_demo",
      text: "Paperclip",
      position: 4,
      createdAt: demoNow(),
      updatedAt: demoNow(),
      seq: 15,
    },
    {
      id: "bi_demo6",
      projectId: DEMO_PROJECT.id,
      brainstormId: "bs_demo",
      text: "A room of one's own",
      position: 5,
      createdAt: demoNow(),
      updatedAt: demoNow(),
      seq: 16,
    },
  ] as BrainstormIdea[],
  folders: [
    {
      id: "fd_demo",
      projectId: DEMO_PROJECT.id,
      parentId: null,
      name: "Design",
      position: 0,
      updatedAt: demoNow(),
      seq: 3,
    },
  ] as Folder[],
  members: [
    {
      subject: "local-preview",
      role: "owner",
      joinedAt: demoNow(),
      email: "you@example.com",
      name: "You",
    },
    {
      subject: "mira",
      role: "editor",
      joinedAt: demoNow(),
      email: "mira@example.com",
      name: "Mira",
    },
    {
      subject: "tomas",
      role: "manager",
      joinedAt: demoNow(),
      email: "tomas@example.com",
      name: "Tomas",
    },
  ] as Member[],
  invites: [] as Invite[],
};

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body: unknown,
  ) {
    super(message);
  }
}

/**
 * The window's whole backend. One command reaches the workspace API; the Rust
 * side attaches the account token, so no credential is ever in this process.
 * The status code survives because a 409 is a conversation, not a failure.
 */
async function call<T>(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
): Promise<T> {
  const result = isTauri()
    ? await invoke<{ status: number; body: unknown }>("ws_request", { method, path, body })
    : webHooks?.request
      ? await webHooks.request(method, path, body)
      : { status: 200, body: demoRequest(path, method, body) };
  if (result.status >= 400) {
    const message =
      (result.body as { error?: { message?: string } })?.error?.message ??
      "The workspace service refused that request.";
    throw new ApiError(result.status, message, result.body);
  }
  return result.body as T;
}

function demoTreeHead(projectId: string, parentId: string | null): number {
  return Math.min(0, ...projectTreeItems(demo, projectId).filter((item) => item.parentId === parentId).map((item) => item.position)) - 1;
}

/** Enough of an API to click around without the desktop shell. */
function demoRequest(path: string, method: string, body?: unknown): unknown {
  const [root, id, resource, viewId] = path.split("?")[0].split("/").filter(Boolean);
  const payload = (body ?? {}) as Record<string, unknown>;

  if (path.startsWith("/changes")) {
    return { cursor: 1, hasMore: false, changes: [] } satisfies ChangesPage;
  }

  if (root === "me" && id === "prefs") {
    if (method === "PATCH") {
      const next = payload.weekStart;
      if (next === "auto" || next === "sunday" || next === "monday") demoWeekStart = next;
    }
    return { weekStart: demoWeekStart } satisfies WorkspaceUserPrefs;
  }

  if (root === "projects") {
    if (!id) {
      if (method === "GET") return { projects: demo.projects };
      const project: Project = {
        ...DEMO_PROJECT,
        id: demoId("wp"),
        name: String(payload.name ?? "Untitled"),
        description: String(payload.description ?? ""),
        createdAt: demoNow(),
        updatedAt: demoNow(),
        seq: demoSeq,
      };
      demo.projects = [project, ...demo.projects];
      return { project };
    }

    if (method === "GET") {
      switch (resource) {
        case "boards":
          return { boards: demo.boards.filter((board) => board.projectId === id) };
        case "documents":
          return {
            documents: demo.documents.filter((document) => document.projectId === id),
          };
        case "milestones":
          return {
            milestones: demo.milestones.filter((milestone) => milestone.projectId === id),
          };
        case "roadmaps":
          return {
            roadmaps: demo.roadmaps.filter((roadmap) => roadmap.projectId === id),
          };
        case "brainstorms":
          return {
            brainstorms: demo.brainstorms.filter((brainstorm) => brainstorm.projectId === id),
          };
        case "brainstorm-ideas":
          return {
            ideas: demo.brainstormIdeas
              .filter((idea) => idea.projectId === id)
              .sort((left, right) => left.position - right.position || left.createdAt - right.createdAt),
          };
        case "folders":
          return { folders: demo.folders.filter((folder) => folder.projectId === id) };
        case "members":
          return {
            members: demo.members,
            pending: demo.invites.filter((invite) => invite.projectId === id),
          };
        case "invites":
          return { invites: demo.invites };
        default:
          return {};
      }
    }

    if (resource === "tree" && method === "PATCH") {
      const items = projectTreeItems(demo, id);
      const item = items.find((item) => item.id === payload.id && item.kind === payload.kind);
      if (!item) throw new Error("That item no longer exists.");
      const placed = placeTreeItem(items, item, payload.parentId as string | null, payload.beforeId as string | null);
      const changes: import("./types").Change[] = [];
      const apply = <T extends { id: string; position?: number; seq: number }>(list: T[], kind: TreeKind): T[] =>
        list.map((entry) => {
          const next = placed.find((candidate) => candidate.kind === kind && candidate.id === entry.id);
          if (!next) return entry;
          const parentKey = kind === "folder" ? "parentId" : "folderId";
          const record = entry as T & { parentId?: string | null; folderId?: string | null };
          if (entry.position === next.position && record[parentKey] === next.parentId) return entry;
          const updated = { ...entry, [parentKey]: next.parentId, position: next.position, seq: ++demoSeq };
          changes.push({ ...updated, kind, projectId: id, deleted: false, updatedAt: demoNow() });
          return updated;
        });
      demo.folders = apply(demo.folders, "folder");
      demo.boards = apply(demo.boards, "board");
      demo.documents = apply(demo.documents, "document");
      demo.roadmaps = apply(demo.roadmaps, "roadmap");
      demo.brainstorms = apply(demo.brainstorms, "brainstorm");
      return { changes };
    }

    if (resource === "folders") {
      const folder: Folder = {
        id: demoId("fd"),
        projectId: id,
        parentId: (payload.parentId as string | null) ?? null,
        name: String(payload.name ?? "Folder"),
        position: demoTreeHead(id, (payload.parentId as string | null) ?? null),
        updatedAt: demoNow(),
        seq: demoSeq,
      };
      demo.folders = [...demo.folders, folder];
      return { folder };
    }
    if (resource === "boards") {
      const board: Board = {
        id: demoId("bd"),
        projectId: id,
        folderId: (payload.folderId as string | null) ?? null,
        name: String(payload.name ?? "Board"),
        description: String(payload.description ?? ""),
        columns: Array.isArray(payload.columns) ? (payload.columns as Column[]) : DEMO_COLUMNS,
        view: payload.view === "board" ? "board" : "table",
        views: Array.isArray(payload.views) ? (payload.views as BoardView[]) : [],
        defaultView: typeof payload.defaultView === "string" ? payload.defaultView : null,
        position: demoTreeHead(id, (payload.folderId as string | null) ?? null),
        updatedAt: demoNow(),
        seq: demoSeq,
      };
      demo.boards = [...demo.boards, board];
      return { board };
    }
    if (resource === "documents") {
      const document: DocumentMeta = {
        id: demoId("dc"),
        projectId: id,
        folderId: (payload.folderId as string | null) ?? null,
        position: demoTreeHead(id, (payload.folderId as string | null) ?? null),
        title: String(payload.title ?? "Untitled"),
        markdown: String(payload.markdown ?? ""),
        bytes: String(payload.markdown ?? "").length,
        rev: 1,
        updatedBy: "local-preview",
        createdAt: demoNow(),
        updatedAt: demoNow(),
        seq: demoSeq,
      };
      demo.documents = [document, ...demo.documents];
      return { document };
    }
    if (resource === "roadmaps") {
      const roadmap: Roadmap = {
        id: demoId("rm"),
        projectId: id,
        folderId: (payload.folderId as string | null) ?? null,
        name: String(payload.name ?? "Roadmap"),
        description: String(payload.description ?? ""),
        position: demoTreeHead(id, (payload.folderId as string | null) ?? null),
        updatedAt: demoNow(),
        seq: demoSeq,
      };
      demo.roadmaps = [...demo.roadmaps, roadmap];
      return { roadmap };
    }
    if (resource === "brainstorms") {
      const brainstorm: Brainstorm = {
        id: demoId("bs"),
        projectId: id,
        folderId: (payload.folderId as string | null) ?? null,
        name: String(payload.name ?? "Brainstorm"),
        description: String(payload.description ?? ""),
        position: demoTreeHead(id, (payload.folderId as string | null) ?? null),
        updatedAt: demoNow(),
        seq: demoSeq,
      };
      demo.brainstorms = [...demo.brainstorms, brainstorm];
      return { brainstorm };
    }
    return { ok: true };
  }

  if (root === "folders") {
    if (method === "PATCH") {
      demo.folders = demo.folders.map((folder) =>
        folder.id === id ? { ...folder, ...payload, updatedAt: demoNow() } : folder,
      );
      return { folder: demo.folders.find((folder) => folder.id === id) };
    }
    if (method === "DELETE") {
      // A folder is a container: its subfolders, boards (with tasks) and
      // documents go with it, exactly like the server's cascade.
      const inside = new Set([String(id)]);
      for (const folder of inside) {
        for (const candidate of demo.folders) {
          if (candidate.parentId === folder) inside.add(candidate.id);
        }
      }
      const boards = new Set(
        demo.boards.filter((board) => board.folderId && inside.has(board.folderId)).map((board) => board.id),
      );
      demo.tasks = demo.tasks.filter((task) => !boards.has(task.boardId));
      demo.boards = demo.boards.filter((board) => !boards.has(board.id));
      demo.documents = demo.documents.filter(
        (document) => !(document.folderId && inside.has(document.folderId)),
      );
      const brainstorms = new Set(
        demo.brainstorms
          .filter((brainstorm) => brainstorm.folderId && inside.has(brainstorm.folderId))
          .map((brainstorm) => brainstorm.id),
      );
      demo.brainstormIdeas = demo.brainstormIdeas.filter((idea) => !brainstorms.has(idea.brainstormId));
      demo.brainstorms = demo.brainstorms.filter((brainstorm) => !brainstorms.has(brainstorm.id));
      demo.folders = demo.folders.filter((folder) => !inside.has(folder.id));
      return { ok: true };
    }
  }

  if (root === "boards") {
    if (resource === "prefs" || resource === "views") {
      const board = demo.boards.find((candidate) => candidate.id === id)!;
      const saved = demoBoardPrefs.get(String(id));
      const baseline = { filters: [], hiddenColumns: [], columnOrder: [], sort: null, groupBy: board.columns.find(c => c.type === "status")?.id ?? null, layout: "table" as const };
      const reply = (state: BoardPrefs | null, rev: number): BoardPrefsResponse => ({ state, rev, board, viewer: "local-preview", viewActions: true });
      const current = saved?.state ?? { active: { viewId: null }, working: baseline, allTasks: baseline, views: [] };
      if (method === "GET") {
        return reply(saved ? { ...current, views: current.views.map(v => ({ ...v, owner: "local-preview" })), working: current.working } : null, saved?.rev ?? 0);
      }
      if (Number(payload.rev) !== (saved?.rev ?? 0)) throw new ApiError(409, "This board view changed on another device.", {});
      let state: BoardPrefs;
      if (resource === "views") {
        const own = current.views.find(v => v.id === viewId);
        const source = own ?? board.views?.find(v => v.id === viewId);
        if (!source) throw new ApiError(404, "That view is no longer available.", {});
        const visibility = payload.visibility ?? (own ? "private" : "project");
        if ((payload.visibility || payload.remove) && (source.owner ?? (own ? "local-preview" : board.projectId)) !== "local-preview") throw new ApiError(403, "Only the view owner can change its visibility or delete it.", {});
        const view = { ...source, ...(payload.name ? { name: String(payload.name) } : {}), owner: source.owner ?? "local-preview" };
        state = { ...current, views: current.views.filter(v => v.id !== viewId) };
        board.views = (board.views ?? []).filter(v => v.id !== viewId);
        if (!payload.remove) {
          if (visibility === "private") state.views.push(view);
          else board.views.push(view);
        }
        if (board.defaultView === viewId && (payload.remove || visibility === "private")) board.defaultView = null;
        if (payload.remove && state.active.viewId === viewId) state.active = { viewId: null };
        if (payload.remove && current.active.viewId === viewId) state.working = state.allTasks ?? baseline;
      } else {
        const incoming = payload.state as BoardPrefs;
        for (const edit of incoming.viewChanges ?? []) {
          const existing = board.views?.find(v => v.id === edit.id);
          if (!existing) throw new ApiError(404, "That shared view is no longer available.", {});
          Object.assign(existing, edit);
        }
        const { viewChanges, ...clean } = incoming;
        state = { ...clean, views: clean.views.map(v => ({ ...v, owner: "local-preview" })) };
      }
      board.seq = ++demoSeq;
      const rev = (saved?.rev ?? 0) + 1;
      demoBoardPrefs.set(String(id), { state, rev });
      return reply(state, rev);
    }
    if (method === "PATCH") {
      demo.boards = demo.boards.map((board) =>
        board.id === id ? { ...board, ...payload, updatedAt: demoNow() } : board,
      );
      return { board: demo.boards.find((board) => board.id === id) };
    }
    if (method === "DELETE") {
      demo.boards = demo.boards.filter((board) => board.id !== id);
      demo.tasks = demo.tasks.filter((task) => task.boardId !== id);
      demo.comments = demo.comments.filter((comment) => comment.taskId !== undefined);
      return { ok: true };
    }
    if (resource === "tasks") {
      if (method === "GET") {
        return {
          tasks: demo.tasks
            .filter((task) => task.boardId === id)
            .sort((left, right) => left.position - right.position || left.createdAt - right.createdAt),
        };
      }
      const board = demo.boards.find((candidate) => candidate.id === id);
      const assignees = Array.isArray(payload.assignees)
        ? payload.assignees.map(String)
        : typeof payload.assignee === "string"
          ? [payload.assignee]
          : [];
      const task: Task = {
        id: demoId("tk"),
        projectId: board?.projectId ?? DEMO_PROJECT.id,
        boardId: String(id),
        title: String(payload.title ?? "New task"),
        description: String(payload.description ?? ""),
        status: String(payload.status ?? "opt_todo"),
        assignee: assignees[0] ?? null,
        assignees,
        fields:
          payload.fields && typeof payload.fields === "object"
            ? (payload.fields as Record<string, unknown>)
            : {},
        position: Number.isSafeInteger(payload.position)
          ? Number(payload.position)
          : demo.tasks.filter((task) => task.boardId === id).length,
        createdBy: "local-preview",
        createdAt: demoNow(),
        updatedAt: demoNow(),
        seq: demoSeq,
      };
      demo.tasks = [...demo.tasks, task];
      return { task };
    }
    if (method === "GET") {
      return { board: demo.boards.find((board) => board.id === id) };
    }
  }

  if (root === "tasks") {
    const task = demo.tasks.find((candidate) => candidate.id === id);
    if (method === "PATCH") {
      demo.tasks = demo.tasks.map((candidate) => {
        if (candidate.id !== id) return candidate;
        const next: Task = { ...candidate, ...payload, updatedAt: demoNow() };
        if (Array.isArray(payload.assignees)) {
          next.assignees = payload.assignees.map(String);
          next.assignee = next.assignees[0] ?? null;
        } else if (payload.assignee !== undefined) {
          next.assignees = typeof payload.assignee === "string" ? [payload.assignee] : [];
          next.assignee = next.assignees[0] ?? null;
        }
        return next;
      });
      return { task: demo.tasks.find((candidate) => candidate.id === id) };
    }
    if (method === "DELETE") {
      demo.tasks = demo.tasks.filter((candidate) => candidate.id !== id);
      return { ok: true };
    }
    if (resource === "comments") {
      if (method === "GET") {
        return { comments: demo.comments.filter((comment) => comment.taskId === id) };
      }
      const comment: Comment = {
        id: demoId("cm"),
        projectId: task?.projectId ?? DEMO_PROJECT.id,
        taskId: String(id),
        author: "local-preview",
        authorKind: "user",
        viaChatId: null,
        body: String(payload.body ?? ""),
        createdAt: demoNow(),
        updatedAt: demoNow(),
        seq: demoSeq,
      };
      demo.comments = [...demo.comments, comment];
      return { comment };
    }
    return { task, comments: demo.comments.filter((comment) => comment.taskId === id) };
  }

  if (root === "comments") {
    if (method === "PATCH") {
      demo.comments = demo.comments.map((comment) =>
        comment.id === id
          ? { ...comment, body: String(payload.body ?? comment.body), updatedAt: demoNow() }
          : comment,
      );
      return { comment: demo.comments.find((comment) => comment.id === id) };
    }
    if (method === "DELETE") {
      demo.comments = demo.comments.filter((comment) => comment.id !== id);
      return { ok: true };
    }
  }

  if (root === "documents") {
    if (method === "PATCH") {
      demo.documents = demo.documents.map((document) =>
        document.id === id
          ? {
              ...document,
              ...payload,
              markdown:
                payload.markdown === undefined
                  ? document.markdown
                  : String(payload.markdown),
              rev: document.rev + 1,
              updatedAt: demoNow(),
            }
          : document,
      );
      return { document: demo.documents.find((document) => document.id === id) };
    }
    if (method === "DELETE") {
      demo.documents = demo.documents.filter((document) => document.id !== id);
      return { ok: true };
    }
    return { document: demo.documents.find((document) => document.id === id) };
  }

  if (root === "brainstorms") {
    const brainstorm = demo.brainstorms.find((candidate) => candidate.id === id);
    if (!brainstorm) return { ok: true };
    if (resource === "ideas") {
      if (method === "GET") {
        return {
          ideas: demo.brainstormIdeas
            .filter((idea) => idea.brainstormId === id)
            .sort((left, right) => left.position - right.position || left.createdAt - right.createdAt),
        };
      }
      if (method === "POST") {
        const idea: BrainstormIdea = {
          id: demoId("bi"),
          projectId: brainstorm.projectId,
          brainstormId: brainstorm.id,
          text: String(payload.text ?? ""),
          position: demoSeq,
          createdAt: demoNow(),
          updatedAt: demoNow(),
          seq: demoSeq,
        };
        demo.brainstormIdeas = [...demo.brainstormIdeas, idea];
        return { idea };
      }
    }
    if (method === "PATCH") {
      demo.brainstorms = demo.brainstorms.map((candidate) =>
        candidate.id === id ? { ...candidate, ...payload, updatedAt: demoNow() } : candidate,
      );
      return { brainstorm: demo.brainstorms.find((candidate) => candidate.id === id) };
    }
    if (method === "DELETE") {
      demo.brainstorms = demo.brainstorms.filter((candidate) => candidate.id !== id);
      demo.brainstormIdeas = demo.brainstormIdeas.filter((idea) => idea.brainstormId !== id);
      return { ok: true };
    }
    return { brainstorm };
  }

  if (root === "ideas") {
    if (method === "PATCH") {
      demo.brainstormIdeas = demo.brainstormIdeas.map((idea) =>
        idea.id === id
          ? {
              ...idea,
              text: payload.text === undefined ? idea.text : String(payload.text),
              position:
                typeof payload.position === "number" ? payload.position : idea.position,
              updatedAt: demoNow(),
            }
          : idea,
      );
      return { idea: demo.brainstormIdeas.find((idea) => idea.id === id) };
    }
    if (method === "DELETE") {
      demo.brainstormIdeas = demo.brainstormIdeas.filter((idea) => idea.id !== id);
      return { ok: true };
    }
    return { ok: true };
  }

  if (root === "roadmaps") {
    const roadmap = demo.roadmaps.find((candidate) => candidate.id === id);
    if (!roadmap) return { ok: true };
    if (resource === "milestones") {
      if (method === "GET") {
        return { milestones: demo.milestones.filter((milestone) => milestone.roadmapId === id) };
      }
      if (method === "POST") {
        const milestone: Milestone = {
          id: demoId("ms"),
          projectId: roadmap.projectId,
          roadmapId: roadmap.id,
          title: String(payload.title ?? "Milestone"),
          description: String(payload.description ?? ""),
          dueDate: typeof payload.dueDate === "string" ? payload.dueDate : null,
          status: payload.status === "done" || payload.status === "active" ? payload.status : "planned",
          position: Number.isSafeInteger(payload.position) ? Number(payload.position) : demoSeq,
          createdAt: demoNow(),
          updatedAt: demoNow(),
          seq: demoSeq,
        };
        demo.milestones = [milestone, ...demo.milestones];
        return { milestone };
      }
    }
    if (method === "PATCH") {
      demo.roadmaps = demo.roadmaps.map((candidate) =>
        candidate.id === id ? { ...candidate, ...payload, updatedAt: demoNow() } : candidate,
      );
      return { roadmap: demo.roadmaps.find((candidate) => candidate.id === id) };
    }
    if (method === "DELETE") {
      demo.roadmaps = demo.roadmaps.filter((candidate) => candidate.id !== id);
      demo.milestones = demo.milestones.filter((milestone) => milestone.roadmapId !== id);
      return { ok: true };
    }
    return { roadmap };
  }

  if (root === "milestones") {
    if (method === "PATCH") {
      demo.milestones = demo.milestones.map((milestone) =>
        milestone.id === id
          ? {
              ...milestone,
              ...payload,
              status:
                payload.status === "done" || payload.status === "active" || payload.status === "planned"
                  ? payload.status
                  : milestone.status,
              updatedAt: demoNow(),
            }
          : milestone,
      );
      return { milestone: demo.milestones.find((milestone) => milestone.id === id) };
    }
    if (method === "DELETE") {
      demo.milestones = demo.milestones.filter((milestone) => milestone.id !== id);
      return { ok: true };
    }
    return { milestone: demo.milestones.find((milestone) => milestone.id === id) };
  }

  if (root === "comments" && method === "DELETE") {
    demo.comments = demo.comments.filter((comment) => comment.id !== id);
    return { ok: true };
  }

  if (root === "invites") {
    if (method === "GET") return { invites: demo.invites };
    return { ok: true };
  }

  return {};
}

const desktopApi = {
  creditsBalance: (): Promise<CreditBalance> =>
    isTauri()
      ? invoke<CreditBalance>("credits_balance")
      : Promise.resolve({ currency: "USD", balance: 12.5, balanceMicros: 12_500_000, enforced: true }),

  appInfo: (): Promise<AppInfo> =>
    isTauri()
      ? invoke<AppInfo>("app_info")
      : Promise.resolve({ version: appVersion, product: "workspace" }),

  authStatus: (): Promise<AuthView> =>
    isTauri() ? invoke<AuthView>("auth_status") : Promise.resolve(demoAuth),

  authLogin: (): Promise<AuthView> =>
    isTauri() ? invoke<AuthView>("auth_login") : Promise.resolve(demoAuth = { signedIn: true, state: "signed_in", email: "you@example.com", name: "You", cloudSync: demoCloudSync }),

  authCancelLogin: (): Promise<AuthView> =>
    isTauri() ? invoke<AuthView>("auth_cancel_login") : Promise.resolve(demoAuth = { signedIn: false, state: "signed_out" }),

  authLogout: (): Promise<AuthView> =>
    isTauri() ? invoke<AuthView>("auth_logout") : Promise.resolve(demoAuth = { signedIn: false, state: "signed_out" }),

  authUseLocally: (local: boolean): Promise<AuthView> =>
    isTauri() ? invoke<AuthView>("auth_use_locally", { local }) : Promise.resolve(demoAuth = { signedIn: false, local, state: local ? "local" : "signed_out" }),

  authRefresh: (): Promise<AuthView> =>
    isTauri() ? invoke<AuthView>("auth_refresh") : Promise.resolve(demoAuth),

  onboardingSettings: async (): Promise<SettingsView> => {
    if (isTauri()) return invoke<SettingsView>("onboarding_settings");
    if (previewParams.get("providerSync") === "error") throw new Error("Could not load your providers. Please try again.");
    if (previewParams.get("byok") === "remote") demoProvider = { id: "example", name: "Example", baseUrl: "https://api.example.test/v1", model: "example-model", hasKey: true };
    return demoSettingsView();
  },

  setModel: (model: string): Promise<SettingsView> => {
    if (isTauri()) return invoke<SettingsView>("set_model", { model });
    demoModel = model;
    return Promise.resolve(demoSettingsView());
  },

  getSettings: (): Promise<SettingsView> =>
    isTauri() ? invoke<SettingsView>("get_settings") : Promise.resolve(demoSettingsView()),

  setTheme: (theme: "light" | "dark"): Promise<SettingsView> => {
    if (!isTauri()) demoTheme = theme;
    return isTauri()
      ? invoke<SettingsView>("set_theme", { theme })
      : Promise.resolve(demoSettingsView());
  },

  /** Share anonymous usage analytics, or stop this product sending them. */
  setAnalyticsEnabled: (enabled: boolean): Promise<SettingsView> => {
    if (!isTauri()) demoAnalyticsEnabled = enabled;
    return isTauri()
      ? invoke<SettingsView>("set_analytics_enabled", { enabled })
      : Promise.resolve(demoSettingsView());
  },

  trackProviderSetup: (...[kind, detail]: ProviderSetupEvent): Promise<void> =>
    isTauri() ? invoke<void>("track_event", { kind, detail: detail ?? null }) : Promise.resolve(),

  setAdvancedMode: (enabled: boolean): Promise<SettingsView> => {
    if (!isTauri()) demoAdvancedMode = enabled;
    return isTauri()
      ? invoke<SettingsView>("set_advanced_mode", { enabled })
      : Promise.resolve(demoSettingsView());
  },

  setCompaction: (
    auto: boolean,
    atPercent: number,
    selfCompact: boolean,
  ): Promise<SettingsView> => {
    if (!isTauri()) {
      demoCompactAuto = auto;
      demoCompactAt = atPercent;
      demoCompactSelf = selfCompact;
    }
    return isTauri()
      ? invoke<SettingsView>("set_compaction", { auto, atPercent, selfCompact })
      : Promise.resolve(demoSettingsView());
  },

  /** The account-wide switch: turning it off here turns it off in Hook too. */
  async setCloudSync(enabled: boolean): Promise<SettingsView> {
    if (!isTauri()) demoCloudSync = enabled;
    return isTauri()
      ? invoke<SettingsView>("set_cloud_sync", { enabled })
      : demoSettingsView();
  },

  async saveProvider(input: {
    id?: string | null;
    name: string;
    baseUrl: string;
    apiKey?: string;
    model: string;
    models?: string[];
  }): Promise<SettingsView> {
    if (!isTauri()) {
      demoProvider = {
        id: input.id ?? "example",
        name: input.name,
        baseUrl: input.baseUrl,
        model: input.model,
        hasKey: true,
        models: input.models ?? [input.model],
      };
      return demoSettingsView();
    }
    return invoke<SettingsView>("save_provider", {
      id: input.id ?? null,
      name: input.name,
      baseUrl: input.baseUrl,
      apiKey: input.apiKey ?? null,
      model: input.model,
      models: input.models ?? null,
    });
  },

  async deleteProvider(id: string): Promise<SettingsView> {
    if (!isTauri()) {
      demoProvider = null;
      return demoSettingsView();
    }
    return invoke<SettingsView>("delete_provider", { id });
  },

  /** Providers other tools on this computer already have saved, for one-click import. */
  providerImports: (): Promise<ProviderImportCandidate[]> =>
    isTauri() ? invoke<ProviderImportCandidate[]>("provider_imports") : Promise.resolve([]),

  /**
   * "Connect with OpenRouter". A window runs the loopback flow: the browser comes
   * back to a local address and `wait` resolves with the key. A page has no
   * loopback, so it uses the headless flow OpenRouter shows a code for.
   */
  async openRouter(): Promise<OpenRouterFlow> {
    if (!isTauri()) return startOpenRouterHeadless();
    const started = await invoke<{ flowId: string; url: string; headless: boolean }>(
      "provider_openrouter_start",
      { headless: false },
    );
    return {
      url: started.url,
      wait: async () => {
        for (;;) {
          const poll = await invoke<{
            status: "pending" | "done" | "error";
            apiKey?: string;
            message?: string;
          }>("provider_openrouter_poll", { flowId: started.flowId });
          if (poll.status === "done") {
            if (poll.apiKey) return poll.apiKey;
            throw new Error(poll.message ?? "OpenRouter sign-in failed.");
          }
          if (poll.status === "error") {
            throw new Error(poll.message ?? "OpenRouter sign-in failed.");
          }
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      },
      cancel: () => {
        void invoke("provider_openrouter_cancel", { flowId: started.flowId });
      },
    };
  },

  async setCustomProvider(
    baseUrl: string,
    apiKey: string,
    model: string,
  ): Promise<SettingsView> {
    if (!isTauri()) demoProvider = { baseUrl, model, hasKey: true };
    return isTauri()
      ? invoke<SettingsView>("set_custom_provider", { baseUrl, apiKey, model })
      : demoSettingsView();
  },

  async clearCustomProvider(): Promise<SettingsView> {
    if (!isTauri()) demoProvider = null;
    return isTauri()
      ? invoke<SettingsView>("clear_custom_provider")
      : demoSettingsView();
  },

  customModels: (
    baseUrl: string,
    apiKey: string,
    providerId?: string | null,
  ): Promise<string[]> =>
    isTauri()
      ? invoke<string[]>("custom_models", {
          baseUrl: baseUrl || null,
          apiKey: apiKey || null,
          providerId: providerId || null,
        })
      : Promise.resolve(["gpt-4o-mini", "gpt-4o", "o3-mini"]),

  syncStatus: (): Promise<SyncView> =>
    isTauri()
      ? invoke<SyncView>("sync_status")
      : Promise.resolve({
          enabled: demoCloudSync,
          available: true,
          reason: demoCloudSync ? null : "off",
          state: demoCloudSync ? "idle" : "off",
          cursor: 0,
          pending: 0,
          lastSyncAt: 0,
          message: null,
        }),

  syncNow: (): Promise<void> =>
    isTauri() ? invoke<void>("sync_now") : Promise.resolve(),

  memoryList: (): Promise<MemoryViewInfo> =>
    isTauri() ? invoke<MemoryViewInfo>("memory_list") : Promise.resolve(demoMemory),

  memorySave: (text: string, pinned: boolean): Promise<MemoryViewInfo> => {
    if (!isTauri()) {
      const now = Date.now();
      demoMemory.entries = [
        {
          id: `mem-${now}`,
          text,
          kind: "user",
          pinned,
          chatId: null,
          createdAt: now,
          updatedAt: now,
          age: "just now",
        },
        ...demoMemory.entries,
      ];
      demoMemory.pinned = demoMemory.entries.filter((entry) => entry.pinned).length;
      return Promise.resolve(demoMemory);
    }
    return invoke<MemoryViewInfo>("memory_save", { text, pinned });
  },

  memoryUpdate: (
    id: string,
    text: string | null,
    pinned: boolean | null,
  ): Promise<MemoryViewInfo> => {
    if (!isTauri()) {
      demoMemory.entries = demoMemory.entries.map((entry) =>
        entry.id === id
          ? {
              ...entry,
              text: text ?? entry.text,
              pinned: pinned ?? entry.pinned,
              updatedAt: Date.now(),
            }
          : entry,
      );
      demoMemory.pinned = demoMemory.entries.filter((entry) => entry.pinned).length;
      return Promise.resolve(demoMemory);
    }
    return invoke<MemoryViewInfo>("memory_update", { id, text, pinned });
  },

  memoryDelete: (id: string): Promise<MemoryViewInfo> => {
    if (!isTauri()) {
      demoMemory.entries = demoMemory.entries.filter((entry) => entry.id !== id);
      demoMemory.pinned = demoMemory.entries.filter((entry) => entry.pinned).length;
      return Promise.resolve(demoMemory);
    }
    return invoke<MemoryViewInfo>("memory_delete", { id });
  },

  memoryClear: (): Promise<MemoryViewInfo> => {
    if (!isTauri()) {
      demoMemory.entries = [];
      demoMemory.pinned = 0;
      return Promise.resolve(demoMemory);
    }
    return invoke<MemoryViewInfo>("memory_clear");
  },

  memorySetEnabled: (enabled: boolean): Promise<MemoryViewInfo> => {
    if (!isTauri()) {
      demoMemory.enabled = enabled;
      return Promise.resolve(demoMemory);
    }
    return invoke<MemoryViewInfo>("memory_set_enabled", { enabled });
  },

  devicesList: (): Promise<DevicesViewInfo> =>
    isTauri()
      ? invoke<DevicesViewInfo>("devices_list")
      : Promise.resolve({
          state: "online",
          message: null,
          selfId: "workspace-preview",
          selfName: "Hook Workspace",
          devices: [],
        }),

  renameDevice: (deviceId: string, name: string): Promise<unknown> =>
    isTauri()
      ? invoke("device_rename", { deviceId, name })
      : Promise.resolve({ deviceId, name }),

  setDeviceRemote: (deviceId: string, allowed: boolean): Promise<unknown> =>
    isTauri()
      ? invoke("device_set_remote", { deviceId, allowed })
      : Promise.resolve({ deviceId, allowed }),

  removeDevice: (deviceId: string): Promise<void> =>
    isTauri() ? invoke<void>("device_remove", { deviceId }) : Promise.resolve(),

  setProjectsDir: (path: string): Promise<SettingsView> =>
    isTauri()
      ? invoke<SettingsView>("set_projects_dir", { path })
      : Promise.resolve(demoSettingsView()),

  deleteSettingsProject: (id: string): Promise<SettingsView> =>
    isTauri()
      ? invoke<SettingsView>("delete_project", { id })
      : Promise.resolve(demoSettingsView()),

  restoreSettingsProject: (id: string): Promise<SettingsView> =>
    isTauri()
      ? invoke<SettingsView>("restore_project", { id })
      : Promise.resolve(demoSettingsView()),

  openPath: (path: string): Promise<void> =>
    isTauri() ? invoke<void>("open_path", { path }) : Promise.resolve(),

  pickImportFile: (vendor: "chatgpt" | "claude"): Promise<string | null> =>
    isTauri()
      ? invoke<string | null>("pick_import_file", { vendor })
      : Promise.resolve(`${vendor}-export.zip`),

  importScan: (path: string): Promise<ImportPreviewInfo> =>
    isTauri()
      ? invoke<ImportPreviewInfo>("import_scan", { path })
      : Promise.resolve({
          source: "chatgpt",
          vendor: "ChatGPT",
          file: path,
          conversations: 0,
          new: 0,
          updated: 0,
          unchanged: 0,
          keptLocal: 0,
          messages: 0,
          warnings: [],
        }),

  importApply: (path: string): Promise<ImportSummaryInfo> =>
    isTauri()
      ? invoke<ImportSummaryInfo>("import_apply", { path })
      : Promise.resolve({
          source: "chatgpt",
          vendor: "ChatGPT",
          imported: 0,
          updated: 0,
          unchanged: 0,
          keptLocal: 0,
          messages: 0,
          chatIds: [],
          warnings: [],
        }),

  pickFolder: (title?: string): Promise<string | null> =>
    isTauri()
      ? invoke<string | null>("pick_folder", { title: title ?? null })
      : Promise.resolve("C:/Users/you/Documents/Hook/site"),

  pickExtensionSource: (kind: "folder" | "archive"): Promise<string | null> =>
    isTauri()
      ? invoke<string | null>("pick_extension_source", { kind })
      : Promise.resolve(null),

  installExtension: (path: string): Promise<SettingsView> =>
    isTauri()
      ? invoke<SettingsView>("install_extension", { path })
      : Promise.resolve(demoSettingsView()),

  setExtensionEnabled: (id: string, enabled: boolean): Promise<SettingsView> =>
    isTauri()
      ? invoke<SettingsView>("set_extension_enabled", { id, enabled })
      : Promise.resolve(demoSettingsView()),

  removeExtension: (id: string): Promise<SettingsView> =>
    isTauri()
      ? invoke<SettingsView>("remove_extension", { id })
      : Promise.resolve(demoSettingsView()),

  setExtensionSetting: (
    id: string,
    key: string,
    value: unknown,
  ): Promise<SettingsView> =>
    isTauri()
      ? invoke<SettingsView>("set_extension_setting", { id, key, value })
      : Promise.resolve(demoSettingsView()),

  checkUpdate: (): Promise<UpdateInfoLike> =>
    isTauri()
      ? invoke<UpdateInfoLike>("check_update")
      : Promise.resolve({
          current: appVersion,
          latest: appVersion,
          minimum: "0.0.0",
          channel: "direct",
          available: false,
        }),

  installUpdate: (): Promise<void> =>
    isTauri() ? invoke<void>("install_update") : Promise.resolve(),

  openStoreUpdate: (): Promise<void> =>
    isTauri() ? invoke<void>("open_store_update") : Promise.resolve(),

  // ג”€ג”€ Workspace ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€ג”€
  projects: () => call<{ projects: Project[] }>("GET", "/projects"),
  moveTreeItem: (projectId: string, item: { kind: TreeKind; id: string }, parentId: string | null, beforeId: string | null) =>
    call<{ changes: import("./types").Change[] }>("PATCH", `/projects/${projectId}/tree`, { ...item, parentId, beforeId }),
  createProject: (name: string, description = "") =>
    call<{ project: Project }>("POST", "/projects", { name, description }),
  updateProject: (id: string, patch: { name?: string; description?: string }) =>
    call<{ project: Project }>("PATCH", `/projects/${id}`, patch),
  deleteProject: (id: string) => call<{ ok: true }>("DELETE", `/projects/${id}`),

  folders: (projectId: string) =>
    call<{ folders: Folder[] }>("GET", `/projects/${projectId}/folders`),
  createFolder: (projectId: string, name: string, parentId: string | null = null) =>
    call<{ folder: Folder }>("POST", `/projects/${projectId}/folders`, { name, parentId }),
  updateFolder: (
    id: string,
    patch: { name?: string; parentId?: string | null; position?: number },
  ) => call<{ folder: Folder }>("PATCH", `/folders/${id}`, patch),
  deleteFolder: (id: string) => call<{ ok: true }>("DELETE", `/folders/${id}`),

  boards: (projectId: string) =>
    call<{ boards: Board[] }>("GET", `/projects/${projectId}/boards`),
  board: (id: string) => call<{ board: Board }>("GET", `/boards/${id}`),
  createBoard: (
    projectId: string,
    name: string,
    folderId: string | null = null,
    options: { description?: string; columns?: Column[]; view?: "table" | "board" } = {},
  ) =>
    call<{ board: Board }>("POST", `/projects/${projectId}/boards`, {
      name,
      folderId,
      ...options,
    }),
  updateBoard: (
    id: string,
    patch: Partial<
      Pick<Board, "name" | "description" | "folderId" | "columns" | "view" | "views" | "defaultView">
    >,
  ) => call<{ board: Board }>("PATCH", `/boards/${id}`, patch),
  deleteBoard: (id: string) => call<{ ok: true }>("DELETE", `/boards/${id}`),
  boardPrefs: (id: string) =>
    call<BoardPrefsResponse>("GET", `/boards/${id}/prefs?views=2`),
  saveBoardPrefs: (id: string, state: BoardPrefs, rev: number) =>
    call<BoardPrefsResponse>("PATCH", `/boards/${id}/prefs`, { state, rev }),
  updateBoardView: (boardId: string, viewId: string, patch: { visibility?: "private" | "project"; name?: string; remove?: boolean }, rev: number) =>
    call<BoardPrefsResponse>("PATCH", `/boards/${boardId}/views/${viewId}`, { ...patch, rev }),
  userPrefs: () => call<WorkspaceUserPrefs>("GET", "/me/prefs"),
  saveUserPrefs: (weekStart: WeekStart) =>
    call<WorkspaceUserPrefs>("PATCH", "/me/prefs", { weekStart }),

  tasks: (boardId: string) =>
    call<{ tasks: Task[] }>("GET", `/boards/${boardId}/tasks`),
  task: (id: string) =>
    call<{ task: Task; comments: Comment[] }>("GET", `/tasks/${id}`),
  createTask: (
    boardId: string,
    task: {
      title: string;
      description?: string;
      status?: string;
      assignee?: string | null;
      assignees?: string[];
      fields?: Record<string, unknown>;
      position?: number;
    },
  ) => call<{ task: Task }>("POST", `/boards/${boardId}/tasks`, task),
  updateTask: (id: string, patch: Partial<Task>) =>
    call<{ task: Task }>("PATCH", `/tasks/${id}`, patch),
  deleteTask: (id: string) => call<{ ok: true }>("DELETE", `/tasks/${id}`),

  comments: (taskId: string) =>
    call<{ comments: Comment[] }>("GET", `/tasks/${taskId}/comments`),
  addComment: (taskId: string, body: string) =>
    call<{ comment: Comment }>("POST", `/tasks/${taskId}/comments`, { body }),
  editComment: (id: string, body: string) =>
    call<{ comment: Comment }>("PATCH", `/comments/${id}`, { body }),
  deleteComment: (id: string) => call<{ ok: true }>("DELETE", `/comments/${id}`),

  documents: (projectId: string) =>
    call<{ documents: DocumentMeta[] }>("GET", `/projects/${projectId}/documents`),
  document: (id: string) =>
    call<{ document: DocumentMeta }>("GET", `/documents/${id}`),
  createDocument: (
    projectId: string,
    document: { title: string; markdown?: string; folderId?: string | null },
  ) => call<{ document: DocumentMeta }>("POST", `/projects/${projectId}/documents`, document),
  /** `baseRev` makes a stale write a conflict instead of an overwrite. */
  /**
   * `baseRev` makes a stale write a conflict instead of an overwrite. The
   * current copy comes back with it, so the editor can offer a choice.
   */
  async saveDocument(
    id: string,
    patch: {
      title?: string;
      markdown?: string;
      baseRev?: number;
      folderId?: string | null;
    },
  ): Promise<{ document: DocumentMeta | null; conflict: DocumentMeta | null }> {
    try {
      const result = await call<{ document: DocumentMeta }>("PATCH", `/documents/${id}`, patch);
      return { document: result.document, conflict: null };
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        const current = (error.body as { document?: DocumentMeta })?.document ?? null;
        return { document: null, conflict: current };
      }
      throw error;
    }
  },
  deleteDocument: (id: string) => call<{ ok: true }>("DELETE", `/documents/${id}`),

  roadmaps: (projectId: string) =>
    call<{ roadmaps: Roadmap[] }>("GET", `/projects/${projectId}/roadmaps`),
  roadmap: (id: string) => call<{ roadmap: Roadmap }>("GET", `/roadmaps/${id}`),
  createRoadmap: (
    projectId: string,
    roadmap: { name: string; description?: string; folderId?: string | null },
  ) => call<{ roadmap: Roadmap }>("POST", `/projects/${projectId}/roadmaps`, roadmap),
  updateRoadmap: (id: string, patch: Partial<Roadmap>) =>
    call<{ roadmap: Roadmap }>("PATCH", `/roadmaps/${id}`, patch),
  deleteRoadmap: (id: string) => call<{ ok: true }>("DELETE", `/roadmaps/${id}`),
  brainstorms: (projectId: string) =>
    call<{ brainstorms: Brainstorm[] }>("GET", `/projects/${projectId}/brainstorms`),
  brainstormIdeas: (projectId: string) =>
    call<{ ideas: BrainstormIdea[] }>("GET", `/projects/${projectId}/brainstorm-ideas`),
  brainstorm: (id: string) =>
    call<{ brainstorm: Brainstorm }>("GET", `/brainstorms/${id}`),
  createBrainstorm: (
    projectId: string,
    brainstorm: { name: string; description?: string; folderId?: string | null },
  ) => call<{ brainstorm: Brainstorm }>("POST", `/projects/${projectId}/brainstorms`, brainstorm),
  updateBrainstorm: (id: string, patch: Partial<Brainstorm>) =>
    call<{ brainstorm: Brainstorm }>("PATCH", `/brainstorms/${id}`, patch),
  deleteBrainstorm: (id: string) => call<{ ok: true }>("DELETE", `/brainstorms/${id}`),
  createBrainstormIdea: (brainstormId: string, text: string) =>
    call<{ idea: BrainstormIdea }>("POST", `/brainstorms/${brainstormId}/ideas`, { text }),
  updateBrainstormIdea: (id: string, patch: { text?: string; position?: number }) =>
    call<{ idea: BrainstormIdea }>("PATCH", `/ideas/${id}`, patch),
  deleteBrainstormIdea: (id: string) =>
    call<{ ok: true }>("DELETE", `/ideas/${id}`),
  milestones: (projectId: string) =>
    call<{ milestones: Milestone[] }>("GET", `/projects/${projectId}/milestones`),
  milestone: (id: string) => call<{ milestone: Milestone }>("GET", `/milestones/${id}`),
  roadmapsMilestones: (roadmapId: string) =>
    call<{ milestones: Milestone[] }>("GET", `/roadmaps/${roadmapId}/milestones`),
  createMilestone: (
    roadmapId: string,
    milestone: {
      title: string;
      description?: string;
      dueDate?: string | null;
      status?: Milestone["status"];
      position?: number;
    },
  ) => call<{ milestone: Milestone }>("POST", `/roadmaps/${roadmapId}/milestones`, milestone),
  updateMilestone: (id: string, patch: Partial<Milestone>) =>
    call<{ milestone: Milestone }>("PATCH", `/milestones/${id}`, patch),
  deleteMilestone: (id: string) => call<{ ok: true }>("DELETE", `/milestones/${id}`),

  members: (projectId: string) =>
    call<{ members: Member[]; pending: Invite[] }>("GET", `/projects/${projectId}/members`),
  invite: (projectId: string, email: string, role: string) =>
    call<{ invite: Invite }>("POST", `/projects/${projectId}/invites`, { email, role }),
  setRole: (projectId: string, subject: string, role: string) =>
    call<{ member: Member }>("PATCH", `/projects/${projectId}/members/${subject}`, { role }),
  removeMember: (projectId: string, subject: string) =>
    call<{ ok: true }>("DELETE", `/projects/${projectId}/members/${subject}`),
  transferOwnership: (projectId: string, subject: string) =>
    call<{ ok: true }>("POST", `/projects/${projectId}/owner`, { subject }),

  invites: () => call<{ invites: Invite[] }>("GET", "/invites"),
  acceptInvite: (id: string) => call<{ ok: true }>("POST", `/invites/${id}/accept`, {}),
  declineInvite: (id: string) => call<{ ok: true }>("POST", `/invites/${id}/decline`, {}),

  changes: (since: number, limit = 200) =>
    call<ChangesPage>("GET", `/changes?since=${since}&limit=${limit}`),
};

/**
 * A browser's answer for the calls a window would make.
 *
 * Every method on `api` is an `invoke` in a window and demo data in a plain
 * page. A web build installs a real implementation here instead, and the same
 * components then talk to the account's HTTP API. A method left out keeps the
 * demo's answer, which is what lets this land without answering every call at
 * once ג€” and what keeps `pnpm workspace:web` working as the mock it always was.
 */
export type WebApi = { [K in keyof typeof desktopApi]?: (typeof desktopApi)[K] };

let webApi: WebApi | null = null;

export function setWebApi(next: WebApi | null): void {
  webApi = next;
}

/**
 * The calls that are not on `api`: events, and the two picture operations that
 * are `invoke`-only because the bytes never leave this computer in a desktop
 * build. In a tab they are HTTP against the account, and the two functions keep
 * their signatures so a document drawn in either place resolves its
 * `hook:picture/pic_ג€¦` the same way.
 */
export interface WebHooks {
  /**
   * The account's workspace API, one authenticated call. This is the seam that
   * makes every `call()` above reach the real service: forty-odd endpoints are
   * declared on `api`, and re-implementing each of them for a page is how a web
   * build ends up silently missing the ones nobody tested.
   */
  request?: (
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body: unknown,
  ) => Promise<{ status: number; body: unknown }>;
  authEvents?: (callback: (view: AuthView) => void) => () => void;
  pictureDataUrl?: (pictureId: string) => Promise<string | undefined>;
  pictureUpload?: (projectId: string, dataUrl: string) => Promise<StoredPicture>;
}

let webHooks: WebHooks | null = null;

export function setWebHooks(next: WebHooks | null): void {
  webHooks = next;
}

/**
 * The window's backend, or the browser's.
 *
 * A `Proxy` rather than a second object: the method list is long and grows with
 * every endpoint, and two lists is how a desktop call ends up missing from the
 * web. `isTauri()` still decides in a window, so nothing below changes for the
 * desktop.
 */
export const api: typeof desktopApi = new Proxy(desktopApi, {
  get(target, key, receiver) {
    if (webApi && !isTauri()) {
      const answer = (webApi as Record<PropertyKey, unknown>)[key];
      if (typeof answer === "function") return answer;
    }
    return Reflect.get(target, key, receiver);
  },
});

/** Account changes also arrive as events: sign-in completes in the background. */
export function onAuthEvent(callback: (view: AuthView) => void): () => void {
  if (webHooks?.authEvents && !isTauri()) return webHooks.authEvents(callback);
  if (!isTauri()) return () => {};
  const pending = listen<AuthView>("hook://auth", (event) => callback(event.payload));
  return () => {
    void pending.then((off) => off()).catch(() => {});
  };
}

/** Import progress from the backend while a ChatGPT/Claude export is written. */
export function onImportEvent(
  listener: (event: ImportProgressInfo) => void,
): () => void {
  if (!isTauri()) return () => {};
  const pending = listen<ImportProgressInfo>("hook://import", (event) =>
    listener(event.payload),
  );
  return () => {
    void pending.then((off) => off()).catch(() => {});
  };
}

/** The relay pushes the machine list as machines connect and rename. */
export function onDevicesEvent(
  listener: (view: DevicesViewInfo) => void,
): () => void {
  if (!isTauri()) return () => {};
  const pending = listen<DevicesViewInfo>("hook://devices", (event) =>
    listener(event.payload),
  );
  return () => {
    void pending.then((off) => off()).catch(() => {});
  };
}

/** A completed agent write invalidates Workspace's existing changes feed. */
export function onWorkspaceChange(callback: () => void): () => void {
  if (!isTauri()) {
    window.addEventListener("hook://workspace-changed", callback);
    return () => window.removeEventListener("hook://workspace-changed", callback);
  }
  const pending = listen<{ chatId: string }>("hook://workspace-changed", () => callback());
  return () => {
    void pending.then((off) => off()).catch(() => {});
  };
}

/** Open an http(s) URL in the system browser. */
export async function openExternal(url: string): Promise<void> {
  if (!isTauri()) {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  await invoke("open_url", { url });
}

/** A picture Hook holds, named the way every product names one. */
export interface StoredPicture {
  id: string;
  mime: string;
  width: number;
  height: number;
  bytes: number;
}

/**
 * A picture by id, as a data URL. This machine first, then the document's
 * project on the account ג€” the same call every surface that draws a document
 * makes (`setPictureLoader` in @hook/markdown).
 */
export async function pictureDataUrl(pictureId: string): Promise<string | undefined> {
  if (webHooks?.pictureDataUrl && !isTauri()) return webHooks.pictureDataUrl(pictureId);
  if (!isTauri()) return undefined;
  try {
    return await invoke<string>("picture_data_url", { pictureId });
  } catch {
    // A picture that is not here and not in the account is drawn as its
    // caption; a promise rejected into a render would only break the page.
    return undefined;
  }
}

/**
 * Store a picture in a project and answer its id. The Markdown then carries
 * `hook:picture/pic_ג€¦`, never the bytes: a document stays the size of text.
 */
export async function pictureUpload(
  projectId: string,
  dataUrl: string,
): Promise<StoredPicture> {
  if (webHooks?.pictureUpload && !isTauri()) return webHooks.pictureUpload(projectId, dataUrl);
  if (!isTauri()) throw new Error("Adding pictures needs the Hook app.");
  return invoke<StoredPicture>("picture_upload", { projectId, dataUrl });
}

/** The answer to "export this window as a PDF". Mirrors `PdfExport` in hook-core. */
export interface PdfExport {
  /** The file that was written, when one was. */
  path: string | null;
  /**
   * Whether this build writes the PDF itself. False means there is no silent
   * writer here (a browser, or a platform without one), so the caller prints
   * through the system dialog instead.
   */
  direct: boolean;
}

/**
 * Write the page the window is showing to a PDF the person names.
 *
 * The page is what prints, not what is being edited: the caller puts the
 * document on the sheet first (`pdf.ts`), the print stylesheet decides the
 * rest, and `page` is the paper ג€” one page's width, and its height when the
 * sheet is one page as tall as the document (margins included, in inches).
 * `heightIn: null` leaves the height to the writer, which is what a document
 * laid out as pages wants: the paper is a fixed size and its own breaks cut it.
 */
export async function exportPdf(
  suggestedName: string,
  page: { widthIn: number; heightIn: number | null },
): Promise<PdfExport> {
  if (!isTauri()) return { path: null, direct: false };
  return invoke<PdfExport>("export_pdf", {
    suggestedName,
    pageWidth: page.widthIn,
    pageHeight: page.heightIn,
  });
}

/** One orientation run, as a base64 PDF, for a document that mixes sheets. */
export async function exportPdfBytes(
  page: { widthIn: number; heightIn: number },
): Promise<string> {
  if (!isTauri()) throw new Error("This platform cannot write a PDF without the print dialog.");
  return invoke<string>("export_pdf_bytes", {
    pageWidth: page.widthIn,
    pageHeight: page.heightIn,
  });
}

/** Save the PDF the renderer merged from several orientation runs. */
export async function savePdfBytes(suggestedName: string, data: string): Promise<PdfExport> {
  if (!isTauri()) throw new Error("This platform cannot write a PDF without the print dialog.");
  return invoke<PdfExport>("save_pdf_bytes", { suggestedName, data });
}
