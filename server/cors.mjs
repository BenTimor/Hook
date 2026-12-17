/**
 * Cross-origin access for the web product, and for nothing else.
 *
 * Every other Hook client is a native app: a desktop window, the phone, Hook
 * Browser's host. They speak to this service from outside a browser, where an
 * `Origin` means nothing. A tab is different — `apps/web` runs the real engine in
 * a page served from the site's own origin, so every account call it makes is
 * cross-origin, and the browser will not hand it the answer without the headers
 * below.
 *
 * **Why an allowlist rather than `*`.** The sign-in flow here is the device flow:
 * a tab asks for a code, shows it, and receives a token once the person approves
 * it in the account they are already signed into. `*` would let any page on the
 * web start that flow, and the code it displays is one somebody could be talked
 * into approving — the same phishing shape the flow already has, made free of
 * "install our client first". So the origins are named: the site itself and
 * whatever `HOOK_WEB_ORIGINS` adds.
 *
 * **No cookies, so no `Access-Control-Allow-Credentials`.** The token is a
 * bearer header the page keeps in its own storage. A request a page did not
 * deliberately make carries no credential of the person, which is what keeps this
 * from being a CSRF surface: nothing here can be reached by ambient authority.
 */

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** The dev server `apps/web` runs on, when the site is a local one. */
const DEV_PORT = "1430";

function normalize(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    // Origins only: a path here would silently never match a request's header.
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Every origin a tab may be served from: the site, the tab's dev server when the
 * site is local, and `HOOK_WEB_ORIGINS` (`https://app.example.com,https://other`).
 */
export function webOrigins(env) {
  const origins = new Set();
  const site = normalize(env.WAITLIST_ORIGIN || "http://localhost:5173");
  if (site) {
    origins.add(site);
    const url = new URL(site);
    if (url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname)) {
      origins.add(`http://127.0.0.1:${DEV_PORT}`);
      origins.add(`http://localhost:${DEV_PORT}`);
    } else if (url.protocol === "https:") {
      // The tab is a subdomain of the site (`chat.hookcode.io`), and a deployment
      // that puts it there should not have to repeat its own domain in an
      // environment variable to keep its own sign-in working. A deployment that
      // serves it elsewhere names that origin in `HOOK_WEB_ORIGINS`.
      origins.add(`https://chat.${url.hostname}`);
    }
  }
  for (const entry of String(env.HOOK_WEB_ORIGINS || "").split(",")) {
    const origin = normalize(entry);
    if (origin) origins.add(origin);
  }
  return origins;
}

/**
 * The middleware. Mounted on `/api` before any route, so a preflight is answered
 * before express has a chance to 404 it.
 *
 * An origin that is not on the list gets no headers at all: the request still
 * reaches its route (a native client is indistinguishable from a browser's
 * `fetch` at this layer, and it must keep working), and the browser is what
 * refuses to hand the answer to the page.
 */
export function corsForWeb(env) {
  const origins = webOrigins(env);
  return (req, res, next) => {
    const origin = req.get("origin");
    if (origin && origins.has(origin)) {
      res.set({
        "Access-Control-Allow-Origin": origin,
        // The answer depends on who asked, so a cache must key on it.
        Vary: "Origin",
        "Access-Control-Expose-Headers": "content-type",
      });
      if (req.method === "OPTIONS") {
        res.set({
          "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
          "Access-Control-Allow-Headers": "authorization, content-type",
          // Ten minutes: a preflight per request would be three round trips for
          // every token a reply streams.
          "Access-Control-Max-Age": "600",
        });
        res.status(204).end();
        return;
      }
    }
    next();
  };
}
