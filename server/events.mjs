import { json, Router } from "express";
import { planOf } from "./plans.mjs";
import { requireApiUser } from "./tokens.mjs";

/**
 * What the app did that the model proxy cannot see.
 *
 * `usage_events` records every request that comes through hookcode.io. A user
 * who brings their own endpoint never appears there, and neither does the free
 * limit refusing a turn or the cloud-sync switch being flipped. Those are the
 * facts product decisions depend on, so the app reports them as one of a small,
 * fixed set of kinds.
 *
 * The rule for this endpoint is that nothing about the user's words, files or
 * credentials is sent: the kind, the product, the app version and the plan in
 * force. Anything else is refused, and the client treats a failure as silence.
 *
 * A computer that never signs in, a launch that has not signed in, or a
 * signed-out browser guest has no plan and no account, so it uses
 * `POST /api/events/anonymous`: the same fixed kinds, plus which kind of
 * no-account use it is (`local` or `guest`) and a random per-install id.
 * Nothing is linked to an account and nothing about the conversation travels.
 * Both endpoints share one event registry.
 *
 * Some kinds name one more thing: a `detail` from a closed list
 * (`DETAILS`). It is an enum, never free text — a sign-in's failure kind, the
 * onboarding step reached, the turn's route or refusal. A detail outside the
 * kind's list is refused like an unknown kind.
 */
const KINDS = new Set([
  // The product was opened (desktop/mobile launch or a web page load).
  "app_opened",
  // The product came back to the foreground (a phone resumed its window).
  "app_resumed",
  // A sign-in the person started, and how it ended. The failure's detail is
  // cancelled, expired, refused, network, google or failed.
  "sign_in_started",
  "sign_in_finished",
  "sign_in_failed",
  // This computer was set up without an account ("Continue without an account").
  "local_chosen",
  // A local-only window later signed in to an account.
  "local_signed_in",
  // A step the desktop welcome/onboarding screen reached: welcome, provider or
  // complete. No interests, fields or settings travel.
  "onboarding_step",
  // A personal OpenAI-compatible endpoint was saved or removed in this product.
  "byok_saved",
  "byok_removed",
  // The provider form was shown, submitted, or hit a closed failure reason.
  "byok_setup_opened",
  "byok_connect_started",
  "byok_connect_failed",
  // A user message was answered by that endpoint rather than by Hook.
  "byok_turn",
  // The model list was fetched from a personal endpoint.
  "byok_models_loaded",
  // The user chose a chat model. The model name itself is never sent.
  "model_chosen",
  // The user chose a thinking level. Neither the level nor the model is sent.
  "thinking_chosen",
  // The account-level cloud-sync switch.
  "sync_enabled",
  "sync_disabled",
  // A send could not start a turn: no_provider or provider_missing.
  "turn_refused",
  // A turn ended with a reply — Hook's service (hook) or the user's endpoint (own).
  "turn_replied",
]);

/** The closed values a kind's `detail` may carry. Kinds absent here take none. */
const DETAILS = new Map([
  ["sign_in_failed", new Set(["cancelled", "expired", "refused", "network", "google", "failed"])],
  ["onboarding_step", new Set(["welcome", "provider", "complete"])],
  ["byok_connect_failed", new Set(["unreachable", "auth", "http", "bad_response", "invalid_configuration", "save_failed"])],
  ["turn_refused", new Set(["no_provider", "provider_missing"])],
  ["turn_replied", new Set(["hook", "own"])],
]);

function detailOf(kind, body) {
  const raw = typeof body?.detail === "string" ? body.detail.trim() : "";
  if (!raw) return { ok: true, detail: null };
  const allowed = DETAILS.get(kind);
  if (!allowed || !allowed.has(raw)) return { ok: false, detail: null };
  return { ok: true, detail: raw };
}

const PRODUCTS = new Set(["chat", "workspace", "mobile", "browser", "web"]);
const MODES = new Set(["local", "guest"]);
const ANONYMOUS_ID = /^[A-Za-z0-9_-]{16,64}$/;
const MAX_VERSION = 32;
const MAX_ANONYMOUS_PER_MINUTE = 240;

function text(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) || null : null;
}

/** The address Caddy saw, not the one a client wrote in a header. */
function clientIp(req) {
  const forwarded = String(req.get("x-forwarded-for") || "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  return forwarded.at(-1) || req.socket?.remoteAddress || "unknown";
}

/** The open analytics endpoint is small but public: cap it per address. */
function createLimiter(maxPerMinute = MAX_ANONYMOUS_PER_MINUTE) {
  const buckets = new Map();
  return {
    take(key) {
      const now = Date.now();
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = { window: now, count: 0 };
        buckets.set(key, bucket);
      }
      if (now - bucket.window >= 60_000) {
        bucket.window = now;
        bucket.count = 0;
      }
      if (bucket.count >= maxPerMinute) return false;
      bucket.count += 1;
      if (buckets.size > 10_000) buckets.clear();
      return true;
    },
  };
}

function appVersionOf(req, body) {
  return text(body?.appVersion ?? req.get("x-hook-app-version"), MAX_VERSION);
}

export function createEventsRouter({ db }) {
  const router = Router();
  const limiter = createLimiter();
  router.use(json({ limit: "8kb" }));

  router.post("/", (req, res) => {
    if (!db) return res.status(503).json({ error: "unavailable" });
    const row = requireApiUser(db, req, res);
    if (!row) return;

    const kind = typeof req.body?.kind === "string" ? req.body.kind.trim() : "";
    if (!KINDS.has(kind))
      return res.status(400).json({ error: "invalid_kind" });
    const detail = detailOf(kind, req.body);
    if (!detail.ok) return res.status(400).json({ error: "invalid_detail" });
    const product = PRODUCTS.has(req.body?.product)
      ? req.body.product
      : "unknown";
    const version = appVersionOf(req, req.body);
    db.prepare(
      `INSERT INTO client_events (google_subject, kind, plan, product, app_version, detail)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(row.google_subject, kind, planOf(row), product, version, detail.detail);
    res.status(204).end();
  });

  router.post("/anonymous", (req, res) => {
    if (!db) return res.status(503).json({ error: "unavailable" });
    if (!limiter.take(clientIp(req)))
      return res.status(429).json({ error: "rate_limited" });

    const kind = typeof req.body?.kind === "string" ? req.body.kind.trim() : "";
    if (!KINDS.has(kind))
      return res.status(400).json({ error: "invalid_kind" });
    const detail = detailOf(kind, req.body);
    if (!detail.ok) return res.status(400).json({ error: "invalid_detail" });
    const mode = typeof req.body?.mode === "string" ? req.body.mode.trim() : "";
    if (!MODES.has(mode))
      return res.status(400).json({ error: "invalid_mode" });
    const anonymousId =
      typeof req.body?.anonymousId === "string"
        ? req.body.anonymousId.trim()
        : "";
    if (!ANONYMOUS_ID.test(anonymousId))
      return res.status(400).json({ error: "invalid_anonymous_id" });
    const product = PRODUCTS.has(req.body?.product)
      ? req.body.product
      : "unknown";
    const version = appVersionOf(req, req.body);
    db.prepare(
      `INSERT INTO anonymous_events
         (anonymous_id, mode, kind, product, app_version, detail)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(anonymousId, mode, kind, product, version, detail.detail);
    res.status(204).end();
  });

  return router;
}
