/**
 * Prepaid credits: what an account can spend on Hook's own models.
 *
 * There are no plans. An account either brought its own provider (and pays that
 * provider directly, which Hook never sees) or spends credits bought ahead of
 * time here. So the rule is one sentence: **a request may not start unless the
 * balance covers it.** Credits are prepaid, and a balance that can go negative
 * is a debt Hook has to collect.
 *
 * ## The ledger, not a balance column
 *
 * Every movement is a row: a grant from an admin, a charge for a request, a
 * refund. The balance is the sum. A single `balance` column would be cheaper to
 * read and impossible to audit — "why is it zero" would have one row and no
 * history. Micro-USD integers throughout (1 credit = 0.000001 USD), because the
 * sum of many four-significant-figure charges in floating point drifts.
 *
 * ## Holding the line before the first token
 *
 * The minimum is the prompt as it stands plus the model's **whole output
 * ceiling** (`providers.minimumMicros`): a stream that runs to its limit has
 * already been paid for. That is deliberately conservative — the account is
 * asked for room for the worst case, and charged for what happened.
 *
 * ## Off by default
 *
 * `HOOK_CREDITS=enforce` turns metering on. Until then the routes exist, the
 * ledger is readable and grants work, and no request is refused: flipping the
 * switch is a deliberate act on a deployment that has balances to give, not a
 * side effect of deploying this file.
 */

import { Router } from "express";
import { apiUser } from "./tokens.mjs";

/** One credit is one micro-USD, which is why every number here is an integer. */
export const MICROS_PER_USD = 1_000_000;

export function creditsEnabled(env = process.env) {
  return String(env.HOOK_CREDITS || "").trim().toLowerCase() === "enforce";
}

function nowIso() {
  return new Date().toISOString();
}

/** The account's balance in micro-USD. Never null; an unknown account is zero. */
export function balanceMicros(db, subject) {
  if (!db || !subject) return 0;
  const row = db
    .prepare(
      "SELECT COALESCE(SUM(delta_micros), 0) AS balance FROM credit_ledger WHERE google_subject = ?",
    )
    .get(subject);
  return Number(row?.balance) || 0;
}

/**
 * Move the balance. One door for every movement, so a grant, a charge and a
 * refund cannot disagree about what a row looks like.
 */
export function post(db, subject, deltaMicros, { kind, note = null, provider = null, model = null } = {}) {
  if (!db || !subject) throw new Error("a credit movement needs an account");
  const delta = Math.trunc(Number(deltaMicros));
  if (!Number.isFinite(delta) || delta === 0) {
    throw new Error("a credit movement needs a non-zero amount");
  }
  if (typeof kind !== "string" || !kind.trim()) {
    throw new Error("a credit movement needs a kind");
  }
  db.prepare(
    `INSERT INTO credit_ledger
       (google_subject, delta_micros, kind, note, provider, model, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(subject, delta, kind.trim(), note, provider, model, nowIso());
  return balanceMicros(db, subject);
}

/** Add credits (an admin, a purchase). Positive only: use `charge` to spend. */
export function grant(db, subject, micros, options = {}) {
  const amount = Math.trunc(Number(micros));
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("a grant must be a positive amount");
  }
  return post(db, subject, amount, { ...options, kind: options.kind ?? "grant" });
}

/**
 * Spend what a request cost. A charge is never refused here — the request has
 * already run — which is why the check before it (`creditRefusal`) is the real
 * guard.
 */
export function charge(db, subject, micros, options = {}) {
  const amount = Math.trunc(Number(micros));
  if (!Number.isFinite(amount) || amount <= 0) return balanceMicros(db, subject);
  return post(db, subject, -amount, { ...options, kind: options.kind ?? "usage" });
}

/** Every movement, newest first: what `--credits-history` prints. */
export function history(db, subject, limit = 20) {
  if (!db || !subject) return [];
  return db
    .prepare(
      `SELECT delta_micros, kind, note, provider, model, created_at
         FROM credit_ledger
        WHERE google_subject = ?
        ORDER BY id DESC
        LIMIT ?`,
    )
    .all(subject, Math.max(1, Math.min(500, Number(limit) || 20)));
}

/** What the window reads. Money is shown in USD; the ledger stays integral. */
export function creditView(db, subject) {
  const micros = balanceMicros(db, subject);
  return {
    currency: "USD",
    /** Micro-USD: the exact number, for arithmetic. */
    balanceMicros: micros,
    /** USD, for display. */
    balance: micros / MICROS_PER_USD,
    /** Whether a request is refused for a short balance on this deployment. */
    enforced: creditsEnabled(),
  };
}

/**
 * Why this account may not start a request that needs `minimumMicros`, or null
 * when it may. `null` minimum means the model has no published price: it is
 * refused rather than billed at a guess.
 */
export function creditRefusal(db, subject, minimumMicros) {
  if (!creditsEnabled()) return null;
  if (minimumMicros === null || minimumMicros === undefined) {
    return {
      code: "model_not_priced",
      message:
        "This model has no price on this server, so it cannot be paid for from your credits. Bring your own key for it in Settings, or pick another model.",
    };
  }
  const balance = balanceMicros(db, subject);
  if (balance >= minimumMicros) return null;
  return {
    code: "insufficient_credits",
    message:
      `This request needs about $${(minimumMicros / MICROS_PER_USD).toFixed(2)} of room ` +
      `and your balance is $${(balance / MICROS_PER_USD).toFixed(2)}. ` +
      "Add credits, or use your own model provider in Settings.",
  };
}

/**
 * `GET /api/credits` — the balance, for a signed-in account.
 *
 * A balance is account data, so it needs the same token every other account
 * route needs. It is read-only: credits are added by an admin (today) or by a
 * purchase route (later), never by the app.
 */
export function createCreditsRouter({ db }) {
  const router = Router();
  router.get("/", (req, res) => {
    const result = apiUser(db, req);
    if (!result.row) {
      return res.status(result.status).json({
        error: {
          message: result.message,
          type: "invalid_request_error",
          code: result.code,
        },
      });
    }
    res.set({ "Cache-Control": "no-store" });
    res.json(creditView(db, result.row.google_subject));
  });
  return router;
}
