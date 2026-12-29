/**
 * Conversation and project sync.
 *
 * Hook's data is one JSON document per conversation, rewritten wholesale. Git
 * is the wrong tool for merging those, so this module borrows the useful parts
 * of git instead — content hashes, a monotonic cursor and tombstones — and does
 * the merge itself, once, on the server:
 *
 * A conversation is stored as its meta plus one row per message (sync v2),
 * with a per-chat revision and an order. The original whole-document routes
 * stay as an adapter over the same rows so old clients keep working.
 *
 *   GET  /api/sync/changes?since=<cursor>   everything a v1 device has not seen
 *   POST /api/sync/chats                    v1 whole-chat push, merged reply
 *   GET  /api/sync/v2/changes               chat metadata changes
 *   GET  /api/sync/v2/chats/:id/messages    message-row delta since a revision
 *   GET  /api/sync/v2/chats/:id/window      a tail or history page of the order
 *   POST /api/sync/v2/chats                 message-row push, merged reply
 *   POST /api/sync/projects                 project identity + description
 *   PUT  /api/sync/media/<sha256>           content-addressed pictures
 *   GET  /api/sync/media/<sha256>
 *   GET  /api/sync/status                   quota and cursor for the Settings line
 *   DELETE /api/sync/account                delete everything stored for the account
 *
 * Merge rules:
 * - messages are unioned by id in transcript order (a tool result stays next
 *   to the call that asked for it); a finished copy beats a stale in-flight
 *   one, and the newer chat wins an edit conflict
 * - title/pin follow the newer chat; preview/count are recomputed here
 * - a deletion is a tombstone that beats a stale push; an explicit restore
 *   revives it
 * - an unchanged push is a no-op, so devices never echo each other
 */

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { Router, json, raw } from "express";
import { apiUser, deviceId } from "./tokens.mjs";
import { syncRefusal } from "./plans.mjs";
import { ensureRepo, forgetUser, gitRoot, userKey } from "./git.mjs";
import { createPictures } from "./pictures.mjs";

const PAGE = 100;
const CHANGES_BYTE_BUDGET = 4 * 1024 * 1024;
const DELTA_BYTE_BUDGET = 4 * 1024 * 1024;
const MAX_BATCH = 10;

/** Storage limits. Read from env so tests can exercise quotas without 250 MB. */
function limits(env = {}) {
  return {
    // The v1 adapter's incoming document cap stays at 8 MB; a v2 chat is a
    // set of rows and may grow to 64 MB.
    chatBytes: Number(env.SYNC_CHAT_MAX_BYTES) || 8 * 1024 * 1024,
    chatRowBytes: Number(env.SYNC_CHAT_MAX_BYTES) || 64 * 1024 * 1024,
    mediaBytes: Number(env.SYNC_MEDIA_MAX_BYTES) || 8 * 1024 * 1024,
    chatQuota: Number(env.SYNC_CHAT_QUOTA_BYTES) || 250 * 1024 * 1024,
    mediaQuota: Number(env.SYNC_MEDIA_QUOTA_BYTES) || 250 * 1024 * 1024,
    chats: Number(env.SYNC_MAX_CHATS) || 5000,
    projects: Number(env.SYNC_MAX_PROJECTS) || 200,
    // Generous against the desktop's own ceiling (400): the server should not be
    // the thing that surprises a user who has been saving preferences for a year.
    memory: Number(env.SYNC_MAX_MEMORY) || 1000,
  };
}
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const PROJECT_ID = /^[A-Za-z0-9_-]{4,64}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const MEMORY_KINDS = new Set(["user", "feedback", "project", "reference"]);

const RESERVED = new Set([
  "con", "prn", "aux", "nul",
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
]);

function nowMs() {
  return Date.now();
}

export function syncRoot(env = {}) {
  return resolve(env.SYNC_ROOT || "waitlist-data/sync");
}

function mediaPath(env, subject, sha256) {
  return join(syncRoot(env), "media", userKey(subject), sha256);
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

/** Object keys sorted lexicographically, recursively; arrays keep their order. */
export function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value && typeof value === "object") {
    const sorted = {};
    for (const key of Object.keys(value).sort()) sorted[key] = sortKeysDeep(value[key]);
    return sorted;
  }
  return value;
}

/** The canonical row body every client and the server hash: compact, sorted keys. */
export function canonicalJson(value) {
  return JSON.stringify(sortKeysDeep(value));
}

export function messageDigest(body) {
  return sha256(body);
}

/** sha256 over "id:sha256(body)\n" for every id in order. */
export function manifestHash(order, digests) {
  const digestOf =
    typeof digests === "function"
      ? digests
      : digests instanceof Map
        ? (id) => digests.get(id)
        : (id) => digests[id];
  let text = "";
  for (const id of order) {
    const digest = digestOf(id);
    if (typeof digest !== "string") {
      throw new Error(`Missing digest for message ${id}`);
    }
    text += `${id}:${digest}\n`;
  }
  return sha256(text);
}

function authError(res, result) {
  res.status(result.status).json({
    error: {
      message: result.message,
      type: "invalid_request_error",
      code: result.code,
    },
  });
}

function badRequest(res, message) {
  res.status(400).json({ error: { message, type: "invalid_request_error" } });
}

function projectName(raw) {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name || name.length > 64) return null;
  if (name === "." || name === ".." || name.startsWith(".")) return null;
  if (name.endsWith(".") || name.endsWith(" ")) return null;
  if (/[\u0000-\u001f<>:"/\\|?*]/.test(name)) return null;
  if (RESERVED.has(name.toLowerCase())) return null;
  return name;
}

function nameKey(name) {
  return name.toLowerCase();
}

export function bumpSeq(db, subject) {
  db.prepare(
    `INSERT INTO sync_state (google_subject, next_seq) VALUES (?, 1)
     ON CONFLICT(google_subject) DO UPDATE SET next_seq = next_seq + 1`,
  ).run(subject);
  return db
    .prepare("SELECT next_seq FROM sync_state WHERE google_subject = ?")
    .get(subject).next_seq;
}

function currentSeq(db, subject) {
  const row = db
    .prepare("SELECT next_seq FROM sync_state WHERE google_subject = ?")
    .get(subject);
  return row?.next_seq ?? 0;
}

/**
 * Remove everything an account owns.
 *
 * `deleteAccount` also removes the account row itself, its tokens, devices,
 * usage rows, reports and credit ledger; without it the account survives and
 * only the saved workspace is cleared (the older `DELETE /sync/account`
 * contract). Workspace tables have no foreign key to `waitlist_signups`, so
 * they are removed explicitly; files live outside SQLite and are removed after
 * the transaction commits.
 */
export function purgeAccountData({ env = {}, db, subject, deleteAccount = false }) {
  const root = syncRoot(env);
  const pictures = createPictures({ db, env });
  const owned = db
    .prepare("SELECT id FROM ws_projects WHERE owner_subject = ?")
    .all(subject)
    .map((row) => row.id);
  let pictureRows = [];
  const account = db
    .prepare("SELECT lower(email) AS email FROM waitlist_signups WHERE google_subject = ?")
    .get(subject);
  const email = account?.email ?? "";
  const ownedWhere = owned.length
    ? `project_id IN (${owned.map(() => "?").join(", ")})`
    : "0";

  db.exec("BEGIN IMMEDIATE");
  try {
    // Read the picture index under the write lock, so a picture uploaded while
    // the deletion is starting is either removed here or not yet visible.
    pictureRows = owned.length
      ? db
          .prepare(
            `SELECT id, mime FROM ws_pictures WHERE project_id IN (${owned
              .map(() => "?")
              .join(", ")})`,
          )
          .all(...owned)
      : [];
    db.prepare("DELETE FROM sync_chat_messages WHERE google_subject = ?").run(subject);
    db.prepare("DELETE FROM sync_chats WHERE google_subject = ?").run(subject);
    db.prepare("DELETE FROM sync_projects WHERE google_subject = ?").run(subject);
    db.prepare("DELETE FROM sync_memory WHERE google_subject = ?").run(subject);
    db.prepare("DELETE FROM sync_remote_chats WHERE google_subject = ?").run(subject);
    db.prepare("DELETE FROM turn_leases WHERE google_subject = ?").run(subject);
    db.prepare("DELETE FROM sync_media WHERE google_subject = ?").run(subject);
    db.prepare("DELETE FROM account_providers WHERE google_subject = ?").run(subject);
    db.prepare("DELETE FROM account_provider WHERE google_subject = ?").run(subject);

    // Every child table of a project this account owns. `ws_seq` is global and
    // deliberately not touched. `ws_pictures` has no foreign key either.
    for (const table of [
      "comments",
      "tasks",
      "documents",
      "boards",
      "folders",
      "roadmaps",
      "milestones",
      "brainstorms",
      "brainstorm_ideas",
      "pictures",
      "board_prefs",
    ]) {
      if (owned.length) {
        db.prepare(`DELETE FROM ws_${table} WHERE ${ownedWhere}`).run(...owned);
      }
    }
    if (owned.length) {
      db.prepare(`DELETE FROM ws_invites WHERE ${ownedWhere}`).run(...owned);
      db.prepare(`DELETE FROM ws_members WHERE ${ownedWhere}`).run(...owned);
    }
    db.prepare("DELETE FROM ws_projects WHERE owner_subject = ?").run(subject);

    // Their own lens and account-wide preferences, and the projects they only
    // belonged to. Other people's projects keep their boards and documents.
    db.prepare("DELETE FROM ws_board_prefs WHERE subject = ?").run(subject);
    db.prepare("DELETE FROM ws_user_prefs WHERE subject = ?").run(subject);
    db.prepare("DELETE FROM ws_members WHERE subject = ?").run(subject);
    db.prepare(
      "DELETE FROM ws_invites WHERE invited_by = ? OR lower(email) = ?",
    ).run(subject, email);
    db.prepare("DELETE FROM ws_comments WHERE author = ?").run(subject);
    db.prepare("UPDATE ws_documents SET updated_by = NULL WHERE updated_by = ?").run(subject);
    db.prepare("UPDATE ws_tasks SET created_by = '' WHERE created_by = ?").run(subject);
    db.prepare("UPDATE ws_pictures SET subject = '' WHERE subject = ?").run(subject);

    // Remove the account from assignee lists in projects that survive. The list
    // may hold a subject (`ws-editor`) or the address of someone invited.
    const assigneeClauses = ["assignees LIKE ?", "assignee = ?"];
    const assigneeValues = [`%${subject}%`, subject];
    if (email) {
      assigneeClauses.push("lower(assignee) = ?");
      assigneeValues.push(email);
    }
    const tasks = db
      .prepare(
        `SELECT id, assignee, assignees FROM ws_tasks WHERE ${assigneeClauses.join(" OR ")}`,
      )
      .all(...assigneeValues);
    for (const task of tasks) {
      let list = [];
      try {
        const parsed = JSON.parse(task.assignees);
        if (Array.isArray(parsed)) list = parsed;
      } catch {
        // A damaged list is replaced by the surviving values.
      }
      const next = list.filter((entry) => {
        if (typeof entry !== "string") return false;
        if (entry === subject) return false;
        return !(email && entry.toLowerCase() === email);
      });
      const legacy =
        task.assignee === subject ||
        (email && (task.assignee ?? "").toLowerCase() === email)
          ? (next[0] ?? null)
          : task.assignee;
      if (next.length !== list.length || legacy !== task.assignee) {
        db.prepare(
          "UPDATE ws_tasks SET assignees = ?, assignee = ? WHERE id = ?",
        ).run(JSON.stringify(next), legacy, task.id);
      }
    }

    if (deleteAccount) {
      // `usage_events` is the one account table without a foreign key; it is
      // kept for analytics after a normal sync reset but goes with the account.
      db.prepare("DELETE FROM usage_events WHERE google_subject = ?").run(subject);
      // Everything else that references `waitlist_signups` cascades from here:
      // tokens, devices, messages, reports, client events, providers, credits.
      db.prepare("DELETE FROM waitlist_signups WHERE google_subject = ?").run(subject);
    } else {
      db.prepare("UPDATE sync_state SET next_seq = 0 WHERE google_subject = ?").run(subject);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  // Files are not in the transaction. A failure here leaves the account gone
  // (or its workspace reset); it is logged rather than turning a completed
  // deletion into an error the client would retry.
  try {
    rmSync(join(root, "media", userKey(subject)), { recursive: true, force: true });
  } catch (error) {
    console.error("hook: could not remove account media.", error.message);
  }
  try {
    rmSync(join(gitRoot(env), userKey(subject)), { recursive: true, force: true });
  } catch (error) {
    console.error("hook: could not remove account repositories.", error.message);
  }
  forgetUser(env, subject);

  // A picture is content-addressed and may also be used in someone else's
  // project: delete the file only after the last row naming it is gone.
  const seen = new Set();
  for (const row of pictureRows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    const remaining = db
      .prepare("SELECT COUNT(*) AS total FROM ws_pictures WHERE id = ?")
      .get(row.id).total;
    if (remaining === 0) {
      try {
        rmSync(pictures.fileOf(row.id, row.mime), { force: true });
      } catch (error) {
        console.error("hook: could not remove a workspace picture.", error.message);
      }
    }
  }
}

function truncate(value, max) {
  const text = String(value).trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

function metaSummary(messages) {
  const visible = messages.filter(
    (message) => message && !message.hidden && message.role !== "tool",
  );
  const last = [...visible]
    .reverse()
    .find((message) => String(message.content ?? "").trim());
  return {
    messageCount: visible.length,
    preview: last
      ? truncate(String(last.content).replace(/\n/g, " "), 160)
      : "",
  };
}

/** Same derived metadata the desktop keeps, so every device lists a chat alike. */
function refreshMeta(chat) {
  const summary = metaSummary(chat.messages);
  chat.meta.messageCount = summary.messageCount;
  chat.meta.preview = summary.preview;
}

function isVisibleMessage(message) {
  return !message.hidden && message.role !== "tool";
}

/** What the v1 adapter used to hash into sync_chats.hash, computed from a doc. */
function v1Signature(meta, messages) {
  // updatedAt is stamped by the server; it must not make an unchanged chat
  // look changed on the next push.
  return sha256(
    canonicalJson({
      meta: { ...meta, updatedAt: 0 },
      messages,
    }),
  );
}

function validMessage(message) {
  return (
    message &&
    typeof message === "object" &&
    typeof message.id === "string" &&
    SAFE_ID.test(message.id) &&
    typeof message.role === "string" &&
    typeof message.content === "string" &&
    typeof message.status === "string" &&
    Number.isFinite(message.createdAt)
  );
}

/**
 * A tool call's `arguments` is the JSON text the provider sent — the desktop's
 * `ToolCallRecord`. An older Hook Web pushed the parsed value instead. It is
 * the same call, so the stored copy is always the text every reader expects.
 */
function textArguments(messages) {
  for (const message of messages) {
    if (!Array.isArray(message.toolCalls)) continue;
    for (const call of message.toolCalls) {
      if (!call || typeof call !== "object") continue;
      if (typeof call.arguments === "string") continue;
      call.arguments = call.arguments === undefined ? "{}" : JSON.stringify(call.arguments);
    }
  }
  return messages;
}

function normalizeMessageForStorage(raw) {
  const message = { ...raw };
  if (Array.isArray(raw.toolCalls)) {
    message.toolCalls = raw.toolCalls.map((call) =>
      call && typeof call === "object" ? { ...call } : call,
    );
  }
  return textArguments([message])[0];
}

/** The canonical stored body of one message row (tool arguments as text). */
export function canonicalMessage(message) {
  return canonicalJson(normalizeMessageForStorage(message));
}

function normalizeMeta(raw, id = raw?.id) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (typeof id !== "string" || !SAFE_ID.test(id)) return null;
  if (raw.id !== undefined && raw.id !== id) return null;
  return {
    ...raw,
    id,
    // The desktop's `DEFAULT_TITLE`. An empty one is untitled, not a name.
    title:
      typeof raw.title === "string" && raw.title.trim() ? raw.title : "Untitled",
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : nowMs(),
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : nowMs(),
    pinned: raw.pinned === true,
    pinnedAt: Number.isFinite(raw.pinnedAt) ? raw.pinnedAt : null,
    messageCount: 0,
    preview: "",
  };
}

function normalizeChat(raw) {
  if (!raw || typeof raw !== "object") return null;
  const meta = normalizeMeta(raw.meta, raw.meta?.id);
  if (!meta) return null;
  if (!Array.isArray(raw.messages) || raw.messages.length > 100_000) return null;
  if (!raw.messages.every(validMessage)) return null;
  const messages = raw.messages.map((message) => normalizeMessageForStorage(message));
  return {
    meta,
    messages: keepToolPairsTogether(messages),
  };
}

/**
 * The order a merged conversation is replayed in.
 *
 * Message order is semantic, not chronological. A tool result has to sit
 * directly after the assistant message that asked for it, and the memory
 * frame is deliberately put at the top of a chat even though it was created
 * after the question. Sorting by `createdAt`, which this used to do, therefore
 * wedged the frame between a tool call and its result; the model endpoint then
 * refused every later message in that chat with "an assistant message with
 * 'tool_calls' must be followed by tool messages responding to each
 * 'tool_call_id'".
 *
 * The newer copy's order wins. A message only the older copy has is spliced
 * back next to the last message the two share before it, so a device that
 * added a message offline still contributes it in the same neighbourhood.
 */
const orderId = (entry) => (typeof entry === "string" ? entry : entry.id);

function mergeOrder(winner, loser) {
  const winnerIds = new Set(winner.map(orderId));
  // Loser-only messages, grouped under the shared message they followed.
  const groups = new Map();
  let anchor = "";
  for (const entry of loser) {
    const id = orderId(entry);
    if (winnerIds.has(id)) {
      anchor = id;
      continue;
    }
    const group = groups.get(anchor) ?? [];
    group.push(entry);
    groups.set(anchor, group);
  }

  const ordered = [];
  const seen = new Set();
  const push = (entry) => {
    const id = orderId(entry);
    if (seen.has(id)) return;
    seen.add(id);
    ordered.push(entry);
  };
  for (const entry of groups.get("") ?? []) push(entry);
  for (const entry of winner) {
    push(entry);
    for (const extra of groups.get(orderId(entry)) ?? []) push(extra);
  }
  return ordered;
}

/**
 * An assistant message with `tool_calls` must be followed immediately by one
 * `tool` message per call, each naming that call's id. Rows stored by the
 * version that sorted by `createdAt` can have anything in between. Moving a
 * result back beside its call is always right: the two were meant to be read
 * as one exchange. A call with no result at all is left alone here — the
 * desktop drops such a call from the request rather than inventing a result.
 */
function keepToolPairsTogether(messages) {
  const calls = new Map();
  for (const message of messages) {
    if (!Array.isArray(message.toolCalls)) continue;
    for (const call of message.toolCalls) {
      if (call?.id) calls.set(call.id, message);
    }
  }
  // One result per call: a duplicated row would be rejected just the same.
  const results = new Map();
  for (const message of messages) {
    if (message.role !== "tool" || !message.toolCallId) continue;
    if (!results.has(message.toolCallId)) results.set(message.toolCallId, message);
  }

  const ordered = [];
  const placed = new Set();
  for (const message of messages) {
    if (placed.has(message.id)) continue;
    if (message.role === "tool" && message.toolCallId && calls.has(message.toolCallId)) {
      // It belongs next to its call. If the call has not been reached yet this
      // copy is the misplaced one, and the call brings the canonical row along.
      if (!placed.has(calls.get(message.toolCallId).id)) continue;
      if (results.get(message.toolCallId) !== message) continue;
    }
    ordered.push(message);
    placed.add(message.id);
    if (!Array.isArray(message.toolCalls)) continue;
    for (const call of message.toolCalls) {
      const result = call?.id ? results.get(call.id) : null;
      if (!result || placed.has(result.id)) continue;
      ordered.push(result);
      placed.add(result.id);
    }
  }
  return ordered;
}

/**
 * Union of two versions of one conversation. `stored` is what the account has;
 * `incoming` is what a device just pushed.
 */
function mergeChat(stored, incoming) {
  if (!stored) {
    refreshMeta(incoming);
    return incoming;
  }
  const incomingNewer = (incoming.meta.updatedAt ?? 0) > (stored.meta.updatedAt ?? 0);
  const newer = incomingNewer ? incoming : stored;
  // The ownership epoch decides which copy owns the turn when one machine took
  // a chat over mid-way: a phone suspended on a streaming reply pushes its stale
  // copy after the laptop adopted the chat and continued it, and its clock may
  // even be ahead. Compare the epoch first; the newer stamp breaks a tie. A copy
  // with no lease at all (written before leases existed) loses to one that has
  // one.
  const epochOf = (chat) =>
    Number.isFinite(chat?.meta?.leaseEpoch) ? chat.meta.leaseEpoch : null;
  const storedEpoch = epochOf(stored);
  const incomingEpoch = epochOf(incoming);
  const owner =
    storedEpoch === incomingEpoch
      ? newer
      : storedEpoch === null
        ? incoming
        : incomingEpoch === null
          ? stored
          : incomingEpoch > storedEpoch
            ? incoming
            : stored;
  const other = owner === incoming ? stored : incoming;

  const storedById = new Map(stored.messages.map((message) => [message.id, message]));
  const incomingById = new Map(incoming.messages.map((message) => [message.id, message]));
  const messages = new Map(storedById);
  for (const [id, message] of incomingById) messages.set(id, message);
  // Never let a half-streamed snapshot replace a finished message. An
  // `interrupted` reply is the same kind of snapshot: its stream was cut off
  // and the rounds it finished are in the chat already, so a device that has
  // the finished answer for the same row keeps it.
  for (const [id, message] of messages) {
    if (
      message.status === "streaming" ||
      message.status === "aborted" ||
      message.status === "interrupted"
    ) {
      // The *other* side's copy of this row: the one that is not \`message\` now.
      const counterpart =
        incomingById.get(id) === message ? storedById.get(id) : incomingById.get(id);
      if (counterpart && counterpart.status === "complete") messages.set(id, counterpart);
    }
  }

  const ordered = keepToolPairsTogether(
    mergeOrder(owner.messages, other.messages).map((message) => messages.get(message.id)),
  );

  const merged = {
    ...owner,
    meta: {
      ...owner.meta,
      // The original creation time belongs to whoever started the chat.
      createdAt: Math.min(stored.meta.createdAt, incoming.meta.createdAt),
      // Title and pin follow the newer chat; both are explicit user actions.
      title: newer.meta.title,
      pinned: newer.meta.pinned,
      pinnedAt: newer.meta.pinnedAt,
      updatedAt: Math.max(
        stored.meta.updatedAt ?? 0,
        incoming.meta.updatedAt ?? 0,
      ),
      messageCount: 0,
      preview: "",
    },
    messages: ordered,
  };
  refreshMeta(merged);
  return merged;
}

function loadChatState(db, subject, chatId) {
  const row = db
    .prepare("SELECT * FROM sync_chats WHERE google_subject = ? AND chat_id = ?")
    .get(subject, chatId);
  if (!row) return null;
  let meta = null;
  if (row.meta) {
    try {
      meta = JSON.parse(row.meta);
    } catch {
      meta = null;
    }
  }
  let order = [];
  if (row.ord) {
    try {
      const parsed = JSON.parse(row.ord);
      if (Array.isArray(parsed)) order = parsed.filter((id) => typeof id === "string");
    } catch {
      order = [];
    }
  }
  const messageRows = db
    .prepare(
      "SELECT * FROM sync_chat_messages WHERE google_subject = ? AND chat_id = ?",
    )
    .all(subject, chatId);
  const rows = new Map();
  for (const message of messageRows) {
    let parsed = null;
    if (message.deleted === 0 && message.body) {
      try {
        parsed = JSON.parse(message.body);
      } catch {
        parsed = null;
      }
    }
    rows.set(message.message_id, {
      id: message.message_id,
      rowRev: message.row_rev,
      deleted: message.deleted === 1,
      visible: message.visible === 1,
      body: message.body,
      digest: message.digest,
      message: parsed,
    });
  }
  return { row, meta, order, rows };
}

function materializeDocFromState(state) {
  if (!state || state.row.deleted === 1 || !state.meta) return null;
  const messages = [];
  const seen = new Set();
  for (const id of state.order) {
    if (seen.has(id)) continue;
    const row = state.rows.get(id);
    if (!row || row.deleted || !row.message) continue;
    seen.add(id);
    messages.push(row.message);
  }
  const leftovers = [];
  for (const [id, row] of state.rows) {
    if (row.deleted || !row.message || seen.has(id)) continue;
    leftovers.push([id, row]);
  }
  leftovers.sort(
    (a, b) =>
      a[1].rowRev - b[1].rowRev || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
  );
  for (const [id, row] of leftovers) {
    seen.add(id);
    messages.push(row.message);
  }
  return { meta: state.meta, messages };
}

function materializeChatDoc(db, subject, chatRow) {
  if (chatRow.deleted === 1 || !chatRow.meta) return null;
  const chatId = chatRow.chat_id ?? chatRow.id;
  let meta;
  try {
    meta = JSON.parse(chatRow.meta);
  } catch {
    return null;
  }
  let order = [];
  if (chatRow.ord) {
    try {
      const parsed = JSON.parse(chatRow.ord);
      if (Array.isArray(parsed)) order = parsed;
    } catch {
      order = [];
    }
  }
  const rows = db
    .prepare(
      `SELECT message_id, body FROM sync_chat_messages
       WHERE google_subject = ? AND chat_id = ? AND deleted = 0
       ORDER BY row_rev ASC, message_id ASC`,
    )
    .all(subject, chatId);
  const byId = new Map();
  for (const row of rows) {
    try {
      byId.set(row.message_id, JSON.parse(row.body));
    } catch {
      /* an unreadable row is left out of the document */
    }
  }
  const messages = [];
  const seen = new Set();
  for (const id of order) {
    if (typeof id !== "string" || seen.has(id)) continue;
    const message = byId.get(id);
    if (!message) continue;
    seen.add(id);
    messages.push(message);
  }
  for (const [id, message] of byId) {
    if (seen.has(id)) continue;
    seen.add(id);
    messages.push(message);
  }
  return { meta, messages };
}

function chatStorageBytes(db, subject) {
  return db
    .prepare(
      `SELECT
         COALESCE((SELECT SUM(COALESCE(length(meta), 0) + COALESCE(length(ord), 0))
                     FROM sync_chats WHERE google_subject = ?), 0)
         + COALESCE((SELECT SUM(length(body)) FROM sync_chat_messages
                      WHERE google_subject = ?), 0) AS total`,
    )
    .get(subject, subject).total;
}

function chatCount(db, subject) {
  return db
    .prepare(
      "SELECT COUNT(*) AS total FROM sync_chats WHERE google_subject = ? AND deleted = 0",
    )
    .get(subject).total;
}

function mediaStorageBytes(db, subject) {
  return db
    .prepare(
      "SELECT COALESCE(SUM(size), 0) AS total FROM sync_media WHERE google_subject = ?",
    )
    .get(subject).total;
}

function chatBytesOf(db, subject, chatId) {
  const head = db
    .prepare(
      `SELECT COALESCE(length(meta), 0) + COALESCE(length(ord), 0) AS total
         FROM sync_chats WHERE google_subject = ? AND chat_id = ?`,
    )
    .get(subject, chatId);
  const bodies = db
    .prepare(
      `SELECT COALESCE(SUM(length(body)), 0) AS total FROM sync_chat_messages
        WHERE google_subject = ? AND chat_id = ?`,
    )
    .get(subject, chatId);
  return (head?.total ?? 0) + bodies.total;
}

function writeChatRow(db, subject, chatId, fields) {
  const manifest = fields.manifest ?? "";
  db.prepare(
    `INSERT INTO sync_chats
       (google_subject, chat_id, seq, updated_at, deleted, hash, body,
        meta, rev, order_rev, ord, manifest)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)
     ON CONFLICT(google_subject, chat_id) DO UPDATE SET
       seq = excluded.seq,
       updated_at = excluded.updated_at,
       deleted = excluded.deleted,
       hash = excluded.hash,
       body = NULL,
       meta = excluded.meta,
       rev = excluded.rev,
       order_rev = excluded.order_rev,
       ord = excluded.ord,
       manifest = excluded.manifest`,
  ).run(
    subject,
    chatId,
    fields.seq,
    fields.updatedAt,
    fields.deleted ? 1 : 0,
    manifest,
    fields.metaJson ?? null,
    fields.rev,
    fields.orderRev,
    fields.ordJson ?? null,
    manifest,
  );
}

function upsertMessageRow(db, subject, chatId, messageId, fields) {
  db.prepare(
    `INSERT INTO sync_chat_messages
       (google_subject, chat_id, message_id, row_rev, deleted, visible, body, digest)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(google_subject, chat_id, message_id) DO UPDATE SET
       row_rev = excluded.row_rev,
       deleted = excluded.deleted,
       visible = excluded.visible,
       body = excluded.body,
       digest = excluded.digest`,
  ).run(
    subject,
    chatId,
    messageId,
    fields.rowRev,
    fields.deleted ? 1 : 0,
    fields.visible ? 1 : 0,
    fields.body ?? "",
    fields.digest ?? "",
  );
}

class SyncRequestError extends Error {
  constructor(status, payload) {
    super(payload?.error?.message ?? "sync request failed");
    this.status = status;
    this.payload = payload;
  }
}

function badSync(message) {
  return new SyncRequestError(400, {
    error: { message, type: "invalid_request_error" },
  });
}

function quotaSync(code, message) {
  return new SyncRequestError(413, {
    error: { message, type: "invalid_request_error", code },
  });
}

/** Epoch first (missing = null loses to any number), then updatedAt. */
function ownerDecision(storedMeta, incomingMeta) {
  if (!storedMeta) {
    return { ownerIsIncoming: true, owner: incomingMeta, newer: incomingMeta };
  }
  if (!incomingMeta) {
    return { ownerIsIncoming: false, owner: storedMeta, newer: storedMeta };
  }
  const epochOf = (meta) =>
    Number.isFinite(meta?.leaseEpoch) ? meta.leaseEpoch : null;
  const incomingNewer =
    (incomingMeta.updatedAt ?? 0) > (storedMeta.updatedAt ?? 0);
  const newer = incomingNewer ? incomingMeta : storedMeta;
  const storedEpoch = epochOf(storedMeta);
  const incomingEpoch = epochOf(incomingMeta);
  const ownerIsIncoming =
    storedEpoch === incomingEpoch
      ? incomingNewer
      : storedEpoch === null
        ? true
        : incomingEpoch === null
          ? false
          : incomingEpoch > storedEpoch;
  return {
    ownerIsIncoming,
    owner: ownerIsIncoming ? incomingMeta : storedMeta,
    newer,
  };
}

function mergeMeta(storedMeta, incomingMeta) {
  const decision = ownerDecision(storedMeta, incomingMeta);
  if (!storedMeta) return { meta: { ...incomingMeta }, decision };
  if (!incomingMeta) return { meta: { ...storedMeta }, decision };
  const { owner, newer } = decision;
  return {
    meta: {
      ...owner,
      // The original creation time belongs to whoever started the chat.
      createdAt: Math.min(storedMeta.createdAt ?? 0, incomingMeta.createdAt ?? 0),
      // Title and pin follow the newer chat; both are explicit user actions.
      title: newer.title,
      pinned: newer.pinned,
      pinnedAt: newer.pinnedAt,
      updatedAt: Math.max(storedMeta.updatedAt ?? 0, incomingMeta.updatedAt ?? 0),
      messageCount: 0,
      preview: "",
    },
    decision,
  };
}

function applyV2Entry(db, subject, raw, caps) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw badSync("A chat entry is not shaped like a Hook chat.");
  }
  if (typeof raw.id !== "string" || !SAFE_ID.test(raw.id)) {
    throw badSync("Invalid chat id.");
  }
  const id = raw.id;
  const stored = loadChatState(db, subject, id);

  if (raw.deleted === true) {
    const version = Number.isFinite(raw.updatedAt) ? raw.updatedAt : nowMs();
    if (!stored) {
      const seq = bumpSeq(db, subject);
      writeChatRow(db, subject, id, {
        seq,
        updatedAt: version,
        deleted: true,
        metaJson: null,
        rev: 1,
        orderRev: 0,
        ordJson: null,
        manifest: "",
      });
      return { id, seq, deleted: true, rev: 1 };
    }
    if (stored.row.deleted === 1) {
      return { id, seq: stored.row.seq, deleted: true, rev: stored.row.rev };
    }
    const seq = bumpSeq(db, subject);
    const rev = stored.row.rev + 1;
    writeChatRow(db, subject, id, {
      seq,
      updatedAt: version,
      deleted: true,
      metaJson: stored.row.meta ?? null,
      rev,
      orderRev: stored.row.order_rev,
      ordJson: stored.row.ord ?? null,
      manifest: stored.row.manifest ?? "",
    });
    return { id, seq, deleted: true, rev };
  }

  // A deletion on another device wins over a stale copy of the chat.
  if (stored && stored.row.deleted === 1 && raw.restored !== true) {
    return { id, seq: stored.row.seq, deleted: true, rev: stored.row.rev };
  }

  let incomingMeta = null;
  if (raw.meta !== undefined && raw.meta !== null) {
    incomingMeta = normalizeMeta(raw.meta, id);
    if (!incomingMeta) {
      throw badSync("A chat is not shaped like a Hook conversation.");
    }
  }
  if (incomingMeta?.kind === "coding") {
    throw badSync(
      "A direct coding chat belongs to one machine; only its stub can sync.",
    );
  }
  if (!incomingMeta && (!stored || !stored.meta)) {
    throw badSync("A chat push needs meta.");
  }
  const storedMeta = stored?.meta ?? null;
  const { meta: mergedMeta, decision } = mergeMeta(storedMeta, incomingMeta);
  if (mergedMeta.kind === "coding") {
    throw badSync(
      "A direct coding chat belongs to one machine; only its stub can sync.",
    );
  }

  const working = new Map();
  const storedRows = stored?.rows ?? new Map();
  for (const [messageId, row] of storedRows) {
    working.set(messageId, {
      deleted: row.deleted,
      visible: row.visible,
      body: row.body,
      digest: row.digest,
      message: row.message,
      rowRev: row.rowRev,
      dirty: false,
    });
  }

  const sentBodies = new Map();
  const incomingRows = [];
  if (raw.rows !== undefined) {
    if (!Array.isArray(raw.rows) || raw.rows.length > 100_000) {
      throw badSync("A chat's rows are not shaped like Hook messages.");
    }
    const seenIds = new Set();
    for (const rawMessage of raw.rows) {
      if (!validMessage(rawMessage)) {
        throw badSync("A message is not shaped like a Hook message.");
      }
      if (seenIds.has(rawMessage.id)) {
        throw badSync("A chat push repeats a message id.");
      }
      seenIds.add(rawMessage.id);
      sentBodies.set(rawMessage.id, canonicalJson(rawMessage));
      const message = normalizeMessageForStorage(rawMessage);
      const body = canonicalJson(message);
      incomingRows.push({
        id: rawMessage.id,
        message,
        body,
        digest: messageDigest(body),
      });
    }
  }

  for (const incoming of incomingRows) {
    const existing = working.get(incoming.id);
    if (existing) {
      // A row tombstone is not reopened by a stale copy.
      if (existing.deleted) continue;
      // Never let a half-streamed snapshot replace a finished message.
      if (
        existing.message?.status === "complete" &&
        (incoming.message.status === "streaming" ||
          incoming.message.status === "aborted" ||
          incoming.message.status === "interrupted")
      ) {
        continue;
      }
      if (existing.body !== incoming.body) {
        existing.body = incoming.body;
        existing.digest = incoming.digest;
        existing.visible = isVisibleMessage(incoming.message);
        existing.message = incoming.message;
        existing.dirty = true;
      }
      continue;
    }
    working.set(incoming.id, {
      deleted: false,
      visible: isVisibleMessage(incoming.message),
      body: incoming.body,
      digest: incoming.digest,
      message: incoming.message,
      rowRev: 0,
      dirty: true,
    });
  }

  const removedById = new Set();
  if (raw.removed !== undefined) {
    if (!Array.isArray(raw.removed) || raw.removed.length > 100_000) {
      throw badSync("A chat's removed list is not shaped like message ids.");
    }
    for (const messageId of raw.removed) {
      if (typeof messageId !== "string" || !SAFE_ID.test(messageId)) {
        throw badSync("Invalid message id.");
      }
      removedById.add(messageId);
    }
  }
  for (const messageId of removedById) {
    const existing = working.get(messageId);
    if (!existing) {
      working.set(messageId, {
        deleted: true,
        visible: false,
        body: "",
        digest: "",
        message: null,
        rowRev: 0,
        dirty: true,
      });
    } else if (!existing.deleted) {
      existing.deleted = true;
      existing.visible = false;
      existing.body = "";
      existing.digest = "";
      existing.message = null;
      existing.dirty = true;
    }
  }

  const liveIds = new Set();
  for (const [messageId, row] of working) {
    if (!row.deleted) liveIds.add(messageId);
  }
  const priorOrder = stored?.row.ord ? stored.order : [];
  const storedOrder = [];
  {
    const seen = new Set();
    for (const messageId of priorOrder) {
      if (!liveIds.has(messageId) || seen.has(messageId)) continue;
      seen.add(messageId);
      storedOrder.push(messageId);
    }
  }
  const orderSent = raw.order !== undefined;
  let mergedOrder;
  if (orderSent) {
    if (!Array.isArray(raw.order) || raw.order.length > 100_000) {
      throw badSync("A chat's order is not shaped like message ids.");
    }
    const incomingOrder = [];
    const seen = new Set();
    for (const messageId of raw.order) {
      if (typeof messageId !== "string" || !SAFE_ID.test(messageId)) {
        throw badSync("Invalid message id in order.");
      }
      if (seen.has(messageId)) continue;
      seen.add(messageId);
      incomingOrder.push(messageId);
    }
    const base = decision.ownerIsIncoming ? incomingOrder : storedOrder;
    const other = decision.ownerIsIncoming ? storedOrder : incomingOrder;
    mergedOrder = mergeOrder(base, other).filter((messageId) =>
      liveIds.has(messageId),
    );
  } else {
    mergedOrder = [...storedOrder];
    const placed = new Set(mergedOrder);
    for (const incoming of incomingRows) {
      if (!liveIds.has(incoming.id) || placed.has(incoming.id)) continue;
      placed.add(incoming.id);
      mergedOrder.push(incoming.id);
    }
    const extra = [];
    for (const messageId of liveIds) {
      if (!placed.has(messageId)) extra.push(messageId);
    }
    extra.sort();
    for (const messageId of extra) {
      placed.add(messageId);
      mergedOrder.push(messageId);
    }
  }

  // A live row the supplied order forgot is appended, never dropped.
  {
    const seen = new Set(mergedOrder);
    for (const messageId of storedOrder) {
      if (!liveIds.has(messageId) || seen.has(messageId)) continue;
      seen.add(messageId);
      mergedOrder.push(messageId);
    }
    for (const incoming of incomingRows) {
      if (!liveIds.has(incoming.id) || seen.has(incoming.id)) continue;
      seen.add(incoming.id);
      mergedOrder.push(incoming.id);
    }
    for (const messageId of liveIds) {
      if (seen.has(messageId)) continue;
      seen.add(messageId);
      mergedOrder.push(messageId);
    }
  }

  // An assistant message with tool_calls must be followed by its results.
  const paired = keepToolPairsTogether(
    mergedOrder.map((messageId) => working.get(messageId).message),
  );
  mergedOrder = paired.map((message) => message.id);
  const orderedIds = new Set(mergedOrder);
  for (const messageId of [...liveIds]) {
    if (orderedIds.has(messageId)) continue;
    // keepToolPairsTogether dropped a duplicate tool result.
    const row = working.get(messageId);
    row.deleted = true;
    row.visible = false;
    row.body = "";
    row.digest = "";
    row.message = null;
    row.dirty = true;
    liveIds.delete(messageId);
  }

  const summary = metaSummary(
    mergedOrder.map((messageId) => working.get(messageId).message),
  );
  mergedMeta.messageCount = summary.messageCount;
  mergedMeta.preview = summary.preview;

  const nextMetaJson = canonicalJson(mergedMeta);
  const nextOrdJson = JSON.stringify(mergedOrder);
  const orderChanged = JSON.stringify(priorOrder) !== nextOrdJson;
  const metaChanged = !stored?.row.meta || stored.row.meta !== nextMetaJson;

  const rowChanges = [];
  for (const [messageId, row] of working) {
    if (!row.dirty) continue;
    const before = storedRows.get(messageId);
    if (
      before &&
      before.deleted === row.deleted &&
      before.visible === row.visible &&
      before.body === row.body &&
      before.digest === row.digest
    ) {
      row.dirty = false;
      continue;
    }
    rowChanges.push({ id: messageId, row });
  }

  const restoredFromTombstone = stored?.row.deleted === 1;
  const changed =
    !stored ||
    metaChanged ||
    orderChanged ||
    rowChanges.length > 0 ||
    restoredFromTombstone;

  let rev;
  let seq;
  let orderRev;
  if (!changed) {
    rev = stored.row.rev;
    seq = stored.row.seq;
    orderRev = stored.row.order_rev;
  } else {
    rev = (stored?.row.rev ?? 0) + 1;
    orderRev = (stored?.row.order_rev ?? 0) + (orderChanged ? 1 : 0);
    if ((!stored || restoredFromTombstone) && chatCount(db, subject) >= caps.chats) {
      throw quotaSync("chat_quota", "This account has reached its conversation limit.");
    }
    const digests = new Map();
    for (const messageId of mergedOrder) {
      digests.set(messageId, working.get(messageId).digest);
    }
    const manifest = manifestHash(mergedOrder, digests);
    seq = bumpSeq(db, subject);
    writeChatRow(db, subject, id, {
      seq,
      updatedAt: mergedMeta.updatedAt ?? stored?.row.updated_at ?? nowMs(),
      deleted: false,
      metaJson: nextMetaJson,
      rev,
      orderRev,
      ordJson: nextOrdJson,
      manifest,
    });
    for (const change of rowChanges) {
      const row = change.row;
      upsertMessageRow(db, subject, id, change.id, {
        rowRev: rev,
        deleted: row.deleted,
        visible: row.visible,
        body: row.body,
        digest: row.digest,
      });
      row.rowRev = rev;
    }
    if (chatBytesOf(db, subject, id) > caps.chatRowBytes) {
      throw quotaSync("chat_too_large", "This conversation is too large to sync.");
    }
    if (chatStorageBytes(db, subject) > caps.chatQuota) {
      throw quotaSync(
        "chat_quota",
        "Conversation storage for this account is full.",
      );
    }
  }

  const result = { id, seq, deleted: false, rev, orderRev, meta: mergedMeta };
  if (!changed) result.unchanged = true;

  const baseOrderRaw = raw.baseOrderRev;
  const baseOrderPresent =
    typeof baseOrderRaw === "number" &&
    Number.isFinite(baseOrderRaw) &&
    baseOrderRaw >= 0;
  if (!baseOrderPresent || orderRev > Math.floor(baseOrderRaw)) {
    result.order = mergedOrder;
  }

  const baseRevRaw = raw.baseRev;
  const baseRevPresent =
    typeof baseRevRaw === "number" && Number.isFinite(baseRevRaw) && baseRevRaw >= 0;
  const baseRev = baseRevPresent ? Math.floor(baseRevRaw) : 0;
  const includeDelta = (baseRevPresent && baseRev > 0) || orderSent;
  if (includeDelta) {
    const upserts = [];
    for (const messageId of mergedOrder) {
      const row = working.get(messageId);
      if (row.deleted) continue;
      if (!(row.rowRev > baseRev)) continue;
      if (sentBodies.get(messageId) === row.body) continue;
      upserts.push(row.message);
    }
    const removed = [];
    for (const [messageId, row] of working) {
      if (!row.deleted) continue;
      if (!(row.rowRev > baseRev)) continue;
      if (removedById.has(messageId)) continue;
      removed.push(messageId);
    }
    removed.sort();
    const deltaJson = JSON.stringify({ upserts, removed });
    if (Buffer.byteLength(deltaJson, "utf8") > DELTA_BYTE_BUDGET) {
      result.deltaMore = true;
    } else {
      result.upserts = upserts;
      result.removed = removed;
    }
  }
  return result;
}

function writeV1Doc(db, subject, id, stored, merged, caps) {
  const metaJson = canonicalJson(merged.meta);
  const order = [];
  const messageById = new Map();
  for (const message of merged.messages) {
    if (!messageById.has(message.id)) order.push(message.id);
    messageById.set(message.id, message);
  }
  const storedRows = stored?.rows ?? new Map();
  const priorOrder = stored?.row.ord ? stored.order : [];
  const orderChanged = JSON.stringify(priorOrder) !== JSON.stringify(order);

  const changedRows = new Map();
  const digests = new Map();
  for (const messageId of order) {
    const message = messageById.get(messageId);
    const body = canonicalMessage(message);
    const digest = messageDigest(body);
    digests.set(messageId, digest);
    const existing = storedRows.get(messageId);
    if (existing && !existing.deleted && existing.body === body) continue;
    changedRows.set(messageId, {
      deleted: false,
      visible: isVisibleMessage(message),
      body,
      digest,
    });
  }
  for (const [messageId, existing] of storedRows) {
    if (existing.deleted) continue;
    if (messageById.has(messageId)) continue;
    changedRows.set(messageId, {
      deleted: true,
      visible: false,
      body: "",
      digest: "",
    });
  }

  const manifest = manifestHash(order, digests);
  const rev = (stored?.row.rev ?? 0) + 1;
  const orderRev = (stored?.row.order_rev ?? 0) + (orderChanged ? 1 : 0);
  const seq = bumpSeq(db, subject);
  writeChatRow(db, subject, id, {
    seq,
    updatedAt: merged.meta.updatedAt ?? stored?.row.updated_at ?? nowMs(),
    deleted: false,
    metaJson,
    rev,
    orderRev,
    ordJson: JSON.stringify(order),
    manifest,
  });
  for (const [messageId, fields] of changedRows) {
    upsertMessageRow(db, subject, id, messageId, { rowRev: rev, ...fields });
  }
  if (chatStorageBytes(db, subject) > caps.chatQuota) {
    throw quotaSync(
      "chat_quota",
      "Conversation storage for this account is full.",
    );
  }
  return seq;
}

function storedProject(db, subject, projectId) {
  return db
    .prepare(
      "SELECT * FROM sync_projects WHERE google_subject = ? AND project_id = ?",
    )
    .get(subject, projectId);
}

function writeProject(db, subject, project, deleted) {
  const seq = bumpSeq(db, subject);
  const now = nowMs();
  if (deleted) {
    db.prepare(
      `INSERT INTO sync_projects
         (google_subject, project_id, seq, updated_at, deleted, name,
          name_key, description, created_at)
       VALUES (?, ?, ?, ?, 1, '', '', '', ?)
       ON CONFLICT(google_subject, project_id) DO UPDATE SET
         seq = excluded.seq, updated_at = excluded.updated_at, deleted = 1`,
    ).run(subject, project.id, seq, now, now);
    return seq;
  }
  db.prepare(
    `INSERT INTO sync_projects
       (google_subject, project_id, seq, updated_at, deleted, name, name_key,
        description, created_at)
     VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)
     ON CONFLICT(google_subject, project_id) DO UPDATE SET
       seq = excluded.seq, updated_at = excluded.updated_at, deleted = 0,
       name = excluded.name, name_key = excluded.name_key,
       description = excluded.description, created_at = excluded.created_at`,
  ).run(
    subject,
    project.id,
    seq,
    now,
    project.name,
    nameKey(project.name),
    project.description,
    project.createdAt,
  );
  return seq;
}

function acceptsGzip(req) {
  const header = String(req?.headers?.["accept-encoding"] ?? "");
  return header.split(",").some((part) => {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    if (name.trim() !== "gzip" && name.trim() !== "*") return false;
    const q = params.map((value) => value.trim()).find((value) => value.startsWith("q="));
    return q ? Number(q.slice(2)) > 0 : true;
  });
}

/**
 * Send a sync JSON reply, gzipped when it is large enough to be worth it and
 * the client said it accepts gzip.
 */
function reply(res, payload) {
  const req = res.req;
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  if (body.length > 1024 && req && acceptsGzip(req)) {
    res.set("Content-Type", "application/json; charset=utf-8");
    res.set("Content-Encoding", "gzip");
    res.set("Vary", "Accept-Encoding");
    res.send(gzipSync(body));
    return;
  }
  res.json(payload);
}

/** One memory entry, or null when the row is shaped in a way this build cannot
 * trust. The body travels inline: entries are a sentence, not a conversation. */
function normalizeEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.id !== "string" || !SAFE_ID.test(raw.id)) return null;
  const text = typeof raw.text === "string" ? raw.text.trim().slice(0, 2000) : "";
  // A tombstone carries no text; everything else has to say something.
  if (!text && raw.deleted !== true) return null;
  return {
    id: raw.id,
    text,
    kind: MEMORY_KINDS.has(raw.kind) ? raw.kind : "user",
    pinned: raw.pinned === true,
    chatId: typeof raw.chatId === "string" && SAFE_ID.test(raw.chatId) ? raw.chatId : null,
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : nowMs(),
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : nowMs(),
    deleted: raw.deleted === true,
  };
}

function writeMemory(db, subject, entry) {
  const seq = bumpSeq(db, subject);
  db.prepare(
    `INSERT INTO sync_memory
       (google_subject, entry_id, seq, updated_at, deleted, text, kind,
        pinned, chat_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(google_subject, entry_id) DO UPDATE SET
       seq = excluded.seq, updated_at = excluded.updated_at,
       deleted = excluded.deleted, text = excluded.text, kind = excluded.kind,
       pinned = excluded.pinned, chat_id = excluded.chat_id,
       created_at = excluded.created_at`,
  ).run(
    subject,
    entry.id,
    seq,
    entry.updatedAt,
    entry.deleted ? 1 : 0,
    entry.text,
    entry.kind,
    entry.pinned ? 1 : 0,
    entry.chatId,
    entry.createdAt,
  );
  return seq;
}

function changeRows(db, subject, since, limit) {
  return db
    .prepare(
      `SELECT kind, id, seq, updated_at, deleted, meta, rev, order_rev,
              ord, manifest, name, description, created_at, payload
       FROM (
         SELECT 'chat' AS kind, chat_id AS id, seq, updated_at, deleted,
                meta, rev, order_rev, ord, manifest, NULL AS name,
                NULL AS description, NULL AS created_at, NULL AS payload
         FROM sync_chats WHERE google_subject = ? AND seq > ?
         UNION ALL
         SELECT 'project' AS kind, project_id AS id, seq, updated_at, deleted,
                NULL AS meta, 0 AS rev, 0 AS order_rev, NULL AS ord,
                NULL AS manifest, name, description, created_at, NULL AS payload
         FROM sync_projects WHERE google_subject = ? AND seq > ?
         UNION ALL
         SELECT 'memory' AS kind, entry_id AS id, seq, updated_at, deleted,
                NULL AS meta, 0 AS rev, 0 AS order_rev, NULL AS ord,
                NULL AS manifest, NULL AS name, NULL AS description, created_at,
                json_object(
                  'id', entry_id,
                  'text', text,
                  'kind', kind,
                  'pinned', json(CASE WHEN pinned = 1 THEN 'true' ELSE 'false' END),
                  'chatId', chat_id,
                  'createdAt', created_at,
                  'updatedAt', updated_at,
                  'deleted', json(CASE WHEN deleted = 1 THEN 'true' ELSE 'false' END)
                ) AS payload
         FROM sync_memory WHERE google_subject = ? AND seq > ?
         UNION ALL
         SELECT 'remoteChat' AS kind, r.chat_id AS id, r.seq, r.updated_at,
                r.deleted, NULL AS meta, 0 AS rev, 0 AS order_rev,
                NULL AS ord, NULL AS manifest, NULL AS name,
                NULL AS description, r.created_at,
                json_object(
                  'id', r.chat_id,
                  'title', r.title,
                  'deviceId', r.device_id,
                  'deviceName', COALESCE(d.name, r.device_id),
                  'state', r.state,
                  'messageCount', r.message_count,
                  'createdAt', r.created_at,
                  'updatedAt', r.updated_at
                ) AS payload
         FROM sync_remote_chats r
         LEFT JOIN devices d
           ON d.google_subject = r.google_subject AND d.device_id = r.device_id
         WHERE r.google_subject = ? AND r.seq > ?
       )
       ORDER BY seq ASC
       LIMIT ?`,
    )
    .all(subject, since, subject, since, subject, since, subject, since, limit + 1);
}

function otherFeedChange(row) {
  if (row.kind === "remoteChat") {
    return {
      kind: "remoteChat",
      id: row.id,
      seq: row.seq,
      deleted: row.deleted === 1,
      updatedAt: row.updated_at,
      ...JSON.parse(row.payload),
    };
  }
  if (row.kind === "memory") {
    return {
      kind: "memory",
      id: row.id,
      seq: row.seq,
      deleted: row.deleted === 1,
      updatedAt: row.updated_at,
      entry: JSON.parse(row.payload),
    };
  }
  return {
    kind: "project",
    id: row.id,
    seq: row.seq,
    deleted: row.deleted === 1,
    updatedAt: row.updated_at,
    name: row.name,
    description: row.description,
    createdAt: row.created_at,
  };
}

function v1ChatChange(db, subject, row) {
  const change = {
    kind: "chat",
    id: row.id,
    seq: row.seq,
    deleted: row.deleted === 1,
    updatedAt: row.updated_at,
  };
  if (row.deleted !== 1) {
    const chat = materializeChatDoc(db, subject, row);
    if (chat) change.chat = chat;
  }
  return change;
}

function v2ChatChange(row) {
  const change = {
    kind: "chat",
    id: row.id,
    seq: row.seq,
    deleted: row.deleted === 1,
    updatedAt: row.updated_at,
    rev: row.rev,
    orderRev: row.order_rev,
    manifest: row.manifest ?? "",
  };
  if (row.deleted !== 1 && row.meta) {
    try {
      change.meta = JSON.parse(row.meta);
    } catch {
      /* a chat without readable meta is still reported as changed */
    }
  }
  return change;
}

export function createSyncRouter({ env, db }) {
  const router = Router();
  const root = syncRoot(env);
  const caps = limits(env);

  /**
   * Sync is account data leaving this computer, so the account decides whether
   * it may. A free account never syncs; a paid account may switch it off in any
   * product and every other one obeys on its next request.
   *
   * Applied per path rather than to the whole router so `DELETE /account` —
   * deleting what is already stored — keeps working for an account that has
   * since gone free or switched sync off.
   */
  const gate = (req, res, next) => {
    const result = apiUser(db, req);
    if (!result.row) return authError(res, result);
    const refusal = syncRefusal(result.row);
    if (refusal)
      return res.status(403).json({
        error: {
          message: refusal.message,
          type: "invalid_request_error",
          code: refusal.code,
        },
      });
    next();
  };
  for (const path of [
    "/status",
    "/changes",
    "/chats",
    "/projects",
    "/memory",
    "/media",
    "/remote-chats",
    "/v2",
  ])
    router.use(path, gate);

  router.get("/status", (req, res) => {
    const result = apiUser(db, req);
    if (!result.row) return authError(res, result);
    const subject = result.row.google_subject;
    reply(res, {
      cursor: currentSeq(db, subject),
      chats: chatCount(db, subject),
      projects: db
        .prepare(
          "SELECT COUNT(*) AS total FROM sync_projects WHERE google_subject = ? AND deleted = 0",
        )
        .get(subject).total,
      memory: db
        .prepare(
          "SELECT COUNT(*) AS total FROM sync_memory WHERE google_subject = ? AND deleted = 0",
        )
        .get(subject).total,
      chatBytes: chatStorageBytes(db, subject),
      mediaBytes: mediaStorageBytes(db, subject),
      limits: {
        chats: caps.chats,
        projects: caps.projects,
        chatBytes: caps.chatQuota,
        mediaBytes: caps.mediaQuota,
        mediaItemBytes: caps.mediaBytes,
      },
    });
  });

  router.get("/changes", (req, res) => {
    const result = apiUser(db, req);
    if (!result.row) return authError(res, result);
    const subject = result.row.google_subject;
    const since = Math.max(0, Number.parseInt(req.query.since, 10) || 0);
    const limit = Math.min(
      PAGE,
      Math.max(1, Number.parseInt(req.query.limit, 10) || PAGE),
    );
    const rows = changeRows(db, subject, since, limit);
    const hasMoreRows = rows.length > limit;
    const page = hasMoreRows ? rows.slice(0, limit) : rows;
    const changes = [];
    let bytes = 0;
    let hasMore = hasMoreRows;
    for (const row of page) {
      const change =
        row.kind === "chat"
          ? v1ChatChange(db, subject, row)
          : otherFeedChange(row);
      // A first sync can contain hundreds of conversations. Stop before the
      // response gets silly, report hasMore, and let the client keep pulling.
      const size = change.chat
        ? Buffer.byteLength(JSON.stringify(change.chat), "utf8")
        : 64;
      if (changes.length && bytes + size > CHANGES_BYTE_BUDGET) {
        hasMore = true;
        break;
      }
      changes.push(change);
      bytes += size;
    }
    reply(res, {
      cursor: changes.length ? changes[changes.length - 1].seq : since,
      hasMore,
      changes,
    });
  });

  router.get("/v2/changes", (req, res) => {
    const result = apiUser(db, req);
    if (!result.row) return authError(res, result);
    const subject = result.row.google_subject;
    const since = Math.max(0, Number.parseInt(req.query.since, 10) || 0);
    const limit = Math.min(
      PAGE,
      Math.max(1, Number.parseInt(req.query.limit, 10) || PAGE),
    );
    const rows = changeRows(db, subject, since, limit);
    const hasMoreRows = rows.length > limit;
    const page = hasMoreRows ? rows.slice(0, limit) : rows;
    const changes = [];
    let bytes = 0;
    let hasMore = hasMoreRows;
    for (const row of page) {
      const change =
        row.kind === "chat" ? v2ChatChange(row) : otherFeedChange(row);
      const size =
        row.kind === "chat"
          ? Buffer.byteLength(JSON.stringify(change), "utf8")
          : 64;
      if (changes.length && bytes + size > CHANGES_BYTE_BUDGET) {
        hasMore = true;
        break;
      }
      changes.push(change);
      bytes += size;
    }
    reply(res, {
      cursor: changes.length ? changes[changes.length - 1].seq : since,
      hasMore,
      changes,
    });
  });

  router.get("/v2/chats/:id/messages", (req, res) => {
    const result = apiUser(db, req);
    if (!result.row) return authError(res, result);
    const subject = result.row.google_subject;
    const chatId = req.params.id;
    if (typeof chatId !== "string" || !SAFE_ID.test(chatId)) {
      return badRequest(res, "Invalid chat id.");
    }
    const chat = db
      .prepare("SELECT * FROM sync_chats WHERE google_subject = ? AND chat_id = ?")
      .get(subject, chatId);
    if (!chat || chat.deleted === 1 || !chat.meta) {
      return res.status(404).json({
        error: {
          code: "not_found",
          message: "Conversation not found.",
          type: "invalid_request_error",
        },
      });
    }
    const since = Math.max(0, Number.parseInt(req.query.since, 10) || 0);
    const orevParsed = Number.parseInt(req.query.orev, 10);
    const orev = Number.isFinite(orevParsed) && orevParsed > 0 ? orevParsed : 0;
    const limitParsed = Number.parseInt(req.query.limit, 10);
    const limit = Math.min(
      2000,
      Math.max(1, Number.isFinite(limitParsed) ? limitParsed : 500),
    );
    const deletedFilter = since === 0 ? " AND deleted = 0" : "";
    const groups = db
      .prepare(
        `SELECT row_rev AS rowRev, COUNT(*) AS count
           FROM sync_chat_messages
          WHERE google_subject = ? AND chat_id = ? AND row_rev > ?${deletedFilter}
          GROUP BY row_rev
          ORDER BY row_rev ASC`,
      )
      .all(subject, chatId, since);
    const chosen = [];
    let rowsIncluded = 0;
    let hasMore = false;
    for (const group of groups) {
      if (chosen.length > 0 && rowsIncluded >= limit) {
        hasMore = true;
        break;
      }
      chosen.push(group);
      rowsIncluded += group.count;
    }
    const upserts = [];
    const removed = [];
    if (chosen.length > 0) {
      const first = chosen[0].rowRev;
      const last = chosen[chosen.length - 1].rowRev;
      const changed = db
        .prepare(
          `SELECT message_id, deleted, body FROM sync_chat_messages
            WHERE google_subject = ? AND chat_id = ?
              AND row_rev >= ? AND row_rev <= ? AND row_rev > ?${deletedFilter}
            ORDER BY row_rev ASC, message_id ASC`,
        )
        .all(subject, chatId, first, last, since);
      for (const row of changed) {
        if (row.deleted === 1) removed.push(row.message_id);
        else upserts.push(JSON.parse(row.body));
      }
    }
    const order = chat.ord ? JSON.parse(chat.ord) : [];
    const meta = JSON.parse(chat.meta);
    const includeOrder = orev === 0 || chat.order_rev > orev;
    reply(res, {
      rev: hasMore ? chosen[chosen.length - 1].rowRev : chat.rev,
      orderRev: chat.order_rev,
      hasMore,
      ...(includeOrder ? { order } : {}),
      upserts,
      removed,
      meta,
    });
  });

  router.get("/v2/chats/:id/window", (req, res) => {
    const result = apiUser(db, req);
    if (!result.row) return authError(res, result);
    const subject = result.row.google_subject;
    const chatId = req.params.id;
    if (typeof chatId !== "string" || !SAFE_ID.test(chatId)) {
      return badRequest(res, "Invalid chat id.");
    }
    const chat = db
      .prepare("SELECT * FROM sync_chats WHERE google_subject = ? AND chat_id = ?")
      .get(subject, chatId);
    if (!chat || chat.deleted === 1 || !chat.meta) {
      return res.status(404).json({
        error: {
          code: "not_found",
          message: "Conversation not found.",
          type: "invalid_request_error",
        },
      });
    }
    const limitParsed = Number.parseInt(req.query.limit, 10);
    const limit = Math.min(
      200,
      Math.max(1, Number.isFinite(limitParsed) ? limitParsed : 30),
    );
    const order = chat.ord ? JSON.parse(chat.ord) : [];
    const before = req.query.before;
    let sliceIds;
    let hasMoreBefore;
    if (typeof before === "string" && before.length > 0) {
      const index = order.indexOf(before);
      if (index === -1) {
        return res.status(409).json({
          error: {
            code: "stale_window",
            message: "The conversation order changed; reload its window.",
            type: "invalid_request_error",
          },
        });
      }
      const startIdx = Math.max(0, index - limit);
      sliceIds = order.slice(startIdx, index);
      hasMoreBefore = startIdx > 0;
    } else {
      const startIdx = Math.max(0, order.length - limit);
      sliceIds = order.slice(startIdx);
      hasMoreBefore = startIdx > 0;
    }
    const rows = [];
    if (sliceIds.length > 0) {
      const select = db.prepare(
        `SELECT body FROM sync_chat_messages
          WHERE google_subject = ? AND chat_id = ? AND message_id = ? AND deleted = 0`,
      );
      for (const messageId of sliceIds) {
        const row = select.get(subject, chatId, messageId);
        if (row && row.body) rows.push(JSON.parse(row.body));
      }
    }
    reply(res, {
      rev: chat.rev,
      orderRev: chat.order_rev,
      meta: JSON.parse(chat.meta),
      order,
      rows,
      hasMoreBefore,
    });
  });

  router.post("/chats", json({ limit: "24mb" }), (req, res) => {
    const result = apiUser(db, req);
    if (!result.row) return authError(res, result);
    const subject = result.row.google_subject;
    const incoming = req.body?.chats;
    if (!Array.isArray(incoming) || incoming.length < 1 || incoming.length > MAX_BATCH)
      return badRequest(res, `Send between 1 and ${MAX_BATCH} chats.`);

    const results = [];
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const raw of incoming) {
        const deleted = raw?.deleted === true;
        const id = deleted ? raw?.id : raw?.meta?.id;
        if (typeof id !== "string" || !SAFE_ID.test(id)) {
          throw badSync("Invalid chat id.");
        }
        const stored = loadChatState(db, subject, id);

        if (deleted) {
          const version = Number.isFinite(raw?.updatedAt) ? raw.updatedAt : nowMs();
          if (!stored) {
            const seq = bumpSeq(db, subject);
            writeChatRow(db, subject, id, {
              seq,
              updatedAt: version,
              deleted: true,
              metaJson: null,
              rev: 1,
              orderRev: 0,
              ordJson: null,
              manifest: "",
            });
            results.push({ id, seq, deleted: true });
          } else if (stored.row.deleted === 1) {
            results.push({ id, seq: stored.row.seq, deleted: true });
          } else {
            const seq = bumpSeq(db, subject);
            writeChatRow(db, subject, id, {
              seq,
              updatedAt: version,
              deleted: true,
              metaJson: stored.row.meta ?? null,
              rev: stored.row.rev + 1,
              orderRev: stored.row.order_rev,
              ordJson: stored.row.ord ?? null,
              manifest: stored.row.manifest ?? "",
            });
            results.push({ id, seq, deleted: true });
          }
          continue;
        }

        const chat = normalizeChat(raw);
        if (!chat) {
          throw badSync("A chat is not shaped like a Hook conversation.");
        }
        // A direct coding chat has a folder and a session on one machine. Only
        // its stub belongs here; a full copy must never reach the account.
        if (chat.meta.kind === "coding") {
          throw badSync(
            "A direct coding chat belongs to one machine; only its stub can sync.",
          );
        }
        const body = JSON.stringify(chat);
        if (Buffer.byteLength(body, "utf8") > caps.chatBytes) {
          throw quotaSync("chat_too_large", "This conversation is too large to sync.");
        }

        // A deletion on another device wins over a stale copy of the chat. The
        // desktop sends `restored` when the user explicitly restored it.
        if (stored?.row.deleted === 1 && raw?.restored !== true) {
          results.push({ id, seq: stored.row.seq, deleted: true });
          continue;
        }

        const storedDoc =
          stored && stored.row.deleted !== 1 ? materializeDocFromState(stored) : null;
        const merged = mergeChat(storedDoc, chat);
        if (storedDoc) {
          const same =
            v1Signature(storedDoc.meta, storedDoc.messages) ===
            v1Signature(merged.meta, merged.messages);
          if (same) {
            results.push({ id, seq: stored.row.seq, deleted: false, unchanged: true });
            continue;
          }
        }
        if (!stored && chatCount(db, subject) >= caps.chats) {
          throw quotaSync("chat_quota", "This account has reached its conversation limit.");
        }
        refreshMeta(merged);
        const seq = writeV1Doc(db, subject, id, stored, merged, caps);
        results.push({ id, seq, deleted: false, chat: merged });
      }
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* already rolled back */
      }
      if (error instanceof SyncRequestError) {
        return res.status(error.status).json(error.payload);
      }
      throw error;
    }
    reply(res, {
      cursor: currentSeq(db, subject),
      device: deviceId(req),
      results,
    });
  });

  router.post("/v2/chats", json({ limit: "24mb" }), (req, res) => {
    const result = apiUser(db, req);
    if (!result.row) return authError(res, result);
    const subject = result.row.google_subject;
    const incoming = req.body?.chats;
    if (!Array.isArray(incoming) || incoming.length < 1 || incoming.length > MAX_BATCH)
      return badRequest(res, `Send between 1 and ${MAX_BATCH} chats.`);
    const results = [];
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const raw of incoming) {
        results.push(applyV2Entry(db, subject, raw, caps));
      }
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* already rolled back */
      }
      if (error instanceof SyncRequestError) {
        return res.status(error.status).json(error.payload);
      }
      throw error;
    }
    reply(res, {
      cursor: currentSeq(db, subject),
      device: deviceId(req),
      results,
    });
  });

  router.post("/projects", json({ limit: "256kb" }), async (req, res) => {
    const result = apiUser(db, req);
    if (!result.row) return authError(res, result);
    const subject = result.row.google_subject;
    const incoming = req.body?.projects;
    if (!Array.isArray(incoming) || incoming.length < 1 || incoming.length > MAX_BATCH)
      return badRequest(res, `Send between 1 and ${MAX_BATCH} projects.`);

    const created = [];
    const out = [];
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const raw of incoming) {
        if (!raw || typeof raw.id !== "string" || !PROJECT_ID.test(raw.id)) {
          db.exec("ROLLBACK");
          return badRequest(res, "Invalid project id.");
        }
        const stored = storedProject(db, subject, raw.id);
        if (raw.deleted === true) {
          if (!stored || stored.deleted) {
            out.push({ id: raw.id, ok: true, deleted: true });
          } else {
            writeProject(db, subject, { id: raw.id }, true);
            out.push({ id: raw.id, ok: true, deleted: true });
          }
          continue;
        }
        const name = projectName(raw.name);
        if (!name) {
          db.exec("ROLLBACK");
          return badRequest(res, "Invalid project name.");
        }
        const description =
          typeof raw.description === "string"
            ? raw.description.trim().slice(0, 2000)
            : "";
        const key = nameKey(name);
        const conflict = db
          .prepare(
            `SELECT project_id FROM sync_projects
             WHERE google_subject = ? AND name_key = ? AND deleted = 0
               AND project_id <> ?`,
          )
          .get(subject, key, raw.id);
        if (conflict) {
          out.push({
            id: raw.id,
            ok: false,
            error: "duplicate_name",
            conflictId: conflict.project_id,
          });
          continue;
        }
        if (!stored) {
          if (
            db
              .prepare(
                "SELECT COUNT(*) AS total FROM sync_projects WHERE google_subject = ? AND deleted = 0",
              )
              .get(subject).total >= caps.projects
          ) {
            db.exec("ROLLBACK");
            return res.status(413).json({
              error: {
                message: "This account has reached its project limit.",
                type: "invalid_request_error",
                code: "project_quota",
              },
            });
          }
          created.push(raw.id);
        }
        const createdAt = Number.isFinite(raw.createdAt)
          ? raw.createdAt
          : stored?.created_at ?? nowMs();
        writeProject(db, subject, {
          id: raw.id,
          name,
          description,
          createdAt,
        }, false);
        out.push({
          id: raw.id,
          ok: true,
          deleted: false,
          name,
          description,
          createdAt,
          updatedAt: nowMs(),
        });
      }
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* already rolled back */
      }
      throw error;
    }

    // Provision the bare repository lazily but before the coding agent can try
    // to push. A failure here is not worth failing the metadata write over.
    for (const id of created) {
      try {
        await ensureRepo(env, subject, id);
      } catch (error) {
        console.error(`hook: could not provision git repo ${id}: ${error.message}`);
      }
    }
    reply(res, { cursor: currentSeq(db, subject), results: out });
  });

  /**
   * Memory entries, one row each. Last write wins on the device's clock, and a
   * tombstone is just an entry with nothing left in it, so the merge rule is
   * the same one chats use.
   */
  router.post("/memory", json({ limit: "256kb" }), (req, res) => {
    const result = apiUser(db, req);
    if (!result.row) return authError(res, result);
    const subject = result.row.google_subject;
    const incoming = req.body?.entries;
    if (!Array.isArray(incoming) || incoming.length < 1 || incoming.length > MAX_BATCH)
      return badRequest(res, `Send between 1 and ${MAX_BATCH} memories.`);

    db.exec("BEGIN IMMEDIATE");
    try {
      const out = [];
      for (const raw of incoming) {
        const entry = normalizeEntry(raw);
        if (!entry) {
          db.exec("ROLLBACK");
          return badRequest(res, "A memory is not shaped like a Hook memory.");
        }
        const stored = db
          .prepare(
            "SELECT * FROM sync_memory WHERE google_subject = ? AND entry_id = ?",
          )
          .get(subject, entry.id);
        const same =
          stored &&
          stored.updated_at === entry.updatedAt &&
          stored.deleted === (entry.deleted ? 1 : 0) &&
          stored.text === entry.text &&
          stored.pinned === (entry.pinned ? 1 : 0);
        // An older stamp never wins; an identical one is the same fact, so it is
        // accepted without a new revision and the devices stop echoing.
        if (stored && (stored.updated_at > entry.updatedAt || same)) {
          out.push({
            id: entry.id,
            ok: true,
            unchanged: true,
            updatedAt: stored.updated_at,
          });
          continue;
        }
        if (!stored) {
          const total = db
            .prepare(
              "SELECT COUNT(*) AS total FROM sync_memory WHERE google_subject = ? AND deleted = 0",
            )
            .get(subject).total;
          if (total >= caps.memory) {
            db.exec("ROLLBACK");
            return res.status(413).json({
              error: {
                message: "This account has reached its memory limit.",
                type: "invalid_request_error",
                code: "memory_quota",
              },
            });
          }
        }
        writeMemory(db, subject, entry);
        out.push({
          id: entry.id,
          ok: true,
          deleted: entry.deleted,
          updatedAt: entry.updatedAt,
        });
      }
      db.exec("COMMIT");
      reply(res, { cursor: currentSeq(db, subject), entries: out });
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* already rolled back */
      }
      throw error;
    }
  });

  router.post("/remote-chats", json({ limit: "128kb" }), (req, res) => {
    const result = apiUser(db, req);
    if (!result.row) return authError(res, result);
    const subject = result.row.google_subject;
    const device = result.row.token_device_id ?? "";
    if (!device) return badRequest(res, "This token does not name a machine.");
    // Only a machine that can host owns direct chats. The row may be absent
    // before this host's first relay hello; that bootstrap is allowed.
    const known = db
      .prepare(
        "SELECT can_host FROM devices WHERE google_subject = ? AND device_id = ?",
      )
      .get(subject, device);
    if (known && known.can_host !== 1)
      return res.status(403).json({
        error: {
          message: "This machine cannot host a coding agent.",
          type: "invalid_request_error",
          code: "not_a_host",
        },
      });
    const incoming = req.body?.chats;
    if (!Array.isArray(incoming) || incoming.length < 1 || incoming.length > MAX_BATCH)
      return badRequest(res, `Send between 1 and ${MAX_BATCH} stubs.`);

    db.exec("BEGIN IMMEDIATE");
    try {
      const out = [];
      for (const raw of incoming) {
        const id = typeof raw?.id === "string" ? raw.id : "";
        if (!SAFE_ID.test(id)) {
          db.exec("ROLLBACK");
          return badRequest(res, "A remote chat has an invalid id.");
        }
        const existing = db
          .prepare(
            "SELECT * FROM sync_remote_chats WHERE google_subject = ? AND chat_id = ?",
          )
          .get(subject, id);
        // The owner of a stub is fixed for its life. A viewer never pushes one;
        // this check makes sure a bug cannot let it try.
        if (existing && existing.device_id !== device) {
          out.push({ id, ok: false, code: "not_owner" });
          continue;
        }
        if (!existing) {
          const total = db
            .prepare(
              "SELECT COUNT(*) AS total FROM sync_remote_chats WHERE google_subject = ? AND deleted = 0",
            )
            .get(subject).total;
          if (total >= caps.chats) {
            db.exec("ROLLBACK");
            return res.status(413).json({
              error: {
                message: "This account has reached its remote-chat limit.",
                type: "invalid_request_error",
                code: "remote_chat_quota",
              },
            });
          }
        }
        const updatedAt = Math.max(0, Number(raw.updatedAt) || 0);
        const createdAt = Math.max(0, Number(raw.createdAt) || updatedAt);
        const title = String(raw.title ?? "").trim().slice(0, 200);
        const state = ["idle", "running", "needs_input", "error"].includes(raw.state)
          ? raw.state
          : "idle";
        const messageCount = Math.max(0, Math.min(1_000_000, Number(raw.messageCount) || 0));
        const deleted = raw.deleted === true;
        const same = existing
          && existing.updated_at === updatedAt
          && existing.deleted === (deleted ? 1 : 0)
          && existing.title === title
          && existing.state === state
          && existing.message_count === messageCount;
        if (same) {
          out.push({ id, ok: true, unchanged: true });
          continue;
        }
        const seq = bumpSeq(db, subject);
        db.prepare(
          `INSERT INTO sync_remote_chats
             (google_subject, chat_id, device_id, seq, updated_at, deleted,
              title, state, message_count, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(google_subject, chat_id) DO UPDATE SET
             seq = excluded.seq, updated_at = excluded.updated_at,
             deleted = excluded.deleted, title = excluded.title,
             state = excluded.state, message_count = excluded.message_count`,
        ).run(subject, id, device, seq, updatedAt, deleted ? 1 : 0, title, state, messageCount, createdAt);
        out.push({ id, ok: true, deleted, state });
      }
      db.exec("COMMIT");
      reply(res, { cursor: currentSeq(db, subject), chats: out });
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* already rolled back */
      }
      throw error;
    }
  });

  router.put(
    "/media/:sha256",
    raw({ type: "*/*", limit: `${Math.ceil(caps.mediaBytes / (1024 * 1024)) + 1}mb` }),
    (req, res) => {
      const result = apiUser(db, req);
      if (!result.row) return authError(res, result);
      const subject = result.row.google_subject;
      const digest = req.params.sha256;
      if (!SHA256.test(digest)) return badRequest(res, "Invalid media digest.");
      const body = Buffer.isBuffer(req.body) ? req.body : null;
      if (!body || body.length === 0) return badRequest(res, "Empty media.");
      if (body.length > caps.mediaBytes)
        return res.status(413).json({
          error: {
            message: `That picture is over the ${Math.round(caps.mediaBytes / (1024 * 1024))} MB limit.`,
            type: "invalid_request_error",
          },
        });
      if (sha256(body) !== digest)
        return badRequest(res, "The media digest does not match its bytes.");
      const mime = String(req.get("content-type") || "application/octet-stream");
      if (!/^image\/[a-z0-9.+-]+$/i.test(mime))
        return res.status(415).json({
          error: {
            message: "Only images can be synced.",
            type: "invalid_request_error",
          },
        });
      if (
        mediaStorageBytes(db, subject) + body.length > caps.mediaQuota &&
        !db
          .prepare(
            "SELECT 1 AS present FROM sync_media WHERE google_subject = ? AND sha256 = ?",
          )
          .get(subject, digest)
      )
        return res.status(413).json({
          error: {
            message: "Picture storage for this account is full.",
            type: "invalid_request_error",
            code: "media_quota",
          },
        });

      const file = mediaPath(env, subject, digest);
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      if (!existsSync(file)) {
        const temp = `${file}.tmp-${process.pid}`;
        writeFileSync(temp, body, { mode: 0o600 });
        renameSync(temp, file);
      }
      db.prepare(
        `INSERT INTO sync_media (google_subject, sha256, size, mime)
         VALUES (?, ?, ?, ?) ON CONFLICT(google_subject, sha256) DO NOTHING`,
      ).run(subject, digest, body.length, mime);
      reply(res, { ok: true, sha256: digest, size: body.length });
    },
  );

  router.get("/media/:sha256", (req, res) => {
    const result = apiUser(db, req);
    if (!result.row) return authError(res, result);
    const subject = result.row.google_subject;
    const digest = req.params.sha256;
    if (!SHA256.test(digest)) return badRequest(res, "Invalid media digest.");
    const row = db
      .prepare(
        "SELECT * FROM sync_media WHERE google_subject = ? AND sha256 = ?",
      )
      .get(subject, digest);
    const file = mediaPath(env, subject, digest);
    if (!row || !existsSync(file)) {
      return res.status(404).json({ error: { message: "Media not found." } });
    }
    if (statSync(file).size !== row.size) {
      return res.status(409).json({ error: { message: "Media is incomplete." } });
    }
    res.set("Cache-Control", "private, max-age=31536000, immutable");
    res.type(row.mime);
    res.sendFile(file);
  });

  router.delete("/account", (req, res) => {
    const result = apiUser(db, req);
    if (!result.row) return authError(res, result);
    const subject = result.row.google_subject;
    try {
      purgeAccountData({ env, db, subject, deleteAccount: false });
    } catch (error) {
      console.error("hook: could not clear the account's workspace.", error.message);
      return res.status(500).json({ error: "failed" });
    }
    res.json({ ok: true });
  });

  return router;
}