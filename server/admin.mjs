import { json, Router } from "express";
import { gunzipSync } from "node:zlib";
import { approvedRequest } from "./tokens.mjs";
import { readProviderActivation } from "./admin-provider-activation.mjs";

/**
 * The two people who may read the private analytics view. The subject is the
 * Google account id the account file is keyed by; everything else about an
 * account (email, name, plan label) can change.
 */
export const ADMIN_SUBJECTS = new Set([
  "109407572589485096056", // Ben Timor
  "116114825671488859300", // Lidor German
]);

/**
 * A small read-only summary of what the account service knows: accounts,
 * installs, synced data, Hook-served usage, the client events from
 * `/api/events`, the anonymous events, and the newest accounts.
 *
 * Reached with the website's own account session (the receipt cookie the
 * Google sign-in writes on hookcode.io) or a bearer token, then limited to
 * `ADMIN_SUBJECTS`. Exclusions affect the dashboard's reports only.
 */
const EXCLUDED_SUBJECTS = "SELECT google_subject FROM waitlist_signups WHERE analytics_excluded = 1";

function excludedEmails(db) {
  return db.prepare(
    "SELECT DISTINCT email COLLATE NOCASE AS email FROM waitlist_signups WHERE analytics_excluded = 1 ORDER BY email COLLATE NOCASE",
  ).all().map((row) => row.email);
}

function normalizeEmails(input) {
  if (!Array.isArray(input)) return null;
  const emails = new Set();
  for (const entry of input) {
    const email = typeof entry === "string" ? entry.trim().toLowerCase() : "";
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+$/u.test(email)) return null;
    emails.add(email);
  }
  return emails;
}

/**
 * Who is asking: an owner account (by the receipt cookie or a bearer token),
 * or a refusal already written to the response. Returns the account row.
 */
function requireAdmin(req, res, db, auth) {
  const account = approvedRequest({ req, db, auth });
  if (!account.row) {
    res.status(account.status).json({
      error: {
        message: account.message,
        type: "invalid_request_error",
        code: account.code,
      },
    });
    return null;
  }
  if (!ADMIN_SUBJECTS.has(account.row.google_subject)) {
    res.status(403).json({
      error: {
        message: "This analytics view belongs to its two owners.",
        type: "invalid_request_error",
        code: "not_admin",
      },
    });
    return null;
  }
  return account.row;
}

/** The latest of a set of timestamps (ISO strings or epoch milliseconds). */
export function latestTime(...times) {
  let best = null;
  for (const value of times) {
    if (value === null || value === undefined || value === "") continue;
    const ms = typeof value === "number" ? value : Date.parse(value);
    if (!Number.isFinite(ms)) continue;
    const iso = new Date(ms).toISOString();
    if (best === null || iso > best) best = iso;
  }
  return best;
}

/** Epoch milliseconds (the app's own stamps) as an ISO string, or null. */
function isoFromMs(value) {
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

/** The single account behind a subject, with its counts, or null. */
function readAccount(db, subject) {
  return (
    db
      .prepare(
        `SELECT s.google_subject AS subject, s.email, COALESCE(s.name, '') AS name,
                COALESCE(s.plan, 'free') AS plan, s.joined_at AS joinedAt,
                s.waitlist_status AS status, s.onboarding_step AS onboardingStep,
                s.onboarding_completed_at AS onboardedAt, s.onboarding_updated_at AS onboardingUpdatedAt,
                s.cloud_sync AS cloudSync, s.advanced_mode AS advancedMode, s.compact_auto AS compactAuto,
                (SELECT COUNT(*) FROM devices d WHERE d.google_subject = s.google_subject) AS devices,
                (SELECT MAX(d.last_seen_at) FROM devices d WHERE d.google_subject = s.google_subject) AS lastDeviceSeen,
                (SELECT COUNT(*) FROM sync_chats c WHERE c.google_subject = s.google_subject AND c.deleted = 0) AS chats,
                (SELECT COUNT(*) FROM usage_events u WHERE u.google_subject = s.google_subject) AS requests,
                (SELECT COALESCE(SUM(u.prompt_tokens), 0) FROM usage_events u WHERE u.google_subject = s.google_subject) AS inputTokens,
                (SELECT COALESCE(SUM(u.completion_tokens), 0) FROM usage_events u WHERE u.google_subject = s.google_subject) AS outputTokens,
                (SELECT MAX(u.created_at) FROM usage_events u WHERE u.google_subject = s.google_subject) AS lastRequest,
                (SELECT COUNT(*) FROM client_events e WHERE e.google_subject = s.google_subject) AS events,
                (SELECT MAX(e.created_at) FROM client_events e WHERE e.google_subject = s.google_subject) AS lastEvent,
                (SELECT COUNT(*) FROM account_providers p WHERE p.google_subject = s.google_subject AND p.deleted = 0) AS providers,
                (SELECT COALESCE(SUM(l.delta_micros), 0) FROM credit_ledger l WHERE l.google_subject = s.google_subject) AS creditsMicros
           FROM waitlist_signups s
          WHERE s.google_subject = ? AND s.analytics_excluded = 0`,
      )
      .get(subject) ?? null
  );
}

function presentAccount(row) {
  if (!row) return null;
  return {
    subject: row.subject,
    email: row.email,
    name: row.name || "",
    plan: row.plan || "free",
    joinedAt: row.joinedAt,
    status: row.status,
    onboardingStep: row.onboardingStep ?? null,
    onboardedAt: row.onboardedAt ?? null,
    cloudSync: row.cloudSync === 1,
    devices: row.devices,
    chats: row.chats,
    requests: row.requests,
    events: row.events,
    providers: row.providers,
    creditsMicros: row.creditsMicros,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    lastRequest: row.lastRequest ?? null,
    lastEvent: row.lastEvent ?? null,
    lastDeviceSeen: row.lastDeviceSeen ?? null,
    lastActive: latestTime(row.joinedAt, row.lastEvent, row.lastRequest, row.lastDeviceSeen),
    isOwner: ADMIN_SUBJECTS.has(row.subject),
  };
}

/** A chat blob is gzipped JSON; the title and message count are all we read. */
function readChatSummary(body) {
  try {
    const chat = JSON.parse(gunzipSync(body).toString("utf8"));
    const meta = chat?.meta ?? {};
    return {
      title: typeof meta.title === "string" && meta.title.trim() ? meta.title : "(untitled)",
      messages: Array.isArray(chat?.messages) ? chat.messages.length : 0,
    };
  } catch {
    return { title: "(unreadable)", messages: 0 };
  }
}

export function createAdminRouter({ db, auth }) {
  const router = Router();

  router.get("/overview", (req, res) => {
    if (!db) return res.status(503).json({ error: "unavailable" });
    if (!requireAdmin(req, res, db, auth)) return;

    const now = new Date().toISOString();
    const accounts = db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN waitlist_status = 'approved' THEN 1 ELSE 0 END) AS approved,
                SUM(CASE WHEN joined_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days') THEN 1 ELSE 0 END) AS new7,
                SUM(CASE WHEN joined_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days') THEN 1 ELSE 0 END) AS new30
           FROM waitlist_signups WHERE analytics_excluded = 0`,
      )
      .get();
    const byPlan = db
      .prepare(
        `SELECT COALESCE(plan, 'free') AS plan, COUNT(*) AS accounts
           FROM waitlist_signups WHERE analytics_excluded = 0 GROUP BY 1 ORDER BY 2 DESC`,
      )
      .all();
    const signupsByDay = db
      .prepare(
        `SELECT substr(joined_at, 1, 10) AS day, COUNT(*) AS accounts
           FROM waitlist_signups
          WHERE joined_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-13 days')
            AND analytics_excluded = 0
          GROUP BY 1 ORDER BY 1`,
      )
      .all();

    const devices = db
      .prepare(
        `SELECT COUNT(*) AS total,
                COUNT(DISTINCT google_subject) AS owners,
                SUM(CASE WHEN last_seen_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days') THEN 1 ELSE 0 END) AS seen7
           FROM devices WHERE google_subject NOT IN (${EXCLUDED_SUBJECTS})`,
      )
      .get();
    const devicesByPlatform = db
      .prepare(
        `SELECT platform, COUNT(*) AS devices FROM devices
          WHERE google_subject NOT IN (${EXCLUDED_SUBJECTS}) GROUP BY 1 ORDER BY 2 DESC`,
      )
      .all();

    const usage = db
      .prepare(
        `SELECT COUNT(*) AS requests,
                COUNT(DISTINCT google_subject) AS accounts,
                COALESCE(SUM(prompt_tokens), 0) AS input_tokens,
                COALESCE(SUM(completion_tokens), 0) AS output_tokens,
                COALESCE(SUM(cache_hit_tokens), 0) AS cache_hit,
                COALESCE(SUM(cache_miss_tokens), 0) AS cache_miss,
                MAX(created_at) AS last_request,
                SUM(CASE WHEN created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days') THEN 1 ELSE 0 END) AS last7
           FROM usage_events WHERE google_subject NOT IN (${EXCLUDED_SUBJECTS})`,
      )
      .get();

    // Everyone except the two owners: the funnel the owners read is about
    // other people, not about their own testing.
    const funnel = db
      .prepare(
        `SELECT COUNT(*) AS accounts,
                SUM(CASE WHEN EXISTS (SELECT 1 FROM devices d WHERE d.google_subject = s.google_subject) THEN 1 ELSE 0 END) AS installed,
                SUM(CASE WHEN EXISTS (SELECT 1 FROM sync_chats c WHERE c.google_subject = s.google_subject AND c.deleted = 0) THEN 1 ELSE 0 END) AS synced_chats,
                SUM(CASE WHEN EXISTS (SELECT 1 FROM account_providers p WHERE p.google_subject = s.google_subject AND p.deleted = 0) THEN 1 ELSE 0 END) AS providers,
                SUM(CASE WHEN EXISTS (SELECT 1 FROM usage_events u WHERE u.google_subject = s.google_subject) THEN 1 ELSE 0 END) AS model_users,
                SUM(CASE WHEN EXISTS (SELECT 1 FROM api_tokens t WHERE t.google_subject = s.google_subject AND t.last_used_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days')) THEN 1 ELSE 0 END) AS active7,
                SUM(CASE WHEN EXISTS (SELECT 1 FROM client_events e WHERE e.google_subject = s.google_subject) THEN 1 ELSE 0 END) AS with_client_events
           FROM waitlist_signups s
          WHERE s.analytics_excluded = 0 AND s.google_subject NOT IN (?, ?)`,
      )
      .get(...ADMIN_SUBJECTS);

    const clientEvents = db
      .prepare(
        `SELECT kind, detail, COUNT(*) AS events, COUNT(DISTINCT google_subject) AS people, MAX(created_at) AS last
           FROM client_events
          WHERE created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days')
            AND google_subject NOT IN (${EXCLUDED_SUBJECTS})
          GROUP BY kind, detail ORDER BY events DESC, kind, detail`,
      )
      .all();
    const anonymousEvents = db
      .prepare(
        `SELECT mode, product, kind, detail, COUNT(*) AS events,
                COUNT(DISTINCT anonymous_id) AS devices, MAX(created_at) AS last
           FROM anonymous_events
          WHERE created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days')
          GROUP BY mode, product, kind, detail ORDER BY events DESC`,
      )
      .all();
    const recentAccounts = db
      .prepare(
        `SELECT s.email, COALESCE(s.name, '') AS name, COALESCE(s.plan, 'free') AS plan, s.joined_at,
                (SELECT COUNT(*) FROM devices d WHERE d.google_subject = s.google_subject) AS devices,
                (SELECT COUNT(*) FROM sync_chats c WHERE c.google_subject = s.google_subject AND c.deleted = 0) AS chats,
                (SELECT COUNT(*) FROM usage_events u WHERE u.google_subject = s.google_subject) AS requests
           FROM waitlist_signups s
          WHERE s.analytics_excluded = 0
          ORDER BY s.joined_at DESC LIMIT 15`,
      )
      .all();

    res.json({
      now,
      accounts: { ...accounts, byPlan, signupsByDay },
      devices: { ...devices, byPlatform: devicesByPlatform },
      usage,
      funnel,
      clientEvents,
      anonymousEvents,
      recentAccounts,
      excludedEmails: excludedEmails(db),
    });
  });

  router.put("/analytics-exclusions", (req, res, next) => {
    if (!db) return res.status(503).json({ error: "unavailable" });
    if (!requireAdmin(req, res, db, auth)) return;
    if (req.get("origin") !== auth.site.origin) {
      return res.status(403).json({ error: { code: "origin", message: "Open the Hook analytics page to change exclusions." } });
    }
    next();
  }, json({ limit: "32kb" }), (req, res) => {
    const exclude = normalizeEmails(req.body?.exclude);
    const include = normalizeEmails(req.body?.include);
    if (!exclude || !include || [...exclude].some((email) => include.has(email))) {
      return res.status(400).json({ error: { code: "invalid_exclusion", message: "Enter valid account emails separated by commas or line breaks." } });
    }
    const update = db.prepare(
      "UPDATE waitlist_signups SET analytics_excluded = ? WHERE email = ? COLLATE NOCASE",
    );
    let committed = false;
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const email of exclude) {
        if (!update.run(1, email).changes) {
          return res.status(404).json({
            error: { code: "not_found", message: `No Hook account matches ${email}.` },
          });
        }
      }
      for (const email of include) update.run(0, email);
      db.exec("COMMIT");
      committed = true;
    } finally {
      if (!committed) db.exec("ROLLBACK");
    }
    res.json({ excludedEmails: excludedEmails(db) });
  });

  router.get("/provider-activation", (req, res) => {
    if (!db) return res.status(503).json({ error: "unavailable" });
    if (!requireAdmin(req, res, db, auth)) return;
    res.set("Cache-Control", "no-store");
    res.json(readProviderActivation(db, ADMIN_SUBJECTS));
  });

  // --- Per-user journeys: who is here, and what each person actually did ----

  router.get("/users", (req, res) => {
    if (!db) return res.status(503).json({ error: "unavailable" });
    if (!requireAdmin(req, res, db, auth)) return;
    const subjects = db
      .prepare("SELECT google_subject AS subject FROM waitlist_signups WHERE analytics_excluded = 0")
      .all();
    const users = subjects
      .map((row) => presentAccount(readAccount(db, row.subject)))
      .filter(Boolean);
    users.sort((a, b) => String(b.lastActive ?? "").localeCompare(String(a.lastActive ?? "")));
    res.json({ now: new Date().toISOString(), users });
  });

  router.get("/user", (req, res) => {
    if (!db) return res.status(503).json({ error: "unavailable" });
    if (!requireAdmin(req, res, db, auth)) return;
    const subject = typeof req.query.subject === "string" ? req.query.subject.trim() : "";
    if (!subject) {
      return res.status(400).json({
        error: { message: "Name an account with ?subject=<google subject>.", type: "invalid_request_error", code: "missing_subject" },
      });
    }
    const base = readAccount(db, subject);
    if (!base) {
      return res.status(404).json({
        error: { message: "No account has that subject.", type: "invalid_request_error", code: "not_found" },
      });
    }
    const account = presentAccount(base);

    const devices = db
      .prepare(
        `SELECT name, kind, platform, arch, product, app_version AS appVersion,
                can_host AS canHost, created_at AS createdAt, last_seen_at AS lastSeenAt
           FROM devices WHERE google_subject = ? ORDER BY last_seen_at DESC`,
      )
      .all(subject)
      .map((row) => ({ ...row, canHost: row.canHost === 1 }));

    const providers = db
      .prepare(
        `SELECT provider_id AS id, name, model, models, updated_at AS updatedAtMs
           FROM account_providers
          WHERE google_subject = ? AND deleted = 0 ORDER BY updated_at DESC`,
      )
      .all(subject)
      .map((row) => {
        let models = 0;
        try {
          models = Array.isArray(JSON.parse(row.models)) ? JSON.parse(row.models).length : 0;
        } catch {
          models = 0;
        }
        return {
          id: row.id,
          name: row.name || "",
          model: row.model || "",
          models,
          updatedAt: isoFromMs(row.updatedAtMs),
        };
      });

    const usage = db
      .prepare(
        `SELECT COUNT(*) AS requests,
                COALESCE(SUM(prompt_tokens), 0) AS promptTokens,
                COALESCE(SUM(completion_tokens), 0) AS completionTokens,
                COALESCE(SUM(cache_hit_tokens), 0) AS cacheHitTokens,
                COALESCE(SUM(cache_miss_tokens), 0) AS cacheMissTokens,
                COALESCE(SUM(reasoning_tokens), 0) AS reasoningTokens,
                MIN(created_at) AS first, MAX(created_at) AS last
           FROM usage_events WHERE google_subject = ?`,
      )
      .get(subject);
    const usageByModel = db
      .prepare(
        `SELECT COALESCE(model, '(unknown)') AS model, COUNT(*) AS requests,
                COALESCE(SUM(prompt_tokens), 0) AS promptTokens,
                COALESCE(SUM(completion_tokens), 0) AS completionTokens,
                MAX(created_at) AS last
           FROM usage_events WHERE google_subject = ?
          GROUP BY 1 ORDER BY requests DESC`,
      )
      .all(subject);
    const usageByDay = db
      .prepare(
        `SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS requests,
                COALESCE(SUM(prompt_tokens), 0) AS promptTokens,
                COALESCE(SUM(completion_tokens), 0) AS completionTokens
           FROM usage_events
          WHERE google_subject = ?
            AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days')
          GROUP BY 1 ORDER BY 1`,
      )
      .all(subject);

    const clientEvents = db
      .prepare(
        `SELECT kind, detail, product, app_version AS appVersion, plan, created_at AS createdAt
           FROM client_events WHERE google_subject = ?
          ORDER BY created_at DESC, id DESC LIMIT 200`,
      )
      .all(subject);

    const chatRows = db
      .prepare(
        `SELECT chat_id AS id, updated_at AS updatedAtMs, body
           FROM sync_chats WHERE google_subject = ? AND deleted = 0
          ORDER BY updated_at DESC LIMIT 15`,
      )
      .all(subject);
    const chats = chatRows.map((row) => {
      const summary = readChatSummary(row.body);
      return { id: row.id, title: summary.title, messages: summary.messages, updatedAt: isoFromMs(row.updatedAtMs) };
    });

    const ledger = db
      .prepare(
        `SELECT delta_micros AS deltaMicros, kind, note, provider, model, created_at AS createdAt
           FROM credit_ledger WHERE google_subject = ? ORDER BY id DESC LIMIT 25`,
      )
      .all(subject);

    const timeline = [];
    timeline.push({ at: account.joinedAt, kind: "signup", plan: account.plan });
    for (const event of clientEvents) {
      timeline.push({
        at: event.createdAt,
        kind: "event",
        event: event.kind,
        detail: event.detail,
        product: event.product,
        appVersion: event.appVersion,
      });
    }
    for (const device of devices) {
      timeline.push({
        at: device.createdAt,
        kind: "device",
        name: device.name,
        product: device.product,
        platform: device.platform,
        appVersion: device.appVersion,
      });
    }
    for (const chat of chats) {
      timeline.push({ at: chat.updatedAt, kind: "chat", title: chat.title, messages: chat.messages });
    }
    for (const move of ledger) {
      timeline.push({ at: move.createdAt, kind: "credit", deltaMicros: move.deltaMicros, note: move.note });
    }
    for (const provider of providers) {
      timeline.push({ at: provider.updatedAt, kind: "provider", name: provider.name, model: provider.model });
    }
    timeline.sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")));

    res.json({
      now: new Date().toISOString(),
      user: {
        ...account,
        onboardingStep: base.onboardingStep ?? null,
        onboardingUpdatedAt: base.onboardingUpdatedAt ?? null,
        cloudSync: base.cloudSync === 1,
        advancedMode: base.advancedMode ?? null,
      },
      devices,
      providers,
      usage: { ...usage, byModel: usageByModel, byDay: usageByDay },
      clientEvents,
      chats,
      ledger,
      timeline,
    });
  });

  router.get("/lately", (req, res) => {
    if (!db) return res.status(503).json({ error: "unavailable" });
    if (!requireAdmin(req, res, db, auth)) return;
    const hours = Math.min(Math.max(Number(req.query.hours) || 72, 1), 24 * 30);
    const limit = Math.min(Math.max(Number(req.query.limit) || 120, 1), 500);
    const since = new Date(Date.now() - hours * 3600 * 1000).toISOString();
    const emails = new Map(
      db
        .prepare("SELECT google_subject AS subject, email FROM waitlist_signups")
        .all()
        .map((row) => [row.subject, row.email]),
    );
    const who = (subject) => emails.get(subject) ?? "(unknown)";
    const items = [];

    for (const row of db
      .prepare(
        `SELECT google_subject AS subject, kind AS event, detail, product, app_version AS appVersion, created_at AS at
           FROM client_events WHERE created_at >= ? AND google_subject NOT IN (${EXCLUDED_SUBJECTS})
          ORDER BY created_at DESC LIMIT ?`,
      )
      .all(since, limit)) {
      items.push({
        at: row.at,
        kind: "event",
        who: who(row.subject),
        subject: row.subject,
        event: row.event,
        detail: row.detail,
        product: row.product,
        appVersion: row.appVersion,
      });
    }
    for (const row of db
      .prepare(
        `SELECT google_subject AS subject, COALESCE(plan, 'free') AS plan, joined_at AS at
           FROM waitlist_signups WHERE joined_at >= ? AND analytics_excluded = 0 ORDER BY joined_at DESC LIMIT ?`,
      )
      .all(since, limit)) {
      items.push({ at: row.at, kind: "signup", who: who(row.subject), subject: row.subject, plan: row.plan });
    }
    for (const row of db
      .prepare(
        `SELECT google_subject AS subject, name, product, platform, app_version AS appVersion, created_at AS at
           FROM devices WHERE created_at >= ? AND google_subject NOT IN (${EXCLUDED_SUBJECTS})
          ORDER BY created_at DESC LIMIT ?`,
      )
      .all(since, limit)) {
      items.push({
        at: row.at,
        kind: "device",
        who: who(row.subject),
        subject: row.subject,
        name: row.name,
        product: row.product,
        platform: row.platform,
        appVersion: row.appVersion,
      });
    }
    for (const row of db
      .prepare(
        `SELECT google_subject AS subject, substr(created_at, 1, 10) AS day, COUNT(*) AS requests,
                COALESCE(SUM(prompt_tokens), 0) AS promptTokens,
                COALESCE(SUM(completion_tokens), 0) AS completionTokens,
                MAX(created_at) AS at
           FROM usage_events WHERE created_at >= ? AND google_subject NOT IN (${EXCLUDED_SUBJECTS})
          GROUP BY 1, 2 ORDER BY at DESC LIMIT ?`,
      )
      .all(since, limit)) {
      items.push({
        at: row.at,
        kind: "usage",
        who: who(row.subject),
        subject: row.subject,
        day: row.day,
        requests: row.requests,
        promptTokens: row.promptTokens,
        completionTokens: row.completionTokens,
      });
    }
    for (const row of db
      .prepare(
        `SELECT google_subject AS subject, delta_micros AS deltaMicros, kind, note, created_at AS at
           FROM credit_ledger WHERE created_at >= ? AND kind != 'usage'
            AND google_subject NOT IN (${EXCLUDED_SUBJECTS})
          ORDER BY created_at DESC LIMIT ?`,
      )
      .all(since, limit)) {
      items.push({
        at: row.at,
        kind: "credit",
        who: who(row.subject),
        subject: row.subject,
        deltaMicros: row.deltaMicros,
        note: row.note,
      });
    }
    for (const row of db
      .prepare(
        `SELECT google_subject AS subject, reason, status, created_at AS at
           FROM ai_reports WHERE created_at >= ? AND google_subject NOT IN (${EXCLUDED_SUBJECTS})
          ORDER BY created_at DESC LIMIT ?`,
      )
      .all(since, limit)) {
      items.push({
        at: row.at,
        kind: "report",
        who: who(row.subject),
        subject: row.subject,
        reason: row.reason,
        status: row.status,
      });
    }

    items.sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")));
    res.json({ now: new Date().toISOString(), hours, items: items.slice(0, limit) });
  });

  return router;
}
