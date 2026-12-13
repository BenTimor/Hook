/**
 * The personal model endpoints, synced between an account's devices.
 *
 * Setting your own OpenAI-compatible endpoint should not mean typing the same
 * key into the desktop, Workspace and the phone — and a person who runs open
 * models keeps more than one. Every endpoint this account knows is a row, and
 * every device adopts the list.
 *
 * A provider key is a credential, so it is handled differently from the rest of
 * the synced data:
 *
 * - the database stores AES-256-GCM ciphertext, never the key. The encryption
 *   key is derived (HKDF-SHA256) from `HOOK_PROVIDER_SECRET`, a deployment
 *   secret that is not in this repository;
 * - the account subject is the GCM additional data, so a row copied to another
 *   account cannot be decrypted;
 * - `GET /api/provider` returns metadata only. The keys have their own route so
 *   a response body that ends up in a log, a proxy trace or a bug report cannot
 *   contain one. Every response is `no-store`;
 * - the routes are refused for an account whose sync switch is off
 *   (`sync_disabled`), the same rule `server/sync.mjs` applies to
 *   conversations. Turning sync off therefore
 *   keeps the keys on the device that typed them, and the desktop stops pushing
 *   them. No plan gates them: a key is the account's own credential, and
 *   syncing it is what makes a second machine useful.
 *
 * Last write wins per provider on the device's clock, like memory and chats:
 * the app sends the timestamp it recorded when the user saved or cleared that
 * endpoint. A clear is a tombstone with the fields emptied, so it beats a stale
 * push from a device that had not seen it yet, and no secret lingers in the
 * row. Each row carries its own stamp, so editing one endpoint on a laptop does
 * not need to know what another device did to a different one.
 *
 * `account_provider` is the table this replaces (one endpoint per account). It
 * is still created and still read by the migration in `api.mjs`, and never
 * written now: a device that had an endpoint before this existed finds it here
 * under the id "custom", which is the id that device already used.
 */

import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { Router, json } from "express";
import { apiUser } from "./tokens.mjs";
import { syncRefusal } from "./plans.mjs";

const MAX_BODY = "64kb";
const SALT = "hook-account-provider-v1";
const INFO = "personal-endpoint-key";
const MIN_SECRET = 32;
/** More than one app keeps (`settings.rs::MAX_PROVIDERS`): the account is the
 *  union of what two computers each keep. */
const MAX_PROVIDERS = 60;
const MAX_MODELS = 200;

/** Errors the client shows as plain words rather than a stack. */
function fail(res, status, code, message) {
  res.status(status).json({
    error: { message, type: "invalid_request_error", code },
  });
}

function unavailable(res) {
  fail(
    res,
    503,
    "provider_sync_unavailable",
    "Saving your endpoints to the account is not configured on this server.",
  );
}

/**
 * The AES key, or null when the deployment has no secret. Failing closed is the
 * point: without a secret the service refuses to store a key instead of writing
 * one in plain text.
 */
function cipherKey(env) {
  const secret = typeof env.HOOK_PROVIDER_SECRET === "string"
    ? env.HOOK_PROVIDER_SECRET.trim()
    : "";
  if (secret.length < MIN_SECRET) return null;
  return Buffer.from(
    hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.from(SALT, "utf8"), Buffer.from(INFO, "utf8"), 32),
  );
}

function encrypt(key, subject, plaintext) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(subject, "utf8"));
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return {
    cipher: body.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
  };
}

/** Null when the ciphertext does not belong to this account or key. */
function decrypt(key, subject, row) {
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(row.key_iv, "base64"),
    );
    decipher.setAAD(Buffer.from(subject, "utf8"));
    decipher.setAuthTag(Buffer.from(row.key_tag, "base64"));
    return Buffer.concat([
      decipher.update(Buffer.from(row.key_cipher, "base64")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return null;
  }
}

/**
 * The same shapes the desktop accepts in `settings.rs`, so an endpoint that
 * works locally is the one that gets stored, and a value that cannot work is
 * refused here rather than shipped to another device.
 */
function normalizeUrl(raw) {
  const value = typeof raw === "string" ? raw.trim().replace(/\/+$/, "") : "";
  if (!value || value.length > 300) return null;
  if (/[\u0000-\u001f]/.test(value)) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (!url.hostname) return null;
  if (url.username || url.password) return null;
  return value;
}

function normalizeModel(raw) {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value || value.length > 200) return null;
  if (/[\s\u0000-\u001f]/.test(value)) return null;
  return value;
}

function normalizeApiKey(raw) {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value || value.length > 4000) return null;
  if (/[\s\u0000-\u001f]/.test(value)) return null;
  return value;
}

/**
 * The picker id, which is also the key of the row: `groq`, `groq-2`. Lower case
 * so two devices that slug the same name cannot disagree about it.
 */
function normalizeId(raw) {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!value || value.length > 64) return null;
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(value)) return null;
  return value;
}

/** What the picker shows; empty means the endpoint's host name. */
function normalizeName(raw) {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (value.length > 80) return "";
  if (/[\u0000-\u001f]/.test(value)) return "";
  return value;
}

/**
 * The model list this endpoint answered. It is a convenience for the picker,
 * not authority: a model is only ever used by name, and this list is refreshed
 * by whichever device asks the endpoint next.
 */
function normalizeModels(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const list = [];
  for (const entry of raw.slice(0, MAX_MODELS)) {
    const model = normalizeModel(entry);
    if (!model || seen.has(model)) continue;
    seen.add(model);
    list.push(model);
  }
  return list;
}

function storedModels(row) {
  try {
    const value = JSON.parse(row.models || "[]");
    return Array.isArray(value) ? normalizeModels(value) : [];
  } catch {
    return [];
  }
}

/** What `GET /api/provider` may say: never a key. */
function metadata(row) {
  return {
    id: row.provider_id,
    // A tombstone stays in the answer on purpose: a device that still has this
    // endpoint has to learn that it is gone, and its absence could not say so.
    deleted: row.deleted === 1,
    name: row.name,
    baseUrl: row.base_url,
    model: row.model,
    models: storedModels(row),
    hasKey: Boolean(row.key_cipher) && row.deleted === 0,
    updatedAt: row.updated_at,
  };
}

export function createProviderRouter({ env = {}, db }) {
  const router = Router();
  const key = cipherKey(env);
  const selectAll = db.prepare(
    "SELECT * FROM account_providers WHERE google_subject = ? ORDER BY provider_id",
  );
  const selectOne = db.prepare(
    "SELECT * FROM account_providers WHERE google_subject = ? AND provider_id = ?",
  );
  const countLive = db.prepare(
    "SELECT COUNT(*) AS n FROM account_providers WHERE google_subject = ? AND deleted = 0",
  );
  const upsert = db.prepare(`
    INSERT INTO account_providers
      (google_subject, provider_id, name, base_url, model, models,
       key_cipher, key_iv, key_tag, updated_at, deleted)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(google_subject, provider_id) DO UPDATE SET
      name = excluded.name,
      base_url = excluded.base_url,
      model = excluded.model,
      models = excluded.models,
      key_cipher = excluded.key_cipher,
      key_iv = excluded.key_iv,
      key_tag = excluded.key_tag,
      updated_at = excluded.updated_at,
      deleted = excluded.deleted
  `);

  /**
   * The account behind an app token that may sync. A personal endpoint is
   * account data, so a free plan (no sync) and an account that turned its sync
   * switch off are both refused, exactly as `/api/sync` refuses them.
   */
  function account(req, res) {
    const result = apiUser(db, req);
    if (!result.row) {
      res.status(result.status).json({
        error: {
          message: result.message,
          type: "invalid_request_error",
          code: result.code,
        },
      });
      return null;
    }
    const refusal = syncRefusal(result.row);
    if (refusal) {
      fail(res, 403, refusal.code, refusal.message);
      return null;
    }
    return result.row;
  }

  /** The newest stamp across the account's endpoints, tombstones included. */
  function latest(rows) {
    return rows.reduce((newest, row) => Math.max(newest, row.updated_at), 0);
  }

  router.get("/", (req, res) => {
    const row = account(req, res);
    if (!row) return;
    const rows = selectAll.all(row.google_subject);
    res.set({ "Cache-Control": "no-store", Pragma: "no-cache" });
    res.json({ providers: rows.map(metadata), updatedAt: latest(rows) });
  });

  /**
   * The keys themselves, for a device that is adopting these endpoints. Kept
   * off the metadata route on purpose; see the module comment.
   */
  router.get("/secret", (req, res) => {
    const row = account(req, res);
    if (!row) return;
    res.set({ "Cache-Control": "no-store", Pragma: "no-cache" });
    const subject = row.google_subject;
    const rows = selectAll.all(subject);
    const providers = [];
    for (const entry of rows) {
      if (entry.deleted === 1 || !entry.key_cipher) continue;
      if (!key) return unavailable(res);
      const apiKey = decrypt(key, subject, entry);
      if (!apiKey) {
        // The deployment secret changed, or this row was written by another
        // server. The device keeps its local copy; re-saving it fixes this.
        console.error("hook: could not decrypt a stored provider key");
        fail(
          res,
          503,
          "provider_unreadable",
          "This account's saved endpoints could not be read. Save them again on a computer.",
        );
        return;
      }
      providers.push({
        id: entry.provider_id,
        name: entry.name,
        baseUrl: entry.base_url,
        model: entry.model,
        models: storedModels(entry),
        apiKey,
        updatedAt: entry.updated_at,
      });
    }
    res.json({ providers, updatedAt: latest(rows) });
  });

  /**
   * Push one endpoint this device has. The body names it: `id` is the same id
   * the picker and a chat use, so two devices editing different endpoints never
   * overwrite each other. `provider: null` clears that one everywhere; `apiKey`
   * is optional when re-saving an endpoint whose key is already here, so a
   * window that never reads a key back can still change the URL or model.
   */
  router.put("/", json({ limit: MAX_BODY }), (req, res) => {
    const row = account(req, res);
    if (!row) return;
    const subject = row.google_subject;
    const body = req.body ?? {};
    const id = normalizeId(body.id);
    if (!id) return fail(res, 400, "invalid_id", "That endpoint is not named.");
    const updatedAt = body.updatedAt;
    if (!Number.isSafeInteger(updatedAt) || updatedAt <= 0)
      return fail(res, 400, "invalid_request_error", "A provider change needs a timestamp.");
    // `provider: null` is a clear. A body that simply forgot the field must not
    // be read as one — that would delete a key instead of storing it.
    if (!Object.hasOwn(body, "provider"))
      return fail(res, 400, "invalid_request_error", "Say whether this is an endpoint or a clear.");
    const stored = selectOne.get(subject, id);

    // An older stamp never wins; an identical one is the same fact, so it is
    // accepted without a new revision and the devices stop echoing each other.
    if (stored && stored.updated_at >= updatedAt) {
      return res.json({
        provider: metadata(stored),
        updatedAt: stored.updated_at,
        unchanged: true,
      });
    }

    if (body.provider === null) {
      // A tombstone: the fields are emptied, so nothing secret stays behind.
      upsert.run(subject, id, "", "", "", "[]", "", "", "", updatedAt, 1);
      return res.json({ provider: metadata(selectOne.get(subject, id)), updatedAt });
    }

    const incoming = body.provider;
    if (typeof incoming !== "object" || Array.isArray(incoming))
      return fail(res, 400, "invalid_request_error", "That provider is not shaped like one.");
    const baseUrl = normalizeUrl(incoming.baseUrl);
    if (!baseUrl)
      return fail(res, 400, "invalid_endpoint", "That endpoint is not an http:// or https:// URL.");
    const model = normalizeModel(incoming.model);
    if (!model)
      return fail(res, 400, "invalid_model", "That model name contains an invalid character.");
    const apiKey = normalizeApiKey(incoming.apiKey);
    // Keeping the stored key is what lets any device edit the endpoint without
    // ever receiving the secret.
    const keepStored = Boolean(
      !apiKey && stored && stored.deleted === 0 && stored.key_cipher,
    );
    if (!apiKey && !keepStored)
      return fail(res, 400, "invalid_key", "Enter the API key for this endpoint.");
    if (!key) return unavailable(res);
    // A tombstone is not a live endpoint, so re-adding one is not "too many".
    if (!stored || stored.deleted === 1) {
      if (countLive.get(subject).n >= MAX_PROVIDERS)
        return fail(
          res,
          400,
          "too_many_providers",
          `An account keeps at most ${MAX_PROVIDERS} model providers.`,
        );
    }

    let sealed;
    if (apiKey) {
      sealed = encrypt(key, subject, apiKey);
    } else {
      sealed = {
        cipher: stored.key_cipher,
        iv: stored.key_iv,
        tag: stored.key_tag,
      };
    }
    upsert.run(
      subject,
      id,
      normalizeName(incoming.name),
      baseUrl,
      model,
      JSON.stringify(normalizeModels(incoming.models)),
      sealed.cipher,
      sealed.iv,
      sealed.tag,
      updatedAt,
      0,
    );
    res.json({ provider: metadata(selectOne.get(subject, id)), updatedAt });
  });

  return router;
}
