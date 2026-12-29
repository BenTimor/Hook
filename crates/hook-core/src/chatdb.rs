//! The chat database.
//!
//! One small SQLite file (chats.db) is this product's conversation store: a row
//! per chat (its meta, and where it stands with the account), a row per
//! message, and the canonical order of a chat's message ids. Everything here is
//! written so the expensive things — listing chats, reading the last few
//! messages of one, applying the rows a turn wrote — touch only the rows they
//! name. A whole conversation is never rewritten for one message.
//!
//! The store keeps three kinds of per-row state:
//! - synced: the account has this row
//! - dirty: this row (or chat meta / order) changed locally since the last upload
//! - deleted: a tombstone — the row was removed locally and the account still
//!   has to hear about it (the body is dropped to save space)
//!
//! Message bodies are stored as canonical JSON (object keys sorted, compact),
//! the same bytes the account stores, so a hash of a body means the same thing
//! on the server and on every device.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use rusqlite::{params, Connection, OptionalExtension};

use crate::store::{now_ms, Chat, ChatMeta, Message};

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS chats (
  id TEXT PRIMARY KEY NOT NULL,
  meta TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 0,
  order_rev INTEGER NOT NULL DEFAULT 0,
  ordered INTEGER NOT NULL DEFAULT 0,
  dirty_meta INTEGER NOT NULL DEFAULT 0,
  dirty_order INTEGER NOT NULL DEFAULT 0,
  trashed_at INTEGER,
  tombstone INTEGER NOT NULL DEFAULT 0,
  restored INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS chat_order (
  chat_id TEXT NOT NULL,
  pos INTEGER NOT NULL,
  msg_id TEXT NOT NULL,
  PRIMARY KEY (chat_id, pos)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS chat_order_msg ON chat_order (chat_id, msg_id);
CREATE TABLE IF NOT EXISTS messages (
  chat_id TEXT NOT NULL,
  id TEXT NOT NULL,
  body TEXT NOT NULL,
  dirty INTEGER NOT NULL DEFAULT 0,
  synced INTEGER NOT NULL DEFAULT 0,
  deleted INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (chat_id, id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS messages_dirty ON messages (chat_id, dirty);
";

pub(crate) struct ChatDb {
    path: PathBuf,
    conn: Mutex<Connection>,
}

/// One chat's row in chats: what the list draws and the sync bookkeeping.
#[derive(Debug, Clone)]
pub(crate) struct ChatRow {
    pub meta: ChatMeta,
    pub rev: i64,
    pub order_rev: i64,
    pub ordered: bool,
    pub dirty_meta: bool,
    pub dirty_order: bool,
    pub trashed_at: Option<i64>,
    pub tombstone: bool,
    pub restored: bool,
}

/// What a save changed — the rows and order to tell an open window about.
#[derive(Debug, Clone, Default)]
pub struct SaveOutcome {
    pub meta: Option<ChatMeta>,
    pub rows: Vec<Message>,
    pub removed: Vec<String>,
    pub order: Option<Vec<String>>,
}

/// What applying a delta or a window did.
#[derive(Debug, Clone, Default)]
pub struct ApplyOutcome {
    pub meta: Option<ChatMeta>,
    pub rows: Vec<Message>,
    pub removed: Vec<String>,
    pub order: Option<Vec<String>>,
    pub changed: bool,
    pub rev: i64,
}

/// The payload of one chat's push.
#[derive(Debug, Clone)]
pub struct PushPayload {
    pub id: String,
    pub meta: ChatMeta,
    pub meta_json: String,
    pub base_rev: i64,
    pub base_order_rev: i64,
    pub order: Option<Vec<String>>,
    pub rows: Vec<(String, String)>,
    pub removed: Vec<String>,
    pub restored: bool,
    pub tombstone: bool,
    pub updated_at: i64,
}


/// The canonical bytes of one message: object keys sorted, compact.
pub(crate) fn canonical_message(message: &Message) -> String {
    serde_json::to_value(message)
        .ok()
        .and_then(|value| serde_json::to_string(&value).ok())
        .unwrap_or_default()
}

/// The canonical bytes of a chat's meta.
pub(crate) fn canonical_meta(meta: &ChatMeta) -> String {
    serde_json::to_value(meta)
        .ok()
        .and_then(|value| serde_json::to_string(&value).ok())
        .unwrap_or_default()
}

fn parse_meta(raw: String) -> Result<ChatMeta, String> {
    serde_json::from_str::<ChatMeta>(&raw).map_err(|e| format!("unreadable chat meta: {e}"))
}

fn parse_body(raw: &str) -> Option<Message> {
    serde_json::from_str::<Message>(raw).ok()
}

#[allow(clippy::too_many_arguments)]
fn row_from_columns(
    meta: String,
    rev: i64,
    order_rev: i64,
    ordered: i64,
    dirty_meta: i64,
    dirty_order: i64,
    trashed_at: Option<i64>,
    tombstone: i64,
    restored: i64,
) -> Result<ChatRow, String> {
    Ok(ChatRow {
        meta: parse_meta(meta)?,
        rev,
        order_rev,
        ordered: ordered != 0,
        dirty_meta: dirty_meta != 0,
        dirty_order: dirty_order != 0,
        trashed_at,
        tombstone: tombstone != 0,
        restored: restored != 0,
    })
}

const ROW_COLUMNS: &str =
    "meta, rev, order_rev, ordered, dirty_meta, dirty_order, trashed_at, tombstone, restored";

type RawRow = (String, i64, i64, i64, i64, i64, Option<i64>, i64, i64);

fn map_row(row: &rusqlite::Row) -> rusqlite::Result<RawRow> {
    Ok((
        row.get(0)?,
        row.get(1)?,
        row.get(2)?,
        row.get(3)?,
        row.get(4)?,
        row.get(5)?,
        row.get(6)?,
        row.get(7)?,
        row.get(8)?,
    ))
}

impl ChatDb {
    pub(crate) fn open(path: &Path) -> Result<Self, String> {
        let conn = Connection::open(path).map_err(|e| format!("open chats.db: {e}"))?;
        conn.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;",
        )
        .map_err(|e| format!("chats.db settings: {e}"))?;
        conn.execute_batch(SCHEMA)
            .map_err(|e| format!("chats.db schema: {e}"))?;
        Ok(Self {
            path: path.to_path_buf(),
            conn: Mutex::new(conn),
        })
    }

    fn lock(&self) -> MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|e| e.into_inner())
    }

    // ── reads ───────────────────────────────────────────────────────────

    /// Every live chat's meta, for the sidebar.
    pub(crate) fn meta_list(&self) -> Result<Vec<ChatMeta>, String> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare("SELECT meta FROM chats WHERE trashed_at IS NULL AND tombstone = 0")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for raw in rows.flatten() {
            match parse_meta(raw) {
                Ok(meta) => out.push(meta),
                Err(e) => eprintln!("hook: skipping an unreadable chat meta: {e}"),
            }
        }
        Ok(out)
    }

    pub(crate) fn row(&self, id: &str) -> Result<Option<ChatRow>, String> {
        let conn = self.lock();
        let raw = conn
            .query_row(
                &format!("SELECT {ROW_COLUMNS} FROM chats WHERE id = ?1"),
                params![id],
                map_row,
            )
            .optional()
            .map_err(|e| e.to_string())?;
        match raw {
            Some((meta, rev, order_rev, ordered, dirty_meta, dirty_order, trashed_at, tombstone, restored)) => {
                Ok(Some(row_from_columns(
                    meta, rev, order_rev, ordered, dirty_meta, dirty_order, trashed_at,
                    tombstone, restored,
                )?))
            }
            None => Ok(None),
        }
    }

    pub(crate) fn order(&self, id: &str) -> Result<Vec<String>, String> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare("SELECT msg_id FROM chat_order WHERE chat_id = ?1 ORDER BY pos ASC")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![id], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        Ok(rows.flatten().collect())
    }

    /// One stored message row.
    pub(crate) fn message(&self, chat_id: &str, message_id: &str) -> Result<Option<Message>, String> {
        let conn = self.lock();
        let raw: Option<String> = conn
            .query_row(
                "SELECT body FROM messages WHERE chat_id = ?1 AND id = ?2 AND deleted = 0",
                params![chat_id, message_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        Ok(raw.and_then(|body| parse_body(&body)))
    }

    /// Queue a whole chat for upload: its rows, its order and its meta.
    pub(crate) fn mark_chat_dirty(&self, id: &str) -> Result<(), String> {
        let conn = self.lock();
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        let touched = tx
            .execute("UPDATE chats SET dirty_meta = 1, dirty_order = 1 WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        if touched == 0 {
            return Err("Chat not found".into());
        }
        tx.execute("UPDATE messages SET dirty = 1, deleted = 0 WHERE chat_id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    /// The whole chat as a Chat: every row the local store holds, in order.
    pub(crate) fn load(&self, id: &str) -> Result<Option<(ChatRow, Vec<Message>)>, String> {
        let Some(row) = self.row(id)? else {
            return Ok(None);
        };
        let messages = self.live_messages(id)?;
        Ok(Some((row, messages)))
    }

    /// Every live row that is stored locally, in order (ids without a local
    /// body — the parts of a partially loaded chat that were not fetched yet —
    /// are skipped).
    fn live_messages(&self, id: &str) -> Result<Vec<Message>, String> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
                "SELECT m.body FROM chat_order o JOIN messages m
                   ON m.chat_id = o.chat_id AND m.id = o.msg_id
                 WHERE o.chat_id = ?1 AND m.deleted = 0
                 ORDER BY o.pos ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![id], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for body in rows.flatten() {
            if let Some(message) = parse_body(&body) {
                out.push(message);
            }
        }
        Ok(out)
    }

    /// The last 'limit' messages in order, and whether there is older history.
    pub(crate) fn window(
        &self,
        id: &str,
        limit: usize,
    ) -> Result<Option<(ChatRow, Vec<Message>, bool)>, String> {
        let Some(row) = self.row(id)? else {
            return Ok(None);
        };
        if !row.ordered {
            return Ok(Some((row.clone(), Vec::new(), true)));
        }
        let conn = self.lock();
        let ids: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT msg_id FROM chat_order WHERE chat_id = ?1 ORDER BY pos ASC")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![id], |r| r.get::<_, String>(0))
                .map_err(|e| e.to_string())?;
            rows.flatten().collect()
        };
        let start = ids.len().saturating_sub(limit);
        let slice = &ids[start..];
        let mut messages = Vec::with_capacity(slice.len());
        let mut first_pos: Option<usize> = None;
        for (offset, mid) in slice.iter().enumerate() {
            let raw: Option<String> = conn
                .query_row(
                    "SELECT body FROM messages WHERE chat_id = ?1 AND id = ?2 AND deleted = 0",
                    params![id, mid],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            if let Some(message) = raw.and_then(|body| parse_body(&body)) {
                if first_pos.is_none() {
                    first_pos = Some(start + offset);
                }
                messages.push(message);
            }
        }
        // Older history exists when the first row this machine can show is
        // not the first of the chat's order (rows between may be unloaded).
        let has_more_before = match first_pos {
            Some(pos) => pos > 0,
            None => !ids.is_empty(),
        };
        Ok(Some((row, messages, has_more_before)))
    }

    /// The rows before 'before_id' in order (up to 'limit'), and whether they
    /// are all stored locally and whether more history sits before them.
    /// None when the chat or the anchor is unknown.
    pub(crate) fn before(
        &self,
        id: &str,
        before_id: &str,
        limit: usize,
    ) -> Result<Option<(Vec<Message>, bool, bool)>, String> {
        let Some(row) = self.row(id)? else {
            return Ok(None);
        };
        if !row.ordered {
            return Ok(None);
        }
        let ids = self.order(id)?;
        let Some(at) = ids.iter().position(|m| m == before_id) else {
            return Ok(None);
        };
        let start = at.saturating_sub(limit);
        let slice = &ids[start..at];
        let conn = self.lock();
        let mut messages = Vec::with_capacity(slice.len());
        let mut complete = true;
        for mid in slice {
            let raw: Option<String> = conn
                .query_row(
                    "SELECT body FROM messages WHERE chat_id = ?1 AND id = ?2 AND deleted = 0",
                    params![id, mid],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            match raw.and_then(|body| parse_body(&body)) {
                Some(message) => messages.push(message),
                None => complete = false,
            }
        }
        Ok(Some((messages, complete, start > 0)))
    }

    /// True while some live row of the chat is marked streaming.
    pub(crate) fn has_streaming(&self, chat_id: &str) -> bool {
        let conn = self.lock();
        conn.query_row(
            "SELECT COUNT(*) FROM messages WHERE chat_id = ?1 AND deleted = 0 AND status = 'streaming'",
            params![chat_id],
            |r| r.get::<_, i64>(0),
        )
        .map(|n| n > 0)
        .unwrap_or(false)
    }

    /// (rows loaded locally, ids in the order).
    pub(crate) fn loaded_count(&self, id: &str) -> Result<(usize, usize), String> {
        let conn = self.lock();
        let total: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM chat_order WHERE chat_id = ?1",
                params![id],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        let have: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM chat_order o JOIN messages m
                   ON m.chat_id = o.chat_id AND m.id = o.msg_id
                 WHERE o.chat_id = ?1 AND m.deleted = 0",
                params![id],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        Ok((have as usize, total as usize))
    }


    /// Every live chat this store holds rows for that the account has no
    /// revision for yet (rev 0, ordered): the v1 migration compares them with
    /// the account by their manifest.
    pub(crate) fn unsynced_chats(
        &self,
    ) -> Result<Vec<(String, ChatMeta, Option<String>)>, String> {
        let rows: Vec<(String, ChatMeta)> = {
            let conn = self.lock();
            let mut stmt = conn
                .prepare("SELECT id, meta FROM chats WHERE rev = 0 AND ordered = 1 AND trashed_at IS NULL AND tombstone = 0")
                .map_err(|e| e.to_string())?;
            let list = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                .map_err(|e| e.to_string())?;
            let mut out = Vec::new();
            for (id, meta) in list.flatten() {
                if let Ok(meta) = parse_meta(meta) {
                    out.push((id, meta));
                }
            }
            out
        };
        let mut out = Vec::with_capacity(rows.len());
        for (id, meta) in rows {
            let manifest = self.manifest(&id)?;
            out.push((id, meta, manifest));
        }
        Ok(out)
    }

    /// Where a history-page fetch should anchor to fill a hole: the id right
    /// after the newest ordered message whose body is not on this machine.
    /// None when every ordered id has its body (or the missing ones sit at the
    /// very end of the order and nothing older can be fetched).
    pub(crate) fn fill_anchor(&self, id: &str) -> Result<Option<String>, String> {
        let conn = self.lock();
        let ids: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT msg_id FROM chat_order WHERE chat_id = ?1 ORDER BY pos ASC")
                .map_err(|e| e.to_string())?;
            let list = stmt
                .query_map(params![id], |r| r.get::<_, String>(0))
                .map_err(|e| e.to_string())?;
            list.flatten().collect()
        };
        let mut loaded: std::collections::HashSet<String> = std::collections::HashSet::new();
        {
            let mut stmt = conn
                .prepare("SELECT id FROM messages WHERE chat_id = ?1 AND deleted = 0")
                .map_err(|e| e.to_string())?;
            let list = stmt
                .query_map(params![id], |r| r.get::<_, String>(0))
                .map_err(|e| e.to_string())?;
            for mid in list.flatten() {
                loaded.insert(mid);
            }
        }
        let last_missing = ids.iter().rposition(|mid| !loaded.contains(mid));
        Ok(last_missing.and_then(|index| ids.get(index + 1).cloned()))
    }

    /// Ids of the chats the account has something to hear about.
    pub(crate) fn dirty_ids(&self) -> Result<Vec<String>, String> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
                "SELECT id, meta FROM chats
                 WHERE tombstone = 1 OR dirty_meta = 1 OR dirty_order = 1
                    OR EXISTS (SELECT 1 FROM messages m WHERE m.chat_id = chats.id AND m.dirty = 1)
                 ORDER BY id ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for (id, meta) in rows.flatten() {
            // A direct coding chat or a cached copy of another machine's chat
            // never leaves this computer.
            if parse_meta(meta).map(|m| m.is_local_only()).unwrap_or(false) {
                continue;
            }
            out.push(id);
        }
        Ok(out)
    }

    /// The push for one chat, or None when it has nothing to send (or is a
    /// chat that never syncs, or a reply is still streaming here without a
    /// lease).
    pub(crate) fn push_payload(&self, id: &str) -> Result<Option<PushPayload>, String> {
        let Some(row) = self.row(id)? else {
            return Ok(None);
        };
        if row.meta.is_local_only() {
            return Ok(None);
        }
        if row.tombstone {
            return Ok(Some(PushPayload {
                id: id.to_string(),
                meta: row.meta.clone(),
                meta_json: canonical_meta(&row.meta),
                base_rev: row.rev,
                base_order_rev: row.order_rev,
                order: None,
                rows: Vec::new(),
                removed: Vec::new(),
                restored: false,
                tombstone: true,
                updated_at: row.meta.updated_at.max(now_ms()),
            }));
        }
        let conn = self.lock();
        let has_dirty: bool = {
            let dirty_rows: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM messages WHERE chat_id = ?1 AND dirty = 1",
                    params![id],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            dirty_rows > 0 || row.dirty_meta || row.dirty_order || row.restored
        };
        if !has_dirty {
            return Ok(None);
        }
        // A reply streaming right here waits for its turn to end — unless the
        // turn runs under a lease, whose checkpoints other devices may need to
        // take the chat over.
        if row.meta.lease_epoch.is_none() {
            let streaming: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM messages WHERE chat_id = ?1 AND deleted = 0 AND status = 'streaming'",
                    params![id],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            if streaming > 0 {
                return Ok(None);
            }
        }
        let mut rows: Vec<(String, String)> = Vec::new();
        if row.restored {
            // A restored chat comes back whole: the account dropped the rows
            // with the tombstone.
            let order: Vec<String>;
            {
                let mut stmt = conn
                    .prepare("SELECT msg_id FROM chat_order WHERE chat_id = ?1 ORDER BY pos ASC")
                    .map_err(|e| e.to_string())?;
                let ids = stmt
                    .query_map(params![id], |r| r.get::<_, String>(0))
                    .map_err(|e| e.to_string())?;
                order = ids.flatten().collect();
            }
            {
                let mut stmt = conn
                    .prepare("SELECT id, body FROM messages WHERE chat_id = ?1 AND deleted = 0")
                    .map_err(|e| e.to_string())?;
                let list = stmt
                    .query_map(params![id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                    .map_err(|e| e.to_string())?;
                let map: HashMap<String, String> = list.flatten().collect();
                for mid in &order {
                    if let Some(body) = map.get(mid) {
                        rows.push((mid.clone(), body.clone()));
                    }
                }
            }
            drop(conn);
            return Ok(Some(PushPayload {
                id: id.to_string(),
                meta: row.meta.clone(),
                meta_json: canonical_meta(&row.meta),
                base_rev: row.rev,
                base_order_rev: row.order_rev,
                order: Some(order),
                rows,
                removed: Vec::new(),
                restored: true,
                tombstone: false,
                updated_at: row.meta.updated_at,
            }));
        }
        {
            let mut stmt = conn
                .prepare("SELECT id, body FROM messages WHERE chat_id = ?1 AND dirty = 1 AND deleted = 0")
                .map_err(|e| e.to_string())?;
            let list = stmt
                .query_map(params![id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                .map_err(|e| e.to_string())?;
            for pair in list.flatten() {
                rows.push(pair);
            }
        }
        let mut removed: Vec<String> = Vec::new();
        {
            let mut stmt = conn
                .prepare("SELECT id FROM messages WHERE chat_id = ?1 AND dirty = 1 AND deleted = 1")
                .map_err(|e| e.to_string())?;
            let list = stmt
                .query_map(params![id], |r| r.get::<_, String>(0))
                .map_err(|e| e.to_string())?;
            for mid in list.flatten() {
                removed.push(mid);
            }
        }
        let order = if row.dirty_order {
            let mut stmt = conn
                .prepare("SELECT msg_id FROM chat_order WHERE chat_id = ?1 ORDER BY pos ASC")
                .map_err(|e| e.to_string())?;
            let ids = stmt
                .query_map(params![id], |r| r.get::<_, String>(0))
                .map_err(|e| e.to_string())?;
            Some(ids.flatten().collect::<Vec<String>>())
        } else {
            None
        };
        Ok(Some(PushPayload {
            id: id.to_string(),
            meta: row.meta.clone(),
            meta_json: canonical_meta(&row.meta),
            base_rev: row.rev,
            base_order_rev: row.order_rev,
            order,
            rows,
            removed,
            restored: false,
            tombstone: false,
            updated_at: row.meta.updated_at,
        }))
    }

    /// The manifest hash of the local chat: sha256 over the order and each
    /// row's body digest. None when a listed id has no local body.
    pub(crate) fn manifest(&self, id: &str) -> Result<Option<String>, String> {
        let ids = self.order(id)?;
        let conn = self.lock();
        let mut parts = String::new();
        for mid in &ids {
            let body: Option<String> = conn
                .query_row(
                    "SELECT body FROM messages WHERE chat_id = ?1 AND id = ?2 AND deleted = 0",
                    params![id, mid],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            let Some(body) = body else {
                return Ok(None);
            };
            parts.push_str(mid);
            parts.push(':');
            parts.push_str(&crate::store::sha256_hex(body.as_bytes()));
            parts.push('\n');
        }
        Ok(Some(crate::store::sha256_hex(parts.as_bytes())))
    }

    // ── local writes ────────────────────────────────────────────────────

    /// Write a chat's whole state over what is stored, touching only what
    /// changed. mark_dirty queues the changes for upload.
    pub(crate) fn save_chat(&self, chat: &Chat, mark_dirty: bool) -> Result<SaveOutcome, String> {
        let mut outcome = SaveOutcome::default();
        let id = chat.meta.id.as_str();
        let meta_json = canonical_meta(&chat.meta);
        let conn = self.lock();
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        let existing: Option<(String, i64, i64, i64)> = tx
            .query_row(
                "SELECT meta, rev, order_rev, dirty_order FROM chats WHERE id = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;

        let old_order: Vec<String> = {
            let mut stmt = tx
                .prepare("SELECT msg_id FROM chat_order WHERE chat_id = ?1 ORDER BY pos ASC")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![id], |r| r.get::<_, String>(0))
                .map_err(|e| e.to_string())?;
            let v: Vec<String> = rows.flatten().collect();
            v
        };
        // Stored live row bodies by id, with their flags.
        let mut old_rows: HashMap<String, (String, bool, bool)> = HashMap::new();
        {
            let mut stmt = tx
                .prepare("SELECT id, body, dirty, synced FROM messages WHERE chat_id = ?1 AND deleted = 0")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![id], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?))
                })
                .map_err(|e| e.to_string())?;
            for (rid, body, dirty, synced) in rows.flatten() {
                old_rows.insert(rid, (body, dirty != 0, synced != 0));
            }
        }
        let new_ids: std::collections::HashSet<&str> =
            chat.messages.iter().map(|m| m.id.as_str()).collect();

        if existing.is_none() {
            tx.execute(
                "INSERT INTO chats (id, meta, rev, order_rev, ordered, dirty_meta, dirty_order)
                 VALUES (?1, ?2, 0, 0, 1, ?3, ?4)",
                params![id, meta_json, mark_dirty as i64, mark_dirty as i64],
            )
            .map_err(|e| e.to_string())?;
            outcome.meta = Some(chat.meta.clone());
        } else if let Some((old_meta, _, _, _)) = &existing {
            if old_meta != &meta_json {
                tx.execute(
                    "UPDATE chats SET meta = ?2, dirty_meta = CASE WHEN ?3 = 1 THEN 1 ELSE dirty_meta END WHERE id = ?1",
                    params![id, meta_json, mark_dirty as i64],
                )
                .map_err(|e| e.to_string())?;
                outcome.meta = Some(chat.meta.clone());
            }
        }

        // Rows added or changed.
        for message in &chat.messages {
            let body = canonical_message(message);
            match old_rows.get(&message.id) {
                Some((old_body, _dirty, _synced)) if old_body == &body => {}
                Some((_, _dirty, _synced)) => {
                    tx.execute(
                        "UPDATE messages SET body = ?3, status = ?4, dirty = CASE WHEN ?5 = 1 OR dirty = 1 THEN 1 ELSE 0 END WHERE chat_id = ?1 AND id = ?2",
                        params![id, message.id, body, message.status, mark_dirty as i64],
                    )
                    .map_err(|e| e.to_string())?;
                    outcome.rows.push(message.clone());
                }
                None => {
                    // A row that was locally removed (tombstone) and comes back
                    // is a new live row again.
                    tx.execute(
                        "INSERT INTO messages (chat_id, id, body, dirty, synced, deleted, status)
                         VALUES (?1, ?2, ?3, ?4, 0, 0, ?5)
                         ON CONFLICT(chat_id, id) DO UPDATE SET
                           body = excluded.body, status = excluded.status,
                           deleted = 0,
                           dirty = CASE WHEN ?4 = 1 OR dirty = 1 THEN 1 ELSE 0 END",
                        params![id, message.id, body, mark_dirty as i64, message.status],
                    )
                    .map_err(|e| e.to_string())?;
                    outcome.rows.push(message.clone());
                }
            }
        }
        // Rows that disappeared from the chat: a tombstone when the account
        // knows the row, a plain delete when it never left this machine.
        for (rid, (_body, _dirty, synced)) in &old_rows {
            if new_ids.contains(rid.as_str()) {
                continue;
            }
            if *synced && mark_dirty {
                tx.execute(
                    "UPDATE messages SET deleted = 1, body = '', status = '', dirty = 1 WHERE chat_id = ?1 AND id = ?2",
                    params![id, rid],
                )
                .map_err(|e| e.to_string())?;
                outcome.removed.push(rid.clone());
            } else {
                tx.execute(
                    "DELETE FROM messages WHERE chat_id = ?1 AND id = ?2",
                    params![id, rid],
                )
                .map_err(|e| e.to_string())?;
            }
        }
        // The order. The chat's own order is the authority for every row this
        // save knows (inserted mid-list, reordered, removed). Ids in the stored
        // order whose body is not on this machine — a chat only partly loaded
        // from the account — are not "removed" by a save that never loaded
        // them: they keep their place.
        let chat_ids: Vec<&str> = chat.messages.iter().map(|m| m.id.as_str()).collect();
        let chat_pos: HashMap<&str, usize> = chat_ids
            .iter()
            .enumerate()
            .map(|(index, id)| (*id, index))
            .collect();
        let mut final_order: Vec<String> = Vec::with_capacity(old_order.len() + 4);
        let mut emitted: std::collections::HashSet<&str> = std::collections::HashSet::new();
        let mut cursor = 0usize;
        for old_id in &old_order {
            if old_rows.contains_key(old_id) {
                // A loaded row: follow the chat's own order from here.
                if let Some(&pos) = chat_pos.get(old_id.as_str()) {
                    while cursor <= pos {
                        let id = chat_ids[cursor];
                        if emitted.insert(id) {
                            final_order.push(id.to_string());
                        }
                        cursor += 1;
                    }
                }
                // Otherwise the loaded row was removed by this save.
            } else if !chat_pos.contains_key(old_id.as_str()) && emitted.insert(old_id.as_str()) {
                // Never loaded here: keep its place.
                final_order.push(old_id.clone());
            }
        }
        while cursor < chat_ids.len() {
            let id = chat_ids[cursor];
            if emitted.insert(id) {
                final_order.push(id.to_string());
            }
            cursor += 1;
        }
        let _ = &new_ids;
        let order_changed = old_order != final_order;
        if order_changed || existing.is_none() {
            tx.execute("DELETE FROM chat_order WHERE chat_id = ?1", params![id])
                .map_err(|e| e.to_string())?;
            {
                let mut stmt = tx
                    .prepare("INSERT INTO chat_order (chat_id, pos, msg_id) VALUES (?1, ?2, ?3)")
                    .map_err(|e| e.to_string())?;
                for (pos, mid) in final_order.iter().enumerate() {
                    stmt.execute(params![id, pos as i64, mid])
                        .map_err(|e| e.to_string())?;
                }
            }
            if existing.is_some() {
                tx.execute(
                    "UPDATE chats SET dirty_order = CASE WHEN ?2 = 1 THEN 1 ELSE dirty_order END WHERE id = ?1",
                    params![id, mark_dirty as i64],
                )
                .map_err(|e| e.to_string())?;
                outcome.order = Some(final_order);
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(outcome)
    }

    /// Replace just a chat's meta (a rename, a pin, the lease stamp). No
    /// message row is read or written.
    pub(crate) fn set_meta(
        &self,
        id: &str,
        meta: &ChatMeta,
        mark_dirty: bool,
    ) -> Result<bool, String> {
        let conn = self.lock();
        let old: Option<String> = conn
            .query_row("SELECT meta FROM chats WHERE id = ?1", params![id], |r| r.get(0))
            .optional()
            .map_err(|e| e.to_string())?;
        let Some(old) = old else {
            return Err("Chat not found".into());
        };
        let json = canonical_meta(meta);
        if old == json {
            return Ok(false);
        }
        conn.execute(
            "UPDATE chats SET meta = ?2, dirty_meta = CASE WHEN ?3 = 1 THEN 1 ELSE dirty_meta END WHERE id = ?1",
            params![id, json, mark_dirty as i64],
        )
        .map_err(|e| e.to_string())?;
        Ok(true)
    }

    /// Change one stored message row in place (the streaming placeholder being
    /// kept warm, a question being answered). Touches only that row.
    pub(crate) fn set_message(
        &self,
        chat_id: &str,
        message: &Message,
        mark_dirty: bool,
    ) -> Result<bool, String> {
        let conn = self.lock();
        let old: Option<String> = conn
            .query_row(
                "SELECT body FROM messages WHERE chat_id = ?1 AND id = ?2 AND deleted = 0",
                params![chat_id, message.id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let Some(old) = old else {
            return Err("Message not found".into());
        };
        let body = canonical_message(message);
        if old == body {
            return Ok(false);
        }
        conn.execute(
            "UPDATE messages SET body = ?3, status = ?4, dirty = CASE WHEN ?5 = 1 THEN 1 ELSE dirty END
             WHERE chat_id = ?1 AND id = ?2",
            params![chat_id, message.id, body, message.status, mark_dirty as i64],
        )
        .map_err(|e| e.to_string())?;
        Ok(true)
    }

    /// Append a message to the end of a chat's order (a new message being
    /// written). No other row is touched.
    pub(crate) fn append_message(
        &self,
        chat_id: &str,
        message: &Message,
        mark_dirty: bool,
    ) -> Result<(), String> {
        let conn = self.lock();
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        let next: i64 = tx
            .query_row(
                "SELECT COALESCE(MAX(pos) + 1, 0) FROM chat_order WHERE chat_id = ?1",
                params![chat_id],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO chat_order (chat_id, pos, msg_id) VALUES (?1, ?2, ?3)",
            params![chat_id, next, message.id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO messages (chat_id, id, body, dirty, synced, deleted, status)
             VALUES (?1, ?2, ?3, ?4, 0, 0, ?5)
             ON CONFLICT(chat_id, id) DO UPDATE SET body = excluded.body, status = excluded.status,
               deleted = 0, dirty = excluded.dirty",
            params![
                chat_id,
                message.id,
                canonical_message(message),
                mark_dirty as i64,
                message.status
            ],
        )
        .map_err(|e| e.to_string())?;
        if mark_dirty {
            tx.execute(
                "UPDATE chats SET dirty_order = 1 WHERE id = ?1 AND ordered = 1",
                params![chat_id],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Queue every chat and every row for upload once (a device that has never
    /// synced, or a restored account).
    pub(crate) fn mark_all_dirty(&self) -> Result<(), String> {
        let conn = self.lock();
        conn.execute(
            "UPDATE chats SET dirty_meta = 1, dirty_order = 1 WHERE trashed_at IS NULL AND tombstone = 0",
            [],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE messages SET dirty = 1 WHERE deleted = 0
               AND chat_id IN (SELECT id FROM chats WHERE trashed_at IS NULL AND tombstone = 0)",
            [],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Delete a chat physically (the account deleted it, or its trash week ran
    /// out, or the account is gone).
    pub(crate) fn remove_chat(&self, id: &str) -> Result<(), String> {
        let conn = self.lock();
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM chat_order WHERE chat_id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM messages WHERE chat_id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM chats WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Move a chat to the trash. A chat the account knows gets a tombstone
    /// queued for upload; one that never left this machine simply becomes
    /// trash.
    pub(crate) fn trash_chat(&self, id: &str, now: i64) -> Result<(), String> {
        let conn = self.lock();
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        let rev: Option<i64> = tx
            .query_row("SELECT rev FROM chats WHERE id = ?1", params![id], |r| r.get(0))
            .optional()
            .map_err(|e| e.to_string())?;
        let Some(rev) = rev else {
            return Err("Chat not found".into());
        };
        tx.execute(
            "UPDATE chats SET trashed_at = ?2, tombstone = ?3 WHERE id = ?1",
            params![id, now, if rev > 0 { 1 } else { 0 }],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Bring a chat back out of the trash: every row is queued again and the
    /// push says restored so the account revives the chat.
    pub(crate) fn restore_chat(&self, id: &str, meta: &ChatMeta) -> Result<(), String> {
        let conn = self.lock();
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        let exists: Option<Option<i64>> = tx
            .query_row("SELECT trashed_at FROM chats WHERE id = ?1", params![id], |r| r.get(0))
            .optional()
            .map_err(|e| e.to_string())?;
        if exists.is_none() {
            return Err("Chat not found".into());
        }
        tx.execute(
            "UPDATE chats SET trashed_at = NULL, tombstone = 0, restored = 1, dirty_meta = 1, dirty_order = 1, ordered = 1,
                   meta = ?2 WHERE id = ?1",
            params![id, canonical_meta(meta)],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE messages SET dirty = 1, synced = 0, deleted = 0 WHERE chat_id = ?1 AND body <> ''",
            params![id],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Drop trashed chats whose week is over. One whose deletion the account
    /// has not been told about yet stays: its tombstone still has to be sent.
    pub(crate) fn purge_trash(&self, cutoff: i64) -> Result<Vec<String>, String> {
        let conn = self.lock();
        let mut ids = Vec::new();
        {
            let mut stmt = conn
                .prepare("SELECT id FROM chats WHERE trashed_at IS NOT NULL AND trashed_at < ?1 AND tombstone = 0")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![cutoff], |r| r.get::<_, String>(0))
                .map_err(|e| e.to_string())?;
            ids.extend(rows.flatten());
        }
        for id in &ids {
            conn.execute("DELETE FROM chat_order WHERE chat_id = ?1", params![id])
                .map_err(|e| e.to_string())?;
            conn.execute("DELETE FROM messages WHERE chat_id = ?1", params![id])
                .map_err(|e| e.to_string())?;
            conn.execute("DELETE FROM chats WHERE id = ?1", params![id])
                .map_err(|e| e.to_string())?;
        }
        Ok(ids)
    }

    // ── the account's side of the store ────────────────────────────────

    /// Apply a chat's meta from the account's change feed. Returns (existed,
    /// meta changed). A chat only the account knows becomes a stub (meta, no
    /// order, no rows) until it is opened.
    pub(crate) fn apply_feed_meta(
        &self,
        id: &str,
        meta: &ChatMeta,
    ) -> Result<(bool, bool), String> {
        let conn = self.lock();
        let existing: Option<(String, i64)> = conn
            .query_row(
                "SELECT meta, dirty_meta FROM chats WHERE id = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let json = canonical_meta(meta);
        match existing {
            None => {
                conn.execute(
                    "INSERT INTO chats (id, meta, rev, order_rev, ordered, dirty_meta, dirty_order)
                     VALUES (?1, ?2, 0, 0, 0, 0, 0)",
                    params![id, json],
                )
                .map_err(|e| e.to_string())?;
                Ok((false, true))
            }
            Some((old, dirty)) => {
                if dirty != 0 {
                    // Local meta is ahead; the next push merges it.
                    return Ok((true, false));
                }
                if old == json {
                    return Ok((true, false));
                }
                conn.execute("UPDATE chats SET meta = ?2 WHERE id = ?1", params![id, json])
                    .map_err(|e| e.to_string())?;
                Ok((true, true))
            }
        }
    }

    /// Apply the account's copy of a chat opened for the first time: the full
    /// order, the tail rows, and where they stand. Rows local and dirty are
    /// never overwritten.
    pub(crate) fn apply_window(
        &self,
        id: &str,
        meta: Option<&ChatMeta>,
        rev: i64,
        order_rev: i64,
        order: &[String],
        rows: &[Message],
    ) -> Result<ApplyOutcome, String> {
        let conn = self.lock();
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        let existing: Option<(String, i64, i64)> = tx
            .query_row(
                "SELECT meta, dirty_meta, dirty_order FROM chats WHERE id = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let mut outcome = ApplyOutcome::default();
        if existing.is_none() {
            let Some(meta) = meta else {
                return Err("a window needs a meta for a chat this store does not have".into());
            };
            tx.execute(
                "INSERT INTO chats (id, meta, rev, order_rev, ordered) VALUES (?1, ?2, 0, 0, 0)",
                params![id, canonical_meta(meta)],
            )
            .map_err(|e| e.to_string())?;
        }
        // Meta from the account unless this machine has unsent meta changes.
        if let Some(meta) = meta {
            let dirty: i64 = tx
                .query_row("SELECT dirty_meta FROM chats WHERE id = ?1", params![id], |r| r.get(0))
                .map_err(|e| e.to_string())?;
            let json = canonical_meta(meta);
            if dirty == 0 {
                let old: String = tx
                    .query_row("SELECT meta FROM chats WHERE id = ?1", params![id], |r| r.get(0))
                    .map_err(|e| e.to_string())?;
                if old != json {
                    tx.execute("UPDATE chats SET meta = ?2 WHERE id = ?1", params![id, json])
                        .map_err(|e| e.to_string())?;
                    outcome.meta = Some(meta.clone());
                }
            }
        }
        let old_order: Vec<String> = {
            let mut stmt = tx
                .prepare("SELECT msg_id FROM chat_order WHERE chat_id = ?1 ORDER BY pos ASC")
                .map_err(|e| e.to_string())?;
            let list = stmt
                .query_map(params![id], |r| r.get::<_, String>(0))
                .map_err(|e| e.to_string())?;
            let v: Vec<String> = list.flatten().collect();
            v
        };
        tx.execute("DELETE FROM chat_order WHERE chat_id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        {
            let mut stmt = tx
                .prepare("INSERT INTO chat_order (chat_id, pos, msg_id) VALUES (?1, ?2, ?3)")
                .map_err(|e| e.to_string())?;
            for (pos, mid) in order.iter().enumerate() {
                stmt.execute(params![id, pos as i64, mid])
                    .map_err(|e| e.to_string())?;
            }
        }
        if old_order != order {
            outcome.order = Some(order.to_vec());
        }
        tx.execute(
            "UPDATE chats SET rev = ?2, order_rev = ?3, ordered = 1, dirty_order = 0 WHERE id = ?1",
            params![id, rev, order_rev],
        )
        .map_err(|e| e.to_string())?;
        outcome.rows = self.upsert_rows(&tx, id, rows)?;
        tx.commit().map_err(|e| e.to_string())?;
        outcome.rev = rev;
        outcome.changed = outcome.meta.is_some() || outcome.order.is_some() || !outcome.rows.is_empty();
        Ok(outcome)
    }

    /// Insert/update rows that arrived from the account (a window tail, a
    /// history page, a delta). Local dirty rows are never overwritten.
    fn upsert_rows(
        &self,
        conn: &Connection,
        id: &str,
        rows: &[Message],
    ) -> Result<Vec<Message>, String> {
        let mut changed = Vec::new();
        for message in rows {
            let body = canonical_message(message);
            let existing: Option<(String, i64, i64)> = conn
                .query_row(
                    "SELECT body, dirty, deleted FROM messages WHERE chat_id = ?1 AND id = ?2",
                    params![id, message.id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            match existing {
                Some((old, dirty, deleted)) => {
                    if dirty != 0 && deleted == 0 {
                        continue;
                    }
                    if old == body && deleted == 0 {
                        conn.execute(
                            "UPDATE messages SET synced = 1 WHERE chat_id = ?1 AND id = ?2",
                            params![id, message.id],
                        )
                        .map_err(|e| e.to_string())?;
                        continue;
                    }
                    conn.execute(
                        "UPDATE messages SET body = ?3, status = ?4, dirty = 0, synced = 1, deleted = 0
                         WHERE chat_id = ?1 AND id = ?2",
                        params![id, message.id, body, message.status],
                    )
                    .map_err(|e| e.to_string())?;
                    changed.push(message.clone());
                }
                None => {
                    conn.execute(
                        "INSERT INTO messages (chat_id, id, body, dirty, synced, deleted, status)
                         VALUES (?1, ?2, ?3, 0, 1, 0, ?4)",
                        params![id, message.id, body, message.status],
                    )
                    .map_err(|e| e.to_string())?;
                    changed.push(message.clone());
                }
            }
        }
        Ok(changed)
    }

    /// Apply a delta from the account (rows changed since the local rev).
    pub(crate) fn apply_delta(
        &self,
        id: &str,
        rev: i64,
        order_rev: i64,
        order: Option<&[String]>,
        upserts: &[Message],
        removed: &[String],
        meta: Option<&ChatMeta>,
    ) -> Result<ApplyOutcome, String> {
        let conn = self.lock();
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        let existing: Option<(String, i64, i64, i64)> = tx
            .query_row(
                "SELECT meta, dirty_meta, dirty_order, ordered FROM chats WHERE id = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let Some((old_meta, dirty_meta, dirty_order, ordered)) = existing else {
            return Err("Chat not found".into());
        };
        let mut outcome = ApplyOutcome { rev, ..Default::default() };

        if let Some(meta) = meta {
            let json = canonical_meta(meta);
            if dirty_meta == 0 && old_meta != json {
                tx.execute("UPDATE chats SET meta = ?2 WHERE id = ?1", params![id, json])
                    .map_err(|e| e.to_string())?;
                outcome.meta = Some(meta.clone());
            }
        }

        if let Some(order) = order {
            let mut new_order: Vec<String> = order.to_vec();
            if dirty_order != 0 && ordered != 0 {
                // Local unsent order changes stay: the rows this machine wrote
                // that the account has not heard of yet keep their place at the
                // end, and the next push merges both sides.
                let local: Vec<String> = {
                    let mut stmt = tx
                        .prepare("SELECT msg_id FROM chat_order WHERE chat_id = ?1 ORDER BY pos ASC")
                        .map_err(|e| e.to_string())?;
                    let list = stmt
                        .query_map(params![id], |r| r.get::<_, String>(0))
                        .map_err(|e| e.to_string())?;
                    let v: Vec<String> = list.flatten().collect();
                    v
                };
                let known: std::collections::HashSet<String> = new_order.iter().cloned().collect();
                for mid in local {
                    if !known.contains(&mid) {
                        new_order.push(mid);
                    }
                }
            } else {
                tx.execute("UPDATE chats SET dirty_order = 0 WHERE id = ?1", params![id])
                    .map_err(|e| e.to_string())?;
            }
            let old_order: Vec<String> = {
                let mut stmt = tx
                    .prepare("SELECT msg_id FROM chat_order WHERE chat_id = ?1 ORDER BY pos ASC")
                    .map_err(|e| e.to_string())?;
                let list = stmt
                    .query_map(params![id], |r| r.get::<_, String>(0))
                    .map_err(|e| e.to_string())?;
                let v: Vec<String> = list.flatten().collect();
                v
            };
            if old_order != new_order {
                tx.execute("DELETE FROM chat_order WHERE chat_id = ?1", params![id])
                    .map_err(|e| e.to_string())?;
                {
                    let mut stmt = tx
                        .prepare("INSERT INTO chat_order (chat_id, pos, msg_id) VALUES (?1, ?2, ?3)")
                        .map_err(|e| e.to_string())?;
                    for (pos, mid) in new_order.iter().enumerate() {
                        stmt.execute(params![id, pos as i64, mid])
                            .map_err(|e| e.to_string())?;
                    }
                }
                outcome.order = Some(new_order);
            }
            tx.execute(
                "UPDATE chats SET order_rev = ?2, ordered = 1 WHERE id = ?1",
                params![id, order_rev],
            )
            .map_err(|e| e.to_string())?;
        }
        outcome.rows = self.upsert_rows(&tx, id, upserts)?;

        // Rows the account removed.
        for rid in removed {
            let local: Option<(i64, i64)> = tx
                .query_row(
                    "SELECT dirty, deleted FROM messages WHERE chat_id = ?1 AND id = ?2",
                    params![id, rid],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            match local {
                None => {}
                Some((dirty, _)) if dirty != 0 => {
                    // Our own unsent change keeps the row; the push settles it.
                }
                Some(_) => {
                    tx.execute(
                        "DELETE FROM messages WHERE chat_id = ?1 AND id = ?2",
                        params![id, rid],
                    )
                    .map_err(|e| e.to_string())?;
                    tx.execute(
                        "DELETE FROM chat_order WHERE chat_id = ?1 AND msg_id = ?2",
                        params![id, rid],
                    )
                    .map_err(|e| e.to_string())?;
                    outcome.removed.push(rid.clone());
                }
            }
        }
        // Any row the delta brought that the current order does not name is
        // appended, so it is never invisible.
        for message in upserts {
            let named: i64 = tx
                .query_row(
                    "SELECT COUNT(*) FROM chat_order WHERE chat_id = ?1 AND msg_id = ?2",
                    params![id, message.id],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            if named == 0 {
                let next: i64 = tx
                    .query_row(
                        "SELECT COALESCE(MAX(pos) + 1, 0) FROM chat_order WHERE chat_id = ?1",
                        params![id],
                        |r| r.get(0),
                    )
                    .map_err(|e| e.to_string())?;
                tx.execute(
                    "INSERT INTO chat_order (chat_id, pos, msg_id) VALUES (?1, ?2, ?3)",
                    params![id, next, message.id],
                )
                .map_err(|e| e.to_string())?;
                if outcome.order.is_none() {
                    let order_now: Vec<String> = {
                        let mut stmt = tx
                            .prepare("SELECT msg_id FROM chat_order WHERE chat_id = ?1 ORDER BY pos ASC")
                            .map_err(|e| e.to_string())?;
                        let list = stmt
                            .query_map(params![id], |r| r.get::<_, String>(0))
                            .map_err(|e| e.to_string())?;
                        let v: Vec<String> = list.flatten().collect();
                        v
                    };
                    outcome.order = Some(order_now);
                }
            }
        }
        tx.execute("UPDATE chats SET rev = ?2 WHERE id = ?1", params![id, rev])
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        outcome.changed = outcome.meta.is_some()
            || outcome.order.is_some()
            || !outcome.rows.is_empty()
            || !outcome.removed.is_empty();
        Ok(outcome)
    }

    /// Store the rows of a history page (a window?before= answer). No order or
    /// rev changes: the ids already sit in the order.
    pub(crate) fn apply_page(&self, id: &str, rows: &[Message]) -> Result<Vec<Message>, String> {
        let conn = self.lock();
        self.upsert_rows(&conn, id, rows)
    }

    /// After a push was accepted: clear the dirty flags of exactly what the
    /// account took, leaving anything that changed on this machine since.
    pub(crate) fn clear_sent(&self, sent: &PushPayload) -> Result<(), String> {
        let conn = self.lock();
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        if sent.tombstone {
            tx.execute("UPDATE chats SET tombstone = 0 WHERE id = ?1", params![sent.id])
                .map_err(|e| e.to_string())?;
        } else {
            tx.execute(
                "UPDATE chats SET
                   dirty_meta = CASE WHEN meta = ?2 THEN 0 ELSE dirty_meta END,
                   restored = CASE WHEN ?3 = 1 THEN 0 ELSE restored END
                 WHERE id = ?1",
                params![sent.id, sent.meta_json, sent.restored as i64],
            )
            .map_err(|e| e.to_string())?;
            for (rid, body) in &sent.rows {
                tx.execute(
                    "UPDATE messages SET dirty = 0, synced = 1
                     WHERE chat_id = ?1 AND id = ?2 AND body = ?3 AND deleted = 0",
                    params![sent.id, rid, body],
                )
                .map_err(|e| e.to_string())?;
            }
            for rid in &sent.removed {
                tx.execute(
                    "DELETE FROM messages WHERE chat_id = ?1 AND id = ?2 AND deleted = 1",
                    params![sent.id, rid],
                )
                .map_err(|e| e.to_string())?;
            }
            if let Some(order) = &sent.order {
                let current: Vec<String> = {
                    let mut stmt = tx
                        .prepare("SELECT msg_id FROM chat_order WHERE chat_id = ?1 ORDER BY pos ASC")
                        .map_err(|e| e.to_string())?;
                    let list = stmt
                        .query_map(params![sent.id], |r| r.get::<_, String>(0))
                        .map_err(|e| e.to_string())?;
                    let v: Vec<String> = list.flatten().collect();
                    v
                };
                if &current == order {
                    tx.execute(
                        "UPDATE chats SET dirty_order = 0 WHERE id = ?1",
                        params![sent.id],
                    )
                    .map_err(|e| e.to_string())?;
                }
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    /// The account's tombstone for a chat this machine still holds in its
    /// trash: the deletion is known everywhere now, the local trash copy stays
    /// restorable for its week.
    pub(crate) fn clear_tombstone(&self, id: &str) -> Result<(), String> {
        let conn = self.lock();
        conn.execute("UPDATE chats SET tombstone = 0 WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Record where this chat stands with the account after a push or a
    /// window: the rev its local rows are based on.
    pub(crate) fn set_rev(&self, id: &str, rev: i64, order_rev: i64) -> Result<(), String> {
        let conn = self.lock();
        conn.execute(
            "UPDATE chats SET rev = ?2, order_rev = ?3 WHERE id = ?1",
            params![id, rev, order_rev],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// The local chat was rebuilt from a full match with the account (the v1
    /// migration): everything is synced, nothing is dirty.
    pub(crate) fn adopt_synced(
        &self,
        id: &str,
        rev: i64,
        order_rev: i64,
        meta: &ChatMeta,
        meta_dirty: bool,
    ) -> Result<(), String> {
        let conn = self.lock();
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE chats SET rev = ?2, order_rev = ?3, ordered = 1, dirty_order = 0,
                   dirty_meta = ?4, meta = ?5, tombstone = 0, restored = 0, trashed_at = NULL
             WHERE id = ?1",
            params![id, rev, order_rev, meta_dirty as i64, canonical_meta(meta)],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE messages SET dirty = 0, synced = 1, deleted = 0 WHERE chat_id = ?1",
            params![id],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Replace a chat's meta changes after a push, when this machine no longer
    /// has unsent meta changes. Returns whether the stored meta changed.
    pub(crate) fn set_meta_from_server(&self, id: &str, meta: &ChatMeta) -> Result<bool, String> {
        let conn = self.lock();
        let dirty: Option<i64> = conn
            .query_row("SELECT dirty_meta FROM chats WHERE id = ?1", params![id], |r| r.get(0))
            .optional()
            .map_err(|e| e.to_string())?;
        if dirty.unwrap_or(1) != 0 {
            return Ok(false);
        }
        let json = canonical_meta(meta);
        let changed = conn
            .execute(
                "UPDATE chats SET meta = ?2 WHERE id = ?1 AND meta <> ?2",
                params![id, json],
            )
            .map_err(|e| e.to_string())?;
        Ok(changed > 0)
    }

    /// How many dirty chats there are (the status line's pending count).
    pub(crate) fn pending_count(&self) -> Result<usize, String> {
        Ok(self.dirty_ids()?.len())
    }

    /// Close the connection, move the database files into dest and start an
    /// empty store at the same path (a different account signed in).
    pub(crate) fn quarantine_to(&self, dest: &Path) -> Result<(), String> {
        let mut guard = self.lock();
        let placeholder = Connection::open_in_memory().map_err(|e| e.to_string())?;
        let old = std::mem::replace(&mut *guard, placeholder);
        let _ = old.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        drop(old);
        std::fs::create_dir_all(dest).map_err(|e| format!("create account folder: {e}"))?;
        let name = self
            .path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "chats.db".into());
        for suffix in ["", "-wal", "-shm"] {
            let from = self.path.with_file_name(format!("{name}{suffix}"));
            if !from.exists() {
                continue;
            }
            let to = dest.join(format!("{name}{suffix}"));
            let _ = std::fs::remove_file(&to);
            std::fs::rename(&from, &to).map_err(|e| format!("move chats.db: {e}"))?;
        }
        *guard = Connection::open(&self.path).map_err(|e| format!("open chats.db: {e}"))?;
        guard
            .execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;")
            .map_err(|e| e.to_string())?;
        guard.execute_batch(SCHEMA).map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Empty every table (account deletion, sign-out clearing).
    pub(crate) fn clear(&self) -> Result<(), String> {
        let conn = self.lock();
        conn.execute_batch("DELETE FROM chat_order; DELETE FROM messages; DELETE FROM chats;")
            .map_err(|e| e.to_string())?;
        Ok(())
    }
}