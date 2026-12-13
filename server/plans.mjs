/**
 * What an account is entitled to — which is, now, nothing that a plan decides.
 *
 * There are no plans and no subscriptions. An account either brought its own
 * provider (and pays that provider directly, which Hook never sees) or spends
 * **credits** bought ahead of time on Hook's own models; `server/credits.mjs`
 * is that rule and it is the only one. Everything that used to be a plan
 * feature is now available to every signed-in account: cloud sync, remote
 * control, the relay, coding agents, pictures.
 *
 * The `plan` column survives on purpose. Nothing branches on it — this file
 * used to hold the gates that did, and they are gone — but rows still record
 * it on `usage_events` and `client_events`, so an account that carried `plus`
 * in the past stays attributable and a future plan would have somewhere to
 * land. It is a label, never a door: `DEFAULT_PLAN` is what an account is
 * given, and nothing reads it back to decide anything.
 *
 * What is left here are the two refusals that are **not** about money: the
 * account-wide cloud-sync switch. Turning it off is a person's decision about
 * their own conversations, not an entitlement, and the same switch keeps them
 * off the relay and out of the preview tunnel.
 */

/** The value stored for an account that has not been given a plan. */
export const DEFAULT_PLAN = "free";

/** The plan in force when a row was written. A label, never a gate. */
export function planOf(row) {
  const plan = typeof row?.plan === "string" ? row.plan.trim().toLowerCase() : "";
  return plan || DEFAULT_PLAN;
}

/** Why remote control is unavailable, or null when the account may use it.
 *
 * Signed in, and the account's own sync switch on: the other device reads the
 * same conversation, so the switch that keeps conversations off the account
 * keeps them off the relay too. Every account may use this.
 */
export function remoteRefusal(row) {
  if (Number(row.cloud_sync) === 0) {
    return {
      code: "sync_disabled",
      message:
        "Turn on cloud sync to use your other machines. Settings, under Advanced.",
    };
  }
  return null;
}

/** Why sync is unavailable, or null when the account may sync. */
export function syncRefusal(row) {
  if (Number(row.cloud_sync) === 0) {
    return {
      code: "sync_disabled",
      message:
        "Cloud sync is turned off for this account. Turn it on in Settings, under Advanced.",
    };
  }
  return null;
}
