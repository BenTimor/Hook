/**
 * A browser tab's half of the account.
 *
 * Two products run in a page — the chat tab and Hook Workspace — and both need
 * the same four things: where the service is, whether there is a session, one
 * HTTP call that carries it, and a way to get one without a desktop app. They
 * live here so signing into one is signing into the account, not into a product,
 * and so a route the server grows is reachable from both without a second client.
 *
 * The sign-in cookie stays on the landing host. The browser account endpoints
 * exchange it for a bearer held in memory; product API requests omit cookies.
 */

// Where the account service is. A built tab is served by the host that answers
// `/api` (`chat.hookcode.io` and `workspace.hookcode.io` both proxy it to the
// container), so its default is the page it is already on: no origin, no
// preflight, and nothing to configure. The dev server has no API behind it, so
// development points at the site unless `VITE_HOOK_API` names somewhere else.
const CONFIGURED = (import.meta.env.VITE_HOOK_API as string | undefined)?.trim();
const SERVICE = CONFIGURED || (import.meta.env.DEV ? "https://hookcode.io" : "");

const ACCOUNT = (CONFIGURED || "https://hookcode.io").replace(/\/+$/, "");
let currentToken: string | null = null;

export function serviceRoot(): string {
  return SERVICE.replace(/\/+$/, "");
}

/**
 * Where Hook's BYOK relay answers (`server/byok.mjs`).
 *
 * A page cannot read most providers' answers directly: their CORS policy
 * refuses this origin, and the browser blocks the response before the page sees
 * it. The relay lives on its own subdomain so the call is a plain cross-origin
 * request that our allowlist answers, and it forwards the request with the key
 * the person typed — the key leaves the browser either way, which is why
 * Settings and the model picker say so.
 *
 * A built tab always uses `byok.hookcode.io`; a deployment elsewhere names its
 * own with `VITE_HOOK_BYOK`, and the dev server points at whichever service it
 * is already talking to (whose `/api/byok` is the same router).
 */
const BYOK = (import.meta.env.VITE_HOOK_BYOK as string | undefined)?.trim();
export function byokRoot(): string {
  if (BYOK) return BYOK.replace(/\/+$/, "");
  if (import.meta.env.DEV) return `${serviceRoot()}/api/byok`;
  return "https://byok.hookcode.io";
}

export function token(): string | null {
  return currentToken;
}

export function setToken(value: string | null): void {
  currentToken = value;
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
  /** How a long conversation is folded, shared by every Hook product. */
  compactAuto?: boolean | null;
  compactAt?: number | null;
  compactSelf?: boolean | null;
  revoked?: boolean;
}

export interface WebSession {
  token: string;
  user: AccountUser;
}

async function webRequest(path: string, body: object = {}): Promise<Response> {
  return fetch(`${ACCOUNT}/api/waitlist/web${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
}

let checking: Promise<WebSession | null> | null = null;

export function getWebSession(): Promise<WebSession | null> {
  checking ??= webRequest("/session").then(async (response) => {
    if (response.status === 403) return null;
    if (!response.ok) throw new Error("We couldn’t check your Hook account.");
    return (await response.json()).session as WebSession | null;
  }).finally(() => { checking = null; });
  return checking;
}

export function watchWebSession(check: () => void): () => void {
  function visible() { if (!document.hidden) check(); }
  function restore(event: PageTransitionEvent) { if (event.persisted) check(); }
  document.addEventListener("visibilitychange", visible);
  window.addEventListener("pageshow", restore);
  const timer = window.setInterval(visible, 60_000);
  return () => {
    document.removeEventListener("visibilitychange", visible);
    window.removeEventListener("pageshow", restore);
    window.clearInterval(timer);
  };
}

export function reloadOnAccountChange(): () => void {
  return watchWebSession(() => {
    void getWebSession().then((session) => {
      if ((session?.token ?? null) !== token()) location.reload();
    }).catch(() => { /* A network failure is not a sign-out. */ });
  });
}

export async function startWebSignIn(): Promise<void> {
  const response = await webRequest("/google");
  if (!response.ok) throw new Error("We couldn’t open Google sign-in. Please try again.");
  const result = await response.json();
  if (result.authenticated) location.reload();
  else if (typeof result.url === "string") location.assign(result.url);
  else throw new Error("We couldn’t open Google sign-in. Please try again.");
}

export async function endWebSession(): Promise<void> {
  const response = await webRequest("/logout");
  if (!response.ok) throw new Error("We couldn’t sign you out. Please try again.");
  setToken(null);
}

export function takeSignupError(): string | null {
  const url = new URL(location.href);
  const code = url.searchParams.get("signup");
  if (!code) return null;
  url.searchParams.delete("signup");
  history.replaceState(history.state, "", url);
  if (code === "cancelled") return "Google sign-in was canceled.";
  return "We couldn’t complete Google sign-in. Please try again.";
}

export async function claimLandingPrompt(id: string): Promise<string> {
  const response = await webRequest("/prompt/claim", { id });
  if (!response.ok) throw new Error("That message could not be loaded. Try sending it again from the Hook homepage.");
  return (await response.json()).text as string;
}
