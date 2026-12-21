/**
 * The models Hook can serve, and what each one costs.
 *
 * One JSON file per provider in `server/providers/`. Adding a provider is
 * adding a file, not editing this module: the file names the upstream (base
 * URL, which environment variable holds the key, where `/models` lives) and
 * carries the prices. That is deliberate — a deployment adds a gateway by
 * dropping a file beside the others.
 *
 * ## Where the prices come from
 *
 * Two kinds of provider exist and the file says which one it is:
 *
 * - **Prices published as data.** A gateway whose `/models` carries pricing
 *   (OpenRouter's shape: `pricing.prompt`, `pricing.completion`,
 *   `pricing.input_cache_read`, per token) is read automatically:
 *   `pricingUrl` names that endpoint and [`fetchPricing`] would adopt it. No
 *   provider Hook ships today uses that shape, so nothing here calls out on its
 *   own. OpenCode Go does publish prices in `/models`, but nested under
 *   `cost.text` with the peak window as a multiplier, so its file is captured by
 *   hand like the pages below rather than half-read by a reader that only knows
 *   the other shape.
 * - **Prices published as a page.** DeepSeek and OpenCode Zen both publish a
 *   table a person reads. Those numbers live in the JSON with `capturedAt` and
 *   `source`.
 *
 * Whichever way they arrive, the file is the record: a deployment's own model
 * (`DEEPSEEK_MODEL`, resolved by [`refForId`]) has to have a row, or metering is
 * refused rather than guessed, and a deployment that enforces credits with no
 * row for its default cannot serve it at all.
 *
 * A model with no price is *not* billed at a guess: `priceFor` answers `null`
 * and metered use of it is refused. Guessing is how a prepaid balance becomes a
 * debt.
 *
 * ## Two rates that are not one number
 *
 * A price is not input/output. It is:
 *
 * - **input**, and **cachedInput** for the part of the prompt the provider
 *   served from its prompt cache (DeepSeek charges 1/50th for it);
 * - **output**;
 * - and, where the provider says so, **peak** and **offPeak** — DeepSeek
 *   charges double during its peak windows and half outside them.
 *
 * `priceFor` resolves all of that for one instant, so a request is billed at
 * the rate in force when it ran, and the balance never has to be recomputed
 * later.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createHash } from "node:crypto";
import { declaredVision, seesImages } from "./modalities.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIR = path.join(HERE, "providers");

/** USD per 1M tokens, a number that means nothing without the unit. */
export const PRICE_UNIT = "USD per 1M tokens";

/**
 * The conversation session a routing gateway keys on (OpenCode answers 400
 * without it), derived from the conversation's id.
 *
 * Deliberately the same value every client derives
 * (`crates/hook-engine/src/request.rs::opencode_session`): one conversation is one
 * provider session whichever product — or which route, credits or a personal
 * key — the request came from, and neither the chat id nor the account subject
 * reaches the provider.
 */
export function opencodeSession(conversationId) {
  const digest = createHash("sha256")
    .update(`hook/opencode/session/${conversationId}`)
    .digest("hex");
  return `hook-${digest}`;
}

function readAll() {
  let files = [];
  try {
    files = fs.readdirSync(DIR).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
  const out = [];
  for (const file of files.sort()) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(DIR, file), "utf8"));
      if (!raw || typeof raw.id !== "string" || !raw.id.trim()) {
        console.error(`hook: ${file} has no provider id; skipped`);
        continue;
      }
      out.push(normalize(raw, file));
    } catch (error) {
      // A broken catalogue file must not take the service down: the other
      // providers still work, and the log says which file to fix.
      console.error(`hook: could not read server/providers/${file}: ${error.message}`);
    }
  }
  return out;
}

function normalize(raw, file) {
  const models = Array.isArray(raw.models) ? raw.models : [];
  return {
    id: raw.id.trim(),
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : raw.id.trim(),
    baseUrl: typeof raw.baseUrl === "string" ? raw.baseUrl.replace(/\/+$/, "") : "",
    chatPath: typeof raw.chatPath === "string" ? raw.chatPath : "/chat/completions",
    modelsPath: typeof raw.modelsPath === "string" ? raw.modelsPath : "/models",
    keyEnv: typeof raw.keyEnv === "string" ? raw.keyEnv : null,
    sessionHeader: typeof raw.sessionHeader === "string" ? raw.sessionHeader : null,
    search: raw.search ?? null,
    file,
    pricing: {
      capturedAt: typeof raw.pricing?.capturedAt === "string" ? raw.pricing.capturedAt : null,
      source: typeof raw.pricing?.source === "string" ? raw.pricing.source : null,
      note: typeof raw.pricing?.note === "string" ? raw.pricing.note : null,
      peakWindows: Array.isArray(raw.pricing?.peakWindows) ? raw.pricing.peakWindows : [],
    },
    models: models
      .filter((model) => model && typeof model.id === "string" && model.id.trim())
      .map((model) => ({
        id: model.id.trim(),
        name:
          typeof model.name === "string" && model.name.trim() ? model.name.trim() : model.id.trim(),
        context: Number(model.context) || 0,
        maxOutput: Number(model.maxOutput) || 0,
        vision: model.vision === true,
        pricing: model.pricing ?? null,
      })),
  };
}

let cache = null;

/** Every provider this deployment serves, in filename order. */
export function providers() {
  if (!cache) cache = readAll();
  return cache;
}

/** Forget the cache (a test that writes a file, or a hot reload). */
export function reload() {
  cache = null;
}

export function provider(id) {
  const wanted = typeof id === "string" ? id.trim().toLowerCase() : "";
  return providers().find((entry) => entry.id.toLowerCase() === wanted) ?? null;
}

/** One model of one provider, or null. */
export function model(providerId, modelId) {
  const entry = provider(providerId);
  if (!entry) return null;
  const wanted = typeof modelId === "string" ? modelId.trim() : "";
  if (!wanted) return null;
  return entry.models.find((item) => item.id === wanted) ?? null;
}

/** `"provider/model"`, the form the app shows and sends. */
export function splitModelRef(ref) {
  const value = typeof ref === "string" ? ref.trim() : "";
  if (!value) return null;
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) return null;
  return { provider: value.slice(0, slash), model: value.slice(slash + 1) };
}

/**
 * Whether `at` falls inside one of the provider's peak windows.
 *
 * Windows are UTC and written as `{ days, from, to }`; `days` is 0 (Sunday) to
 * 6, matching `getUTCDay`. A window whose `to` is not after `from` wraps past
 * midnight, which is the only reason this is more than a string comparison.
 * Holidays are not modelled: a provider that exempts them (DeepSeek exempts
 * Chinese public holidays) will bill a little lower than we do on those days,
 * which is the safe direction for a prepaid balance.
 */
export function inPeak(windowList, at) {
  if (!Array.isArray(windowList) || windowList.length === 0) return false;
  const day = at.getUTCDay();
  const minutes = at.getUTCHours() * 60 + at.getUTCMinutes();
  for (const window of windowList) {
    if (!window || !Array.isArray(window.days) || !window.days.includes(day)) continue;
    const from = clock(window.from);
    const to = clock(window.to);
    if (from === null || to === null) continue;
    if (from <= to) {
      if (minutes >= from && minutes < to) return true;
    } else if (minutes >= from || minutes < to) {
      return true;
    }
  }
  return false;
}

function clock(value) {
  if (typeof value !== "string") return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

/**
 * The rate in force for one model at one instant, in USD per 1M tokens:
 * `{ input, cachedInput, output }`, or null when nobody published one.
 */
export function priceFor(providerId, modelId, at = new Date()) {
  const entry = provider(providerId);
  const card = model(providerId, modelId);
  if (!entry || !card || !card.pricing) return null;
  const peak = card.pricing.peak ?? null;
  const offPeak = card.pricing.offPeak ?? null;
  const table = entry.pricing.peakWindows.length === 0
    ? (peak ?? offPeak)
    : inPeak(entry.pricing.peakWindows, at)
      ? (peak ?? offPeak)
      : (offPeak ?? peak);
  if (!table) return null;
  const input = Number(table.input);
  const output = Number(table.output);
  if (!Number.isFinite(input) || !Number.isFinite(output)) return null;
  const cachedInput = Number.isFinite(Number(table.cachedInput))
    ? Number(table.cachedInput)
    : input;
  const cachedWrite = Number.isFinite(Number(table.cachedWrite))
    ? Number(table.cachedWrite)
    : null;
  return { input, cachedInput, cachedWrite, output };
}

/**
 * What a request cost, in **micro-USD** (1 credit = 0.000001 USD).
 *
 * A price is USD per 1M tokens, so `tokens × price` is already micro-USD: the
 * two factors of 1 000 000 cancel. Everything stays integer, because a
 * balance that drifts by a rounding error per request drifts forever.
 *
 * `usage` is the shape the proxy already parses: prompt, completion, hit
 * (cache hits inside the prompt) and miss.
 */
export function costMicros(providerId, modelId, usage, at = new Date()) {
  const rate = priceFor(providerId, modelId, at);
  if (!rate) return null;
  const prompt = Math.max(0, Number(usage?.prompt) || 0);
  const completion = Math.max(0, Number(usage?.completion) || 0);
  const hit = Math.min(prompt, Math.max(0, Number(usage?.hit) || 0));
  const miss = usage?.miss === undefined ? prompt - hit : Math.max(0, Number(usage.miss) || 0);
  const cachedWrite = Math.max(0, Number(usage?.cacheWrite) || 0);
  const total =
    miss * rate.input +
    hit * rate.cachedInput +
    (rate.cachedWrite === null ? 0 : cachedWrite * rate.cachedWrite) +
    completion * rate.output;
  return Math.round(total);
}

/**
 * The smallest balance a request may start with: the prompt as it stands plus
 * the model's whole output ceiling. Credits are prepaid, so a turn may not begin
 * on a promise — this is what keeps a balance from going negative.
 */
export function minimumMicros(providerId, modelId, inputTokens, at = new Date()) {
  const rate = priceFor(providerId, modelId, at);
  const card = model(providerId, modelId);
  if (!rate || !card) return null;
  const input = Math.max(0, Number(inputTokens) || 0);
  const output = Math.max(0, Number(card.maxOutput) || 0);
  return Math.round(input * rate.input + output * rate.output);
}

/**
 * Whether a model can be sold from credits: it has a published price, so the
 * proxy can refuse or charge for it. A model with no price is **not shown and
 * not served** — an option the user cannot pay for is a trap, not a choice.
 */
export function priced(card) {
  const table = card?.pricing?.peak ?? card?.pricing?.offPeak ?? null;
  if (!table) return false;
  const input = Number(table.input);
  const output = Number(table.output);
  return Number.isFinite(input) && Number.isFinite(output);
}

/** The models of one provider that can be sold from credits. */
export function servedModels(providerId) {
  const entry = provider(providerId);
  return entry ? entry.models.filter(priced) : [];
}

/**
 * Every model Hook's service can route a request to, as `provider/model`.
 * This is the list the picker shows and the list the proxy accepts.
 */
export function servedRefs() {
  const refs = [];
  for (const entry of providers()) {
    for (const card of entry.models) {
      if (priced(card)) refs.push(`${entry.id}/${card.id}`);
    }
  }
  return refs;
}

/**
 * The one priced ref whose model carries this bare id, or null.
 *
 * A deployment names its own model by the id its gateway speaks
 * (`deepseek-v4.1-flash` on OpenCode Go, `deepseek-flash` on DeepSeek's own
 * API), while the catalogue addresses a model as `provider/model`. The id is
 * enough to price a request: if two providers sell the same id, nothing is
 * guessed and the answer is null.
 */
export function refForId(modelId) {
  const wanted = typeof modelId === "string" ? modelId.trim().toLowerCase() : "";
  if (!wanted) return null;
  const matches = servedRefs().filter(
    (ref) => ref.slice(ref.indexOf("/") + 1).toLowerCase() === wanted,
  );
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Where the proxy sends a request, for one model ref.
 *
 * The key is read from the environment here and never leaves the server; the
 * app only ever sees the catalogue.
 */
export function upstream(ref, env = process.env) {
  const parts = splitModelRef(ref);
  if (!parts) return null;
  const entry = provider(parts.provider);
  const card = entry ? model(entry.id, parts.model) : null;
  if (!entry || !card || !priced(card)) return null;
  const key = entry.keyEnv ? String(env[entry.keyEnv] || "").trim() : "";
  const sessionHeader = (env[entry.sessionHeader] || "")
    .trim()
    .toLowerCase();
  return {
    provider: entry.id,
    modelId: card.id,
    ref: `${entry.id}/${card.id}`,
    baseUrl: entry.baseUrl,
    chatPath: entry.chatPath,
    key,
    sessionHeader: sessionHeader || null,
    card,
  };
}

/**
 * Whether this deployment holds the credential a provider needs.
 *
 * A provider whose key environment variable is unset is not a choice: every ref
 * it sells answers `upstream_unavailable`, and a picker that offers one is a
 * trap. A file that names no key needs none.
 */
export function keyed(entry, env = process.env) {
  if (!entry || !entry.keyEnv) return true;
  return String(env[entry.keyEnv] || "").trim() !== "";
}

/**
 * The catalogue as the app reads it: names, limits and prices, never a key and
 * never an endpoint the app would call itself.
 *
 * Only priced models are included, and only providers this deployment has a key
 * for. A provider left with none is left out entirely, so the picker cannot show
 * a group with nothing in it, or one whose requests all fail.
 */
export function catalogueForClient(env = process.env, live = null) {
  return providers()
    .filter((entry) => keyed(entry, env))
    .map((entry) => ({
      id: entry.id,
      name: entry.name,
      pricing: {
        capturedAt: entry.pricing.capturedAt,
        source: entry.pricing.source,
        note: entry.pricing.note,
        peakWindows: entry.pricing.peakWindows,
      },
      models: entry.models.filter(priced).map((card) => ({
        id: card.id,
        name: card.name,
        ref: `${entry.id}/${card.id}`,
        context: card.context,
        maxOutput: card.maxOutput,
        /**
         * Whether the model can be handed a picture. The endpoint's own card
         * wins when it publishes one: the file is what we believe, the card is
         * what we can know. `vision` in a provider file is the declared fallback
         * for an upstream that says nothing (DeepSeek's `/models` carries no
         * modalities), and it is *not* sent to a model whose card says text.
         */
        vision: declaredVision(card, live?.get(`${entry.id}/${card.id}`)),
        // Both rates travel: the app says "peak" or "off-peak" instead of
        // guessing which one applies now.
        pricing: card.pricing,
      })),
    }))
    .filter((entry) => entry.models.length > 0);
}

/**
 * What each served model can do, read from its provider's own `/models`.
 *
 * The endpoints that serve these models publish this (see `modalities.mjs`), so
 * the catalogue no longer has to take a JSON file's word for it — and a file
 * that disagrees with the upstream is exactly how a picture used to be sent to
 * a model that cannot read one. One request per keyed provider, cached for a
 * while and never fatal: a provider that does not answer keeps its declared
 * value.
 *
 * Answers `Map<"provider/model", boolean>` holding only what an endpoint
 * actually said. A model missing from the map is one nobody told us about.
 */
const LIVE_TTL_MS = 30 * 60 * 1000;
// Nothing answered: retry soon, but not on every request. A chat turn asks for
// its cards, and four gateways per turn is not a way to find out the network is
// down.
const LIVE_RETRY_MS = 2 * 60 * 1000;
let live = { at: 0, map: new Map() };
let liveInFlight = null;

export function liveCapabilities(env = process.env, options = {}) {
  const now = options.now ?? Date.now();
  const ttl = options.ttlMs ?? (live.map.size > 0 ? LIVE_TTL_MS : LIVE_RETRY_MS);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (live.at > 0 && now - live.at < ttl) return Promise.resolve(live.map);
  if (liveInFlight) return liveInFlight;
  const map = new Map();
  liveInFlight = (async () => {
    // All of the endpoints at once. One that hangs must not put the others (and
    // the client waiting on its `/models` card) behind its own timeout.
    await Promise.all(
      providers()
        .filter((entry) => keyed(entry, env))
        .map(async (entry) => {
          const key = entry.keyEnv ? String(env[entry.keyEnv] || "").trim() : "";
          let body;
          try {
            const response = await fetchImpl(`${entry.baseUrl}${entry.modelsPath}`, {
              headers: {
                accept: "application/json",
                ...(key ? { authorization: `Bearer ${key}` } : {}),
                "user-agent": "Hook-Catalogue/1.0",
              },
              signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
            });
            if (!response.ok) {
              console.error(`hook: ${entry.name} answered ${response.status} for its model list`);
              return;
            }
            body = await response.json();
          } catch (error) {
            // A provider that is down, slow or has no `/models` is not a reason to
            // lose the rest of the catalogue: those models keep what the file says.
            console.error(`hook: could not read ${entry.name}'s model list: ${error.message}`);
            return;
          }
          const list = Array.isArray(body?.data)
            ? body.data
            : Array.isArray(body?.models)
              ? body.models
              : [];
          for (const card of list) {
            const id = typeof card === "string" ? card : card?.id;
            if (typeof id !== "string" || !id.trim()) continue;
            const vision = seesImages(card);
            if (vision !== null) map.set(`${entry.id}/${id.trim()}`, vision);
          }
        }),
    );
    live = { at: now, map };
    return map;
  })().finally(() => {
    liveInFlight = null;
  });
  return liveInFlight;
}

/** Forget what the endpoints said (a test, or a hot reload). */
export function forgetLiveCapabilities() {
  live = { at: 0, map: new Map() };
  liveInFlight = null;
}

/**
 * Ask a provider which models it serves right now.
 *
 * The list is what `/models` returns, in whatever shape it uses (OpenAI's
 * `data`, or `models`). Prices are *not* read back from here: a provider that
 * publishes them in `/models` would need the OpenRouter shape, and none of the
 * two Hook ships does. An id with no row in the provider's JSON is served only
 * to somebody bringing their own key.
 */
export async function fetchModels(providerId, env = process.env) {
  const entry = provider(providerId);
  if (!entry) throw new Error(`unknown provider: ${providerId}`);
  const key = entry.keyEnv ? String(env[entry.keyEnv] || "").trim() : "";
  const response = await fetch(`${entry.baseUrl}${entry.modelsPath}`, {
    headers: {
      accept: "application/json",
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      "user-agent": "Hook-Catalogue/1.0",
    },
  });
  if (!response.ok) {
    throw new Error(`${entry.name} answered ${response.status} for its model list`);
  }
  const body = await response.json();
  const list = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
  return list
    .map((item) => (typeof item === "string" ? item : item?.id))
    .filter((id) => typeof id === "string" && id.trim())
    .map((id) => id.trim());
}
