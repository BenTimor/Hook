//! The rows of one conversation on this device, and how its copy stands
//! against the account's.
//!
//! Sync v2 made a conversation a set of message rows keyed by id, plus its
//! order, its meta and a revision. The tab's key/value store already keeps one
//! document per conversation (`chat/<id>`), whose `messages` are the rows this
//! device holds, in order, and an index (`chats`) of every meta the sidebar
//! draws. What that lacks is the bookkeeping: which revision of the chat this
//! copy is based on, whether its rows are the whole conversation or the newest
//! page the account sent, and which rows changed here since the last push. That
//! is the document under `chat/<id>/sync` ([`ChatSync`]).
//!
//! Three rules shape everything here:
//!
//! - **A closed conversation is a meta.** The feed (`sync.rs`) brings names and
//!   revisions, never rows; a chat the account names but this device has never
//!   opened is a sidebar row with no document until somebody opens it.
//! - **Opening is local, then a refresh.** [`view`] answers from this device at
//!   once — the newest page of rows, or none and `ordered: false` for a chat
//!   whose rows are not here yet — and [`refresh`] pulls the window or the delta
//!   and announces what changed as a `rows` event. A page of older history is
//!   [`before`], which answers from the store when it can and from the account's
//!   history endpoint when it cannot.
//! - **A change talks about the rows that changed.** [`commit`] diffs a local
//!   save against the stored copy: only changed rows, removed ids, a new order
//!   and a changed meta travel to the account, and only those are sent to the
//!   page (`{ kind: "rows", … }`).

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::chats;
use crate::host::{Backend, HttpCall};
use crate::store::{Chat, ChatMeta, Message};

/// The newest rows opening a conversation brings, and the page draws before
/// anything else arrives.
pub const TAIL: usize = 30;

/// The rows one older page brings when the thread scrolls up (`chatBefore`).
pub const BEFORE: usize = 40;

/// The history endpoint's own cap on one page.
const PAGE_MAX: usize = 200;

/// One delta request's page size (the server's default).
const DELTA_LIMIT: usize = 500;

/// The sync record's key for one conversation.
pub fn sync_key(chat_id: &str) -> String {
    format!("chat/{chat_id}/sync")
}

/// Where one conversation stands with the account, kept under
/// [`sync_key`].
///
/// The document itself (`chat/<id>`) holds what the thread draws: its meta and
/// the rows whose bodies are on this device. This holds the rest — the revision
/// they are based on, the conversation's full order of ids (which outlives the
/// rows: a chat can know its order while holding only the newest page of it),
/// and what this device changed that the account has not taken yet.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSync {
    /// The account's revision this copy's rows, order and meta are based on.
    /// Zero until the account has taken anything of this chat.
    #[serde(default)]
    pub rev: i64,
    /// The account's order revision: bumped only when the order changes.
    #[serde(default)]
    pub order_rev: i64,
    /// The full order of this conversation is known here — from a window, a
    /// delta, a push answer or a local write. False for a chat only the
    /// account's list has named so far.
    #[serde(default)]
    pub ordered: bool,
    /// Every live message id, in transcript order. Empty until `ordered`.
    #[serde(default)]
    pub order: Vec<String>,
    /// The meta changed here and the account has not taken it yet.
    #[serde(default)]
    pub dirty_meta: bool,
    /// The order changed here and the account has not taken it yet.
    #[serde(default)]
    pub dirty_order: bool,
    /// Rows added or changed here since the last push, by id.
    #[serde(default)]
    pub dirty_rows: BTreeMap<String, i64>,
    /// Rows removed here since the last push.
    #[serde(default)]
    pub removed: BTreeSet<String>,
}

impl ChatSync {
    /// A conversation this device wrote: its own rows are the whole order.
    pub fn local(chat: &Chat) -> Self {
        Self {
            ordered: true,
            order: chat.messages.iter().map(|message| message.id.clone()).collect(),
            ..Self::default()
        }
    }

    /// Something here the account has not been told about.
    pub fn pending(&self) -> bool {
        self.dirty_meta
            || self.dirty_order
            || !self.dirty_rows.is_empty()
            || !self.removed.is_empty()
    }
}

/// One conversation as this device holds it: its document and its standing
/// with the account.
#[derive(Clone, Debug)]
pub struct ChatState {
    pub chat: Chat,
    pub sync: ChatSync,
}

/// What applying an account answer did: whether anything changed, and the
/// event that told the page.
#[derive(Clone, Debug)]
pub struct Applied {
    pub changed: bool,
    pub event: Value,
}

impl Applied {
    fn nothing() -> Self {
        Self {
            changed: false,
            event: Value::Null,
        }
    }
}

// ---- the canonical bytes -------------------------------------------------

/// One message as the bytes every device and the account hash: the message's
/// JSON with object keys sorted lexicographically, compact (`serde_json`'s
/// value map is a sorted map, so a value's own text is already canonical).
pub fn canonical_message(message: &Message) -> String {
    serde_json::to_value(message)
        .ok()
        .and_then(|value| serde_json::to_string(&value).ok())
        .unwrap_or_default()
}

/// A lowercase hex sha256 digest.
pub fn sha256_hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for byte in digest {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// The conversation's manifest: sha256 over `id:sha256(body)` and a newline
/// for every id in order — the hash the account computes, so equal manifests
/// mean there is nothing to send or fetch for the chat. `None` when a listed id
/// has no body here.
pub fn manifest(order: &[String], rows: &[Message]) -> Option<String> {
    let by_id: HashMap<&str, &Message> = rows.iter().map(|message| (message.id.as_str(), message)).collect();
    let mut text = String::new();
    for id in order {
        let message = by_id.get(id.as_str())?;
        text.push_str(id);
        text.push(':');
        text.push_str(&sha256_hex(canonical_message(message).as_bytes()));
        text.push('\n');
    }
    Some(sha256_hex(text.as_bytes()))
}

// ---- the sync record ----------------------------------------------------

pub async fn load_sync(backend: &dyn Backend, chat_id: &str) -> Result<Option<ChatSync>, String> {
    Ok(backend
        .load(&sync_key(chat_id))
        .await?
        .and_then(|value| serde_json::from_value(value).ok()))
}

pub async fn save_sync(backend: &dyn Backend, chat_id: &str, sync: &ChatSync) -> Result<(), String> {
    let document = serde_json::to_value(sync).map_err(|error| error.to_string())?;
    backend.save(&sync_key(chat_id), &document).await
}

/// One conversation as this device holds it, or `None` when it has no rows
/// here (a chat only the account's list has named, or one it never heard of).
pub async fn state(backend: &dyn Backend, chat_id: &str) -> Result<Option<ChatState>, String> {
    let Some(chat) = chats::load(backend, chat_id).await? else {
        return Ok(None);
    };
    let sync = match load_sync(backend, chat_id).await? {
        Some(sync) => sync,
        // A conversation written before rows existed (or saved straight to its
        // document): its own rows are its order, and the account has no
        // revision for it here yet. The first v2 sync reconciles it by its
        // manifest (`sync.rs`).
        None => ChatSync::local(&chat),
    };
    Ok(Some(ChatState { chat, sync }))
}

/// Puts a conversation in the index.
async fn upsert_index(backend: &dyn Backend, chat: &Chat) -> Result<(), String> {
    let mut index = chats::index(backend).await?;
    if chats::upsert(&mut index, chat) {
        chats::save_index(backend, &index).await?;
    }
    Ok(())
}

// ---- the event the page draws -------------------------------------------

/// The payload of a `rows` event: only the rows, removed ids, order and meta
/// that changed, so an open window merges them in place and never reloads the
/// conversation.
pub fn rows_event(
    chat_id: &str,
    rows: &[Message],
    removed: &[String],
    order: Option<&Vec<String>>,
    meta: Option<&ChatMeta>,
) -> Value {
    let mut event = json!({
        "kind": "rows",
        "chatId": chat_id,
        "rows": rows
            .iter()
            .map(|message| serde_json::to_value(message).unwrap_or(Value::Null))
            .collect::<Vec<_>>(),
        "removed": removed,
    });
    if let Some(order) = order {
        event["order"] = json!(order);
    }
    if let Some(meta) = meta {
        // The sidebar row the page draws, the same shape the `chat` event has.
        event["meta"] = crate::store::meta_row(meta);
    }
    event
}

// ---- a change made on this device ---------------------------------------

/// Save a conversation this device changed, and tell the page what changed.
///
/// `before` is the conversation as it was stored (its document and its sync
/// record) and `next` is the document after the change. Only what differs
/// travels: the rows added or changed, the ids removed, a new order, and a
/// changed meta. The account hears about them on the next push (`sync.rs`).
pub async fn commit(backend: &dyn Backend, before: &ChatState, next: &Chat) -> Result<Value, String> {
    let now = crate::now_ms();
    let mut sync = before.sync.clone();

    let meta_changed = serde_json::to_value(&before.chat.meta).ok() != serde_json::to_value(&next.meta).ok();
    if meta_changed {
        sync.dirty_meta = true;
    }

    // Rows added or changed, compared by their canonical bytes.
    let old: HashMap<&str, String> = before
        .chat
        .messages
        .iter()
        .map(|message| (message.id.as_str(), canonical_message(message)))
        .collect();
    let mut present: HashSet<&str> = HashSet::new();
    let mut changed: Vec<Message> = Vec::new();
    for message in &next.messages {
        present.insert(message.id.as_str());
        let body = canonical_message(message);
        if old.get(message.id.as_str()) != Some(&body) {
            sync.dirty_rows.insert(message.id.clone(), now);
            changed.push(message.clone());
        }
    }

    // Rows this device removed. A row that was only ever local (still waiting
    // to be pushed) goes quietly; one the account has is a removal to send.
    let mut removed: Vec<String> = Vec::new();
    let mut removed_set: HashSet<&str> = HashSet::new();
    for message in &before.chat.messages {
        if present.contains(message.id.as_str()) {
            continue;
        }
        if sync.dirty_rows.remove(&message.id).is_none() && crate::store::safe_id(&message.id) {
            sync.removed.insert(message.id.clone());
        }
        removed.push(message.id.clone());
        removed_set.insert(message.id.as_str());
    }

    // The order: the one this device knows, without the ids removed here, with
    // any new id appended in the document's order.
    let mut order = if sync.ordered { sync.order.clone() } else { Vec::new() };
    order.retain(|id| !removed_set.contains(id.as_str()));
    for message in &next.messages {
        if !order.iter().any(|id| id == &message.id) {
            order.push(message.id.clone());
        }
    }
    let order_changed = order != sync.order;
    if order_changed {
        sync.dirty_order = true;
    }
    sync.order = order;
    sync.ordered = true;

    chats::save(backend, next).await?;
    save_sync(backend, next.id(), &sync).await?;

    let event = rows_event(
        next.id(),
        &changed,
        &removed,
        Some(&sync.order),
        Some(&next.meta),
    );
    backend.emit(&event);
    Ok(event)
}

/// Queue the whole conversation for the account: its meta, its order and every
/// row. Used when the migration finds the account's copy of a chat this device
/// already held is not the same one.
pub async fn mark_all_dirty(backend: &dyn Backend, chat: &Chat) -> Result<ChatSync, String> {
    let now = crate::now_ms();
    let mut sync = match load_sync(backend, chat.id()).await? {
        Some(sync) => sync,
        None => ChatSync::local(chat),
    };
    sync.ordered = true;
    sync.order = chat.messages.iter().map(|message| message.id.clone()).collect();
    sync.dirty_meta = true;
    sync.dirty_order = true;
    sync.dirty_rows = chat
        .messages
        .iter()
        .map(|message| (message.id.clone(), now))
        .collect();
    sync.removed.clear();
    save_sync(backend, chat.id(), &sync).await?;
    Ok(sync)
}

/// The account deleted a conversation (or no longer has it): forget its
/// documents and tell the page, which drops the row and the open thread.
pub async fn forget(backend: &dyn Backend, chat_id: &str) -> Result<(), String> {
    chats::delete_doc(backend, chat_id).await?;
    backend.emit(&json!({ "kind": "chat_deleted", "chatId": chat_id }));
    Ok(())
}

/// The account's meta for a chat this device holds: the local copy follows it
/// unless the meta has changes of its own waiting to be pushed.
pub async fn meta_from_account(backend: &dyn Backend, chat_id: &str, meta: &ChatMeta) -> Result<bool, String> {
    let Some(mut state) = state(backend, chat_id).await? else {
        return Ok(false);
    };
    if state.sync.dirty_meta || &state.chat.meta == meta {
        return Ok(false);
    }
    state.chat.meta = meta.clone();
    chats::save_doc(backend, &state.chat).await?;
    backend.emit(&rows_event(chat_id, &[], &[], None, Some(&state.chat.meta)));
    Ok(true)
}

// ---- the account's answers ----------------------------------------------

/// A delta answer: the rows, order, meta and revision the account holds now.
#[derive(Clone, Debug, Default)]
pub struct Delta {
    pub rev: i64,
    pub order_rev: i64,
    /// Present when the order moved past the `orev` of the request.
    pub order: Option<Vec<String>>,
    pub upserts: Vec<Message>,
    pub removed: Vec<String>,
    pub meta: Option<ChatMeta>,
}

impl Delta {
    /// A `messages?since=` answer, or a push result (the same fields under the
    /// same names).
    pub fn from_value(value: &Value) -> Self {
        let list = |key: &str| value.get(key).filter(|item| !item.is_null()).cloned();
        Self {
            rev: value.get("rev").and_then(Value::as_i64).unwrap_or(0),
            order_rev: value.get("orderRev").and_then(Value::as_i64).unwrap_or(0),
            order: list("order").and_then(|order| serde_json::from_value(order).ok()),
            upserts: list("upserts")
                .and_then(|rows| serde_json::from_value(rows).ok())
                .unwrap_or_default(),
            removed: list("removed")
                .and_then(|rows| serde_json::from_value(rows).ok())
                .unwrap_or_default(),
            meta: list("meta").and_then(|meta| serde_json::from_value(meta).ok()),
        }
    }
}

/// Apply a delta from the account: rows changed since this copy's revision, the
/// ids it removed, the order when it moved, the meta, the new revision.
///
/// Rows changed here and not pushed yet are never overwritten, and a local
/// order the account has not heard of keeps its rows at the end.
pub async fn apply_delta(backend: &dyn Backend, state: &mut ChatState, delta: &Delta) -> Result<Applied, String> {
    let chat_id = state.chat.id().to_string();
    let was_rev = (state.sync.rev, state.sync.order_rev);
    let mut meta_changed = false;
    let mut changed_rows: Vec<Message> = Vec::new();
    let mut removed_out: Vec<String> = Vec::new();
    let mut order_out: Option<Vec<String>> = None;

    if let Some(meta) = delta.meta.as_ref() {
        if !state.sync.dirty_meta && &state.chat.meta != meta {
            state.chat.meta = meta.clone();
            meta_changed = true;
        }
    }

    if let Some(order) = delta.order.as_ref() {
        let mut next_order = order.clone();
        if state.sync.dirty_order && state.sync.ordered {
            // Local unsent order changes stay: rows this device wrote that the
            // account has not heard of yet keep their place at the end, and the
            // next push merges both sides.
            let known: HashSet<&String> = next_order.iter().collect();
            let local: Vec<String> = state
                .sync
                .order
                .iter()
                .filter(|id| !known.contains(id))
                .cloned()
                .collect();
            next_order.extend(local);
        } else {
            state.sync.dirty_order = false;
        }
        if next_order != state.sync.order {
            order_out = Some(next_order.clone());
        }
        state.sync.order = next_order;
        state.sync.ordered = true;
        state.sync.order_rev = delta.order_rev;
    } else if delta.order_rev > state.sync.order_rev {
        state.sync.order_rev = delta.order_rev;
    }

    let mut by_id: BTreeMap<String, Message> = state
        .chat
        .messages
        .iter()
        .cloned()
        .map(|message| (message.id.clone(), message))
        .collect();
    let doc_order: Vec<String> = state.chat.messages.iter().map(|message| message.id.clone()).collect();

    for message in &delta.upserts {
        if state.sync.dirty_rows.contains_key(&message.id) {
            // Changed here and not pushed yet: the local copy stays.
            continue;
        }
        match by_id.get(&message.id) {
            Some(existing) if canonical_message(existing) == canonical_message(message) => {}
            _ => {
                by_id.insert(message.id.clone(), message.clone());
                changed_rows.push(message.clone());
            }
        }
    }

    for rid in &delta.removed {
        if state.sync.dirty_rows.contains_key(rid) {
            // This device's own unsent change keeps the row; the push settles it.
            continue;
        }
        state.sync.removed.remove(rid);
        if by_id.remove(rid).is_some() {
            removed_out.push(rid.clone());
        }
        if state.sync.order.iter().any(|id| id == rid) {
            state.sync.order.retain(|id| id != rid);
            order_out = Some(state.sync.order.clone());
        }
    }

    // Any row the delta brought that the order does not name is appended, so it
    // is never invisible.
    if state.sync.ordered {
        for message in &delta.upserts {
            if !by_id.contains_key(&message.id) {
                continue;
            }
            if !state.sync.order.iter().any(|id| id == &message.id) {
                state.sync.order.push(message.id.clone());
                order_out = Some(state.sync.order.clone());
            }
        }
    }

    // The document's rows, in order.
    let mut messages: Vec<Message> = Vec::with_capacity(by_id.len());
    let mut used: HashSet<String> = HashSet::new();
    if state.sync.ordered {
        for id in &state.sync.order {
            if let Some(message) = by_id.get(id) {
                if used.insert(id.clone()) {
                    messages.push(message.clone());
                }
            }
        }
    } else {
        for id in &doc_order {
            if let Some(message) = by_id.get(id) {
                if used.insert(id.clone()) {
                    messages.push(message.clone());
                }
            }
        }
    }
    for (id, message) in &by_id {
        if used.insert(id.clone()) {
            messages.push(message.clone());
        }
    }
    state.chat.messages = messages;
    state.sync.rev = state.sync.rev.max(delta.rev);

    // The revision moving is a change to keep even when no row, order or meta
    // moved here: it is what the next push is based on.
    let moved = (state.sync.rev, state.sync.order_rev) != was_rev;
    let visible = meta_changed || !changed_rows.is_empty() || !removed_out.is_empty() || order_out.is_some();
    if !visible && !moved {
        return Ok(Applied::nothing());
    }
    if visible {
        chats::save_doc(backend, &state.chat).await?;
    }
    save_sync(backend, &chat_id, &state.sync).await?;
    if meta_changed {
        upsert_index(backend, &state.chat).await?;
    }
    if !visible {
        return Ok(Applied::nothing());
    }
    let event = rows_event(
        &chat_id,
        &changed_rows,
        &removed_out,
        order_out.as_ref(),
        meta_changed.then_some(&state.chat.meta),
    );
    backend.emit(&event);
    Ok(Applied {
        changed: true,
        event,
    })
}

/// Adopt a window answer: the conversation's full order, the rows of the slice
/// the account sent, its meta and where it stands. Answers both the tail of a
/// chat opened for the first time here and the pages before a message.
pub async fn apply_window(backend: &dyn Backend, chat_id: &str, value: &Value) -> Result<Applied, String> {
    let rev = value.get("rev").and_then(Value::as_i64).unwrap_or(0);
    let order_rev = value.get("orderRev").and_then(Value::as_i64).unwrap_or(0);
    let meta: Option<ChatMeta> = value
        .get("meta")
        .filter(|meta| !meta.is_null())
        .and_then(|meta| serde_json::from_value(meta.clone()).ok());
    let order: Vec<String> = value
        .get("order")
        .filter(|order| !order.is_null())
        .and_then(|order| serde_json::from_value(order.clone()).ok())
        .unwrap_or_default();
    let rows: Vec<Message> = value
        .get("rows")
        .and_then(|rows| serde_json::from_value(rows.clone()).ok())
        .unwrap_or_default();

    let mut state = match state(backend, chat_id).await? {
        Some(state) => state,
        None => {
            let Some(meta) = meta.clone() else {
                return Err("A window needs a meta for a conversation this tab has not got.".into());
            };
            ChatState {
                chat: Chat {
                    meta,
                    messages: Vec::new(),
                },
                sync: ChatSync::default(),
            }
        }
    };
    let was_ordered = state.sync.ordered;
    let old_order = state.sync.order.clone();
    let old_meta = state.chat.meta.clone();
    let mut changed_rows: Vec<Message> = Vec::new();

    if let Some(meta) = meta.as_ref() {
        if !state.sync.dirty_meta && &state.chat.meta != meta {
            state.chat.meta = meta.clone();
        }
    }
    let mut by_id: BTreeMap<String, Message> = state
        .chat
        .messages
        .iter()
        .cloned()
        .map(|message| (message.id.clone(), message))
        .collect();
    for message in &rows {
        if state.sync.dirty_rows.contains_key(&message.id) {
            // Written here and not pushed yet: the local row is the newer one.
            continue;
        }
        match by_id.get(&message.id) {
            Some(existing) if canonical_message(existing) == canonical_message(message) => {}
            _ => {
                by_id.insert(message.id.clone(), message.clone());
                changed_rows.push(message.clone());
            }
        }
    }
    state.sync.order = order;
    state.sync.ordered = true;
    state.sync.order_rev = order_rev;
    state.sync.rev = state.sync.rev.max(rev);
    state.sync.dirty_order = false;

    let mut messages: Vec<Message> = Vec::with_capacity(by_id.len());
    let mut used: HashSet<String> = HashSet::new();
    for id in &state.sync.order {
        if let Some(message) = by_id.get(id) {
            if used.insert(id.clone()) {
                messages.push(message.clone());
            }
        }
    }
    for (id, message) in &by_id {
        if used.insert(id.clone()) {
            messages.push(message.clone());
        }
    }
    state.chat.messages = messages;

    let order_changed = !was_ordered || old_order != state.sync.order;
    let meta_changed = old_meta != state.chat.meta;
    let changed = order_changed || meta_changed || !changed_rows.is_empty();
    chats::save_doc(backend, &state.chat).await?;
    save_sync(backend, chat_id, &state.sync).await?;
    upsert_index(backend, &state.chat).await?;
    if !changed {
        return Ok(Applied::nothing());
    }
    let event = rows_event(
        chat_id,
        &changed_rows,
        &[],
        Some(&state.sync.order),
        Some(&state.chat.meta),
    );
    backend.emit(&event);
    Ok(Applied {
        changed: true,
        event,
    })
}

/// The message the service's error body carries, or a sentence naming the
/// status when it carries none.
pub fn http_error(status: u16, body: &Value) -> String {
    let message = body
        .get("error")
        .and_then(|error| error.get("message").or(Some(error)))
        .and_then(Value::as_str)
        .or_else(|| body.get("message").and_then(Value::as_str))
        .unwrap_or_default();
    if message.trim().is_empty() {
        format!("The service answered {status}.")
    } else {
        message.trim().to_string()
    }
}

async fn get(backend: &dyn Backend, path: String) -> Result<(u16, Value), String> {
    backend
        .http_status(HttpCall {
            method: "GET",
            path,
            body: None,
        })
        .await
}

// ---- opening a conversation ---------------------------------------------

/// A conversation as the page opens it: its meta and the newest page of rows
/// this device holds, answered without a request. `ordered: false` means only
/// the meta is here: the rows follow as a `rows` event ([`refresh`]).
pub async fn view(backend: &dyn Backend, chat_id: &str) -> Result<Value, String> {
    match state(backend, chat_id).await? {
        Some(state) => Ok(view_of(&state, TAIL)),
        None => {
            // No rows here: the account's list may still have named it.
            let index = chats::index(backend).await?;
            match index.iter().find(|entry| entry.id() == chat_id) {
                Some(entry) => Ok(json!({
                    "chatId": chat_id,
                    "meta": crate::store::meta_row(&entry.meta),
                    "messages": [],
                    "hasMoreBefore": true,
                    "rev": 0,
                    "orderRev": 0,
                    "ordered": false,
                    "model": entry.meta.model,
                })),
                None => Ok(json!({
                    "chatId": chat_id,
                    "meta": Value::Null,
                    "messages": [],
                    "hasMoreBefore": false,
                    "rev": 0,
                    "orderRev": 0,
                    "ordered": false,
                    "model": Value::Null,
                })),
            }
        }
    }
}

/// The view of a conversation this device holds: its meta, the newest `limit`
/// rows of its order and whether older history sits above them.
pub fn view_of(state: &ChatState, limit: usize) -> Value {
    let (messages, has_more_before) = if state.sync.ordered {
        let order = &state.sync.order;
        let start = order.len().saturating_sub(limit);
        let by_id: HashMap<&str, &Message> = state
            .chat
            .messages
            .iter()
            .map(|message| (message.id.as_str(), message))
            .collect();
        let rows: Vec<Value> = order[start..]
            .iter()
            .filter_map(|id| by_id.get(id.as_str()))
            .map(|message| serde_json::to_value(message).unwrap_or(Value::Null))
            .collect();
        (rows, start > 0)
    } else {
        (Vec::new(), true)
    };
    json!({
        "chatId": state.chat.id(),
        "meta": crate::store::meta_row(&state.chat.meta),
        "messages": messages,
        "hasMoreBefore": has_more_before,
        "rev": state.sync.rev,
        "orderRev": state.sync.order_rev,
        "ordered": state.sync.ordered,
        "model": state.chat.meta.model,
    })
}

/// How many ids of the order this device holds a body for, and how many there
/// are in all.
pub fn loaded_count(state: &ChatState) -> (usize, usize) {
    let have: HashSet<&str> = state.chat.messages.iter().map(|message| message.id.as_str()).collect();
    let loaded = state.sync.order.iter().filter(|id| have.contains(id.as_str())).count();
    (loaded, state.sync.order.len())
}

/// Every id of the conversation's order has its row on this device.
pub fn complete(state: &ChatState) -> bool {
    let (loaded, total) = loaded_count(state);
    state.sync.ordered && loaded >= total
}

/// The id right after the newest ordered message whose body is not here: where
/// a history fetch anchors to fill the hole. `None` when every id has its row,
/// or the missing ones sit at the very end of the order and nothing older can
/// be fetched (the desktop's `chatdb::fill_anchor`).
pub fn fill_anchor(state: &ChatState) -> Option<String> {
    let have: HashSet<&str> = state.chat.messages.iter().map(|message| message.id.as_str()).collect();
    let missing = state.sync.order.iter().rposition(|id| !have.contains(id.as_str()))?;
    state.sync.order.get(missing + 1).cloned()
}

// ---- the network: window, delta, history ---------------------------------

/// Bring a conversation's local copy up to the account: the tail window when
/// this device only holds its meta, otherwise the delta since its revision.
/// Announces what changed as a `rows` event.
pub async fn refresh(backend: &dyn Backend, chat_id: &str) -> Result<bool, String> {
    if backend.token().is_none() {
        return Ok(false);
    }
    match state(backend, chat_id).await? {
        Some(state) if state.sync.ordered => {
            let (rev, order_rev) = (state.sync.rev, state.sync.order_rev);
            pull_delta(backend, chat_id, rev, order_rev).await
        }
        _ => fetch_window(backend, chat_id).await,
    }
}

/// Fetch a conversation's tail window and adopt its order. Returns whether
/// anything local changed.
pub async fn fetch_window(backend: &dyn Backend, chat_id: &str) -> Result<bool, String> {
    let (status, body) = get(backend, format!("/api/sync/v2/chats/{chat_id}/window?limit={TAIL}")).await?;
    if status == 404 {
        // The account has no such conversation (yet): one created here and not
        // pushed yet is fine; one it used to have was deleted elsewhere.
        let local = state(backend, chat_id).await?.map(|state| state.sync.rev).unwrap_or(0);
        if local > 0 {
            forget(backend, chat_id).await?;
            let mut index = chats::index(backend).await?;
            if chats::remove(&mut index, chat_id) {
                chats::save_index(backend, &index).await?;
            }
        }
        return Ok(false);
    }
    if status != 200 {
        return Err(http_error(status, &body));
    }
    let applied = apply_window(backend, chat_id, &body).await?;
    Ok(applied.changed)
}

/// Pull a conversation's rows changed since `since` and apply them, page by
/// page while the account says there is more.
pub async fn pull_delta(backend: &dyn Backend, chat_id: &str, since: i64, orev: i64) -> Result<bool, String> {
    let mut rev = since;
    let mut order_rev = orev;
    let mut changed = false;
    let mut guard = 0;
    loop {
        let (status, body) = get(
            backend,
            format!("/api/sync/v2/chats/{chat_id}/messages?since={rev}&orev={order_rev}&limit={DELTA_LIMIT}"),
        )
        .await?;
        if status == 404 {
            let local = state(backend, chat_id).await?.map(|state| state.sync.rev).unwrap_or(0);
            if local > 0 {
                forget(backend, chat_id).await?;
                let mut index = chats::index(backend).await?;
                if chats::remove(&mut index, chat_id) {
                    chats::save_index(backend, &index).await?;
                }
            }
            return Ok(changed || local > 0);
        }
        if status != 200 {
            return Err(http_error(status, &body));
        }
        let next_rev = body.get("rev").and_then(Value::as_i64).unwrap_or(rev);
        let next_orev = body.get("orderRev").and_then(Value::as_i64).unwrap_or(order_rev);
        let Some(mut state) = state(backend, chat_id).await? else {
            return Ok(changed);
        };
        if next_rev < state.sync.rev {
            // An answer older than what this device already applied (a push
            // landed meanwhile): nothing to do.
            return Ok(changed);
        }
        let delta = Delta::from_value(&body);
        let applied = apply_delta(backend, &mut state, &delta).await?;
        changed |= applied.changed;
        let more = body.get("hasMore").and_then(Value::as_bool).unwrap_or(false) && next_rev > rev;
        if more {
            rev = next_rev;
            order_rev = next_orev;
            guard += 1;
            if guard > 200 {
                break;
            }
            continue;
        }
        break;
    }
    Ok(changed)
}

/// A page of older history directly before `before_id`, in order, and whether
/// there is older history above it. Answered from this device when it holds
/// every row of the slice, otherwise from the account's history endpoint (and
/// kept here).
pub async fn before(backend: &dyn Backend, chat_id: &str, before_id: &str, limit: usize) -> Result<Value, String> {
    let limit = limit.clamp(1, PAGE_MAX);
    let Some(state) = state(backend, chat_id).await? else {
        return Err("That conversation is not in this tab.".into());
    };
    if !state.sync.ordered {
        return Err("stale_window".into());
    }
    let Some(at) = state.sync.order.iter().position(|id| id == before_id) else {
        return Err("stale_window".into());
    };
    let start = at.saturating_sub(limit);
    let slice: Vec<&String> = state.sync.order[start..at].iter().collect();
    let by_id: HashMap<&str, &Message> = state
        .chat
        .messages
        .iter()
        .map(|message| (message.id.as_str(), message))
        .collect();
    let local: Vec<&Message> = slice.iter().filter_map(|id| by_id.get(id.as_str()).copied()).collect();
    if local.len() == slice.len() {
        return Ok(json!({
            "messages": local
                .iter()
                .map(|message| serde_json::to_value(message).unwrap_or(Value::Null))
                .collect::<Vec<_>>(),
            "hasMoreBefore": start > 0,
        }));
    }
    // Some rows of the page only the account has: ask it, and keep what it gives.
    if backend.token().is_none() {
        return Err("Sign in to read older messages.".into());
    }
    let (status, body) = get(
        backend,
        format!("/api/sync/v2/chats/{chat_id}/window?before={before_id}&limit={limit}"),
    )
    .await?;
    if status == 409 {
        return Err("stale_window".into());
    }
    if status != 200 {
        return Err(http_error(status, &body));
    }
    let rows: Vec<Value> = body
        .get("rows")
        .and_then(|rows| rows.as_array().cloned())
        .unwrap_or_default();
    let has_more_before = body.get("hasMoreBefore").and_then(Value::as_bool).unwrap_or(false);
    // The answer may also carry a newer order, meta or revision: adopt them,
    // and keep the rows.
    let _ = apply_window(backend, chat_id, &body).await?;
    Ok(json!({ "messages": rows, "hasMoreBefore": has_more_before }))
}

/// Every row of the conversation is on this device: a turn replays the
/// transcript from here. Fetches what is missing from the account — the tail
/// when the order is not known yet, then the pages before it.
pub async fn ensure_complete(backend: &dyn Backend, chat_id: &str) -> Result<(), String> {
    const LOADING: &str = "This conversation is still loading and you are not signed in.";
    match state(backend, chat_id).await? {
        Some(state) if state.sync.ordered && complete(&state) => return Ok(()),
        Some(state) => {
            if backend.token().is_none() {
                return Err(LOADING.into());
            }
            if !state.sync.ordered {
                fetch_window(backend, chat_id).await?;
            }
        }
        None => {
            // No rows here: the account's list may have named it, or this tab
            // has never heard of it (a conversation a turn is starting).
            let known = chats::index(backend).await?.iter().any(|entry| entry.id() == chat_id);
            if !known {
                return Ok(());
            }
            if backend.token().is_none() {
                return Err(LOADING.into());
            }
            fetch_window(backend, chat_id).await?;
        }
    }
    let mut guard = 0;
    loop {
        let Some(local) = state(backend, chat_id).await? else {
            return Err("This conversation could not be loaded completely.".into());
        };
        if local.sync.ordered && complete(&local) {
            return Ok(());
        }
        let Some(anchor) = fill_anchor(&local) else {
            return Err("This conversation could not be loaded completely.".into());
        };
        let (loaded, _) = loaded_count(&local);
        let (status, body) = get(
            backend,
            format!("/api/sync/v2/chats/{chat_id}/window?before={anchor}&limit={PAGE_MAX}"),
        )
        .await?;
        if status == 409 {
            return Err("stale_window".into());
        }
        if status != 200 {
            return Err(http_error(status, &body));
        }
        let _ = apply_window(backend, chat_id, &body).await?;
        let loaded_after = state(backend, chat_id)
            .await?
            .map(|after| loaded_count(&after).0)
            .unwrap_or(0);
        guard += 1;
        if loaded_after <= loaded || guard > 500 {
            return Err("This conversation could not be loaded completely.".into());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(id: &str, role: &str, content: &str) -> Message {
        Message {
            id: id.into(),
            role: role.into(),
            content: content.into(),
            created_at: 10,
            status: "complete".into(),
            ..Default::default()
        }
    }

    fn chat(id: &str, rows: Vec<Message>) -> Chat {
        let mut chat = Chat::new(id);
        chat.messages = rows;
        chat
    }

    #[test]
    fn the_canonical_body_sorts_its_keys_and_is_compact() {
        let row = message("m_1", "user", "hi");
        let body = canonical_message(&row);
        // Compact, keys in lexicographic order — the bytes the account hashes.
        assert!(
            body.starts_with(r#"{"content":"hi","createdAt":10,"id":"m_1","role":"user""#),
            "{body}"
        );
        assert!(!body.contains(": "), "compact: {body}");
        assert!(body.contains(r#""status":"complete""#), "{body}");
        // Absent optional fields are absent, so two devices hash one body alike.
        assert!(!body.contains("reasoning"), "{body}");
        assert!(!body.contains("hidden"), "{body}");
    }

    #[test]
    fn the_manifest_covers_every_id_of_the_order_in_order() {
        let rows = vec![message("m_1", "user", "hi"), message("m_2", "assistant", "hello")];
        let order = vec!["m_1".to_string(), "m_2".to_string()];
        let first = manifest(&order, &rows).expect("a manifest");
        assert_eq!(first.len(), 64);
        // The same rows in the same order hash alike.
        assert_eq!(manifest(&order, &rows.clone()), Some(first.clone()));
        // A different order, a changed body or a missing row is a different conversation.
        let swapped = vec!["m_2".to_string(), "m_1".to_string()];
        assert_ne!(manifest(&swapped, &rows), Some(first.clone()));
        let mut edited = rows.clone();
        edited[0].content = "hello!".into();
        assert_ne!(manifest(&order, &edited), Some(first.clone()));
        assert_eq!(manifest(&order, &rows[..1]), None);
    }

    #[test]
    fn the_manifest_matches_the_account_services_own_hash() {
        // The values `server/sync.mjs` computes for these two rows with its
        // own `canonicalJson` / `messageDigest` / `manifestHash` (node 22):
        // a row this tab hashes must be the row the account recognises, or the
        // hand-over from whole documents would re-upload every conversation.
        let first = message("m_1", "user", "hi");
        assert_eq!(
            canonical_message(&first),
            r#"{"content":"hi","createdAt":10,"id":"m_1","role":"user","status":"complete"}"#
        );
        let mut second = message("m_2", "assistant", "done");
        second.created_at = 20;
        second.tool_calls = Some(serde_json::json!([
            { "id": "c1", "name": "execute_code", "arguments": r#"{"a":1}"# }
        ]));
        assert_eq!(
            canonical_message(&second),
            r#"{"content":"done","createdAt":20,"id":"m_2","role":"assistant","status":"complete","toolCalls":[{"arguments":"{\"a\":1}","id":"c1","name":"execute_code"}]}"#
        );
        let order = vec!["m_1".to_string(), "m_2".to_string()];
        assert_eq!(
            manifest(&order, &[first.clone(), second]).as_deref(),
            Some("8d33ce80419275486df917e34bb5d1683d1e8ccc22814ddd8ad0422e0a41daf1")
        );
        assert_eq!(
            manifest(&order[..1], &[first]).as_deref(),
            Some("70efb36e4c2c36bd6cf0a2921855792b9ae1d2b3410dbf0bb1dffe6b1418b851")
        );
    }

    #[test]
    fn the_manifest_is_sha256_over_id_digest_lines() {
        let row = message("m_1", "user", "hi");
        let order = vec!["m_1".to_string()];
        let expected = sha256_hex(
            format!("m_1:{}\n", sha256_hex(canonical_message(&row).as_bytes())).as_bytes(),
        );
        assert_eq!(manifest(&order, &[row]), Some(expected));
    }

    #[test]
    fn a_local_state_counts_the_rows_it_holds_of_its_order() {
        let state = ChatState {
            chat: chat("chat_1", vec![message("m_3", "user", "c")]),
            sync: ChatSync {
                ordered: true,
                order: vec!["m_1".into(), "m_2".into(), "m_3".into()],
                ..Default::default()
            },
        };
        assert_eq!(loaded_count(&state), (1, 3));
        assert!(!complete(&state));
        // The newest hole is m_2, so a page anchored at m_3 fills it.
        assert_eq!(fill_anchor(&state).as_deref(), Some("m_3"));
        let full = ChatState {
            chat: chat("chat_1", vec![message("m_1", "user", "a"), message("m_2", "assistant", "b")]),
            sync: ChatSync {
                ordered: true,
                order: vec!["m_1".into(), "m_2".into()],
                ..Default::default()
            },
        };
        assert!(complete(&full));
        assert_eq!(fill_anchor(&full), None);
    }

    #[test]
    fn the_view_is_the_newest_page_of_the_order() {
        let rows: Vec<Message> = (0..40)
            .map(|index| message(&format!("m_{index:02}"), "user", "x"))
            .collect();
        let state = ChatState {
            chat: chat("chat_1", rows.clone()),
            sync: ChatSync {
                ordered: true,
                order: rows.iter().map(|message| message.id.clone()).collect(),
                rev: 4,
                order_rev: 2,
                ..Default::default()
            },
        };
        let view = view_of(&state, TAIL);
        assert_eq!(view["messages"].as_array().unwrap().len(), TAIL);
        assert_eq!(view["messages"][0]["id"], "m_10");
        assert_eq!(view["hasMoreBefore"], true);
        assert_eq!(view["ordered"], true);
        assert_eq!(view["rev"], 4);
        assert_eq!(view["orderRev"], 2);
        assert_eq!(view["meta"]["id"], "chat_1");

        // A chat whose rows are not here yet says so instead of pretending it is empty.
        let stub = ChatState {
            chat: Chat::new("chat_2"),
            sync: ChatSync::default(),
        };
        let view = view_of(&stub, TAIL);
        assert_eq!(view["messages"].as_array().unwrap().len(), 0);
        assert_eq!(view["ordered"], false);
        assert_eq!(view["hasMoreBefore"], true);
    }
}
