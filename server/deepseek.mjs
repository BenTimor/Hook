import { json, Router } from "express";
import { planOf } from "./plans.mjs";
import { charge, creditRefusal, creditsEnabled } from "./credits.mjs";
import { declaredVision } from "./modalities.mjs";
import {
  costMicros,
  keyed,
  liveCapabilities,
  minimumMicros,
  opencodeSession,
  priced,
  providers as catalogueProviders,
  refForId,
  splitModelRef,
  upstream as catalogueUpstream,
} from "./providers.mjs";
import { apiError, requireApiUser } from "./tokens.mjs";

/**
 * A transparent OpenAI-compatible endpoint in front of the model gateways Hook
 * serves.
 *
 * Hook (and the pi coding agent Hook ships) send the same shape they would
 * send to any OpenAI-compatible provider: `{ messages, tools?, stream? }`. The
 * one thing this proxy interprets is `model`: a `provider/model` ref from the
 * catalogue (`deepseek/deepseek-flash`), which selects both the upstream and
 * the price. Anything else — an empty field, `hook`, or the id this build was
 * compiled with — means "whatever this deployment serves by default".
 *
 * Every request is **priced before it starts and charged after it finishes**:
 * `creditRefusal` holds the line on prepaid credits, and `charge` writes what
 * the request actually cost into the ledger. A model with no published price is
 * refused rather than billed at a guess.
 *
 * The SSE stream is relayed byte-for-byte, and the usage block is mirrored into
 * `usage_events` so token counts and cache hits can be analysed per user, per
 * chat, per model and per coding-agent run.
 *
 * One of the gateways needs more than a key: see `DEEPSEEK_SESSION_HEADER`.
 */

const DEFAULT_MODEL = "deepseek-flash";
const MAX_CONCURRENT = 8;
const MAX_PER_MINUTE = 240;

/**
 * The catalogue row that prices this deployment's own model.
 *
 * `DEEPSEEK_MODEL` names the id **the gateway speaks** (`deepseek-v4.1-flash`
 * on OpenCode Go, `deepseek-flash` on DeepSeek's own API), while the catalogue
 * addresses a model as `provider/model`. Resolving that id against every model
 * the catalogue sells is what lets a deployment serve its own model from
 * credits: without it, turning metering on refused that request — the one the
 * app makes whenever it names no model at all — and nothing on the deployment
 * used Hook's models until the picker named one by hand.
 *
 * A full ref works too. Null means no row prices the model: metered use is then
 * refused rather than billed at a guess.
 */
export function ownModel(env = process.env) {
  const value = String(env.DEEPSEEK_MODEL || DEFAULT_MODEL).trim();
  if (!value) return null;
  return (
    catalogueUpstream(value, env) ??
    catalogueUpstream(refForId(value) ?? `deepseek/${value}`, env)
  );
}

/**
 * Whether the deployment's own model is the DeepSeek catalogue provider, which
 * is the only case `DEEPSEEK_BASE_URL` means "the DeepSeek rows live here".
 *
 * That variable names the chat upstream, so a deployment whose gateway is
 * DeepSeek-shaped (a mock, a self-hosted server) expects `deepseek/…` refs to
 * go there, with their own ids. A deployment whose own model is a different
 * provider (OpenCode Go, say) is not talking to api.deepseek.com at all, and its
 * DeepSeek rows have to go where that file says — or the picker offers a vendor
 * the gateway has never heard of.
 */
export function ownGatewayIsDeepseek(env = process.env) {
  return ownModel(env)?.provider === "deepseek";
}

function upstreamBase(env) {
  const base = (env.DEEPSEEK_BASE_URL || "https://api.deepseek.com").replace(
    /\/+$/,
    "",
  );
  return base.replace(/\/(chat\/completions|completions)$/, "");
}

function upstreamUrl(env) {
  const base = upstreamBase(env);
  if (base.endsWith("/chat/completions")) return base;
  return `${base}/chat/completions`;
}

/**
 * Web search is a separate upstream with its own account and key: OpenCode Go
 * is a model gateway with no search API, so pointing the chat at it must not
 * drag the search tool along. `DEEPSEEK_SEARCH_BASE_URL` names that service,
 * and `DEEPSEEK_SEARCH_API_KEY` its key; unset, both fall back to the chat
 * provider, which is what a DeepSeek-everywhere deployment has.
 */
function searchBase(env) {
  return (
    env.DEEPSEEK_SEARCH_BASE_URL ||
    env.DEEPSEEK_BASE_URL ||
    "https://api.deepseek.com"
  )
    .replace(/\/+$/, "")
    .replace(/\/(chat\/completions|completions|v1\/tools\/search)$/, "");
}

/** DeepSeek's standalone Search API lives under /v1/tools/search. */
export function searchUrl(env) {
  const base = searchBase(env);
  return base.endsWith("/v1")
    ? `${base}/tools/search`
    : `${base}/v1/tools/search`;
}

/**
 * The conversation a request belongs to, in the form a routing gateway wants:
 * one value per chat, one per coding-agent run, the account for anything that
 * names neither. It has to be stable across a conversation, or the gateway
 * loses both its routing and its prompt cache — and it is the same derived
 * value the clients send a provider directly (`opencodeSession`), so a
 * conversation is one session whether it was served from credits or from a
 * personal key.
 */
function sessionId(req, row) {
  return opencodeSession(
    headerId(req, "x-hook-chat-id") ||
      headerId(req, "x-hook-agent-id") ||
      row.google_subject,
  );
}

function headerId(req, name, max = 120) {
  const raw = req.get(name);
  if (typeof raw !== "string") return null;
  const value = raw.trim().slice(0, max);
  return value || null;
}

function parseUsage(value) {
  if (!value || typeof value !== "object") return null;
  const prompt = Number(value.prompt_tokens) || 0;
  const completion = Number(value.completion_tokens) || 0;
  const hit =
    Number(value.prompt_cache_hit_tokens) ||
    Number(value.prompt_tokens_details?.cached_tokens) ||
    0;
  const miss =
    value.prompt_cache_miss_tokens === undefined
      ? Math.max(prompt - hit, 0)
      : Number(value.prompt_cache_miss_tokens) || 0;
  return {
    prompt,
    completion,
    hit,
    miss,
    reasoning: Number(value.completion_tokens_details?.reasoning_tokens) || 0,
  };
}

/**
 * Roughly how many tokens a request's prompt is, before any provider has
 * counted it.
 *
 * The credit check has to happen **before** the fetch, and no tokenizer of any
 * of these models is available here, so this is the same four-characters-per-
 * token estimate the client uses to decide when to compact a chat. It is only
 * ever used for the minimum balance a request may start with — the charge
 * afterwards uses the provider's own numbers — so an estimate that is a little
 * off costs a little headroom, never money.
 */
function estimateTokens(body) {
  const size = (value) => {
    if (typeof value === "string") return value.length;
    if (Array.isArray(value)) return value.reduce((sum, item) => sum + size(item), 0);
    if (value && typeof value === "object") {
      // A picture part is a URL or a base64 blob, not text: charge a flat rate
      // for it rather than for its characters.
      if (value.type === "image_url" || value.image_url) return 1_000 * 4;
      return Object.values(value).reduce((sum, item) => sum + size(item), 0);
    }
    return 0;
  };
  const prompt = size(body.messages) + size(body.tools) + size(body.system);
  return Math.ceil(prompt / 4) + 64;
}

/**
 * One model's card, in the shape the app reads at startup: the id it sends
 * back, the window it has, and whether it accepts image parts.
 *
 * `card` is the catalogue row; without one this answers for the deployment's
 * own default model, which is what a build compiled before the catalogue asks
 * about.
 */
export function modelCard(env, ref, owner, card, live) {
  return {
    id: ref,
    object: "model",
    owned_by: owner || "hook",
    name: card?.name ?? "Hook",
    context_window: card?.context || Number(env.HOOK_CONTEXT_WINDOW) || 1_048_576,
    max_output_tokens: card?.maxOutput || Number(env.HOOK_MAX_OUTPUT_TOKENS) || 393_216,
    /**
     * A model that cannot see images must say so, or Hook sends a picture the
     * provider then silently drops — which is what it did, and the model then
     * answered that it could not see the picture it had been given. The
     * endpoint's own card decides where it publishes one; the file is the
     * declared fallback for an upstream that says nothing.
     */
    input_modalities: card
      ? declaredVision(card, live?.get(ref))
        ? ["text", "image"]
        : ["text"]
      : ["text", "image"],
    /**
     * The levels the thinking control offers for this model, when the catalogue
     * row names them. A row that says nothing leaves it out rather than
     * inventing a list: the app then offers the names every thinking model here
     * understands. `none` is sent as nothing at all, which is off.
     */
    ...(card?.thinking ? { thinking_levels: card.thinking } : {}),
  };
}

/**
 * Keep the proxy from being an unbounded fan-out if a token leaks. This is a
 * per-process guard; the real spend control is the approval list.
 */
function createLimiter(maxConcurrent = MAX_CONCURRENT, maxPerMinute = MAX_PER_MINUTE) {
  const buckets = new Map();
  return {
    acquire(subject) {
      const now = Date.now();
      let bucket = buckets.get(subject);
      if (!bucket) {
        bucket = { window: now, count: 0, active: 0 };
        buckets.set(subject, bucket);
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

/**
 * The card a request for the deployment's own model answers.
 *
 * `/models?model=hook` is what Hook asks to learn whether it may hand a picture
 * to the model, and `hook` is served by the legacy route — the deployment's own
 * model — not by whichever model happens to come first in the catalogue. Saying
 * `cards[0]` there told a client the capabilities of a different model.
 */
export function defaultCard(cards, own, legacyModel) {
  const ref = own?.ref ?? legacyModel;
  return cards.find((card) => card.id === ref) ?? cards[0];
}

export function createProxyRouter({ env, db }) {
  const router = Router();
  router.use(json({ limit: "64mb" }));
  const limiter = createLimiter();
  // Search is a separate upstream API with its own account-level QPS. Keep it
  // from fanning out faster than a user can reasonably type.
  const searchLimiter = createLimiter(4, 60);
  const modelId = env.HOOK_MODEL_ID || "hook";
  const apiKey = env.DEEPSEEK_API_KEY || "";
  // The search tool bills to its own account. Without a search key the chat
  // key is used, which is what a single-provider deployment wants.
  const searchKey = (env.DEEPSEEK_SEARCH_API_KEY || "").trim() || apiKey;
  // OpenCode Go routes every inference request by a stable session header and
  // answers `400 MissingSessionID` to one without it, before it looks at the
  // key. DeepSeek wants no such header, so the name is configuration rather
  // than a guess: empty (the default) sends none. An invalid header name would
  // make fetch throw on every turn, so it is refused at startup instead.
  const sessionHeader = (env.DEEPSEEK_SESSION_HEADER || "").trim().toLowerCase();
  if (sessionHeader && !/^[a-z0-9][a-z0-9-]*$/.test(sessionHeader))
    throw new Error(
      `DEEPSEEK_SESSION_HEADER is not a valid header name: ${sessionHeader}`,
    );
  const url = upstreamUrl(env);

  /**
   * The one-model deployment this file started as: `DEEPSEEK_BASE_URL` +
   * `DEEPSEEK_MODEL`, billed at the catalogue price for that model when the
   * catalogue has one. It stays the answer for a request that names no model at
   * all, which is what every client did before there was a picker.
   */
  const legacy = {
    model: env.DEEPSEEK_MODEL || DEFAULT_MODEL,
    url,
    key: apiKey,
    sessionHeader: sessionHeader || null,
  };
  // Resolved once, at boot: the catalogue is a file on disk and a deployment
  // does not change its own model while it runs.
  const own = ownModel(env);
  // One credential per vendor: the own route uses the key of the catalogue row it
  // resolves to, and falls back to the `DEEPSEEK_*` one so a deployment that has
  // not split them yet keeps working.
  const ownKey = own?.key || apiKey;
  const deepseekIsOwn = ownGatewayIsDeepseek(env);

  function legacyRoute() {
    return {
      ref: own?.ref ?? legacy.model,
      url: legacy.url,
      key: ownKey,
      // A gateway that routes by a session header is the row's business too.
      sessionHeader: own?.sessionHeader || legacy.sessionHeader,
      // The upstream still speaks its own model id, not the ref.
      sendModel: legacy.model,
      price: own ? { provider: own.provider, model: own.modelId } : null,
    };
  }

  /**
   * Which upstream a request goes to, and what it will be billed as.
   *
   * `price: null` is a real answer: the request is served when credits are off
   * and refused when they are on, because nothing here knows what it costs.
   */
  function resolveRoute(raw) {
    const value = typeof raw === "string" ? raw.trim() : "";
    if (value && value !== modelId) {
      const direct = catalogueUpstream(value, env);
      if (direct) return fromCatalogue(direct);
      const bare = refForId(value);
      if (bare) return fromCatalogue(catalogueUpstream(bare, env));
      if (value === legacy.model) return legacyRoute();
      // A ref whose model has no price is not servable from credits, and one
      // whose provider is unknown is a typo. Both are refused by name rather
      // than quietly served as something else.
      return {
        error: splitModelRef(value) ? "model_not_priced" : "model_not_available",
        model: value,
      };
    }
    return legacyRoute();
  }

  /** Every servable model as a `/models` card, in catalogue order. */
  function catalogueCards(live) {
    const cards = [];
    for (const entry of catalogueProviders()) {
      // A provider this deployment has no key for is not offered anywhere, not
      // even as a card: the model picker and the proxy read the same list.
      if (!keyed(entry, env)) continue;
      for (const card of entry.models.filter(priced)) {
        cards.push(
          modelCard(env, `${entry.id}/${card.id}`, entry.name, card, live),
        );
      }
    }
    // Nothing priced: the deployment still serves its own default model.
    if (cards.length === 0) cards.push(modelCard(env, modelId, "Hook", null, live));
    return cards;
  }

  function fromCatalogue(entry) {
    // A deployment that runs a DeepSeek-shaped gateway **as its own model** means
    // the DeepSeek provider by `DEEPSEEK_BASE_URL`: the catalogue still prices the
    // ref, the requests go where the operator said. (Mock and self-hosted builds
    // rely on this; the other providers always use the file's own URL.) When the
    // own model belongs to another provider, `deepseek/…` is really DeepSeek and
    // goes to api.deepseek.com with a DeepSeek key.
    const overridden =
      entry.provider === "deepseek" && deepseekIsOwn && env.DEEPSEEK_BASE_URL
        ? upstreamBase(env)
        : entry.baseUrl;
    return {
      ref: entry.ref,
      url: `${overridden}${entry.chatPath}`,
      key: entry.key,
      sessionHeader: entry.sessionHeader,
      sendModel: entry.modelId,
      price: { provider: entry.provider, model: entry.modelId },
    };
  }

  function record(req, row, status, usage, started, ttft, model) {
    const elapsed = Date.now() - started;
    try {
      db.prepare(
        `INSERT INTO usage_events
           (google_subject, chat_id, agent_id, surface, model, status,
            prompt_tokens, completion_tokens, cache_hit_tokens,
            cache_miss_tokens, reasoning_tokens, duration_ms, ttft_ms,
            plan, message_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        row.google_subject,
        headerId(req, "x-hook-chat-id"),
        headerId(req, "x-hook-agent-id"),
        headerId(req, "x-hook-surface", 32) || "api",
        model,
        status,
        usage?.prompt ?? 0,
        usage?.completion ?? 0,
        usage?.hit ?? 0,
        usage?.miss ?? 0,
        usage?.reasoning ?? 0,
        elapsed,
        ttft,
        // Kept per event, not read from the account later: a plan change must
        // not rewrite what an old request was served under.
        planOf(row),
        headerId(req, "x-hook-message-id", 64),
      );
    } catch (error) {
      // Usage must never take a reply down with it.
      console.error("hook: could not record model usage", error.message);
    }
  }

  /**
   * `/models` is what Hook asks at startup to learn what the model can do —
   * whether it can see images, and how much room it has. With a catalogue there
   * is more than one model, so the app asks for the one it means
   * (`?model=provider/model`) and gets that card; without a name, the list.
   */
  router.get("/models", async (req, res) => {
    const row = requireApiUser(db, req, res);
    if (!row) return;
    // Cached and warmed at boot, so this is a lookup, not a request to four
    // gateways. A deployment that could not reach one keeps its declared values.
    const capabilities = await liveCapabilities(env).catch(() => null);
    const cards = catalogueCards(capabilities);
    const wanted = typeof req.query.model === "string" ? req.query.model.trim() : "";
    if (!wanted) return res.json({ object: "list", data: cards });
    const ref = refForId(wanted) ?? (catalogueUpstream(wanted, env) ? wanted : null);
    // A request that names the deployment's own model (or `""`) is served by
    // the legacy route, so *that* model's card is the answer — not the first
    // card in the catalogue, which is a different model on a deployment that
    // sells several. Hook asks for this card to learn whether it may send a
    // picture, and the wrong card there withholds one from a model that reads
    // them (or sends one to a model that does not).
    const fallback = defaultCard(cards, own, legacy.model);
    const match =
      (ref && cards.find((card) => card.id === ref)) ||
      (wanted === modelId || wanted === legacy.model ? fallback : null);
    res.json({ object: "list", data: match ? [match] : [] });
  });

  /**
   * DeepSeek's standalone Search API, exposed to Hook's agents as a regular
   * function tool. The built-in `deepseek_web_search` server tool cannot be
   * mixed with the agents' own function tools, so they call this instead.
   */
  router.post("/search", async (req, res) => {
    const row = requireApiUser(db, req, res);
    if (!row) return;
    if (!searchKey)
      return apiError(
        res,
        503,
        "The model service is not configured yet.",
        "upstream_unavailable",
      );

    const query = typeof req.body?.query === "string" ? req.body.query.trim() : "";
    if (!query || query.length > 128)
      return apiError(
        res,
        400,
        "`query` must be between 1 and 128 characters.",
        "invalid_query",
      );
    const count = Number.isInteger(req.body?.count)
      ? Math.min(10, Math.max(1, req.body.count))
      : 6;
    const upstream = { query, count };
    if (typeof req.body?.ori_question === "string") {
      const question = req.body.ori_question.trim();
      if (question && question.length <= 128)
        upstream.ori_question = question;
    }
    if (typeof req.body?.need_content === "boolean")
      upstream.need_content = req.body.need_content;

    const slot = searchLimiter.acquire(row.google_subject);
    if (!slot.ok) return apiError(res, 429, slot.message, "rate_limited");
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });
    try {
      const response = await fetch(searchUrl(env), {
        method: "POST",
        headers: {
          authorization: `Bearer ${searchKey}`,
          "content-type": "application/json",
          "user-agent": "Hook-Proxy/1.0",
        },
        body: JSON.stringify(upstream),
        signal: controller.signal,
      });
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          console.error(
            `hook: the upstream search service rejected the server credentials (${response.status})`,
          );
          return apiError(
            res,
            502,
            "Web search is unavailable right now. Please try again shortly.",
            "upstream_auth",
          );
        }
        const raw = (await response.text()).slice(0, 2_000);
        let message = raw;
        try {
          const parsed = JSON.parse(raw);
          message = parsed?.error?.message || parsed?.message || raw;
        } catch {
          // Keep the provider's text.
        }
        return apiError(
          res,
          response.status === 429 ? 429 : 502,
          `Web search failed: ${message || response.status}`,
          "search_failed",
        );
      }
      const payload = await response.json();
      const results = Array.isArray(payload?.results) ? payload.results : [];
      console.log(
        `hook: web search for ${row.google_subject} (${results.length} results, ${Date.now() - started}ms)`,
      );
      res.json({ query, results });
    } catch (error) {
      if (controller.signal.aborted && !res.headersSent)
        return apiError(res, 504, "Web search timed out. Try again.", "search_timeout");
      if (!res.headersSent)
        return apiError(
          res,
          502,
          `Web search failed: ${error.message}`,
          "search_failed",
        );
    } finally {
      clearTimeout(timer);
      slot.release();
    }
  });

  router.post("/chat/completions", async (req, res) => {
    const row = requireApiUser(db, req, res);
    if (!row) return;

    const body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body))
      return apiError(res, 400, "Expected a JSON object.", "invalid_body");
    if (!Array.isArray(body.messages) || body.messages.length === 0)
      return apiError(res, 400, "`messages` must be a non-empty array.", "invalid_messages");

    // Which model this request is for. The app sends a `provider/model` ref from
    // the catalogue; a client compiled before the picker sends `hook`.
    const route = resolveRoute(body.model);
    if (route.error === "model_not_available") {
      return apiError(
        res,
        400,
        `This server does not serve "${route.model}". Pick a model from the list in Hook.`,
        "model_unavailable",
      );
    }
    if (route.error === "model_not_priced") {
      return apiError(
        res,
        400,
        `There is no published price for "${route.model}", so it cannot be paid for from credits. Bring your own key for it in Settings, or pick another model.`,
        "model_not_priced",
      );
    }
    if (!route.key)
      return apiError(
        res,
        503,
        "The model service is not configured yet.",
        "upstream_unavailable",
      );

    // Credits are prepaid, so the balance is checked before the fetch, against
    // the prompt as it stands plus the model's whole output ceiling. The charge
    // afterwards is what it actually cost.
    const at = new Date();
    const minimum = route.price
      ? minimumMicros(route.price.provider, route.price.model, estimateTokens(body), at)
      : null;
    const refusal = creditRefusal(db, row.google_subject, minimum);
    if (refusal) return apiError(res, 402, refusal.message, refusal.code);

    // Credits are the only limit. There is no plan tier any more: an account
    // either brought its own provider or has a balance, and `creditRefusal`
    // above has already refused a request the balance cannot cover.

    const slot = limiter.acquire(row.google_subject);
    if (!slot.ok) return apiError(res, 429, slot.message, "rate_limited");

    const started = Date.now();
    const controller = new AbortController();
    let clientGone = false;
    res.on("close", () => {
      if (!res.writableEnded) {
        clientGone = true;
        controller.abort();
      }
    });

    const upstream = {
      ...body,
      // The upstream speaks its own model id; the ref never leaves this file.
      model: route.sendModel,
      stream: body.stream !== false,
    };
    // `stream_options` is only legal alongside `stream: true` — DeepSeek answers
    // `400 stream_options should be set along with stream = true` otherwise, so a
    // non-streaming call (a probe, a client that asked for one) must not carry
    // it. Its usage block is in the body, which is where this reads it.
    if (upstream.stream) {
      upstream.stream_options = {
        ...(body.stream_options && typeof body.stream_options === "object"
          ? body.stream_options
          : {}),
        include_usage: true,
      };
    } else {
      delete upstream.stream_options;
    }

    let usage = null;
    let ttft = null;
    let status = 502;
    try {
      const response = await fetch(route.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${route.key}`,
          "content-type": "application/json",
          accept: upstream.stream ? "text/event-stream" : "application/json",
          "user-agent": "Hook-Proxy/1.0",
          ...(route.sessionHeader
            ? { [route.sessionHeader]: sessionId(req, row) }
            : {}),
        },
        body: JSON.stringify(upstream),
        signal: controller.signal,
      });
      status = response.status;
      const contentType = response.headers.get("content-type") || "";

      if (!response.ok) {
        // A bad server-side provider key must not look like a revoked Hook
        // session: the app signs out on 401/403 from this proxy. Surface those
        // as a 502 instead.
        if (response.status === 401 || response.status === 403) {
          console.error(
            `hook: the upstream model service rejected the server credentials (${response.status})`,
          );
          status = 502;
          return apiError(
            res,
            502,
            "The model service is unavailable right now. Please try again shortly.",
            "upstream_auth",
          );
        }
        const raw = (await response.text()).slice(0, 16_384);
        let payload = raw;
        try {
          payload = JSON.parse(raw);
        } catch {
          // Relay the provider's text as-is; it is already an error.
        }
        res.status(response.status);
        if (typeof payload === "string")
          return res.type(contentType || "text/plain").send(payload);
        return res.type("application/json").json(payload);
      }

      if (!contentType.includes("text/event-stream")) {
        const payload = await response.json();
        usage = parseUsage(payload.usage);
        res.status(200).json(payload);
        return;
      }

      res.status(200);
      res.set({
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-store",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      res.flushHeaders?.();

      const decoder = new TextDecoder();
      let buffer = "";
      for await (const chunk of response.body) {
        if (res.writableEnded) break;
        if (ttft === null) ttft = Date.now() - started;
        res.write(chunk);
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const data = trimmed.slice(5).trim();
          if (!data || data === "[DONE]") continue;
          try {
            const frame = JSON.parse(data);
            if (frame.usage) usage = parseUsage(frame.usage);
          } catch {
            // A partial or non-JSON frame is not ours to interpret.
          }
        }
      }
      res.end();
    } catch (error) {
      if (clientGone) {
        status = 499;
      } else {
        status = 502;
        if (res.headersSent) {
          // The reply has started; finish the SSE stream with an error frame
          // rather than leaving the client waiting forever.
          if (!res.writableEnded) {
            res.write(
              `data: ${JSON.stringify({
                error: { message: `Upstream stream failed: ${error.message}` },
              })}\n\n`,
            );
            res.end();
          }
        } else {
          apiError(res, 502, `Could not reach the model service: ${error.message}`, "upstream_error");
        }
      }
    } finally {
      slot.release();
      // A client abort still represents work the provider may have billed for;
      // the usage frame usually arrived before the abort.
      record(req, row, status, usage, started, ttft, route.ref);
      // Charge for what the provider says it used, at the rate that was in
      // force when the request started. Nothing to charge is not an error: a
      // stream that died before its usage frame costs what the provider bills,
      // which this cannot know.
      const cost = route.price
        ? costMicros(route.price.provider, route.price.model, usage, at)
        : null;
      if (creditsEnabled() && cost > 0) {
        try {
          charge(db, row.google_subject, cost, {
            provider: route.price.provider,
            model: route.price.model,
            note: headerId(req, "x-hook-chat-id", 64) || null,
          });
        } catch (error) {
          // A ledger that cannot be written must not throw away a reply the
          // provider has already billed for; the log is the record.
          console.error("hook: could not charge for a model request", error.message);
        }
      }
    }
  });

  return router;
}
