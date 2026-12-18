/**
 * A browser tab's half of the account.
 *
 * Two products run in a page — the chat tab and Hook Workspace — and both need
 * the same four things: where the service is, whether there is a session, one
 * HTTP call that carries it, and a way to get one without a desktop app. They
 * live here so signing into one is signing into the account, not into a product,
 * and so a route the server grows is reachable from both without a second client.
 *
 * A tab is signed in by a token in this browser's storage. That is on purpose: a
 * signed-out tab must send nothing anywhere (docs call it local-only), so being
 * signed in has to be something the person did deliberately, not a cookie a page
 * acquires by being loaded. No cookie is read or written here, and every request
 * carries `credentials: "omit"` — the session is the header or it is nothing.
 */

// Where the account service is. A built tab is served by the host that answers
// `/api` (`chat.hookcode.io` and `workspace.hookcode.io` both proxy it to the
// container), so its default is the page it is already on: no origin, no
// preflight, and nothing to configure. The dev server has no API behind it, so
// development points at the site unless `VITE_HOOK_API` names somewhere else.
const CONFIGURED = (import.meta.env.VITE_HOOK_API as string | undefined)?.trim();
const SERVICE = CONFIGURED || (import.meta.env.DEV ? "https://hookcode.io" : "");

/**
 * One key for every product on this origin. Two products on two hosts are two
 * storages, so this is not a shared session across subdomains — it is the same
 * *rule* on each: a token the person put there, under one name.
 */
const TOKEN_KEY = "hook.web.token";

export function serviceRoot(): string {
  return SERVICE.replace(/\/+$/, "");
}

export function token(): string | null {
  try {
    const stored = localStorage.getItem(TOKEN_KEY);
    return stored && stored.trim() ? stored.trim() : null;
  } catch {
    return null;
  }
}

export function setToken(value: string | null): void {
  try {
    if (!value || !value.trim()) {
      localStorage.removeItem(TOKEN_KEY);
    } else {
      localStorage.setItem(TOKEN_KEY, value.trim());
    }
  } catch {
    // A browser with storage disabled is a browser this tab cannot sign in on.
  }
}

/** `Authorization` and JSON, or nothing when signed out. */
export function authHeaders(): Record<string, string> {
  const value = token();
  return value
    ? { "Content-Type": "application/json", Authorization: `Bearer ${value}` }
    : { "Content-Type": "application/json" };
}

export class ServiceError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The body, when it was JSON: a 409 is a conversation, not a failure. */
    readonly body: unknown = null,
  ) {
    super(message);
  }
}

/**
 * One call to the account service.
 *
 * Callers name the route; this function only carries it and keeps the status,
 * because some answers (a duplicate project name, a board whose view moved) are
 * things a window says out loud rather than errors it swallows.
 */
export async function request(
  method: string,
  path: string,
  body?: string | null,
  init?: {
    /** Hand back the `Response` itself, for bytes rather than JSON. */
    raw?: boolean;
    /**
     * Keep a refusal as data instead of throwing it. A window draws its own
     * answer for a 409 (a duplicate name, a board whose view moved), so the
     * status and the body have to survive the call.
     */
    allowError?: boolean;
  },
): Promise<{ status: number; body: unknown }> {
  const headers = authHeaders();
  const request: RequestInit = { method, headers, credentials: "omit" };
  if (method !== "GET" && method !== "HEAD" && body && body !== "null") {
    request.body = body;
  }
  const response = await fetch(`${serviceRoot()}${path}`, request);
  if (init?.raw) {
    return { status: response.status, body: response };
  }
  const text = await response.text();
  if (init?.allowError) {
    if (!text.trim()) return { status: response.status, body: null };
    try {
      return { status: response.status, body: JSON.parse(text) as unknown };
    } catch {
      return { status: response.status, body: { error: { message: text.trim() } } };
    }
  }
  if (!response.ok) {
    let message = text.trim();
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text) as unknown;
      const shape = parsed as {
        error?: string | { message?: string };
        message?: string;
      };
      message =
        (typeof shape.error === "string" ? shape.error : shape.error?.message) ??
        shape.message ??
        message;
    } catch {
      // Not JSON: the text is the message.
    }
    throw new ServiceError(
      response.status,
      message || `${response.status} ${response.statusText}`.trim() || "the request failed",
      parsed,
    );
  }
  if (!text.trim()) return { status: response.status, body: null };
  try {
    return { status: response.status, body: JSON.parse(text) as unknown };
  } catch {
    return { status: response.status, body: null };
  }
}

/** `request`, parsed. The shape `hook-web`'s engine and the tab's stores expect. */
export async function http(method: string, path: string, body: string): Promise<unknown> {
  return (await request(method, path, body)).body;
}

/** The signed-in account, or null when this tab has no session. */
export async function me(): Promise<AccountUser | null> {
  if (!token()) return null;
  try {
    const answered = (await http("GET", "/api/auth/me", "null")) as {
      user?: AccountUser;
    } | null;
    return answered?.user ?? null;
  } catch {
    return null;
  }
}

export interface AccountUser {
  subject?: string | null;
  email?: string | null;
  name?: string | null;
  plan?: string | null;
  /** The account-wide preference: draw thinking and tool calls. */
  advancedMode?: boolean | null;
  /** The account-wide switch: conversations leave this device. */
  cloudSync?: boolean | null;
  revoked?: boolean;
}

/** What the service says when a flow starts. */
export interface DeviceFlow {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  /** Seconds between polls, as the service asks. */
  interval: number;
  expiresAt: string;
}

export interface DeviceOutcome {
  /** pending | approved | expired | claimed */
  status: string;
  token?: string;
  user?: AccountUser;
  error?: string;
}

/** Starts a flow. Nothing is stored: the caller holds the code. */
export async function startDeviceFlow(): Promise<DeviceFlow> {
  const answered = (await http("POST", "/api/auth/device/start", "{}")) as Partial<DeviceFlow>;
  if (!answered?.deviceCode || !answered.userCode) {
    throw new Error("The service did not return a sign-in code.");
  }
  return {
    deviceCode: answered.deviceCode,
    userCode: answered.userCode,
    verificationUrl: answered.verificationUrl ?? "",
    interval: Math.max(2, Number(answered.interval) || 5),
    expiresAt: answered.expiresAt ?? "",
  };
}

/** One poll. `approved` carries the token; everything else is a state. */
export async function pollDeviceFlow(deviceCode: string): Promise<DeviceOutcome> {
  const answered = (await http(
    "POST",
    "/api/auth/device/poll",
    JSON.stringify({ deviceCode }),
  )) as DeviceOutcome | null;
  return answered ?? { status: "pending" };
}

/**
 * Polls until the flow ends, the tab is closed or the person cancels.
 *
 * `onPending` is called on every unanswered poll so a card can keep showing the
 * same code; `signal` is how a card's Cancel button stops it. The token is
 * stored here and nowhere else — the caller only learns the account.
 */
export async function finishDeviceFlow(
  flow: DeviceFlow,
  options: { onPending?: (outcome: DeviceOutcome) => void; signal?: AbortSignal } = {},
): Promise<{ token: string; user: AccountUser } | null> {
  const expiry = flow.expiresAt ? Date.parse(flow.expiresAt) : NaN;
  for (;;) {
    if (options.signal?.aborted) return null;
    if (Number.isFinite(expiry) && Date.now() > expiry) return null;
    await new Promise((resolve) => setTimeout(resolve, flow.interval * 1000));
    if (options.signal?.aborted) return null;
    let outcome: DeviceOutcome;
    try {
      outcome = await pollDeviceFlow(flow.deviceCode);
    } catch {
      // A dropped poll is not a failed sign-in: the code is still good.
      options.onPending?.({ status: "pending" });
      continue;
    }
    if (outcome.status === "approved" && outcome.token) {
      setToken(outcome.token);
      return { token: outcome.token, user: outcome.user ?? {} };
    }
    if (outcome.status === "expired" || outcome.status === "claimed") return null;
    options.onPending?.(outcome);
  }
}
