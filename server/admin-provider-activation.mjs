const HISTORY = { daily: 30, weekly: 12, monthly: 12 };
const WEEKLY_TARGET = 0.3;

function shiftPeriod(date, view, amount) {
  if (view === "monthly") date.setUTCMonth(date.getUTCMonth() + amount);
  else date.setUTCDate(date.getUTCDate() + amount * (view === "weekly" ? 7 : 1));
}

function calendarPeriods(now, view) {
  const cursor = new Date(now);
  cursor.setUTCHours(0, 0, 0, 0);
  if (view === "weekly") cursor.setUTCDate(cursor.getUTCDate() - (cursor.getUTCDay() + 6) % 7);
  if (view === "monthly") cursor.setUTCDate(1);
  shiftPeriod(cursor, view, 1);
  return Array.from({ length: HISTORY[view] }, () => {
    const end = cursor.toISOString();
    shiftPeriod(cursor, view, -1);
    return { view, start: cursor.toISOString(), end, inProgress: end > now };
  });
}

const ELIGIBLE_OPENINGS = `
    WITH periods AS (
      SELECT value ->> 'view' AS view, value ->> 'start' AS start, value ->> 'end' AS end
        FROM json_each($periods)
    ), account_openings AS (
      SELECT p.view, p.start, p.end, e.google_subject AS identity, MIN(e.created_at) AS opened_at
        FROM periods p JOIN client_events e
          ON e.kind IN ('app_opened', 'app_resumed', 'sign_in_finished')
         AND e.created_at >= p.start AND e.created_at < p.end AND e.created_at <= $now
       WHERE e.google_subject NOT IN (SELECT value FROM json_each($owners))
         AND e.google_subject NOT IN (SELECT google_subject FROM waitlist_signups WHERE analytics_excluded = 1)
       GROUP BY p.view, p.start, p.end, e.google_subject
    ), anonymous_openings AS (
      SELECT p.view, p.start, p.end, e.anonymous_id AS identity, MIN(e.created_at) AS opened_at
        FROM periods p JOIN anonymous_events e
          ON e.kind IN ('app_opened', 'app_resumed')
         AND e.created_at >= p.start AND e.created_at < p.end AND e.created_at <= $now
       GROUP BY p.view, p.start, p.end, e.anonymous_id
    ), account_history AS (
      SELECT e.google_subject AS identity, MIN(e.created_at) AS provider_seen_at,
             MIN(CASE WHEN e.kind = 'byok_saved' THEN e.created_at END) AS first_saved_at
        FROM (SELECT DISTINCT identity FROM account_openings) o
        JOIN client_events e ON e.google_subject = o.identity
       WHERE e.created_at <= $now AND (
         e.kind IN ('byok_saved', 'byok_removed')
         OR (e.kind = 'onboarding_step' AND e.detail = 'complete')
         OR (e.kind = 'turn_replied' AND e.detail = 'own')
       )
       GROUP BY e.google_subject
    ), anonymous_history AS (
      SELECT e.anonymous_id AS identity, MIN(e.created_at) AS provider_seen_at,
             MIN(CASE WHEN e.kind = 'byok_saved' THEN e.created_at END) AS first_saved_at
        FROM (SELECT DISTINCT identity FROM anonymous_openings) o
        JOIN anonymous_events e ON e.anonymous_id = o.identity
       WHERE e.created_at <= $now AND (
         e.kind IN ('byok_saved', 'byok_removed')
         OR (e.kind = 'onboarding_step' AND e.detail = 'complete')
         OR (e.kind = 'turn_replied' AND e.detail = 'own')
       )
       GROUP BY e.anonymous_id
    ), eligible AS (
      SELECT 'accounts' AS audience, o.identity, o.view, o.start, o.end, o.opened_at, h.first_saved_at
        FROM account_openings o LEFT JOIN account_history h ON h.identity = o.identity
       WHERE (h.provider_seen_at IS NULL OR h.provider_seen_at >= o.opened_at)
         AND NOT EXISTS (
           SELECT 1 FROM account_providers p
            WHERE p.google_subject = o.identity AND p.updated_at > 0
              AND p.updated_at < unixepoch(o.opened_at, 'subsec') * 1000
              AND (p.deleted = 1 OR (p.base_url <> '' AND p.model <> '' AND p.key_cipher <> ''))
         )
      UNION ALL
      SELECT 'anonymous' AS audience, o.identity, o.view, o.start, o.end, o.opened_at, h.first_saved_at
        FROM anonymous_openings o LEFT JOIN anonymous_history h ON h.identity = o.identity
       WHERE h.provider_seen_at IS NULL OR h.provider_seen_at >= o.opened_at
    )`;

/** Counts first observed personal-provider saves among people eligible at their first opening in each period. */
export function readProviderActivation(db, ownerSubjects, now = new Date().toISOString()) {
  const periods = Object.keys(HISTORY).flatMap((view) => calendarPeriods(now, view));
  const params = { periods: JSON.stringify(periods), owners: JSON.stringify([...ownerSubjects]), now };
  const rows = db.prepare(`${ELIGIBLE_OPENINGS}
    SELECT audience, view, start, COUNT(*) AS eligible,
           SUM(CASE WHEN first_saved_at >= opened_at AND first_saved_at < end THEN 1 ELSE 0 END) AS connected
      FROM eligible
     GROUP BY audience, view, start
  `).all(params);

  const counts = new Map(rows.map((row) => [`${row.view}/${row.start}/${row.audience}`, row]));
  const views = { daily: [], weekly: [], monthly: [] };
  for (const { view, ...period } of periods) {
    const audiences = {};
    for (const audience of ["accounts", "anonymous"]) {
      const { eligible = 0, connected = 0 } = counts.get(`${view}/${period.start}/${audience}`) ?? {};
      audiences[audience] = { eligible, connected, rate: eligible ? connected / eligible : null };
    }
    views[view].push({ ...period, ...audiences });
  }
  const currentWeek = periods.find(({ view }) => view === "weekly");
  const funnel = db.prepare(`${ELIGIBLE_OPENINGS}, weekly_activity AS (
    SELECT o.identity, e.kind, COALESCE(e.detail, 'unknown') AS reason,
           o.first_saved_at >= o.opened_at AND o.first_saved_at < o.end AS connected
      FROM eligible o JOIN client_events e ON e.google_subject = o.identity
     WHERE o.audience = 'accounts'
       AND e.created_at >= o.opened_at AND e.created_at < o.end AND e.created_at <= $now
       AND (o.first_saved_at IS NULL OR e.created_at <= o.first_saved_at)
       AND (
         e.kind IN ('byok_setup_opened', 'byok_connect_started', 'byok_connect_failed', 'byok_models_loaded', 'byok_saved')
         OR (e.kind = 'onboarding_step' AND e.detail = 'provider')
       )
  )
    SELECT COUNT(DISTINCT identity) AS reached,
           COUNT(DISTINCT CASE WHEN kind NOT IN ('byok_setup_opened', 'onboarding_step') THEN identity END) AS attempted,
           COUNT(DISTINCT CASE WHEN kind = 'byok_connect_failed' THEN identity END) AS failed,
           (SELECT json_group_array(json_object('reason', reason, 'accounts', accounts, 'unconnected', unconnected))
              FROM (
                SELECT reason, COUNT(DISTINCT identity) AS accounts,
                       COUNT(DISTINCT CASE WHEN NOT COALESCE(connected, 0) THEN identity END) AS unconnected
                  FROM weekly_activity WHERE kind = 'byok_connect_failed'
                 GROUP BY reason ORDER BY accounts DESC, reason
              )) AS failureReasons
      FROM weekly_activity
  `).get({ ...params, periods: JSON.stringify([currentWeek]) });

  return {
    weeklyTarget: WEEKLY_TARGET,
    views,
    weeklyFunnel: {
      reached: funnel.reached,
      attempted: funnel.attempted,
      failed: funnel.failed,
      failureReasons: JSON.parse(funnel.failureReasons),
    },
  };
}
