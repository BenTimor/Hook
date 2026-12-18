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
 * - **Sign-in is the device flow**, the same one the chat tab uses: the service
 *   hands out a code, the person approves it in an account they are already in,
 *   and `@hook/account` stores the token. No redirect, no cookie, and nothing is
 *   opened by itself.
 * - **`ws_request` is one authenticated call** to `{origin}/api/ws…`. `/api` is
 *   proxied by the host that serves this page, so it is same-origin.
 * - **A PDF is the print dialog's**, because a page has no `PrintToPdf`: the
 *   same `direct: false` answer the desktop's non-Windows platforms give, which
 *   the document menu already reads as "print instead".
 */

import {
  finishDeviceFlow,
  me,
  request,
  serviceRoot,
  setToken,
  startDeviceFlow,
  token,
  type AccountUser,
  type DeviceFlow,
} from "@hook/account";
import { applyTheme, cachedTheme } from "@hook/ui";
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
  baseUrl: string;
  model: string;
  models?: string[];
  apiKey?: string;
  updatedAt?: number;
}

/** Every listener a mounted product has for "the account changed". */
const authListeners = new Set<(view: AuthView) => void>();

function emitAuth(view: AuthView): void {
  for (const listener of authListeners) {
    try {
      listener(view);
    } catch {
      // One listener's failure is not the account's problem.
    }
  }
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
  if (!token()) return null;
  const user = await me();
  if (!user) {
    // An expired token is not a session; keeping it would make every request
    // fail with a 401 whose cause the person cannot see.
    setToken(null);
    return null;
  }
  return user;
}

// The one flow in progress, so Cancel can stop it and a second click cannot
// hand out a second code.
let flowAbort: AbortController | null = null;
let flowPending: AuthView | null = null;

async function authStatus(): Promise<AuthView> {
  const user = await account();
  return user ? signedIn(user) : signedOut();
}

async function authLogin(): Promise<AuthView> {
  const existing = await account();
  if (existing) return signedIn(existing);
  flowAbort?.abort();
  const started: DeviceFlow = await startDeviceFlow();
  const controller = new AbortController();
  flowAbort = controller;
  flowPending = {
    signedIn: false,
    state: "pending",
    userCode: started.userCode,
    verificationUrl: started.verificationUrl,
    message: null,
  };
  void finishDeviceFlow(started, { signal: controller.signal }).then((done) => {
    if (controller.signal.aborted) return;
    flowAbort = null;
    flowPending = null;
    if (!done) {
      emitAuth(signedOut("That sign-in code expired. Try again."));
      return;
    }
    emitAuth(signedIn(done.user));
  });
  return flowPending;
}

function authCancelLogin(): AuthView {
  flowAbort?.abort();
  flowAbort = null;
  flowPending = null;
  return signedOut();
}

function authLogout(): AuthView {
  authCancelLogin();
  setToken(null);
  return signedOut();
}

/** The account's first endpoint, key and all — `null` when it has none. */
async function providerEntry(): Promise<ProviderEntry | null> {
  try {
    const answer = (await request("GET", "/api/provider/secret", null, {
      allowError: true,
    })) as { body: { providers?: ProviderEntry[] } | null };
    const entry = answer.body?.providers?.[0];
    return entry && entry.baseUrl ? entry : null;
  } catch {
    // A deployment without HOOK_PROVIDER_SECRET stores nothing; that is not an
    // error a person has to see in Settings.
    return null;
  }
}

async function customProvider(): Promise<CustomProvider | null> {
  const entry = await providerEntry();
  if (!entry) return null;
  return { baseUrl: entry.baseUrl, model: entry.model, hasKey: Boolean(entry.apiKey) };
}

async function settings(): Promise<SettingsView> {
  const user = await account();
  return {
    projectsDir: "",
    advancedMode: Boolean(user?.advancedMode),
    theme: cachedTheme(),
    plan: user?.plan ?? null,
    cloudSync: user ? user.cloudSync !== false : false,
    // No session, no endpoint to read: asking would be a 401 in the console for
    // a page that is showing the sign-in card.
    customProvider: user ? await customProvider() : null,
  };
}

/**
 * The endpoint list is one per account, encrypted, and the page carries the key
 * only on its way to the service. `id` and `updatedAt` are what make a write an
 * edit of the endpoint already there rather than a second one.
 */
async function saveProvider(
  endpoint: { baseUrl: string; apiKey?: string; model: string } | null,
): Promise<SettingsView> {
  const current = await providerEntry();
  if (!endpoint && !current) return settings();
  const id = current?.id ?? `provider_${Date.now().toString(36)}`;
  await request(
    "PUT",
    "/api/provider/",
    JSON.stringify({
      id,
      updatedAt: Date.now(),
      provider: endpoint ? { ...endpoint, models: [endpoint.model] } : null,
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

/**
 * Discover a model endpoint's models from the page.
 *
 * The desktop asks the endpoint from Rust. A page can only ask directly, which
 * works where the endpoint allows a browser to call it (most OpenAI-compatible
 * ones do) and fails where it does not. The failure is said out loud rather than
 * swallowed: an Add that silently does nothing reads like a bug.
 */
async function customModels(baseUrl: string, apiKey: string): Promise<string[]> {
  const root = baseUrl.trim().replace(/\/+$/, "");
  if (!root) throw new Error("Enter the endpoint's address first.");
  let response: Response;
  try {
    response = await fetch(`${root}/models`, {
      headers: apiKey.trim() ? { Authorization: `Bearer ${apiKey.trim()}` } : {},
      credentials: "omit",
    });
  } catch {
    throw new Error(
      "That endpoint did not accept a call from a browser. Add the provider in Hook on your computer instead — it travels to this account.",
    );
  }
  if (!response.ok) throw new Error(`The endpoint answered ${response.status}.`);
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
  if (!ids.length) throw new Error("That endpoint listed no models.");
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
    authEvents: (callback) => {
      authListeners.add(callback);
      return () => {
        authListeners.delete(callback);
      };
    },
    pictureDataUrl,
    pictureUpload,
  });

  setWebApi({
    appInfo: () => Promise.resolve({ version: productVersion, product: "workspace" }),

    authStatus,
    authLogin,
    authCancelLogin: () => Promise.resolve(authCancelLogin()),
    authLogout: () => Promise.resolve(authLogout()),
    authRefresh: authStatus,

    creditsBalance: credits,
    getSettings: settings,
    async setTheme(theme) {
      applyTheme(theme);
      return settings();
    },
    async setCloudSync(enabled) {
      // POST, not PATCH: `server/auth.mjs` takes the preference body on POST.
      await request("POST", "/api/auth/preferences", JSON.stringify({ cloudSync: enabled }));
      return settings();
    },
    setCustomProvider: (baseUrl, apiKey, model) => saveProvider({ baseUrl, apiKey, model }),
    clearCustomProvider: () => saveProvider(null),
    customModels,

    async syncStatus() {
      const user = await account();
      return syncView(user ? user.cloudSync !== false : false);
    },
  });
}
