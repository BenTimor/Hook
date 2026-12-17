/**
 * The account, for a tab.
 *
 * Three things live here and nowhere else: where the service is, whether there
 * is a session, and one HTTP call. The engine asks for the third through
 * `config.http`; it never learns where the token came from or how it was stored.
 *
 * A tab is signed in by a token in this browser's storage. That is on purpose:
 * a signed-out tab must send nothing anywhere (`docs/` calls it local-only), so
 * being signed in has to be something the person did deliberately, not a cookie
 * a page acquires by being loaded.
 */

// Where the account service is. A built tab is served by the host that answers
// `/api` (`chat.hookcode.io` proxies it to the container), so its default is the
// page it is already on: no origin, no preflight, and nothing to configure. The
// dev server has no API behind it, so development points at the site unless
// `VITE_HOOK_API` names somewhere else.
const CONFIGURED = (import.meta.env.VITE_HOOK_API as string | undefined)?.trim();
const SERVICE = CONFIGURED || (import.meta.env.DEV ? "https://hookcode.io" : "");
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
function headers(): Record<string, string> {
  const value = token();
  return value
    ? { "Content-Type": "application/json", Authorization: `Bearer ${value}` }
    : { "Content-Type": "application/json" };
}

/**
 * One call to the account service.
 *
 * The engine names the route; this function only carries it. `method` comes from
 * `hook-web`'s own routing table, so a new account function is added in Rust and
 * appears here without a second list to keep in step.
 */
export async function http(method: string, path: string, body: string): Promise<unknown> {
  const init: RequestInit = { method, headers: headers(), credentials: "omit" };
  if (method !== "GET" && method !== "HEAD" && body && body !== "null") {
    init.body = body;
  }
  const response = await fetch(`${serviceRoot()}${path}`, init);
  const text = await response.text();
  if (!response.ok) {
    let message = text.trim();
    try {
      const parsed = JSON.parse(text) as { error?: string; message?: string };
      message = parsed.error ?? parsed.message ?? message;
    } catch {
      // Not JSON: the text is the message.
    }
    throw new Error(
      message || `${response.status} ${response.statusText}`.trim() || "the request failed",
    );
  }
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
