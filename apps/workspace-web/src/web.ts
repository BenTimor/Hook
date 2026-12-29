/**
 * Hook Workspace, in a page.
 *
 * The UI is the desktop product's, unchanged. What is different is underneath:
 * a window calls `invoke` into `hook-core`, which holds the account token; a
 * page has no native half, so the same calls are answered here over the account
 * service's own HTTP routes. Nothing in `apps/workspace/src` learns that it is
 * running in a browser — that is the whole point of the seam in `bridge.ts`.
 *
 * Three things are shaped by being a page:
 *
 * - **The browser account is shared with the landing site and Chat.** The
 *   landing site exchanges its Google session for an in-memory API token.
 * - **`ws_request` is one authenticated call** to `{origin}/api/ws…`. `/api` is
 *   proxied by the host that serves this page, so it is same-origin.
 * - **A PDF is the print dialog's**, because a page has no `PrintToPdf`: the
 *   same `direct: false` answer the desktop's non-Windows platforms give, which
 *   the document menu already reads as "print instead".
 */

import {
  byokRoot,
  endWebSession,
  getWebSession,
  me,
  request,
  serviceRoot,
  setToken,
  startWebSignIn,
  token,
  type AccountUser,
} from "@hook/account";
import { applyTheme, cachedTheme } from "@hook/ui";
import { providerHttpFailure, startOpenRouterHeadless } from "@hook/chat";
import type {
  DevicesViewInfo,
  MemoryEntryInfo,
  MemoryViewInfo,
  ProviderSetupEvent,
} from "@hook/chat";
import { version as productVersion } from "../../workspace/package.json";

import {
  setWebApi,
  setWebHooks,
  type AuthView,
  type CreditBalance,
  type CustomProvider,
  type SettingsView,
  type StoredPicture,
  type SyncView,
} from "../../workspace/src/lib/bridge";

/** One endpoint as the account keeps it: metadata, plus the key on the secret route. */
interface ProviderEntry {
  id: string;
  name?: string;
  baseUrl: string;
  model: string;
  models?: string[];
  apiKey?: string;
  updatedAt?: number;
}

function signedOut(message?: string | null): AuthView {
  return { signedIn: false, state: "signed_out", message: message ?? null };
}

function signedIn(user: AccountUser): AuthView {
  return {
    signedIn: true,
    state: "signed_in",
    email: user.email ?? null,
    name: user.name ?? null,
    plan: user.plan ?? null,
    cloudSync: user.cloudSync ?? null,
  };
}

/** The account, or null when this page has no session (or has an expired one). */
async function account(): Promise<AccountUser | null> {
  return me();
}

async function authStatus(): Promise<AuthView> {
  try {
    const session = await getWebSession();
    setToken(session?.token ?? null);
    if (session && !reportedOpening) reportedOpening = trackAnalytics("app_opened");
    return session ? signedIn(session.user) : signedOut();
  } catch {
    return signedOut("We couldn’t check your Hook account. Try again.");
  }
}

async function authLogin(): Promise<AuthView> {
  try {
    await startWebSignIn();
    return signedOut();
  } catch {
    return signedOut("We couldn’t open Google sign-in. Please try again.");
  }
}

async function authLogout(): Promise<AuthView> {
  await endWebSession();
  return signedOut();
}

/** The account's endpoints, key and all — empty when it has none. */
async function providerEntries(strict = false): Promise<ProviderEntry[]> {
  try {
    const answer = (await request("GET", "/api/provider/secret", null, {
      allowError: !strict,
    })) as { body: { providers?: ProviderEntry[] } | null };
    return (answer.body?.providers ?? []).filter((entry) => entry.baseUrl);
  } catch (error) {
    if (strict) throw error;
    // A deployment without HOOK_PROVIDER_SECRET stores nothing; that is not an
    // error a person has to see in Settings.
    return [];
  }
}

async function providerEntry(): Promise<ProviderEntry | null> {
  return (await providerEntries())[0] ?? null;
}

const ANALYTICS_ENABLED_KEY = "hook.workspace.web.analytics.enabled";
let analyticsPreference: boolean | null = null;
let reportedOpening = false;

function analyticsEnabled(): boolean {
  if (analyticsPreference !== null) return analyticsPreference;
  try {
    return localStorage.getItem(ANALYTICS_ENABLED_KEY) !== "off";
  } catch {
    return true;
  }
}

function trackAnalytics(kind: "app_opened" | "byok_saved" | ProviderSetupEvent[0], detail?: string): boolean {
  if (!analyticsEnabled() || !token()) return false;
  if (import.meta.env.DEV && !import.meta.env.VITE_HOOK_API?.trim()) return false;
  void request("POST", "/api/events", JSON.stringify({
    kind, detail, product: "workspace", appVersion: productVersion,
  })).catch(() => {
    // Analytics never interrupts opening Workspace or saving a provider.
  });
  return true;
}

async function readSettings(strict: boolean): Promise<SettingsView> {
  const user = await account();
  if (strict && !user) throw new Error("Could not load your account. Please try again.");
  const entries = user && user.cloudSync !== false ? await providerEntries(strict) : [];
  const providers: CustomProvider[] = entries.map((entry) => ({
    id: entry.id,
    name: entry.name ?? "Your endpoint",
    baseUrl: entry.baseUrl,
    model: entry.model,
    hasKey: Boolean(entry.apiKey),
    models: entry.models?.length ? entry.models : entry.model ? [entry.model] : [],
  }));
  const provider = providers[0] ?? null;
  return {
    projectsDir: "",
    projects: [],
    trashed: [],
    advancedMode: Boolean(user?.advancedMode),
    compactAuto: user?.compactAuto ?? true,
    compactAtPercent: user?.compactAt ?? 70,
    compactSelf: user?.compactSelf ?? true,
    theme: cachedTheme(),
    analyticsEnabled: analyticsEnabled(),
    plan: user?.plan ?? null,
    cloudSync: user ? user.cloudSync !== false : false,
    localOnly: false,
    // No session, no endpoint to read: asking would be a 401 in the console for
    // a page that is showing the sign-in card.
    customProvider: provider,
    providers,
    model: provider?.model ?? null,
    thinking: null,
    extensions: [],
  };
}

function settings(): Promise<SettingsView> {
  return readSettings(false);
}

/**
 * Push one endpoint (or a clear) to the account. The server keeps the key
 * encrypted and answers only metadata; re-saving with a blank key keeps the
 * stored secret, which is what lets the form edit a connection without it.
 */
async function putProvider(
  input: {
    id?: string | null;
    name: string;
    baseUrl: string;
    apiKey?: string;
    model: string;
    models?: string[];
  } | null,
): Promise<SettingsView> {
  const entries = await providerEntries();
  if (!input && !entries.length) return settings();
  const id = input?.id || `provider_${Date.now().toString(36)}`;
  const { body } = await request(
    "PUT",
    "/api/provider/",
    JSON.stringify({
      id,
      updatedAt: Date.now(),
      provider: input
        ? {
            name: input.name || undefined,
            baseUrl: input.baseUrl,
            model: input.model,
            models: input.models?.length ? input.models : [input.model],
            ...(input.apiKey?.trim() ? { apiKey: input.apiKey.trim() } : {}),
          }
        : null,
    }),
  );
  const saved = body as { provider?: { hasKey?: boolean }; unchanged?: boolean } | null;
  if (input && saved?.provider?.hasKey && !saved.unchanged) trackAnalytics("byok_saved");
  return settings();
}

/** The endpoints as `Settings › Models` draws them. */
async function saveProvider(
  input: {
    id?: string | null;
    name: string;
    baseUrl: string;
    apiKey?: string;
    model: string;
    models?: string[];
  },
): Promise<SettingsView> {
  return putProvider(input);
}

async function deleteProvider(id: string): Promise<SettingsView> {
  await request(
    "PUT",
    "/api/provider/",
    JSON.stringify({
      id,
      updatedAt: Date.now(),
      provider: null,
    }),
  );
  return settings();
}

async function credits(): Promise<CreditBalance> {
  const answer = (await request("GET", "/api/credits", null, { allowError: true })) as {
    body: Partial<CreditBalance> | null;
  };
  const body = answer.body ?? {};
  return {
    currency: "USD",
    balanceMicros: Number(body.balanceMicros ?? 0),
    balance: Number(body.balance ?? 0),
    enforced: Boolean(body.enforced),
  };
}

function syncView(cloud: boolean): SyncView {
  return {
    enabled: cloud,
    available: true,
    reason: null,
    // There is no local store in a page: the account *is* where this product's
    // data lives, so the switch's only two states are on and off.
    state: cloud ? "idle" : "off",
    cursor: 0,
    pending: 0,
    lastSyncAt: 0,
    message: null,
  };
}

// ── Memory, over the account's sync document ──────────────────────────────

const MEMORY_ENABLED_KEY = "hook.workspace.web.memory.enabled";

function memoryEnabled(): boolean {
  try {
    return localStorage.getItem(MEMORY_ENABLED_KEY) !== "off";
  } catch {
    return true;
  }
}

function memoryAge(when: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - when) / 1000));
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} h ago`;
  return `${Math.floor(seconds / 86400)} d ago`;
}

interface RawMemoryEntry {
  id?: string;
  text?: string;
  kind?: string;
  pinned?: boolean;
  chatId?: string | null;
  createdAt?: number;
  updatedAt?: number;
  deleted?: boolean;
}

function asMemoryEntry(raw: RawMemoryEntry): MemoryEntryInfo | null {
  if (!raw?.id) return null;
  const updatedAt = Number(raw.updatedAt ?? raw.createdAt ?? Date.now());
  return {
    id: raw.id,
    text: String(raw.text ?? ""),
    kind: String(raw.kind ?? "user"),
    pinned: Boolean(raw.pinned),
    chatId: raw.chatId ?? null,
    createdAt: Number(raw.createdAt ?? updatedAt),
    updatedAt,
    age: memoryAge(updatedAt),
  };
}

async function fetchMemoryEntries(): Promise<MemoryEntryInfo[]> {
  const entries = new Map<string, MemoryEntryInfo>();
  let since = 0;
  for (let page = 0; page < 50; page += 1) {
    const answer = await request(
      "GET",
      `/api/sync/changes?since=${since}&limit=200`,
      null,
      { allowError: true },
    );
    if (answer.status >= 400) break;
    const body = answer.body as {
      cursor?: number;
      hasMore?: boolean;
      changes?: Array<{
        kind?: string;
        id?: string;
        deleted?: boolean;
        entry?: RawMemoryEntry;
      }>;
    } | null;
    for (const change of body?.changes ?? []) {
      if (change.kind !== "memory" || !change.id) continue;
      if (change.deleted || change.entry?.deleted) {
        entries.delete(change.id);
        continue;
      }
      const entry = asMemoryEntry(change.entry ?? { id: change.id });
      if (entry) entries.set(entry.id, entry);
    }
    if (!body?.hasMore || !body.cursor || body.cursor === since) break;
    since = body.cursor;
  }
  return [...entries.values()];
}

function memoryView(entries: MemoryEntryInfo[]): MemoryViewInfo {
  const sorted = [...entries].sort(
    (left, right) =>
      Number(right.pinned) - Number(left.pinned) || right.updatedAt - left.updatedAt,
  );
  return {
    enabled: memoryEnabled(),
    available: true,
    entries: sorted,
    pinned: sorted.filter((entry) => entry.pinned).length,
    maxPinned: 40,
    maxEntries: 400,
  };
}

async function memoryList(): Promise<MemoryViewInfo> {
  return memoryView(await fetchMemoryEntries());
}

async function postMemoryEntries(entries: Record<string, unknown>[]): Promise<void> {
  await request(
    "POST",
    "/api/sync/memory",
    JSON.stringify({ entries }),
  );
}

function newMemoryId(): string {
  return `mem_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

async function memorySave(text: string, pinned: boolean): Promise<MemoryViewInfo> {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("Write what to remember first.");
  const now = Date.now();
  await postMemoryEntries([
    {
      id: newMemoryId(),
      text: trimmed,
      kind: "user",
      pinned,
      chatId: null,
      createdAt: now,
      updatedAt: now,
    },
  ]);
  return memoryList();
}

async function memoryUpdate(
  id: string,
  text: string | null,
  pinned: boolean | null,
): Promise<MemoryViewInfo> {
  const entries = await fetchMemoryEntries();
  const current = entries.find((entry) => entry.id === id);
  if (!current) throw new Error("That memory no longer exists.");
  const next = {
    ...current,
    text: text === null ? current.text : text.trim() || current.text,
    pinned: pinned === null ? current.pinned : pinned,
    updatedAt: Date.now(),
  };
  await postMemoryEntries([
    {
      id: next.id,
      text: next.text,
      kind: next.kind,
      pinned: next.pinned,
      chatId: next.chatId,
      createdAt: next.createdAt,
      updatedAt: next.updatedAt,
    },
  ]);
  return memoryList();
}

async function memoryDelete(id: string): Promise<MemoryViewInfo> {
  const entries = await fetchMemoryEntries();
  const current = entries.find((entry) => entry.id === id);
  const now = Date.now();
  await postMemoryEntries([
    {
      id,
      text: "",
      kind: current?.kind ?? "user",
      pinned: false,
      chatId: current?.chatId ?? null,
      createdAt: current?.createdAt ?? now,
      updatedAt: now,
      deleted: true,
    },
  ]);
  return memoryList();
}

async function memoryClear(): Promise<MemoryViewInfo> {
  const entries = await fetchMemoryEntries();
  if (entries.length) {
    const now = Date.now();
    await postMemoryEntries(
      entries.map((entry) => ({
        id: entry.id,
        text: "",
        kind: entry.kind,
        pinned: false,
        chatId: entry.chatId,
        createdAt: entry.createdAt,
        updatedAt: now,
        deleted: true,
      })),
    );
  }
  return memoryList();
}

async function memorySetEnabled(enabled: boolean): Promise<MemoryViewInfo> {
  try {
    if (enabled) localStorage.removeItem(MEMORY_ENABLED_KEY);
    else localStorage.setItem(MEMORY_ENABLED_KEY, "off");
  } catch {
    // A private window still works; only the switch forgets.
  }
  return memoryList();
}

// ── The account's machines, read/written through the devices API ─────────

function deviceFailure(body: unknown): string {
  const shape = body as { error?: { message?: string } | string } | null;
  if (typeof shape?.error === "string") return shape.error;
  return shape?.error?.message ?? "The account service refused that.";
}

async function devicesList(): Promise<DevicesViewInfo> {
  const user = await account();
  if (!user) {
    return { state: "signedOut", message: null, selfId: "", selfName: "", devices: [] };
  }
  const answer = await request("GET", "/api/devices", null, { allowError: true });
  if (answer.status >= 400) {
    return {
      state: answer.status === 403 ? "refused" : "offline",
      message: deviceFailure(answer.body),
      selfId: "",
      selfName: "",
      devices: [],
    };
  }
  const body = answer.body as { devices?: Array<Record<string, unknown>> } | null;
  return {
    state: "online",
    message: null,
    selfId: "",
    selfName: "",
    devices: (body?.devices ?? []).map((device) => ({
      id: String(device.id ?? ""),
      name: String(device.name ?? "Unknown device"),
      kind: String(device.kind ?? "desktop"),
      platform: typeof device.platform === "string" ? device.platform : null,
      arch: typeof device.arch === "string" ? device.arch : null,
      appVersion: typeof device.appVersion === "string" ? device.appVersion : null,
      product: typeof device.product === "string" ? device.product : null,
      canHost: Boolean(device.canHost),
      online: Boolean(device.online),
      hostOnline: Boolean(device.hostOnline),
      role: typeof device.role === "string" ? device.role : undefined,
      remoteAllowed: Boolean(device.remoteAllowed),
      lastSeen: typeof device.lastSeen === "string" ? device.lastSeen : null,
      capabilities:
        device.capabilities && typeof device.capabilities === "object"
          ? (device.capabilities as Record<string, unknown>)
          : null,
      specs:
        device.specs && typeof device.specs === "object"
          ? (device.specs as { cpuCores?: number; projects?: number })
          : null,
    })),
  };
}

async function patchDevice(
  id: string,
  patch: { name?: string; remoteAllowed?: boolean },
): Promise<unknown> {
  const answer = await request(
    "PATCH",
    `/api/devices/${encodeURIComponent(id)}`,
    JSON.stringify(patch),
  );
  return (answer.body as { device?: unknown } | null)?.device ?? null;
}

async function removeDevice(id: string): Promise<void> {
  await request("DELETE", `/api/devices/${encodeURIComponent(id)}`, null);
}

/**
 * Discover a model endpoint's models from the page.
 *
 * The desktop asks the endpoint from Rust. A page cannot: an `https` endpoint
 * is asked through Hook's BYOK relay (`server/byok.mjs`) because the provider's
 * CORS policy refuses this origin, and a plain-`http` one is a local server the
 * page can call directly. The failure is said out loud rather than swallowed: an
 * Add that silently does nothing reads like a bug.
 */
async function customModels(
  baseUrl: string,
  apiKey: string,
  providerId?: string | null,
): Promise<string[]> {
  const saved = providerId
    ? (await providerEntries()).find((entry) => entry.id === providerId) ?? null
    : null;
  const root = (baseUrl.trim() || saved?.baseUrl || "").replace(/\/+$/, "");
  if (!root) {
    trackAnalytics("byok_connect_failed", "invalid_configuration");
    throw new Error("Enter the endpoint's address first.");
  }
  const key = apiKey.trim() || saved?.apiKey || "";
  const relayed = /^https:\/\//i.test(root);
  let response: Response;
  try {
    response = await fetch(relayed ? `${byokRoot()}/v1/models` : `${root}/models`, {
      headers: {
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
        ...(relayed ? { "x-hook-upstream": root } : {}),
      },
      credentials: "omit",
    });
  } catch {
    trackAnalytics("byok_connect_failed", "unreachable");
    throw new Error(
      "That endpoint did not answer a call from this page. Add the provider in Hook on your computer instead — it travels to this account.",
    );
  }
  if (!response.ok) {
    trackAnalytics("byok_connect_failed", providerHttpFailure(response.status));
    throw new Error(`The endpoint answered ${response.status}.`);
  }
  const body = (await response.json().catch(() => null)) as
    | { data?: ({ id?: string } | string)[]; models?: ({ id?: string } | string)[] }
    | ({ id?: string } | string)[]
    | null;
  const rows = Array.isArray(body)
    ? body
    : Array.isArray(body?.data)
      ? body.data
      : Array.isArray(body?.models)
        ? body.models
        : [];
  const ids = rows
    .map((entry) => (typeof entry === "string" ? entry : entry?.id))
    .filter((id): id is string => Boolean(id && id.trim()))
    .map((id) => (id as string).trim());
  if (!ids.length) {
    trackAnalytics("byok_connect_failed", "bad_response");
    throw new Error("That endpoint listed no models.");
  }
  return [...new Set(ids)];
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("That picture could not be read."));
    reader.readAsDataURL(blob);
  });
}

/** `data:` URL → the bytes a project's picture route takes. */
function dataUrlToBlob(dataUrl: string): { blob: Blob; mime: string } {
  const [head, payload = ""] = dataUrl.split(",", 2);
  const mime = /data:([^;]+)/.exec(head)?.[1] ?? "image/png";
  const binary = atob(payload);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return { blob: new Blob([bytes], { type: mime }), mime };
}

async function pictureDataUrl(pictureId: string): Promise<string | undefined> {
  try {
    const bearer = token();
    const response = await fetch(
      `${serviceRoot()}/api/ws/pictures/${encodeURIComponent(pictureId)}`,
      {
        headers: bearer ? { Authorization: `Bearer ${bearer}` } : {},
        credentials: "omit",
      },
    );
    if (!response.ok) return undefined;
    return await blobToDataUrl(await response.blob());
  } catch {
    // A picture that is not here is drawn as its caption.
    return undefined;
  }
}

async function pictureUpload(projectId: string, dataUrl: string): Promise<StoredPicture> {
  const { blob, mime } = dataUrlToBlob(dataUrl);
  const bearer = token();
  const response = await fetch(
    `${serviceRoot()}/api/ws/projects/${encodeURIComponent(projectId)}/pictures`,
    {
      method: "POST",
      headers: { "Content-Type": mime, ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
      body: blob,
      credentials: "omit",
    },
  );
  const body = (await response.json().catch(() => null)) as {
    picture?: StoredPicture;
    error?: { message?: string };
  } | null;
  if (!response.ok || !body?.picture) {
    throw new Error(body?.error?.message ?? "The workspace service refused that picture.");
  }
  return body.picture;
}

/**
 * Install the browser's answers.
 *
 * Called once, before React mounts: the bridge asks the hooks on every call, and
 * a product that had already bootstrapped under the demo would keep the demo's
 * projects on screen.
 */
export function installWebWorkspace(): void {
  setWebHooks({
    request: async (method, path, body) => {
      const answer = await request(
        method,
        `/api/ws${path}`,
        body === undefined ? null : JSON.stringify(body),
        { allowError: true },
      );
      return { status: answer.status, body: answer.body };
    },
    authEvents: () => () => {},
    pictureDataUrl,
    pictureUpload,
  });

  setWebApi({
    appInfo: () => Promise.resolve({ version: productVersion, product: "workspace" }),

    authStatus,
    authLogin,
    authCancelLogin: async () => signedOut(),
    authLogout,
    authRefresh: authStatus,

    creditsBalance: credits,
    getSettings: settings,
    onboardingSettings: () => readSettings(true),
    async setTheme(theme) {
      applyTheme(theme);
      return settings();
    },
    async setAnalyticsEnabled(enabled) {
      analyticsPreference = enabled;
      try {
        localStorage.setItem(ANALYTICS_ENABLED_KEY, enabled ? "on" : "off");
      } catch {
        // A browser refusing storage keeps the answer for this page only.
      }
      return settings();
    },
    async trackProviderSetup(...[kind, detail]) {
      trackAnalytics(kind, detail);
    },
    async setAdvancedMode(enabled) {
      await request(
        "POST",
        "/api/auth/preferences",
        JSON.stringify({ advancedMode: enabled }),
      );
      return settings();
    },
    async setCompaction(auto, atPercent, selfCompact) {
      await request(
        "POST",
        "/api/auth/preferences",
        JSON.stringify({
          compactAuto: auto,
          compactAt: atPercent,
          compactSelf: selfCompact,
        }),
      );
      return settings();
    },
    async setCloudSync(enabled) {
      // POST, not PATCH: `server/auth.mjs` takes the preference body on POST.
      await request("POST", "/api/auth/preferences", JSON.stringify({ cloudSync: enabled }));
      return settings();
    },
    saveProvider: (input) => saveProvider(input),
    deleteProvider: (id) => deleteProvider(id),
    setCustomProvider: async (baseUrl, apiKey, model) => {
      const current = await providerEntry();
      return saveProvider({
        id: current?.id ?? "custom",
        name: current?.name ?? "Your endpoint",
        baseUrl,
        apiKey,
        model,
        models: [model],
      });
    },
    clearCustomProvider: async () => {
      const current = await providerEntry();
      return deleteProvider(current?.id ?? "custom");
    },
    customModels,
    openRouter: () => startOpenRouterHeadless(),
    providerImports: async () => [],

    async syncStatus() {
      const user = await account();
      return syncView(user ? user.cloudSync !== false : false);
    },
    syncNow: async () => {},
    memoryList,
    memorySave,
    memoryUpdate,
    memoryDelete,
    memoryClear,
    memorySetEnabled,

    devicesList,
    renameDevice: (deviceId, name) => patchDevice(deviceId, { name }),
    setDeviceRemote: (deviceId, allowed) =>
      patchDevice(deviceId, { remoteAllowed: allowed }),
    removeDevice,

    setProjectsDir: settings,
    deleteSettingsProject: settings,
    restoreSettingsProject: settings,
    openPath: async () => {},
    pickFolder: async () => null,
    pickImportFile: async () => null,
    importScan: async () => {
      throw new Error("Importing history runs in Hook on a computer.");
    },
    importApply: async () => {
      throw new Error("Importing history runs in Hook on a computer.");
    },
    pickExtensionSource: async () => null,
    installExtension: async () => {
      throw new Error("Extensions are installed in Hook on a computer.");
    },
    setExtensionEnabled: settings,
    removeExtension: settings,
    setExtensionSetting: settings,
    async checkUpdate() {
      return {
        current: productVersion,
        latest: productVersion,
        minimum: "0.0.0",
        channel: "manual",
        available: false,
      };
    },
    installUpdate: async () => {},
    openStoreUpdate: async () => {},
  });
}
