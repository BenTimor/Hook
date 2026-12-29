import type { ChatAttachment, ChatMessage } from "@hook/chat";

export type { SlashCommand } from "@hook/chat";

/**
 * The phone's view of the backend.
 *
 * Only what this product can actually do: `hook-core` is compiled with
 * `Capabilities::mobile()`, so there are no agents, no project folders and no
 * page preview — and therefore no types for them here. Everything below is the
 * same JSON the desktop's `apps/chat/src/lib/types.ts` describes, trimmed.
 */

export type Role = "user" | "assistant" | "system" | "tool" | "compaction";

/** A message as the store writes it; `ChatMessage` is the part the surface needs. */
export interface Message extends ChatMessage {
  /**
   * Client-only: the optimistic copy of a just-sent message, shown before the
   * backend has stored it under the id we gave `send_message`. The stored row
   * arrives in `hook://chat-rows` under the same id and replaces it, which is
   * what clears the flag. Never sent to the backend.
   */
  pending?: boolean;
  createdAt?: number;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    contextTokens?: number;
    streamMs?: number;
  };
  attachments?: ChatAttachment[];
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
  /** "coding" for a conversation with a directly-driven agent. */
  kind?: "coding";
  /** The folder and session on the owner; absent on a cached copy. */
  projectPath?: string;
  sessionId?: string;
  /** The machine that owns the chat; `remote` marks a cached copy. */
  deviceId?: string;
  deviceName?: string;
  remote?: boolean;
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
 * What `open_chat` answers: the chat's meta and the newest page of its rows
 * this machine holds. `ordered` is false when only the meta is local yet —
 * `messages` is empty and `hasMoreBefore` is true; the rows arrive shortly as
 * a `hook://chat-rows` event.
 */
export interface ChatView {
  meta: ChatMeta;
  messages: Message[];
  hasMoreBefore: boolean;
  rev: number;
  orderRev: number;
  ordered: boolean;
}

/** One page of older history, directly before a message, ascending. */
export interface ChatPage {
  messages: Message[];
  hasMoreBefore: boolean;
}

/**
 * `hook://chat-rows`: the persisted rows of one chat that changed. Emitted for
 * every change (a turn's rows, a steered message, a compaction fold, a question
 * card, a rename, a sync delta from another device) so an open chat is updated
 * in place and never reloaded whole.
 */
export interface ChatRowsEvent {
  chatId: string;
  rows: Message[];
  removed: string[];
  /** The chat's order when it changed; absent for a row-only patch. */
  order?: string[];
  /** The chat's meta when it changed (also an upsert for the list). */
  meta?: ChatMeta;
}

/** How full a conversation's context window is, for the meter under it. */
export interface ChatContextView {
  usedTokens: number;
  windowTokens: number;
  thresholdPercent: number;
  auto: boolean;
}

export interface AppInfo {
  version: string;
  product?: string;
}

export interface AuthView {
  signedIn: boolean;
  state: "signed_out" | "pending" | "signed_in" | "local";
  email: string | null;
  name: string | null;
  userCode: string | null;
  verificationUrl: string | null;
  message: string | null;
  /** `free`, `plus` or `pro`. Null on the browser demo. */
  plan: string | null;
  /** The account-wide cloud-sync switch. */
  cloudSync: boolean | null;
  /**
   * This phone runs without an account: nothing is synced; its only request
   * to hookcode.io is the anonymous usage-analytics event, unless switched off
   * in Settings › Data & Sync. `signedIn` stays false and every screen reads
   * this instead of sending the person back to a sign-in screen they skipped.
   */
  local: boolean;
}

/** A model endpoint the user brought themselves, for this product only. */
export interface CustomProvider {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  hasKey: boolean;
  models: string[];
}

/** One model Hook's service sells, as `GET /api/providers` returns it. */
export interface CatalogueModel {
  id: string;
  name: string;
  ref: string;
  context: number;
  maxOutput: number;
  vision: boolean;
  pricing: {
    peak?: { input: number; cachedInput?: number; output: number };
    offPeak?: { input: number; cachedInput?: number; output: number };
  } | null;
}

export interface ModelCatalogue {
  currency: "USD";
  default: string | null;
  providers: {
    id: string;
    name: string;
    pricing: { capturedAt: string | null; source: string | null; note: string | null };
    models: CatalogueModel[];
  }[];
  /** No credits, so Hook's own models are withheld. See the desktop's copy. */
  creditsRequired?: boolean;
}

/** Prepaid credits, in USD. The ledger behind them is micro-USD. */
export interface CreditBalance {
  currency: "USD";
  balanceMicros: number;
  balance: number;
  enforced: boolean;
}

export interface SettingsView {
  projectsDir: string;
  advancedMode: boolean;
  /** Fold long conversations automatically, at this share of the window. */
  compactAuto: boolean;
  compactAtPercent: number;
  /** The agent may fold its own context during a long run. */
  compactSelf: boolean;
  theme: "light" | "dark";
  analyticsEnabled: boolean;
  plan: string | null;
  cloudSync: boolean;
  customProvider: CustomProvider | null;
  providers: CustomProvider[];
  model: string | null;
  /** The thinking level new chats start with, or null for the model's default. */
  thinking: string | null;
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

export interface SyncView {
  enabled: boolean;
  available: boolean;
  reason: "free" | "off" | null;
  state: "off" | "idle" | "syncing" | "error";
  cursor: number;
  pending: number;
  lastSyncAt: number;
  message: string | null;
}

/** What the background sync applied from the account. */
export interface SyncEvent {
  chats: boolean;
  /** The chat ids that changed when `chats` is true (informational). */
  ids?: string[];
  projects: boolean;
  memory: boolean;
  /** The personal model endpoint arrived from another device. */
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

/** The relay's view: whether this phone is connected, and the account's machines. */
export interface DevicesView {
  state: "signedOut" | "connecting" | "online" | "refused" | "offline";
  message: string | null;
  error: string | null;
  selfId: string;
  selfName: string;
  devices: DeviceView[];
}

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
  | { kind: "done"; meta: ChatMeta; running: boolean }
  | { kind: "error"; message: string; meta: ChatMeta };

export type WorkspacePreviewKind = "document" | "task" | "board" | "roadmap" | "brainstorm";

/**
 * What the preview sheet is showing. `page` (an HTML file served from a project
 * folder) is deliberately absent: this build has no folder to serve from.
 */
export interface PreviewView {
  active: true;
  chatId: string;
  /** "page" is an HTML file on a machine; the rest are Workspace data. */
  kind?: "page" | WorkspacePreviewKind;
  document?: import("@hook/chat").WorkspaceDocument;
  task?: import("@hook/chat").WorkspaceTask;
  comments?: import("@hook/chat").WorkspaceComment[];
  board?: import("@hook/chat").WorkspaceBoard;
  tasks?: import("@hook/chat").WorkspaceTask[];
  roadmap?: import("@hook/chat").WorkspaceRoadmap;
  milestones?: import("@hook/chat").WorkspaceMilestone[];
  brainstorm?: import("@hook/chat").WorkspaceBrainstorm;
  ideas?: import("@hook/chat").WorkspaceBrainstormIdea[];
  title?: string;
  /** The remote ticket URL for a page the machine is serving. */
  url?: string;
  file?: string;
  version?: number;
  waiting?: boolean;
  live?: boolean;
  /** The machine that owns the page, when this view came over the relay. */
  deviceId?: string;
  deviceName?: string;
  remote?: boolean;
  open: boolean;
}

export interface PreviewClosed {
  active: false;
  chatId: string;
}

export type PreviewEvent = PreviewView | PreviewClosed;