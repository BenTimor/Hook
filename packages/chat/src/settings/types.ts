/** The shared shapes the Settings pages draw. A host maps its own store onto these. */

export interface SettingsAccountInfo {
  signedIn: boolean;
  name?: string | null;
  email?: string | null;
  local?: boolean;
}

export interface CreditBalanceInfo {
  /** Dollars, as the ledger's micro-USD becomes for reading. */
  balance: number;
  /** Whether a zero balance refuses Hook's models. */
  enforced: boolean;
}

export interface MemoryEntryInfo {
  id: string;
  text: string;
  kind: string;
  pinned: boolean;
  chatId: string | null;
  createdAt: number;
  updatedAt: number;
  age: string;
}

export interface MemoryViewInfo {
  /** Built into this build and not switched off by the user. */
  enabled: boolean;
  /** The build has memory at all; the toggle is hidden when it does not. */
  available: boolean;
  entries: MemoryEntryInfo[];
  pinned: number;
  maxPinned: number;
  maxEntries?: number;
}

export interface MemoryApi {
  list(): Promise<MemoryViewInfo>;
  save(text: string, pinned: boolean): Promise<MemoryViewInfo>;
  update(id: string, text: string | null, pinned: boolean | null): Promise<MemoryViewInfo>;
  delete(id: string): Promise<MemoryViewInfo>;
  clear(): Promise<MemoryViewInfo>;
  setEnabled(enabled: boolean): Promise<MemoryViewInfo>;
}

export interface ImportPreviewInfo {
  source: string;
  vendor: string;
  file: string;
  conversations: number;
  new: number;
  updated: number;
  unchanged: number;
  keptLocal: number;
  messages: number;
  warnings: string[];
}

export interface ImportSummaryInfo {
  source: string;
  vendor: string;
  imported: number;
  updated: number;
  unchanged: number;
  keptLocal: number;
  messages: number;
  chatIds: string[];
  warnings: string[];
}

export interface ImportProgressInfo {
  phase: "importing" | "done";
  source: string;
  done: number;
  total: number;
}

export interface ImportApi {
  pick(vendor: "chatgpt" | "claude"): Promise<string | null>;
  scan(path: string): Promise<ImportPreviewInfo>;
  apply(path: string): Promise<ImportSummaryInfo>;
  subscribe?(listener: (event: ImportProgressInfo) => void): () => void;
}

export interface SettingsExtensionTool {
  name: string;
  label?: string;
  description?: string;
}

export interface SettingsExtensionCommand {
  name: string;
  description?: string;
  usage?: string;
}

export interface InstalledExtensionInfo {
  id: string;
  name: string;
  version: string;
  description: string;
  enabled: boolean;
  permissions: string[];
  tools: SettingsExtensionTool[];
  commands: SettingsExtensionCommand[];
  hooks: string[];
  settingsSchema: Record<string, unknown> | null;
  settings: Record<string, unknown>;
  status: string | null;
  error: string | null;
  warnings: string[];
  directory: string;
}

export interface ExtensionsApi {
  pickSource(kind: "folder" | "archive"): Promise<string | null>;
  install(path: string): Promise<InstalledExtensionInfo[]>;
  setEnabled(id: string, enabled: boolean): Promise<InstalledExtensionInfo[]>;
  remove(id: string): Promise<InstalledExtensionInfo[]>;
  setSetting(id: string, key: string, value: unknown): Promise<InstalledExtensionInfo[]>;
}

export interface SettingsProjectInfo {
  id: string;
  name: string;
  description: string;
}

export interface SettingsTrashedProjectInfo {
  id: string;
  name: string;
  expiresAt: number;
}

export interface UpdateInfoLike {
  current: string;
  latest: string;
  minimum: string;
  channel: "direct" | "store" | "manual" | string;
  available: boolean;
}

/** The relay view as Settings reads it (a subset of hook-core's `DevicesView`). */
export interface DevicesViewInfo {
  state: string;
  message?: string | null;
  error?: string | null;
  selfId: string;
  selfName?: string;
  devices: Array<{
    id: string;
    name: string;
    kind: string;
    platform?: string | null;
    arch?: string | null;
    appVersion?: string | null;
    product?: string | null;
    canHost: boolean;
    online: boolean;
    hostOnline: boolean;
    role?: string;
    remoteAllowed: boolean;
    lastSeen?: string | null;
    capabilities?: Record<string, unknown> | null;
    specs?: { cpuCores?: number; projects?: number } | null;
  }>;
}
