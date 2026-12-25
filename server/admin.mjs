import { Router } from "express";
import { approvedRequest } from "./tokens.mjs";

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
 * `ADMIN_SUBJECTS`. Read-only, and only aggregates plus the newest account
 * rows already visible to an admin `--list`.
 */
export function createAdminRouter({ db, auth }) {
  const router = Router();

  router.get("/overview", (req, res) => {
    if (!db) return res.status(503).json({ error: "unavailable" });
    const account = approvedRequest({ req, db, auth });
    if (!account.row) {
      return res.status(account.status).json({
        error: {
          message: account.message,
          type: "invalid_request_error",
          code: account.code,
        },
      });
    }
    if (!ADMIN_SUBJECTS.has(account.row.google_subject)) {
      return res.status(403).json({
        error: {
          message: "This analytics view belongs to its two owners.",
          type: "invalid_request_error",
          code: "not_admin",
        },
      });
    }

    const now = new Date().toISOString();
    const accounts = db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN waitlist_status = 'approved' THEN 1 ELSE 0 END) AS approved,
                SUM(CASE WHEN joined_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days') THEN 1 ELSE 0 END) AS new7,
                SUM(CASE WHEN joined_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days') THEN 1 ELSE 0 END) AS new30
           FROM waitlist_signups`,
      )
      .get();
    const byPlan = db
      .prepare(
        `SELECT COALESCE(plan, 'free') AS plan, COUNT(*) AS accounts
           FROM waitlist_signups GROUP BY 1 ORDER BY 2 DESC`,
      )
      .all();
    const signupsByDay = db
      .prepare(
        `SELECT substr(joined_at, 1, 10) AS day, COUNT(*) AS accounts
           FROM waitlist_signups
          WHERE joined_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-13 days')
          GROUP BY 1 ORDER BY 1`,
      )
      .all();

    const devices = db
      .prepare(
        `SELECT COUNT(*) AS total,
                COUNT(DISTINCT google_subject) AS owners,
                SUM(CASE WHEN last_seen_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days') THEN 1 ELSE 0 END) AS seen7
           FROM devices`,
      )
      .get();
    const devicesByPlatform = db
      .prepare(
        "SELECT platform, COUNT(*) AS devices FROM devices GROUP BY 1 ORDER BY 2 DESC",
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
           FROM usage_events`,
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
          WHERE s.google_subject NOT IN (?, ?)`,
      )
      .get(...ADMIN_SUBJECTS);

    const clientEvents = db
      .prepare(
        `SELECT kind, detail, COUNT(*) AS events, COUNT(DISTINCT google_subject) AS people, MAX(created_at) AS last
           FROM client_events
          WHERE created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days')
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
    });
  });

  return router;
}
