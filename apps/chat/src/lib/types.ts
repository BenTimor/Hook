export type Role =
  | "user"
  | "assistant"
  | "system"
  | "tool"
  | "compaction"
  | "picture"
  | "question";
export type MessageStatus =
  | "complete"
  | "streaming"
  | "error"
  | "aborted"
  // A reply cut off before it finished, with its finished rounds in the chat:
  // the one status a Continue resumes from.
  | "interrupted"
  // The four states of a `role: "question"` message: the only one that takes an
  // answer is `waiting`, and only while a turn is parked on it.
  | "waiting"
  | "answered"
  | "declined"
  | "expired";

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  /** Input tokens of the turn's last round: how large the context was. */
  contextTokens?: number;
  /** Milliseconds the provider's streams were live during the turn. */
  streamMs?: number;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

// The picture shape is shared with the surface that draws it, so the strip and
// the lightbox cannot disagree about what an attachment is.
export type { ChatAttachment as Attachment, JobView } from "@hook/chat";
import type { ChatAttachment as Attachment } from "@hook/chat";
// A file or folder a message points the agent at: the same shape the composer
// stages and the thread draws.
export type { ChatPath as MessagePath, PathKind } from "@hook/chat";
import type { ChatPath as MessagePath } from "@hook/chat";
import type { ChatQuestionnaire, JobView } from "@hook/chat";

/** A picture the user has staged in the composer, before sending. */
export interface DraftImage {
  id: string;
  dataUrl: string;
  width: number;
  height: number;
}

export interface Message {
  id: string;
  role: Role;
  content: string;
  reasoning?: string;
  createdAt: number;
  status: MessageStatus;
  error?: string;
  usage?: Usage;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  /** Internal bookkeeping: tool traffic and agent events. Never rendered. */
  hidden?: boolean;
  attachments?: Attachment[];
  /** Files and folders this message points the agent at. */
  paths?: MessagePath[];
  /** Set on `role: "compaction"`: what the summary folded away. */
  compaction?: Compaction;
  /** Set on `role: "question"`: what the agent asked, and the answer. */
  question?: ChatQuestionnaire;
}

// The question shape is shared with the surface that draws it, so the card and
// the message cannot disagree about what a question is.
export type {
  ChatQuestion as Question,
  ChatQuestionAnswer as QuestionAnswer,
  ChatQuestionAnswers as QuestionAnswers,
  ChatQuestionnaire as QuestionCard,
  ChatQuestionOption as QuestionOption,
} from "@hook/chat";

/** What one compaction folded: the summary itself is the message's content. */
export interface Compaction {
  /** Messages folded into the summary; `0` when the engine keeps the count. */
  messages: number;
  tokensBefore: number;
  tokensAfter: number;
  /** `agent` when the conversation folded itself with `context.compact`;
   * `user` when the person asked for the fold with /compact. */
  by?: "agent" | "user";
}

/** One command the composer may offer (advanced mode only). */
export interface SlashCommand {
  name: string;
  summary: string;
  usage: string;
  /** `"any"` or `"coding"`. */
  scope?: string;
}

export interface ChatMeta {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  pinned: boolean;
  pinnedAt?: number;
  messageCount: number;
  preview: string;
  /** "chatgpt" or "claude" when this chat came from an import. */
  source?: string;
  /** The conversation id at the source. */
  sourceId?: string;
  /** The source's own updatedAt at the last import. */
  sourceUpdatedAt?: number;
  /**
   * "coding" when the user talks to a coding agent directly instead of the
   * chat agent. Such a chat is local to this computer and only shown while
   * advanced mode is on.
   */
  kind?: "coding";
  /** The folder a coding agent works in. */
  projectPath?: string;
  /** The engine session this coding chat continues. */
  sessionId?: string;
  /** The machine that owns a direct coding chat. */
  deviceId?: string;
  /** The account's display name for that machine. */
  deviceName?: string;
  /** True on a cached copy: the original is on `deviceId`, not here. */
  remote?: boolean;
  /** The owner's last state, for a cached copy. */
  stubState?: "idle" | "running" | "needs_input" | "error" | string;
  /** The model this conversation answers with, as `provider/model`. */
  model?: string;
  /** The thinking level it asks for, or absent for the model's own default. */
  thinking?: string;
}

/** What a host offers as a place to start a direct coding chat. */
export interface RemoteProject {
  project: string;
  description?: string | null;
  git?: boolean;
}

/** One folder on a host, as `remote_folders` lists it. */
export interface RemoteFolder {
  name: string;
  path: string;
  /** This machine has it starred, so the picker draws a filled star. */
  pinned?: boolean;
}

/**
 * One level of a host's folders. `path` is null at the top, where the entries
 * are the folders starred on that machine followed by the places browsing
 * starts from: home, the projects folder, the drives.
 */
export interface RemoteFolders {
  path: string | null;
  parent: string | null;
  entries: RemoteFolder[];
  /** The level held more folders than one answer may carry. */
  truncated: boolean;
}

/** Where a remote coding chat should start on its host. */
export interface RemoteTarget {
  project?: string;
  folder?: string;
}

export interface Chat {
  meta: ChatMeta;
  messages: Message[];
}

/**
 * What opening a conversation answers with (`open_chat`): its meta and the
 * newest page of the rows this machine holds. `ordered: false` means only the
 * meta is local so far — the rows arrive as a `hook://chat-rows` event.
 */
export interface ChatView {
  meta: ChatMeta;
  messages: Message[];
  /** Older rows exist than the ones here, to be read with `chat_before`. */
  hasMoreBefore: boolean;
  /** The chat's server revision this copy is based on. */
  rev: number;
  orderRev: number;
  /** The local order is the whole order, not just a page of it. */
  ordered: boolean;
}

/** A page of older history, read backwards from an anchor message. */
export interface ChatPage {
  messages: Message[];
  hasMoreBefore: boolean;
}

/**
 * The persisted rows of one chat that changed (`hook://chat-rows`): a turn's
 * rows, a steered message, a question card, a fold, a rename, a delta from
 * another device, or the window of a chat that had none here yet. Without
 * `order` the rows are merged by id; with it, the order is the chat's whole
 * order and the rows here are the ones on screen that it names.
 */
export interface ChatRowsEvent {
  chatId: string;
  rows: Message[];
  /** Rows that no longer exist. */
  removed: string[];
  order?: string[];
  meta?: ChatMeta;
}

/**
 * How full a conversation's context window is, for the meter under the thread:
 * the tokens the next request would carry and the window they are measured
 * against, with where automatic folding happens.
 */
export interface ChatContextView {
  usedTokens: number;
  windowTokens: number;
  thresholdPercent: number;
  auto: boolean;
}

export interface SearchHit {
  chat: ChatMeta;
  snippet: string;
}

export interface AppInfo {
  version: string;
  /** Which desktop product this backend serves: "chat" or "workspace". */
  product?: "chat" | "workspace";
}

/** What the release index says about this build. */
export interface UpdateInfo {
  current: string;
  latest: string;
  minimum: string;
  /**
   * direct = Hook installs it; store = Microsoft Store installs it;
   * manual = this platform has no in-app installer (the macOS build today).
   */
  channel: "direct" | "store" | "manual";
  /** A newer build exists. */
  available: boolean;
  /** The running build is below the supported floor and must update. */
  required: boolean;
  notes: string | null;
  builtAt: string | null;
  commit: string | null;
  size: number | null;
}

/** Reporting inappropriate AI output (Microsoft Store policy 11.16). */
export type ReportReason =
  | "harmful"
  | "sexual"
  | "violence"
  | "hate"
  | "other";

export interface ReportMessage {
  role: "user" | "assistant";
  content: string;
}

export interface ReportRequest {
  chatId: string;
  messageId: string;
  reason: ReportReason;
  note: string | null;
  content: string;
  /** Null unless the user ticks "include the whole conversation". */
  transcript: ReportMessage[] | null;
}

/**
 * Reporting something a person wrote, seen through a preview. A task's comments
 * are other people's words, so this is a separate shape from an AI report: the
 * entity is what identifies it, not a message in the conversation.
 */
export interface ContentReport {
  chatId: string;
  target: {
    kind: "task" | "document" | "board";
    id: string;
    projectId?: string;
    title: string;
  };
  reason: ReportReason;
  note: string | null;
  content: string;
}

/** Conversation and project sync, as shown in Settings. */
export interface SyncView {
  /** The engine is actually syncing. */
  enabled: boolean;
  /** The account has a sync engine and a token. */
  available: boolean;
  /** Why sync is off: the account's switch, or no account at all. */
  reason: "off" | null;
  state: "off" | "idle" | "syncing" | "error";
  cursor: number;
  pending: number;
  lastSyncAt: number;
  message: string | null;
}

export interface SyncEvent {
  chats: boolean;
  /** The chats whose meta changed. Their rows arrive as `hook://chat-rows`. */
  ids: string[];
  projects: boolean;
  /** Memories arrived from another computer. */
  memory?: boolean;
  /** The personal model endpoint arrived from another computer. */
  settings?: boolean;
  at: number;
}

/** One machine the account knows, merged with its live connection state. */
export interface DeviceView {
  id: string;
  name: string;
  kind: "desktop" | "headless" | "mobile" | string;
  platform: string | null;
  arch: string | null;
  appVersion: string | null;
  product: string | null;
  canHost: boolean;
  online: boolean;
  hostOnline: boolean;
  role: string;
  remoteAllowed: boolean;
  lastSeen: string | null;
  capabilities: Record<string, unknown> | null;
  specs: { cpuCores?: number; projects?: number } | null;
}

/** Who is running a conversation's turn now, as the account's lease says. */
export interface TurnView {
  chatId: string;
  /** The machine holding the lease, or null when nobody is. */
  ownerDevice: string | null;
  /** The process on that machine holding the lease (null for an older client). */
  ownerInstance?: string | null;
  ownerName: string | null;
  epoch: number | null;
  live: boolean;
  /** This device is the one running it (or no lease is held at all). */
  mine: boolean;
}

/** The relay's view: whether this device is connected, and the account's machines. */
export interface DevicesView {
  state: "signedOut" | "connecting" | "online" | "refused" | "offline";
  message: string | null;
  error: string | null;
  selfId: string;
  selfName: string;
  devices: DeviceView[];
}

/** Download progress for an in-app update. */
export interface UpdateEvent {
  phase: "downloading" | "installing";
  received: number;
  total: number | null;
}

/** Desktop sign-in state. `pending` carries the code shown in the login window. */
export interface AuthView {
  signedIn: boolean;
  state: "signed_out" | "pending" | "signed_in" | "local";
  email: string | null;
  name: string | null;
  userCode: string | null;
  verificationUrl: string | null;
  message: string | null;
  /** A label from the account service. Nothing gates on it. */
  plan: string | null;
  /** The account-wide cloud-sync switch. Null until the first account check. */
  cloudSync: boolean | null;
  /**
   * This computer runs without an account: no sync and no relay. Its only
   * request to hookcode.io is the anonymous usage-analytics event, unless that
   * is switched off in Settings › Data & Sync. `signedIn` stays false — there
   * is nobody to sign in — and every surface reads this to say "sign in to
   * sync" instead of showing a login screen the user already skipped.
   */
  local: boolean;
}

/** A code project: a folder on this computer, not a Workspace project. */
export interface Project {
  /** Stable account id; the folder name and path are local to this machine. */
  id: string;
  name: string;
  path: string;
  description: string;
  createdAt: number;
  updatedAt: number;
  isGit: boolean;
}

/** A project removed in the last seven days, with the day its copy goes. */
export interface TrashedProject {
  id: string;
  name: string;
  description: string;
  path: string;
  deletedAt: number;
  expiresAt: number;
  /** False when only the project's git history on the account is left. */
  hasFolder: boolean;
}

/** A model endpoint the user brought themselves, for this product only. */
export interface CustomProvider {
  /** The id a chat names it by, e.g. `groq`. */
  id: string;
  /** What the picker shows: the name given to it, else the host. */
  name: string;
  /** Base URL or full endpoint, as entered. */
  baseUrl: string;
  model: string;
  /** A key is stored on this computer. The key itself never reaches the window. */
  hasKey: boolean;
  /** The model list the endpoint answered last time. */
  models: string[];
}

/** One model Hook's service sells, from `GET /api/providers`. */
export interface CatalogueModel {
  id: string;
  name: string;
  /** `provider/model`, the ref a chat stores and a request sends. */
  ref: string;
  context: number;
  maxOutput: number;
  vision: boolean;
  /** USD per 1M tokens. Both rates travel; the window says which applies. */
  pricing: {
    peak?: { input: number; cachedInput?: number; output: number };
    offPeak?: { input: number; cachedInput?: number; output: number };
  } | null;
}

export interface CatalogueProvider {
  id: string;
  name: string;
  pricing: { capturedAt: string | null; source: string | null; note: string | null };
  models: CatalogueModel[];
}

/** What Hook's service can serve, and what each model costs. */
export interface ModelCatalogue {
  currency: "USD";
  default: string | null;
  providers: CatalogueProvider[];
  /**
   * The account has no credits, so Hook's own models are withheld: an option
   * that cannot be paid for is a trap, not a choice. `providers` is empty in
   * that case, and the composer tells the reader to add their own.
   */
  creditsRequired?: boolean;
}

/** Prepaid credits, shown in USD. */
export interface CreditBalance {
  currency: "USD";
  /** The exact number, in micro-USD. */
  balanceMicros: number;
  /** The same number in dollars, for display. */
  balance: number;
  /** Whether a short balance refuses a request on this deployment. */
  enforced: boolean;
}

/** One tool an extension contributes. */
export interface ExtensionTool {
  name: string;
  label: string;
  description: string;
}

/** One slash command an extension contributes. */
export interface ExtensionCommand {
  name: string;
  description: string;
  usage: string;
}

/** An installed extension as Settings lists it. */
export interface InstalledExtension {
  id: string;
  name: string;
  version: string;
  description: string;
  enabled: boolean;
  permissions: string[];
  tools: ExtensionTool[];
  commands: ExtensionCommand[];
  hooks: string[];
  settingsSchema: Record<string, unknown> | null;
  settings: Record<string, unknown>;
  status: string | null;
  error: string | null;
  warnings: string[];
  /** Where Hook keeps the installed copy on this computer. */
  directory: string;
}

export interface SettingsView {
  projectsDir: string;
  projects: Project[];
  /** Projects removed in the last seven days, recoverable until `expiresAt`. */
  trashed: TrashedProject[];
  /** Thinking, tool calls and the coding-agent inspector are shown. */
  advancedMode: boolean;
  /** Long conversations are folded automatically. */
  compactAuto: boolean;
  /** The share of the context window that triggers it, as a whole percentage. */
  compactAtPercent: number;
  /** The agent may fold its own context during a long run. */
  compactSelf: boolean;
  /** This product's palette: `light` or `dark`. */
  theme: "light" | "dark";
  /** Share anonymous usage analytics with Hook. Device-local; on by default. */
  analyticsEnabled: boolean;
  /** `free`, `plus` or `pro`. Null on a local preview build. */
  plan: string | null;
  /** The account-wide cloud-sync switch. */
  cloudSync: boolean;
  /** The provider this product uses instead of Hook's own, if any. */
  customProvider: CustomProvider | null;
  /** Every model endpoint this computer knows. */
  providers: CustomProvider[];
  /** The model new chats and coding agents start with, as `provider/model`. */
  model: string | null;
  /** The thinking level new chats start with, or null for the model's default. */
  thinking: string | null;
  /** Installed extensions and their permissions. */
  extensions: InstalledExtension[];
}

export type MemoryKind = "user" | "feedback" | "project" | "reference";

/** One thing the chat remembers about the user. */
export interface MemoryEntry {
  id: string;
  text: string;
  kind: MemoryKind;
  /** In every chat without being asked for. */
  pinned: boolean;
  /** The conversation it came from, when it came from one. */
  chatId: string | null;
  createdAt: number;
  updatedAt: number;
  /** Plain words for the UI: "3 days ago". */
  age: string;
}

export interface MemoryView {
  /** Built into this build and not switched off by the user. */
  enabled: boolean;
  /** The build has memory at all; the toggle is hidden when it does not. */
  available: boolean;
  entries: MemoryEntry[];
  pinned: number;
  maxPinned: number;
  maxEntries: number;
}

export type PlanStepStatus = "pending" | "active" | "done";

/** One item of the checklist the user watches while a coding agent works. */
export interface PlanStep {
  title: string;
  status: PlanStepStatus;
  /** Epoch ms when this step was first seen in progress. */
  startedAt?: number;
  /** Epoch ms when this step crossed into done. */
  finishedAt?: number;
}

/** The UI-facing shape of a coding-agent run. */
export interface AgentSummary {
  id: string;
  chatId: string;
  title: string;
  project: string;
  state: string;
  steps: number;
  plan: PlanStep[];
  /** What the checklist is for, in the agent's own words. It heads the card. */
  planTitle?: string;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
  error?: string;
  waiting: boolean;
  /** The user talks to this agent directly in its own chat. */
  direct: boolean;
  /** The machine that owns the run. */
  deviceId?: string;
  deviceName?: string;
}

export interface AgentsOverview {
  working: number;
  live: number;
  agents: AgentSummary[];
}

/** One entry in a coding agent's transcript, as the inspector draws it. */
export interface AgentTranscriptItem {
  id: string;
  kind: "user" | "text" | "thinking" | "tool";
  text?: string;
  name?: string;
  args?: unknown;
  output?: string;
  isError?: boolean;
  status?: "running" | "done" | "error";
}

/** Read-only view of what a coding agent thought, said and ran. */
export interface AgentTranscript {
  id: string;
  title: string;
  project: string;
  state: string;
  /** The run is still alive, so the inspector keeps polling. */
  live: boolean;
  items: AgentTranscriptItem[];
  truncated?: boolean;
}

/** One HTML page shown in the right-side preview panel. */
/** What the preview panel is showing: a project page, or a Workspace entity. */
export type PreviewKind = "page" | "document" | "task" | "board" | "roadmap" | "brainstorm";

// The entity shapes and the components that draw them live in `packages/chat`,
// because the phone shows the same board/task/document/roadmap/brainstorm in a sheet.
// Keeping one definition is what stops the two surfaces drifting apart.
export type {
  WorkspaceBoard,
  WorkspaceBrainstorm,
  WorkspaceBrainstormIdea,
  WorkspaceColumn,
  WorkspaceComment,
  WorkspaceDocument,
  WorkspaceMilestone,
  WorkspaceRoadmap,
  WorkspaceTask,
} from "@hook/chat";

import type {
  WorkspaceBoard,
  WorkspaceBrainstorm,
  WorkspaceBrainstormIdea,
  WorkspaceComment,
  WorkspaceDocument,
  WorkspaceMilestone,
  WorkspaceRoadmap,
  WorkspaceTask,
} from "@hook/chat";

export interface PreviewView {
  active: true;
  chatId: string;
  kind?: PreviewKind;
  /** A Markdown document from Hook Workspace. */
  document?: WorkspaceDocument;
  task?: WorkspaceTask;
  comments?: WorkspaceComment[];
  board?: WorkspaceBoard;
  tasks?: WorkspaceTask[];
  roadmap?: WorkspaceRoadmap;
  milestones?: WorkspaceMilestone[];
  brainstorm?: WorkspaceBrainstorm;
  ideas?: WorkspaceBrainstormIdea[];
  project?: string;
  file?: string;
  title?: string;
  /** Loopback URL of the page, served for as long as the preview lives. */
  url?: string;
  /** Bumped by the backend whenever the project changes. */
  version: number;
  /** The first time a run shows a preview the panel should open. */
  open: boolean;
  /** The page file has not been written yet. */
  waiting: boolean;
  /** The run is still working, so the page refreshes itself as files change. */
  live: boolean;
  /** The machine that owns a remote page. Absent on a local preview. */
  deviceId?: string;
  deviceName?: string;
  remote?: boolean;
}

/** The preview ended: the chat was deleted, another page replaced this one, or
 * the app is quitting. A finished coding-agent run leaves the panel open. */
export interface PreviewClosed {
  active: false;
  chatId: string;
}

export type PreviewEvent = PreviewView | PreviewClosed;

/**
 * One live turn. The rows a turn writes — its placeholder, the round it
 * settled, the question card it asked — arrive as `hook://chat-rows`; these
 * events announce the turn and carry what is not a row: its streaming text,
 * what it is doing, and whether it is still running.
 */
export type StreamEvent =
  | { kind: "started"; meta: ChatMeta }
  | { kind: "delta"; text: string }
  | { kind: "reasoning"; text: string }
  | { kind: "activity"; label: string | null }
  | { kind: "note"; text: string | null }
  | { kind: "title"; title: string; updatedAt: number }
  | { kind: "question"; message: Message }
  | { kind: "tool"; id: string; name: string; arguments: string; machine: string }
  | { kind: "toolDone"; id: string; output: string; isError: boolean }
  | { kind: "context"; usedTokens: number; windowTokens: number; thresholdPercent: number; auto: boolean }
  /** `running`: the turn goes on (another round, still streaming). */
  | { kind: "done"; meta: ChatMeta; running: boolean }
  | { kind: "error"; message: string; meta: ChatMeta }
  | { kind: "jobs"; jobs: JobView[] };

export interface ChatEvent {
  chatId: string;
  event: StreamEvent;
}

/**
 * Importing a conversation export downloaded from ChatGPT or Claude. The file
 * is read once to preview the counts, then again from a cache to write it.
 */
export interface ImportPreview {
  source: string;
  /** "ChatGPT" or "Claude", for the confirmation line. */
  vendor: string;
  file: string;
  conversations: number;
  /** Chats this import would add. */
  new: number;
  /** Already imported, with a newer version in this file. */
  updated: number;
  /** Already imported and identical. */
  unchanged: number;
  /** Already imported and edited in Hook since. Left alone. */
  keptLocal: number;
  messages: number;
  warnings: string[];
}

export interface ImportSummary {
  source: string;
  vendor: string;
  imported: number;
  updated: number;
  unchanged: number;
  keptLocal: number;
  messages: number;
  /** Chats that were written, newest first. */
  chatIds: string[];
  warnings: string[];
}

/** Progress while the conversations are written; emitted as `hook://import`. */
export interface ImportProgress {
  phase: "importing" | "done";
  source: string;
  done: number;
  total: number;
}