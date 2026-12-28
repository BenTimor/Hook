/**
 * Turn leases: which machine is running a conversation's turn right now.
 *
 * The account service is only a referee. A machine that starts (or continues) a
 * turn claims the chat's lease: an owner, a monotonic epoch and an expiry that
 * the owner renews while the turn runs. Another of the account's own machines
 * may take the chat over only by claiming it after the lease has expired — the
 * owner stopped renewing it, which is what a suspended phone, a quit laptop or a
 * crash looks like from the outside. No turn ever runs here.
 *
 * The epoch is the tie-breaker sync uses: every claim bumps it, and a chat copy
 * written under an older epoch never beats one written under a newer one, no
 * matter which device's clock is ahead. It is monotonic per chat, which is why
 * a lease that was given up keeps its row: `expires_at = 0` marks a released
 * turn, invisible to `readLease` and to the relay, but the next claim still
 * counts on from its epoch instead of starting at 1 again.
 */

export const LEASE_TTL_MS = 15_000;
/** A claim may ask for a shorter lease, never a longer one. */
export const MAX_LEASE_TTL_MS = 60_000;

const CHAT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const DEVICE_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** Thrown as a value, never across an await: every caller is synchronous. */
function refusal(code, message, lease) {
  return { ok: false, code, message, lease: lease ?? null };
}

function leaseOf(row, now) {
  return {
    chatId: row.chat_id,
    ownerDevice: row.owner_device,
    ownerInstance: row.owner_instance ?? null,
    epoch: row.epoch,
    expiresAt: row.expires_at,
    live: row.expires_at > now,
  };
}

/**
 * Whether a process is the owner a lease names. Ownership is the (device,
 * instance) pair: the products on one computer share a device id (one account
 * file), so the device alone does not say which process holds a conversation's
 * turn. An older client sends no instance, and a lease row written before
 * instances existed has `owner_instance` NULL; when either side is missing,
 * the comparison falls back to the device id alone — the rule from before
 * instances existed.
 */
function sameOwner(ownerDevice, ownerInstance, device, instance) {
  if (ownerDevice !== device) return false;
  const mine = instance ?? "";
  const theirs = ownerInstance ?? "";
  if (!mine || !theirs) return true;
  return mine === theirs;
}

/** Whether a lease (as `readLease` returns it) is held by this process. */
export function ownsLease(lease, device, instance = "") {
  if (!lease) return false;
  return sameOwner(lease.ownerDevice, lease.ownerInstance, device, instance);
}

/** An instance id is a process launch's random id: a string of at most 64. */
function instanceOf(instance) {
  const value = instance ?? "";
  return typeof value === "string" && value.length <= 64 ? value : null;
}

function ttlOf(requested) {
  const value = Number(requested);
  if (!Number.isFinite(value) || value <= 0) return LEASE_TTL_MS;
  return Math.min(Math.max(Math.floor(value), 1_000), MAX_LEASE_TTL_MS);
}

export function readLease(db, subject, chatId, now = Date.now()) {
  if (!CHAT_ID.test(chatId ?? "")) return null;
  const row = db
    .prepare("SELECT * FROM turn_leases WHERE google_subject = ? AND chat_id = ?")
    .get(subject, chatId);
  // `expires_at = 0` is a lease that was given up: nobody holds the chat.
  return row && row.expires_at > 0 ? leaseOf(row, now) : null;
}

/**
 * Claim a chat's turn. Granted when nobody holds a live lease, when the holder
 * is this process — the same device and instance, which renews the same epoch —
 * or when the holder let it expire. A live lease held by another process (even
 * another product on the same computer) is refused with the holder's lease so
 * the caller can wait or stand down.
 */
export function claimLease(
  db,
  subject,
  chatId,
  device,
  instance,
  { ttlMs, now = Date.now() } = {},
) {
  if (!CHAT_ID.test(chatId ?? "")) return refusal("bad_params", "A chat id is required.");
  if (!DEVICE_ID.test(device ?? "")) return refusal("bad_params", "A device id is required.");
  const mine = instanceOf(instance);
  if (mine === null)
    return refusal("bad_params", "An instance id must be a string of at most 64 characters.");
  const ttl = ttlOf(ttlMs);
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db
      .prepare("SELECT * FROM turn_leases WHERE google_subject = ? AND chat_id = ?")
      .get(subject, chatId);
    const same = Boolean(row) && sameOwner(row.owner_device, row.owner_instance, device, mine);
    if (row && !same && row.expires_at > now) {
      db.exec("ROLLBACK");
      return refusal(
        "lease_held",
        "Another of your machines is running this conversation.",
        leaseOf(row, now),
      );
    }
    // A live lease this process already holds is simply renewed under the same
    // epoch: re-claiming is not a hand-over. Any other claim — another process
    // of the same computer, a lease that expired, or one that was given up —
    // starts a new ownership moment and bumps the epoch.
    const epoch = same && row.expires_at > now ? row.epoch : (row?.epoch ?? 0) + 1;
    const expiresAt = now + ttl;
    const storedInstance = mine || null;
    db.prepare(
      `INSERT INTO turn_leases (google_subject, chat_id, owner_device, owner_instance, epoch, expires_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(google_subject, chat_id) DO UPDATE SET
         owner_device = excluded.owner_device,
         owner_instance = excluded.owner_instance,
         epoch = excluded.epoch,
         expires_at = excluded.expires_at,
         updated_at = excluded.updated_at,
         notified = 0`,
    ).run(subject, chatId, device, storedInstance, epoch, expiresAt, now);
    db.exec("COMMIT");
    return {
      ok: true,
      claimed: !row || !same || row.epoch !== epoch,
      lease: {
        chatId,
        ownerDevice: device,
        ownerInstance: storedInstance,
        epoch,
        expiresAt,
        live: true,
      },
    };
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // already rolled back
    }
    throw error;
  }
}

/**
 * Renew the lease this process already holds under this epoch. Refused once
 * anyone else has claimed the chat — another process of the same computer
 * included: the hold was lost while this process was not looking, and the turn
 * it was running must not overwrite the new owner.
 */
export function renewLease(
  db,
  subject,
  chatId,
  device,
  instance,
  epoch,
  { ttlMs, now = Date.now() } = {},
) {
  if (!CHAT_ID.test(chatId ?? "") || !Number.isInteger(epoch) || epoch < 1) {
    return refusal("bad_params", "A chat id and an epoch are required.");
  }
  const mine = instanceOf(instance);
  if (mine === null)
    return refusal("bad_params", "An instance id must be a string of at most 64 characters.");
  const ttl = ttlOf(ttlMs);
  const row = db
    .prepare("SELECT * FROM turn_leases WHERE google_subject = ? AND chat_id = ?")
    .get(subject, chatId);
  // A lease that was given up (`expires_at = 0`) is over: a renewal that was
  // still in flight must not bring it back to life. A different process of the
  // same computer holds its own lease, not this one's.
  if (
    !row ||
    row.expires_at <= 0 ||
    !sameOwner(row.owner_device, row.owner_instance, device, mine) ||
    row.epoch !== epoch
  ) {
    return refusal(
      "lease_lost",
      "Another of your machines took this conversation over.",
      row && row.expires_at > 0 ? leaseOf(row, now) : null,
    );
  }
  const expiresAt = now + ttl;
  db.prepare(
    "UPDATE turn_leases SET expires_at = ?, updated_at = ?, notified = 0 WHERE google_subject = ? AND chat_id = ?",
  ).run(expiresAt, now, subject, chatId);
  return {
    ok: true,
    lease: {
      chatId,
      ownerDevice: row.owner_device,
      ownerInstance: row.owner_instance ?? null,
      epoch,
      expiresAt,
      live: true,
    },
  };
}

/** Give the lease up because the turn is over. Only its holder may. */
export function releaseLease(
  db,
  subject,
  chatId,
  device,
  instance,
  epoch,
  { now = Date.now() } = {},
) {
  if (!CHAT_ID.test(chatId ?? "") || !Number.isInteger(epoch) || epoch < 1) {
    return refusal("bad_params", "A chat id and an epoch are required.");
  }
  const mine = instanceOf(instance);
  if (mine === null)
    return refusal("bad_params", "An instance id must be a string of at most 64 characters.");
  const row = db
    .prepare("SELECT * FROM turn_leases WHERE google_subject = ? AND chat_id = ?")
    .get(subject, chatId);
  if (
    !row ||
    row.expires_at <= 0 ||
    !sameOwner(row.owner_device, row.owner_instance, device, mine) ||
    row.epoch !== epoch
  ) {
    return refusal(
      "lease_lost",
      "Another of your machines took this conversation over.",
      row && row.expires_at > 0 ? leaseOf(row, now) : null,
    );
  }
  // The row stays, marked given up (`expires_at = 0`, notified so the sweep
  // never offers it): the chat's epoch has to keep counting on, or a turn
  // started after this one would carry a lower epoch than the copy this turn
  // left in sync.
  db.prepare(
    `UPDATE turn_leases
        SET expires_at = 0, notified = 1, updated_at = ?
      WHERE google_subject = ? AND chat_id = ?`,
  ).run(now, subject, chatId);
  return { ok: true, lease: { ...leaseOf(row, now), live: false } };
}

export function purgeLeases(db, subject) {
  db.prepare("DELETE FROM turn_leases WHERE google_subject = ?").run(subject);
}
/**
 * Leases that have just expired and nobody has been told about yet: the owner
 * stopped renewing, so the turn they were running is orphaned. Each is returned
 * once — the row is marked notified in the same write — so the relay's sweep
 * can offer the chat to the account's other hosts without repeating it.
 * A lease that was given up (`expires_at = 0`) is not orphaned: its turn ended.
 */
export function takeExpiredLeases(db, now = Date.now()) {
  const rows = db
    .prepare(
      "SELECT * FROM turn_leases WHERE expires_at > 0 AND expires_at <= ? AND notified = 0",
    )
    .all(now);
  if (!rows.length) return [];
  const mark = db.prepare(
    "UPDATE turn_leases SET notified = 1 WHERE google_subject = ? AND chat_id = ?",
  );
  for (const row of rows) mark.run(row.google_subject, row.chat_id);
  return rows.map((row) => ({
    subject: row.google_subject,
    chatId: row.chat_id,
    ownerDevice: row.owner_device,
    ownerInstance: row.owner_instance ?? null,
    epoch: row.epoch,
  }));
}

/**
 * Orphaned leases a host that has just joined the relay should be told about
 * again: they expired recently, nobody has taken them over since, and the host
 * was not there when the sweep offered them (asleep, quit, or offline).
 *
 * Only this process's own lease is excluded: the products on one computer share
 * its device id, so a restarted process has a new instance and must be offered
 * the dead instance's lease. An older client sends no instance (and a row from
 * one has none), and those fall back to excluding the whole device as before.
 *
 * Only recent ones: an old orphan has usually been answered on another machine
 * by now, and waking a model call for it the moment some laptop reconnects is a
 * cost nobody asked for. `windowMs` is how far back "recent" goes.
 */
export function recentOrphanedLeases(
  db,
  subject,
  deviceId,
  instance = "",
  { now = Date.now(), windowMs = 10 * 60_000 } = {},
) {
  const rows = db
    .prepare(
      `SELECT * FROM turn_leases
        WHERE google_subject = ?
          AND expires_at > 0
          AND expires_at <= ?
          AND expires_at >= ?`,
    )
    .all(subject, now, now - windowMs);
  return rows
    .filter((row) => !sameOwner(row.owner_device, row.owner_instance, deviceId, instance))
    .map((row) => ({
      subject: row.google_subject,
      chatId: row.chat_id,
      ownerDevice: row.owner_device,
      ownerInstance: row.owner_instance ?? null,
      epoch: row.epoch,
    }));
}