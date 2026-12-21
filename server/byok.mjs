import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { json, Router } from "express";
import { byokOrigins, localDeployment } from "./cors.mjs";
import { apiError } from "./tokens.mjs";

/**
 * Hook's BYOK relay: a tab's own model endpoint, called from the server.
 *
 * A page on `chat.hookcode.io` can only read an answer from a provider whose
 * CORS policy names that origin, and almost none do: the browser blocks the
 * response before the page sees a single token of it. This router is the way
 * round. The page calls us on a different origin (`byok.hookcode.io`), we
 * forward the same request to the endpoint it names, and the answer streams
 * back byte for byte — so the turn in the tab is the same turn, only relayed.
 *
 * What makes it safe to expose:
 *
 * - **It holds no credential of ours.** The key is the caller's own: it arrives
 *   in `authorization`, is forwarded verbatim, and is never logged, stored or
 *   written anywhere.
 * - **Only Hook's own pages may call it.** `byokOrigins` is the web allowlist
 *   from `cors.mjs` plus the Workspace tab's subdomain. A browser always sends
 *   `Origin` on a cross-origin call, and a request whose `Origin` is not on the
 *   list is refused outright rather than merely left without CORS headers: the
 *   relay is not a public gateway, so a page elsewhere cannot borrow it as an
 *   open relay through its visitors' browsers. It is not a password — `curl`
 *   can claim any origin — which is why the next rule matters more.
 * - **It only calls public `https` hosts.** No loopback, no private or
 *   link-local range, no redirects followed (a redirect would be the way back
 *   into the VPS's own network), and a plain-`http` endpoint is only reachable
 *   on a deployment that is itself local (a dev machine, a test). So the worst
 *   a caller can do is proxy their own traffic through the box.
 * - **It works signed in or signed out.** There is no account here: Hook's own
 *   models are elsewhere (`deepseek.mjs`), and a personal endpoint is the
 *   person's own key on the person's own provider.
 *
 * The contract, which `crates/hook-web` and `apps/workspace-web` speak, is
 * mounted at `/v1` on `byok.hookcode.io` (and at `/api/byok/v1` on the main
 * site, where a local dev page points):
 *
 *   POST /chat/completions
 *     body = the OpenAI-compatible request, unchanged
 *     authorization: Bearer <the person's provider key>  (forwarded as-is)
 *     x-hook-upstream: the endpoint's base URL, or its full /chat/completions URL
 *     x-opencode-session: the conversation's session for OpenCode (forwarded)
 *
 *   GET /models
 *     authorization and x-hook-upstream as above
 *
 * The answer — SSE or JSON, or the provider's own error body — is relayed with
 * its status and content type.
 *
 * Only those named headers cross the relay. A page cannot make it forward an
 * arbitrary header (no cookie, no host override): `x-opencode-session` is here
 * because OpenCode refuses a request without it and a browser cannot send it
 * to OpenCode itself — the value is derived from the chat id by the shared rule
 * in `crates/hook-engine/src/request.rs`.
 */

const CHAT = "/chat/completions";
const MODELS = "/models";

/** Requests in flight, and per minute, from one address. */
const MAX_CONCURRENT = 6;
const MAX_PER_MINUTE = 120;
/** How long a provider may take to send its first byte (a long answer streams). */
const CONNECT_TIMEOUT_MS = 60_000;
/** How much of a provider's error body is relayed. */
const MAX_ERROR_BYTES = 16_384;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function ipv4Blocked(address) {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255))
    return true;
  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function ipv6Blocked(address) {
  const value = address.toLowerCase().split("%")[0];
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(value);
  if (mapped) return ipv4Blocked(mapped[1]);
  // The same mapping written in hex pairs: `::ffff:7f00:1`.
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(value);
  if (hex) {
    const high = parseInt(hex[1], 16);
    const low = parseInt(hex[2], 16);
    return ipv4Blocked(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
  }
  if (value === "::" || value === "::1") return true;
  const lead = parseInt(value.split(":")[0] || "0", 16);
  // fc00::/7 unique local, fe80::/10 link local, ff00::/8 multicast.
  if ((lead & 0xfe00) === 0xfc00) return true;
  if ((lead & 0xffc0) === 0xfe80) return true;
  if ((lead & 0xff00) === 0xff00) return true;
  // NAT64 and the deprecated site-local space.
  if (value.startsWith("64:ff9b:")) return true;
  return false;
}

/** A hostname that names this machine or a private network by name. */
function privateName(hostname) {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal"
  );
}

/**
 * The URL the relay would call, from the base the page sent.
 *
 * Same rule as the chat side (`crates/hook-web/src/session.rs::chat_url`): a
 * base is `https://host/v1`, and a URL that already names the route is not
 * doubled.
 */
export function targetUrl(base, kind) {
  const url = new URL(base);
  let path = url.pathname.replace(/\/+$/, "");
  if (kind === "chat") {
    if (!path.endsWith("/chat/completions")) path = `${path}/chat/completions`;
  } else {
    path = path.replace(/\/chat\/completions$/, "");
    if (!path.endsWith("/models")) path = `${path}/models`;
  }
  url.pathname = path || "/";
  url.search = "";
  url.hash = "";
  return url;
}

/** `{ url } | { error, status, code }` for the header a request sent. */
async function resolveTarget(raw, kind, { local }) {
  if (typeof raw !== "string" || !raw.trim()) {
    return {
      error: "Name your endpoint's URL in the x-hook-upstream header.",
      status: 400,
      code: "missing_upstream",
    };
  }
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return {
      error: "x-hook-upstream is not a URL.",
      status: 400,
      code: "invalid_upstream",
    };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return {
      error: "The relay only calls http and https endpoints.",
      status: 400,
      code: "invalid_upstream",
    };
  }
  if (url.username || url.password) {
    return {
      error: "Put the key in the authorization header, not in the URL.",
      status: 400,
      code: "invalid_upstream",
    };
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const loopback = LOCAL_HOSTS.has(host.toLowerCase()) || host === "::1";
  if (loopback) {
    // A development machine may call its own mock or Ollama through the local
    // relay. A deployed one never calls a loopback address, on either scheme.
    if (!local) {
      return {
        error: "The relay does not call private or local addresses.",
        status: 400,
        code: "private_upstream",
      };
    }
  } else {
    // A plain-http endpoint is a local one (Ollama, a mock). A deployed relay
    // has no business calling one, and a browser on https could not have either.
    if (url.protocol === "http:") {
      return {
        error: "The relay only calls https endpoints. A local http endpoint is reachable from the page directly.",
        status: 400,
        code: "insecure_upstream",
      };
    }
    if (privateName(host)) {
      return {
        error: "The relay does not call private addresses.",
        status: 400,
        code: "private_upstream",
      };
    }
    let addresses;
    try {
      addresses = await lookup(host, { all: true, verbatim: true });
    } catch {
      return {
        error: `The relay could not resolve ${host}.`,
        status: 502,
        code: "upstream_unresolved",
      };
    }
    if (!addresses.length) {
      return {
        error: `The relay could not resolve ${host}.`,
        status: 502,
        code: "upstream_unresolved",
      };
    }
    for (const { address, family } of addresses) {
      const blocked =
        (family === 6 || isIP(address) === 6) ? ipv6Blocked(address) : ipv4Blocked(address);
      if (blocked) {
        return {
          error: "The relay does not call a private or local address.",
          status: 400,
          code: "private_upstream",
        };
      }
    }
  }
  try {
    return { url: targetUrl(url.toString(), kind) };
  } catch {
    return {
      error: "x-hook-upstream is not a URL the relay can call.",
      status: 400,
      code: "invalid_upstream",
    };
  }
}

/** The address Caddy saw, not the one a client wrote in a header. */
function clientIp(req) {
  const forwarded = String(req.get("x-forwarded-for") || "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  return forwarded.at(-1) || req.socket.remoteAddress || "unknown";
}

/** Bounded fan-out per address: the relay stays up for everyone else. */
function createLimiter(maxConcurrent = MAX_CONCURRENT, maxPerMinute = MAX_PER_MINUTE) {
  const buckets = new Map();
  return {
    acquire(key) {
      const now = Date.now();
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = { window: now, count: 0, active: 0 };
        buckets.set(key, bucket);
      }
      if (now - bucket.window >= 60_000) {
        bucket.window = now;
        bucket.count = 0;
      }
      if (bucket.active >= maxConcurrent)
        return { ok: false, message: "Too many requests in flight. Wait for one to finish." };
      if (bucket.count >= maxPerMinute)
        return { ok: false, message: "Too many requests. Try again in a minute." };
      bucket.count += 1;
      bucket.active += 1;
      if (buckets.size > 10_000) buckets.clear();
      return { ok: true, release: () => (bucket.active = Math.max(0, bucket.active - 1)) };
    },
  };
}

/** The CORS gate, and the answer to a preflight. */
function gate(origins) {
  return (req, res, next) => {
    const origin = req.get("origin");
    if (!origin || !origins.has(origin)) {
      return apiError(
        res,
        403,
        "Hook's BYOK relay only answers Hook's own pages.",
        "origin_not_allowed",
      );
    }
    res.set({
      "Access-Control-Allow-Origin": origin,
      Vary: "Origin",
      "Access-Control-Expose-Headers": "content-type",
    });
    if (req.method === "OPTIONS") {
      res.set({
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers":
          "authorization, content-type, x-hook-upstream, x-opencode-session",
        "Access-Control-Max-Age": "600",
      });
      res.status(204).end();
      return;
    }
    next();
  };
}

export function createByokRouter({ env = process.env } = {}) {
  const router = Router();
  const origins = byokOrigins(env);
  const local = localDeployment(env);
  const limiter = createLimiter();

  router.use(gate(origins));
  // A chat turn with a picture in it is a few megabytes of base64; the same
  // ceiling the model proxy takes.
  router.use(json({ limit: "32mb" }));

  router.get(MODELS, (req, res) => relay(req, res, "models", { local, limiter }));
  router.post(CHAT, (req, res) => relay(req, res, "chat", { local, limiter }));

  return router;
}

async function relay(req, res, kind, { local, limiter }) {
  const target = await resolveTarget(req.get("x-hook-upstream"), kind, { local });
  if (target.error) return apiError(res, target.status, target.error, target.code);

  const slot = limiter.acquire(clientIp(req));
  if (!slot.ok) return apiError(res, 429, slot.message, "rate_limited");

  const started = Date.now();
  const controller = new AbortController();
  // Only the wait for the answer has a clock: a reply that is streaming is
  // making progress, and cutting it at a fixed time would cut real answers.
  const timer = setTimeout(() => controller.abort(), CONNECT_TIMEOUT_MS);
  let clientGone = false;
  res.on("close", () => {
    if (!res.writableEnded) {
      clientGone = true;
      controller.abort();
    }
  });

  let status = 502;
  let called = false;
  try {
    const headers = {
      accept:
        kind === "chat" && req.body?.stream === false
          ? "application/json"
          : kind === "chat"
            ? "text/event-stream"
            : "application/json",
      "user-agent": "Hook-BYOK-Relay/1.0",
    };
    // The person's own key, verbatim. Nothing else about the request survives:
    // no cookie, no Hook header, no account.
    const authorization = req.get("authorization");
    if (authorization) headers.authorization = authorization;
    // The one other header a provider needs from a page: OpenCode routes a
    // conversation by this and answers 400 without it. Named, validated and
    // forwarded — never an arbitrary pass-through.
    const session = (req.get("x-opencode-session") || "").trim();
    if (/^[A-Za-z0-9._:-]{1,200}$/.test(session)) {
      headers["x-opencode-session"] = session;
    }

    let body;
    if (kind === "chat") {
      const payload = req.body;
      if (!payload || typeof payload !== "object" || Array.isArray(payload))
        return apiError(res, 400, "Expected a JSON object.", "invalid_body");
      if (!Array.isArray(payload.messages) || payload.messages.length === 0)
        return apiError(res, 400, "`messages` must be a non-empty array.", "invalid_messages");
      headers["content-type"] = "application/json";
      body = JSON.stringify(payload);
    }

    called = true;
    const response = await fetch(target.url, {
      method: kind === "chat" ? "POST" : "GET",
      headers,
      body,
      // A redirect is the way back into the box's own network: none is followed.
      redirect: "manual",
      signal: controller.signal,
    });
    clearTimeout(timer);
    status = response.status;
    const contentType = response.headers.get("content-type") || "";

    if (response.status >= 300 && response.status < 400) {
      return apiError(
        res,
        502,
        "That endpoint redirected the request. The relay does not follow redirects — use the endpoint's real address.",
        "upstream_redirect",
      );
    }

    if (!response.ok) {
      const raw = (await response.text()).slice(0, MAX_ERROR_BYTES);
      let payload = raw;
      try {
        payload = JSON.parse(raw);
      } catch {
        // Relay the provider's own words as text; it is already an error.
      }
      res.status(response.status);
      if (typeof payload === "string")
        return res.type(contentType || "text/plain").send(payload);
      return res.type("application/json").json(payload);
    }

    if (contentType.includes("text/event-stream")) {
      res.status(200);
      res.set({
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-store",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      res.flushHeaders?.();
      for await (const chunk of response.body) {
        if (res.writableEnded) break;
        res.write(chunk);
      }
      res.end();
      return;
    }

    const bytes = Buffer.from(await response.arrayBuffer());
    res.status(200).type(contentType || "application/json").send(bytes);
  } catch (error) {
    if (clientGone) {
      status = 499;
    } else if (controller.signal.aborted) {
      status = 504;
      if (!res.headersSent)
        return apiError(res, 504, "That endpoint took too long to answer.", "upstream_timeout");
    } else if (!res.headersSent) {
      status = 502;
      return apiError(
        res,
        502,
        `Could not reach that endpoint: ${error.message}`,
        "upstream_error",
      );
    } else if (!res.writableEnded) {
      // The reply has started: finish the SSE stream with an error frame rather
      // than leaving the page waiting for tokens that will never come.
      res.write(
        `data: ${JSON.stringify({
          error: { message: `The relay lost the endpoint's stream: ${error.message}` },
        })}\n\n`,
      );
      res.end();
    }
  } finally {
    clearTimeout(timer);
    slot.release();
    if (called) {
      // The host and the status only: the path can name a deployment, and the
      // key never appears in a log line.
      console.log(
        `hook: byok relay ${target.url.host} ${status} ${Date.now() - started}ms`,
      );
    }
  }
}
