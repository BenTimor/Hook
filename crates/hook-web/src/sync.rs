//! What a tab shares with the account, and how two copies of a conversation
//! become one.
//!
//! A tab is a sign-in-able product, not a scratchpad: a conversation begun on a
//! phone continues here, and one begun here is on the desktop tonight. That is
//! the desktop's contract (crates/hook-core/src/sync.rs, server/sync.mjs),
//! and a tab keeps it with the same rules — because the rules are what make two
//! devices safe, not the language they are written in:
//!
//! 1. **The server merges, the client never does.** A push sends what changed
//!    here — rows, meta, order — and takes back whatever the account decided,
//!    including a newer copy some other device wrote while this one was offline.
//! 2. **A conversation is rows.** The feed (`/api/sync/v2/changes`) carries a
//!    chat's meta, revision and manifest and never its messages; rows move in
//!    deltas for the one chat on screen (`/api/sync/v2/chats/:id/messages`) and
//!    in windows (`…/window`) when a chat is opened for the first time here.
//!    A closed conversation costs one meta in the list.
//! 3. **A delete is a tombstone, not an absence.** Without one the next pull puts
//!    the conversation back, which is how a deletion used to undo itself.
//! 4. **Off means off.** Signed out, or with the account's sync switch off, this
//!    module does nothing at all — no request, no cursor, no error in the way.
//!
//! The per-chat bookkeeping — which revision a copy is based on, its order, the
//! rows it changed and has not pushed — lives in `rows.rs`, beside the document
//! it is about. This module is the protocol: the feed, the push, the one-time
//! hand-over from whole documents, and the account's own settings.
//!
//! The account also owns two settings a tab draws: advanced mode (a preference
//! every product shares) and the personal endpoint (a key the account keeps
//! encrypted so a phone can use it without it being typed twice). Both are read
//! here for the same reason: they are the account's answer, not this tab's.

use std::collections::BTreeMap;
use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::host::{Backend, HttpCall};
use crate::memory::{self, Entry, Memory};
use crate::rows::{ChatState, ChatSync, Delta};
use crate::store::{Chat, ChatMeta, Endpoint, Settings, CHATS_KEY, SETTINGS_KEY};

/// Where the cursor and the unsent changes live.
pub const SYNC_KEY: &str = "sync";

/// How many conversations one push carries. The service takes 100; a tab sends
/// fewer because a page that has just signed in may have hundreds and a request
/// that big is a request that times out.
const PUSH_BATCH: usize = 20;

/// What has been shared, and what has not gone yet.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct SyncState {
    /// The account's sequence number: everything at or below it is applied here.
    #[serde(default)]
    pub cursor: i64,
    /// Conversations with changes this tab has not pushed yet. The detail of
    /// what changed is each chat's own `chat/<id>/sync` record; this is the
    /// queue, and the stamp is when it was queued.
    #[serde(default)]
    pub dirty: BTreeMap<String, i64>,
    /// Conversations deleted here and not yet told to the account.
    #[serde(default)]
    pub deleted: BTreeMap<String, i64>,
    /// Memory entries changed here, for the same reason.
    #[serde(default)]
    pub memory: BTreeMap<String, i64>,
    /// When the last cycle finished, so the page can say "synced a minute ago".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last: Option<i64>,
    /// The store layout this tab's conversations were last checked over: 0 is
    /// an unexamined copy from an older build (one document for every chat, a
    /// turn's rows possibly stored with an empty id), 1 is one document per
    /// conversation with `store::repair` run over each once.
    #[serde(default)]
    pub layout: u32,
    /// The one-time hand-over from whole-document sync to message rows has run:
    /// every conversation this device held then was compared with the account
    /// by its manifest (`reconcile`).
    #[serde(default)]
    pub reconciled: bool,
}

/// The current store layout; see `SyncState::layout`.
const LAYOUT: u32 = 1;

/// What one cycle did.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Report {
    pub pulled: usize,
    pub pushed: usize,
    pub deleted: usize,
    pub cursor: i64,
}

impl Report {
    pub fn changed(&self) -> bool {
        self.pulled > 0 || self.pushed > 0 || self.deleted > 0
    }
}

/// One device's copy of the account, for the length of a request.
pub struct Syncer<'a> {
    pub backend: &'a dyn Backend,
    /// The conversation open in the tab: the only one whose rows are followed.
    /// A closed conversation is a meta in the list until it is opened.
    pub open: Option<String>,
}

impl<'a> Syncer<'a> {
    /// Push what this tab changed, then take what the account has.
    ///
    /// Push first, and push before pulling, because the alternative loses work:
    /// a pull that lands first would overwrite the reply this tab wrote while it
    /// was offline with the older copy the account happens to hold.
    pub async fn run(&self, settings: &mut Settings) -> Result<Report, String> {
        let Some(token) = self.backend.token().filter(|token| !token.trim().is_empty()) else {
            // Signed out is not an error: a tab that never signs in is the whole
            // point of local-only.
            return Ok(Report::default());
        };
        // The account's switch is off: nothing leaves or arrives, and the tab
        // does not even ask. Turning it back on posts the preference first.
        if settings.cloud_sync == Some(false) {
            return Ok(Report::default());
        }
        let _ = token;
        let mut state = self.state().await?;
        // The index alone: one chat's messages are read only when that chat is
        // pushed, pulled as the open chat, or opened.
        let mut index = crate::chats::index(self.backend).await?;
        let mut report = Report {
            cursor: state.cursor,
            ..Default::default()
        };
        // A copy stored by an older build may still carry the engine's parsed
        // tool arguments, an empty title or a row with an empty id. One pass
        // over every conversation repairs it to the desktop's document and
        // queues it: the account has the old copy, and the desktop could not
        // read it until a push replaces it.
        if state.layout < LAYOUT {
            for entry in index.clone() {
                let Some(before) = crate::rows::state(self.backend, entry.id()).await? else {
                    continue;
                };
                let mut chat = before.chat.clone();
                if crate::store::repair(&mut chat) {
                    chat.touch();
                    crate::rows::commit(self.backend, &before, &chat).await?;
                    state.dirty.insert(chat.id().to_string(), chat.updated_at());
                    crate::chats::upsert(&mut index, &chat);
                }
            }
            state.layout = LAYOUT;
        }

        // The one-time hand-over from whole-document sync to rows.
        if !state.reconciled {
            self.reconcile(&mut state, &index).await?;
            state.reconciled = true;
        }

        self.push(&mut state, &mut index, &mut report).await?;
        self.pull(&mut state, &mut index, &mut report).await?;
        self.push_memory(&mut state).await?;
        self.account_settings(settings).await?;

        state.last = Some(crate::now_ms());
        report.cursor = state.cursor;
        crate::chats::save_index(self.backend, &index).await?;
        self.save_state(&state).await?;
        Ok(report)
    }

    // ---- the documents ----------------------------------------------------

    pub async fn state(&self) -> Result<SyncState, String> {
        Ok(self
            .backend
            .load(SYNC_KEY)
            .await?
            .and_then(|value| serde_json::from_value(value).ok())
            .unwrap_or_default())
    }

    pub async fn save_state(&self, state: &SyncState) -> Result<(), String> {
        let document = serde_json::to_value(state).map_err(|error| error.to_string())?;
        self.backend.save(SYNC_KEY, &document).await
    }

    /// Every conversation with its messages, for a caller reading the whole
    /// store (tests, the footprint). A cycle itself reads only what it needs.
    pub async fn chats(&self) -> Result<Vec<Chat>, String> {
        crate::chats::all(self.backend).await
    }

    // ---- the hand-over from whole documents -------------------------------

    /// The one-time hand-over from the whole-document sync to message rows.
    ///
    /// A conversation this device already holds but the account has no revision
    /// for (created before the change) is compared with the account by its
    /// manifest hash: equal means there is nothing to send or fetch for it (only
    /// meta that differs is uploaded); different means the account has to merge
    /// it, so the whole local conversation is queued against revision 0.
    async fn reconcile(&self, state: &mut SyncState, index: &[Chat]) -> Result<(), String> {
        let mut unsynced: Vec<ChatState> = Vec::new();
        for entry in index {
            let Some(chat) = crate::chats::load(self.backend, entry.id()).await? else {
                continue;
            };
            let sync = match crate::rows::load_sync(self.backend, entry.id()).await? {
                Some(sync) => sync,
                None => ChatSync::local(&chat),
            };
            if sync.rev == 0 {
                unsynced.push(ChatState { chat, sync });
            }
        }
        if unsynced.is_empty() {
            return Ok(());
        }
        // The account's side of every conversation it holds: one feed scan from
        // the beginning carries each chat's revision and manifest.
        let mut server: HashMap<String, (i64, i64, String, ChatMeta)> = HashMap::new();
        let mut cursor = 0i64;
        for _ in 0..500 {
            let answer = self
                .backend
                .http(HttpCall {
                    method: "GET",
                    path: format!("/api/sync/v2/changes?since={cursor}&limit=100"),
                    body: None,
                })
                .await?;
            let Some(changes) = answer.get("changes").and_then(Value::as_array) else {
                break;
            };
            for change in changes {
                let seq = change.get("seq").and_then(Value::as_i64).unwrap_or(cursor);
                cursor = cursor.max(seq);
                if change.get("kind").and_then(Value::as_str) != Some("chat") {
                    continue;
                }
                if change.get("deleted").and_then(Value::as_bool).unwrap_or(false) {
                    continue;
                }
                let Some(id) = change.get("id").and_then(Value::as_str) else {
                    continue;
                };
                let Some(meta) = change
                    .get("meta")
                    .filter(|meta| !meta.is_null())
                    .and_then(|meta| serde_json::from_value::<ChatMeta>(meta.clone()).ok())
                else {
                    continue;
                };
                let rev = change.get("rev").and_then(Value::as_i64).unwrap_or(0);
                let order_rev = change.get("orderRev").and_then(Value::as_i64).unwrap_or(0);
                let manifest = change
                    .get("manifest")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                server.insert(id.to_string(), (rev, order_rev, manifest, meta));
            }
            if answer.get("hasMore").and_then(Value::as_bool) != Some(true) {
                break;
            }
        }

        for mut local in unsynced {
            let id = local.chat.id().to_string();
            let order = if local.sync.ordered {
                local.sync.order.clone()
            } else {
                local.chat.messages.iter().map(|message| message.id.clone()).collect()
            };
            let mine = crate::rows::manifest(&order, &local.chat.messages);
            match server.get(&id) {
                Some((rev, order_rev, theirs, meta)) if mine.as_deref() == Some(theirs.as_str()) => {
                    // The same conversation on both sides: nothing to send or
                    // fetch for it. Only meta that differs is uploaded.
                    let meta_dirty = &local.chat.meta != meta;
                    local.sync.rev = *rev;
                    local.sync.order_rev = *order_rev;
                    local.sync.ordered = true;
                    local.sync.order = order;
                    local.sync.dirty_meta = meta_dirty;
                    local.sync.dirty_order = false;
                    local.sync.dirty_rows.clear();
                    local.sync.removed.clear();
                    crate::rows::save_sync(self.backend, &id, &local.sync).await?;
                    if meta_dirty {
                        state.dirty.insert(id, local.chat.updated_at());
                    }
                }
                _ => {
                    // The account's copy is not this one (or it has none): the
                    // whole conversation travels, against revision 0.
                    crate::rows::mark_all_dirty(self.backend, &local.chat).await?;
                    state.dirty.insert(id, local.chat.updated_at());
                }
            }
        }
        Ok(())
    }

    // ---- push -------------------------------------------------------------

    /// Push what changed here: for each conversation only the rows, id removals,
    /// order and meta that changed, against the revision the local copy is
    /// based on. A conversation the account has never seen is created by it.
    async fn push(
        &self,
        state: &mut SyncState,
        index: &mut Vec<Chat>,
        report: &mut Report,
    ) -> Result<(), String> {
        if state.dirty.is_empty() && state.deleted.is_empty() {
            return Ok(());
        }
        let mut bodies: Vec<Value> = Vec::new();
        let mut sent: Vec<SentChat> = Vec::new();
        let mut tombstones: Vec<(String, i64)> = Vec::new();
        let mut settled: Vec<String> = Vec::new();

        for (id, stamp) in state.deleted.iter().take(PUSH_BATCH) {
            bodies.push(json!({ "id": id, "deleted": true, "updatedAt": stamp }));
            tombstones.push((id.clone(), *stamp));
        }
        let queued: Vec<(String, i64)> = state
            .dirty
            .iter()
            .take(PUSH_BATCH)
            .map(|(id, stamp)| (id.clone(), *stamp))
            .collect();
        for (id, _stamp) in queued {
            let Some(local) = crate::rows::state(self.backend, &id).await? else {
                // Deleted here between the mark and the push: the tombstone is
                // in this batch already, and nothing else is left to send.
                settled.push(id);
                continue;
            };
            if !local.sync.pending() {
                settled.push(id);
                continue;
            }
            let (entry, record) = push_entry(&local)?;
            bodies.push(entry);
            sent.push(record);
        }
        for id in settled {
            state.dirty.remove(&id);
        }
        if bodies.is_empty() {
            return Ok(());
        }

        let answer = self
            .backend
            .http(HttpCall {
                method: "POST",
                path: "/api/sync/v2/chats".into(),
                body: Some(json!({ "chats": bodies })),
            })
            .await?;

        for (id, stamp) in &tombstones {
            if state.deleted.get(id).copied().unwrap_or(-1) <= *stamp {
                state.deleted.remove(id);
            }
        }

        if let Some(results) = answer.get("results").and_then(Value::as_array) {
            for result in results {
                let Some(id) = result.get("id").and_then(Value::as_str) else {
                    continue;
                };
                let deleted = result.get("deleted").and_then(Value::as_bool).unwrap_or(false);
                if deleted {
                    if sent.iter().any(|record| record.id == id) {
                        // Deleted on another device while this one still had it.
                        crate::rows::forget(self.backend, id).await?;
                        if crate::chats::remove(index, id) {
                            report.deleted += 1;
                        }
                    }
                    state.dirty.remove(id);
                    continue;
                }
                let Some(record) = sent.iter().find(|record| record.id == id) else {
                    continue;
                };
                // What the account accepted is no longer dirty — unless it
                // changed here while the request was in flight (a reply still
                // being written, a rename).
                self.clear_sent(record).await?;
                if result.get("deltaMore").and_then(Value::as_bool) == Some(true) {
                    // The answer carried more than one response holds: pull the
                    // delta from the base this push was built on.
                    crate::rows::pull_delta(self.backend, id, record.base_rev, record.base_order_rev)
                        .await?;
                } else if let Some(mut local) = crate::rows::state(self.backend, id).await? {
                    // The account's answer, applied like any delta: the merged
                    // meta, the order when it moved, the rows another device
                    // wrote that this push brought back with it.
                    let delta = Delta::from_value(result);
                    crate::rows::apply_delta(self.backend, &mut local, &delta).await?;
                }
                report.pushed += 1;
                let pending = crate::rows::state(self.backend, id)
                    .await?
                    .map(|local| local.sync.pending())
                    .unwrap_or(false);
                if !pending {
                    state.dirty.remove(id);
                }
            }
        }

        if let Some(cursor) = answer.get("cursor").and_then(Value::as_i64) {
            state.cursor = state.cursor.max(cursor);
        }
        Ok(())
    }

    /// Clear the dirty marks of exactly what a push sent: a row (or meta, or
    /// order) that changed again while the request was in flight stays queued.
    async fn clear_sent(&self, sent: &SentChat) -> Result<(), String> {
        let Some(mut local) = crate::rows::state(self.backend, &sent.id).await? else {
            return Ok(());
        };
        if serde_json::to_value(&local.chat.meta).ok() == Some(sent.meta.clone()) {
            local.sync.dirty_meta = false;
        }
        if let Some(order) = &sent.order {
            if order == &local.sync.order {
                local.sync.dirty_order = false;
            }
        }
        for (rid, body) in &sent.rows {
            if let Some(row) = local.chat.messages.iter().find(|message| &message.id == rid) {
                if crate::rows::canonical_message(row) == *body {
                    local.sync.dirty_rows.remove(rid);
                }
            }
        }
        for rid in &sent.removed {
            if !local.chat.messages.iter().any(|message| &message.id == rid) {
                local.sync.removed.remove(rid);
            }
        }
        crate::rows::save_sync(self.backend, &sent.id, &local.sync).await
    }

    // ---- pull -------------------------------------------------------------

    /// Take what the account has. The feed is a list of metas: a chat's rows are
    /// fetched only for the conversation open in the tab (a delta, or a window
    /// when this device never held its order), and for the chats a push
    /// answered about.
    async fn pull(
        &self,
        state: &mut SyncState,
        index: &mut Vec<Chat>,
        report: &mut Report,
    ) -> Result<(), String> {
        let mut refresh: Option<String> = None;
        // A page, then another while the service says there is more: a first
        // sign-in on an account with years of conversations is hundreds of rows.
        for _ in 0..50 {
            let answer = self
                .backend
                .http(HttpCall {
                    method: "GET",
                    path: format!("/api/sync/v2/changes?since={}&limit=100", state.cursor),
                    body: None,
                })
                .await?;

            let Some(changes) = answer.get("changes").and_then(Value::as_array) else {
                break;
            };
            for change in changes {
                let kind = change.get("kind").and_then(Value::as_str).unwrap_or_default();
                let deleted = change.get("deleted").and_then(Value::as_bool).unwrap_or(false);
                let id = change.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
                match kind {
                    "chat" if deleted => {
                        if id.is_empty() {
                            continue;
                        }
                        // Deleted on another device: the document, its sync
                        // record, its title and its place in the list go.
                        crate::chats::delete_doc(self.backend, &id).await?;
                        if crate::chats::remove(index, &id) {
                            report.deleted += 1;
                        }
                        state.dirty.remove(&id);
                        state.deleted.remove(&id);
                        self.backend.emit(&json!({ "kind": "chat_deleted", "chatId": id }));
                    }
                    "chat" => {
                        // The feed carries a conversation's meta, revision and
                        // manifest, never its rows: a chat this device has never
                        // opened is a sidebar row until somebody opens it.
                        let Some(meta) = change
                            .get("meta")
                            .filter(|meta| !meta.is_null())
                            .cloned()
                            .and_then(|meta| serde_json::from_value::<ChatMeta>(meta).ok())
                        else {
                            continue;
                        };
                        let changed = match index.iter().find(|entry| entry.id() == id) {
                            Some(entry) if entry.meta == meta => false,
                            _ => {
                                crate::chats::upsert(
                                    index,
                                    &Chat {
                                        meta: meta.clone(),
                                        messages: Vec::new(),
                                    },
                                );
                                true
                            }
                        };
                        if changed {
                            report.pulled += 1;
                        }
                        // The open document's meta follows the account's, unless
                        // it has changes of its own waiting to be pushed.
                        crate::rows::meta_from_account(self.backend, &id, &meta).await?;
                        if self.open.as_deref() == Some(id.as_str()) {
                            refresh = Some(id);
                        }
                    }
                    "memory" if deleted => {
                        let mut memory = self.memory().await?;
                        let before = memory.entries.len();
                        memory.entries.retain(|entry| entry.id != id);
                        if memory.entries.len() != before {
                            memory.rev += 1;
                            self.save_memory(&memory).await?;
                            report.pulled += 1;
                        }
                    }
                    "memory" => {
                        let Some(entry) = change.get("entry") else {
                            continue;
                        };
                        let Ok(theirs) = serde_json::from_value::<Entry>(entry.clone()) else {
                            continue;
                        };
                        let mut memory = self.memory().await?;
                        match memory.entries.iter_mut().find(|entry| entry.id == id) {
                            Some(mine) if mine.updated_at > theirs.updated_at => {}
                            Some(mine) => {
                                if *mine != theirs {
                                    *mine = theirs;
                                    memory.rev += 1;
                                    report.pulled += 1;
                                }
                            }
                            None => {
                                memory.entries.push(theirs);
                                memory.rev += 1;
                                report.pulled += 1;
                            }
                        }
                        self.save_memory(&memory).await?;
                    }
                    // Projects, remote stubs and anything the account grows
                    // later are not a tab's: it reads conversations, memories
                    // and its own settings.
                    _ => {}
                }
            }

            if let Some(cursor) = answer.get("cursor").and_then(Value::as_i64) {
                state.cursor = state.cursor.max(cursor);
            }
            let more = answer.get("hasMore").and_then(Value::as_bool).unwrap_or(false);
            if !more || changes.is_empty() {
                break;
            }
        }
        // The open conversation follows at once: its delta when the feed named
        // it, and its tail window whenever this device still has no order for it
        // (a first open whose window request could not reach the account, say).
        if let Some(id) = refresh {
            crate::rows::refresh(self.backend, &id).await?;
        } else if let Some(id) = self.open.as_deref() {
            let needs_window = match crate::rows::state(self.backend, id).await? {
                Some(state) => !state.sync.ordered,
                None => true,
            };
            if needs_window {
                crate::rows::refresh(self.backend, id).await?;
            }
        }
        Ok(())
    }
    // ---- memory -----------------------------------------------------------

    async fn memory(&self) -> Result<Memory, String> {
        Ok(self
            .backend
            .load(memory::KEY)
            .await?
            .and_then(|value| serde_json::from_value(value).ok())
            .unwrap_or_default())
    }

    async fn save_memory(&self, memory: &Memory) -> Result<(), String> {
        let document = serde_json::to_value(memory).map_err(|error| error.to_string())?;
        self.backend.save(memory::KEY, &document).await
    }

    /// Send the entries this tab changed since the last push.
    async fn push_memory(&self, state: &mut SyncState) -> Result<(), String> {
        if state.memory.is_empty() {
            return Ok(());
        }
        let memory = self.memory().await?;
        let mut entries = Vec::new();
        let mut sent = Vec::new();
        for (id, stamp) in state.memory.iter().take(PUSH_BATCH) {
            let entry = memory.entries.iter().find(|entry| entry.id == *id);
            entries.push(match entry {
                Some(entry) => serde_json::to_value(entry).unwrap_or(Value::Null),
                None => json!({ "id": id, "deleted": true }),
            });
            sent.push((id.clone(), *stamp));
        }
        if entries.is_empty() {
            return Ok(());
        }
        let answer = self
            .backend
            .http(HttpCall {
                method: "POST",
                path: "/api/sync/memory".into(),
                body: Some(json!({ "entries": entries })),
            })
            .await?;
        // The service answers with the merged entries; adopt them so a pin
        // changed on another device does not get pushed back over it.
        if let Some(merged) = answer.get("entries").and_then(Value::as_array) {
            let mut memory = self.memory().await?;
            for entry in merged {
                let Ok(theirs) = serde_json::from_value::<Entry>(entry.clone()) else {
                    continue;
                };
                match memory.entries.iter_mut().find(|mine| mine.id == theirs.id) {
                    Some(mine) => *mine = theirs,
                    None => memory.entries.push(theirs),
                }
            }
            self.save_memory(&memory).await?;
        }
        for (id, stamp) in sent {
            if state.memory.get(&id).copied().unwrap_or(-1) <= stamp {
                state.memory.remove(&id);
            }
        }
        Ok(())
    }

    // ---- the account's own answers ----------------------------------------

    /// Advanced mode and the personal endpoint, which are the account's, not
    /// this device's.
    ///
    /// A tab draws what the account says: the same advanced mode the desktop and
    /// the phone show, and — when it has no endpoint of its own — the one the
    /// account already keeps. It never overwrites an endpoint this browser has,
    /// because that key was typed here for this tab.
    async fn account_settings(&self, settings: &mut Settings) -> Result<(), String> {
        if let Ok(me) = self
            .backend
            .http(HttpCall {
                method: "GET",
                path: "/api/auth/me".into(),
                body: None,
            })
            .await
        {
            if let Some(advanced) = me
                .get("user")
                .and_then(|user| user.get("advancedMode"))
                .and_then(Value::as_bool)
            {
                settings.advanced = advanced;
            }
            // The account-wide sync switch.
            if let Some(cloud) = me
                .get("user")
                .and_then(|user| user.get("cloudSync"))
                .and_then(Value::as_bool)
            {
                settings.cloud_sync = Some(cloud);
            }
            if let Some(user) = me.get("user") {
                if let Some(auto) = user.get("compactAuto").and_then(Value::as_bool) {
                    settings.compact_auto = Some(auto);
                }
                if let Some(at) = user
                    .get("compactAt")
                    .and_then(Value::as_u64)
                    .filter(|at| (40..=95).contains(at))
                {
                    settings.compact_at_percent = Some(at as u8);
                }
                if let Some(compact_self) = user.get("compactSelf").and_then(Value::as_bool) {
                    settings.compact_self = Some(compact_self);
                }
            }
        }

        if settings.endpoint.is_none() {
            if let Ok(answer) = self
                .backend
                .http(HttpCall {
                    method: "GET",
                    path: "/api/provider/secret".into(),
                    body: None,
                })
                .await
            {
                if let Some(entry) = answer
                    .get("providers")
                    .and_then(Value::as_array)
                    .and_then(|providers| providers.first())
                {
                    let base_url = entry
                        .get("baseUrl")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    let mut models: Vec<String> = entry
                        .get("models")
                        .and_then(Value::as_array)
                        .map(|models| {
                            models
                                .iter()
                                .filter_map(Value::as_str)
                                .map(str::to_string)
                                .collect()
                        })
                        .unwrap_or_default();
                    if models.is_empty() {
                        if let Some(model) = entry.get("model").and_then(Value::as_str) {
                            models.push(model.to_string());
                        }
                    }
                    if !base_url.trim().is_empty() && !models.is_empty() {
                        settings.endpoint = Some(Endpoint {
                            base_url,
                            models,
                            key: entry
                                .get("apiKey")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string(),
                        });
                    }
                }
            }
        }
        Ok(())
    }

    /// Tell the account about a preference changed in this tab.
    pub async fn set_advanced(&self, advanced: bool) -> Result<(), String> {
        self.set_preferences(json!({ "advancedMode": advanced })).await
    }

    /// Post account-level preferences: advanced mode, cloud sync, compaction.
    pub async fn set_preferences(&self, body: Value) -> Result<(), String> {
        if self.backend.token().is_none() {
            return Ok(());
        }
        self.backend
            .http(HttpCall {
                method: "POST",
                path: "/api/auth/preferences".into(),
                body: Some(body),
            })
            .await
            .map(|_| ())
    }
}
// ---- one push entry ------------------------------------------------------

/// One conversation's entry in a POST /api/sync/v2/chats body, and the record
/// of what was sent — so exactly that is cleared from the dirty marks once the
/// account has taken it, while anything changed meanwhile stays queued.
struct SentChat {
    id: String,
    meta: Value,
    base_rev: i64,
    base_order_rev: i64,
    order: Option<Vec<String>>,
    /// (id, canonical body) for every row sent.
    rows: Vec<(String, String)>,
    removed: Vec<String>,
}

/// The push entry for one conversation: its meta, the revision this copy is
/// based on, and only the order, rows and removals that changed here.
fn push_entry(local: &ChatState) -> Result<(Value, SentChat), String> {
    let meta = serde_json::to_value(&local.chat.meta).map_err(|error| error.to_string())?;
    let sync = &local.sync;
    let mut entry = json!({
        "id": local.chat.id(),
        "meta": meta.clone(),
        "baseRev": sync.rev,
        "baseOrderRev": sync.order_rev,
    });
    let mut order = None;
    if sync.dirty_order && sync.ordered {
        entry["order"] = json!(sync.order);
        order = Some(sync.order.clone());
    }
    let mut rows: Vec<(String, String)> = Vec::new();
    if !sync.dirty_rows.is_empty() {
        let mut values: Vec<Value> = Vec::new();
        for message in &local.chat.messages {
            if !sync.dirty_rows.contains_key(&message.id) {
                continue;
            }
            values.push(serde_json::to_value(message).map_err(|error| error.to_string())?);
            rows.push((message.id.clone(), crate::rows::canonical_message(message)));
        }
        if !values.is_empty() {
            entry["rows"] = Value::Array(values);
        }
    }
    let removed: Vec<String> = sync.removed.iter().cloned().collect();
    if !removed.is_empty() {
        entry["removed"] = json!(removed);
    }
    Ok((
        entry,
        SentChat {
            id: local.chat.id().to_string(),
            meta,
            base_rev: sync.rev,
            base_order_rev: sync.order_rev,
            order,
            rows,
            removed,
        },
    ))
}

// ---- the rules a client still applies ----------------------------------

/// Is the local copy the one that has to travel?
///
/// Strictly newer: on a tie the account's copy wins, because it is the one that
/// may already carry another device's message. (The server merges rows and meta
/// itself now; this is kept for callers that compare two copies before either
/// has reached the account.)
pub fn local_is_newer(mine: &Chat, theirs: &Chat) -> bool {
    // The account says which copy won; a copy with the higher ownership epoch
    // owns the turn whatever its clock says, and a leaseless copy loses to one
    // with an epoch. Same rule as server/sync.mjs.
    let epoch = |chat: &Chat| {
        chat.meta
            .extra
            .get("leaseEpoch")
            .and_then(Value::as_i64)
    };
    match (epoch(mine), epoch(theirs)) {
        (Some(mine), Some(theirs)) if mine != theirs => mine > theirs,
        (Some(_), None) => true,
        (None, Some(_)) => false,
        _ => mine.updated_at() > theirs.updated_at(),
    }
}

/// A conversation deleted here must stay deleted through the pull that follows.
pub fn is_tombstoned(state: &SyncState, chat_id: &str) -> bool {
    state.deleted.contains_key(chat_id)
}

/// Queue a conversation as changed here, with the stamp the queue carries.
pub fn mark_dirty(state: &mut SyncState, chat: &Chat) {
    state.dirty.insert(chat.id().to_string(), chat.updated_at());
}

/// Queue a conversation by its id (a change whose stamp is the clock now).
pub fn mark_chat_dirty(state: &mut SyncState, chat_id: &str) {
    state.dirty.insert(chat_id.to_string(), crate::now_ms());
}

/// Queue one conversation as having changes the account has not taken yet.
/// Nothing is queued while signed out: nothing would leave the tab anyway.
pub async fn note_dirty(backend: &dyn Backend, chat_id: &str) -> Result<(), String> {
    if backend.token().is_none() {
        return Ok(());
    }
    let syncer = Syncer { backend, open: None };
    let mut state = syncer.state().await?;
    state.dirty.insert(chat_id.to_string(), crate::now_ms());
    syncer.save_state(&state).await
}

/// Mark a memory entry as changed here.
pub fn mark_memory(state: &mut SyncState, entry: &Entry) {
    state
        .memory
        .insert(entry.id.clone(), entry.updated_at.max(entry.created_at));
}

/// A tab's settings document, so a caller can assert what it holds.
pub fn settings_document(settings: &Settings) -> Value {
    serde_json::to_value(settings).unwrap_or(Value::Null)
}

/// The keys a cycle may touch besides each conversation's own documents
/// (`chats::chat_key`, and the sync record beside it, `rows::sync_key`), for a
/// caller that has to invalidate a cache.
pub const TOUCHED: [&str; 4] = [CHATS_KEY, SETTINGS_KEY, memory::KEY, SYNC_KEY];

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rows::{self, ChatState, ChatSync};
    use crate::store::Message;
    use std::sync::Mutex;

    /// A page, as a test: documents in a map, answers in a queue.
    #[derive(Default)]
    struct Fake {
        documents: Mutex<BTreeMap<String, Value>>,
        /// (status, body) for each account request, in order.
        answers: Mutex<Vec<(u16, Value)>>,
        sent: Mutex<Vec<(String, Value)>>,
        events: Mutex<Vec<Value>>,
        token: Option<String>,
    }

    impl Fake {
        fn signed_in() -> Self {
            Self {
                token: Some("token".into()),
                ..Default::default()
            }
        }

        fn answer(&self, value: Value) {
            self.answers.lock().unwrap().push((200, value));
        }

        fn status(&self, status: u16, value: Value) {
            self.answers.lock().unwrap().push((status, value));
        }

        fn sent(&self) -> Vec<(String, Value)> {
            self.sent.lock().unwrap().clone()
        }

        fn events(&self) -> Vec<Value> {
            self.events.lock().unwrap().clone()
        }
    }

    #[async_trait::async_trait]
    impl Backend for Fake {
        async fn http(&self, call: HttpCall) -> Result<Value, String> {
            let (status, value) = self.http_status(call).await?;
            if (200..300).contains(&status) {
                Ok(value)
            } else {
                Err(rows::http_error(status, &value))
            }
        }
        async fn http_status(&self, call: HttpCall) -> Result<(u16, Value), String> {
            self.sent
                .lock()
                .unwrap()
                .push((call.path.clone(), call.body.unwrap_or(Value::Null)));
            let mut answers = self.answers.lock().unwrap();
            if answers.is_empty() {
                return Ok((200, Value::Null));
            }
            Ok(answers.remove(0))
        }
        async fn load(&self, key: &str) -> Result<Option<Value>, String> {
            Ok(self.documents.lock().unwrap().get(key).cloned())
        }
        async fn save(&self, key: &str, value: &Value) -> Result<(), String> {
            if value.is_null() {
                self.documents.lock().unwrap().remove(key);
            } else {
                self.documents
                    .lock()
                    .unwrap()
                    .insert(key.to_string(), value.clone());
            }
            Ok(())
        }
        fn token(&self) -> Option<String> {
            self.token.clone()
        }
        fn emit(&self, event: &Value) {
            self.events.lock().unwrap().push(event.clone());
        }
    }

    fn message(id: &str, role: &str, text: &str) -> Message {
        let mut message = Message::new(role, text);
        message.id = id.into();
        message.created_at = 10;
        message
    }

    fn chat_written(id: &str, rows: Vec<Message>) -> Chat {
        let mut chat = Chat::new(id);
        chat.messages = rows;
        chat.touch();
        chat
    }

    fn syncer(fake: &Fake) -> Syncer<'_> {
        Syncer {
            backend: fake,
            open: None,
        }
    }

    async fn state_of(fake: &Fake) -> SyncState {
        syncer(fake).state().await.unwrap()
    }

    /// A conversation this tab wrote and queued, as saving one while signed in
    /// leaves it, with the one-time steps of a cycle already behind it.
    async fn queued(fake: &Fake, chat: &Chat) {
        let before = ChatState {
            chat: Chat {
                meta: ChatMeta::default(),
                messages: Vec::new(),
            },
            sync: ChatSync::default(),
        };
        rows::commit(fake, &before, chat).await.unwrap();
        let mut state = state_of(fake).await;
        state.layout = LAYOUT;
        state.reconciled = true;
        state.dirty.insert(chat.id().to_string(), crate::now_ms());
        syncer(fake).save_state(&state).await.unwrap();
    }

    /// A conversation the account already has at this revision, with nothing
    /// unsent here.
    async fn synced(fake: &Fake, chat: &Chat, rev: i64, order_rev: i64) {
        crate::chats::save(fake, chat).await.unwrap();
        let sync = ChatSync {
            rev,
            order_rev,
            ordered: true,
            order: chat.messages.iter().map(|message| message.id.clone()).collect(),
            ..Default::default()
        };
        rows::save_sync(fake, chat.id(), &sync).await.unwrap();
        let mut state = state_of(fake).await;
        state.layout = LAYOUT;
        state.reconciled = true;
        syncer(fake).save_state(&state).await.unwrap();
    }

    #[tokio::test]
    async fn a_signed_out_tab_sends_nothing() {
        let fake = Fake::default();
        let mut settings = Settings::default();
        let report = syncer(&fake).run(&mut settings).await.unwrap();
        assert_eq!(report, Report::default());
        assert!(fake.sent.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_changed_chat_is_pushed_as_rows_and_the_accounts_merge_is_applied() {
        let fake = Fake::signed_in();
        let mut chat = Chat::new("chat_1");
        chat.messages.push(message("m_1", "user", "hello"));
        chat.touch();
        queued(&fake, &chat).await;

        // The account merges, adds a message another device wrote, and answers
        // with the chat's new revision.
        let merged_meta = json!({
            "id": "chat_1", "title": "Untitled", "createdAt": chat.meta.created_at,
            "updatedAt": chat.meta.updated_at + 5, "pinned": false,
            "messageCount": 2, "preview": "from the phone",
        });
        fake.answer(json!({
            "cursor": 7,
            "results": [{
                "id": "chat_1", "seq": 7, "deleted": false, "rev": 2, "orderRev": 2,
                "meta": merged_meta,
                "order": ["m_1", "m_3"],
                "upserts": [{ "id": "m_3", "role": "assistant", "content": "from the phone", "createdAt": 20, "status": "complete" }],
                "removed": [],
            }],
        }));
        fake.answer(json!({ "cursor": 7, "hasMore": false, "changes": [] }));

        let mut settings = Settings::default();
        let report = syncer(&fake).run(&mut settings).await.unwrap();
        assert_eq!(report.pushed, 1);
        assert_eq!(report.cursor, 7);

        let sent = fake.sent();
        assert_eq!(sent[0].0, "/api/sync/v2/chats");
        let entry = &sent[0].1["chats"][0];
        assert_eq!(entry["id"], "chat_1");
        assert_eq!(entry["meta"]["id"], "chat_1");
        assert_eq!(entry["baseRev"], 0);
        assert_eq!(entry["baseOrderRev"], 0);
        // Only the row that changed: a message carries what the service requires.
        let pushed = entry["rows"].as_array().unwrap();
        assert_eq!(pushed.len(), 1);
        assert_eq!(pushed[0]["id"], "m_1");
        assert_eq!(pushed[0]["status"], "complete");
        assert!(pushed[0]["createdAt"].is_number());
        assert_eq!(entry["order"], json!(["m_1"]));

        // The answer is applied like any delta: the other device's reply is
        // here, and the chat stands at the revision the account gave it.
        let stored = rows::state(&fake, "chat_1").await.unwrap().unwrap();
        assert_eq!(stored.chat.messages.len(), 2);
        assert_eq!(stored.chat.messages[1].content, "from the phone");
        assert_eq!(stored.chat.messages[1].id, "m_3");
        assert_eq!(stored.chat.meta.preview, "from the phone");
        assert_eq!(stored.sync.rev, 2);
        assert_eq!(stored.sync.order_rev, 2);
        assert_eq!(stored.sync.order, vec!["m_1".to_string(), "m_3".to_string()]);
        assert!(!stored.sync.pending(), "the push was acknowledged");
        let state = state_of(&fake).await;
        assert!(state.dirty.is_empty());
        assert_eq!(state.cursor, 7);
    }

    #[tokio::test]
    async fn a_second_push_sends_only_what_changed_since_the_last_one() {
        let fake = Fake::signed_in();
        let chat = chat_written("chat_1", vec![message("m_1", "user", "hello")]);
        queued(&fake, &chat).await;
        fake.answer(json!({
            "cursor": 3,
            "results": [{
                "id": "chat_1", "deleted": false, "rev": 1, "orderRev": 1,
                "meta": chat.meta, "order": ["m_1"], "upserts": [],
            }],
        }));
        fake.answer(json!({ "cursor": 3, "hasMore": false, "changes": [] }));
        let mut settings = Settings::default();
        syncer(&fake).run(&mut settings).await.unwrap();
        assert_eq!(rows::state(&fake, "chat_1").await.unwrap().unwrap().sync.rev, 1);

        // Nothing changed: the next cycle sends nothing at all.
        fake.sent.lock().unwrap().clear();
        fake.answer(json!({ "cursor": 3, "hasMore": false, "changes": [] }));
        syncer(&fake).run(&mut settings).await.unwrap();
        assert!(
            fake.sent().iter().all(|(path, _)| !path.starts_with("/api/sync/v2/chats")),
            "nothing to push"
        );

        // This tab adds a reply and the chat's order moves: only that row and
        // the new order travel, against the revision the copy was based on.
        let before = rows::state(&fake, "chat_1").await.unwrap().unwrap();
        let mut next = before.chat.clone();
        next.messages.push(message("m_2", "assistant", "answer"));
        next.touch();
        rows::commit(&fake, &before, &next).await.unwrap();
        note_dirty(&fake, "chat_1").await.unwrap();

        fake.sent.lock().unwrap().clear();
        fake.answer(json!({
            "cursor": 4,
            "results": [{
                "id": "chat_1", "deleted": false, "rev": 2, "orderRev": 2,
                "meta": next.meta, "order": ["m_1", "m_2"], "upserts": [],
            }],
        }));
        fake.answer(json!({ "cursor": 4, "hasMore": false, "changes": [] }));
        syncer(&fake).run(&mut settings).await.unwrap();

        let sent = fake.sent();
        assert_eq!(sent[0].0, "/api/sync/v2/chats");
        let entry = &sent[0].1["chats"][0];
        assert_eq!(entry["baseRev"], 1, "against the revision the copy was based on");
        assert_eq!(entry["baseOrderRev"], 1);
        let pushed = entry["rows"].as_array().unwrap();
        assert_eq!(pushed.len(), 1, "only the new row");
        assert_eq!(pushed[0]["id"], "m_2");
        assert_eq!(entry["order"], json!(["m_1", "m_2"]));
    }

    #[tokio::test]
    async fn a_row_removed_here_travels_as_a_removed_id() {
        let fake = Fake::signed_in();
        let chat = chat_written(
            "chat_1",
            vec![message("m_1", "user", "hello"), message("m_2", "assistant", "hi")],
        );
        synced(&fake, &chat, 1, 1).await;

        let before = rows::state(&fake, "chat_1").await.unwrap().unwrap();
        let mut next = before.chat.clone();
        next.messages.retain(|message| message.id != "m_2");
        next.touch();
        rows::commit(&fake, &before, &next).await.unwrap();
        note_dirty(&fake, "chat_1").await.unwrap();

        fake.answer(json!({
            "cursor": 5,
            "results": [{
                "id": "chat_1", "deleted": false, "rev": 2, "orderRev": 2,
                "meta": next.meta, "order": ["m_1"], "removed": ["m_2"],
            }],
        }));
        fake.answer(json!({ "cursor": 5, "hasMore": false, "changes": [] }));
        let mut settings = Settings::default();
        syncer(&fake).run(&mut settings).await.unwrap();

        let sent = fake.sent();
        let entry = &sent[0].1["chats"][0];
        assert_eq!(entry["baseRev"], 1);
        assert_eq!(entry["removed"], json!(["m_2"]));
        assert!(entry.get("rows").is_none(), "no row changed, none sent");
        assert_eq!(entry["order"], json!(["m_1"]));
        let stored = rows::state(&fake, "chat_1").await.unwrap().unwrap();
        assert_eq!(stored.chat.messages.len(), 1);
        assert_eq!(stored.sync.order, vec!["m_1".to_string()]);
        assert!(!stored.sync.pending());
    }

    #[tokio::test]
    async fn the_feed_brings_metas_only_and_a_new_chat_is_a_stub() {
        let fake = Fake::signed_in();
        let meta = json!({
            "id": "chat_9", "title": "On the desktop", "createdAt": 1, "updatedAt": 9,
            "pinned": false, "messageCount": 4, "preview": "last line",
        });
        fake.answer(json!({
            "cursor": 5,
            "hasMore": false,
            "changes": [{
                "kind": "chat", "id": "chat_9", "seq": 5, "deleted": false, "updatedAt": 9,
                "rev": 2, "orderRev": 1, "manifest": "abc", "meta": meta,
            }],
        }));
        let mut settings = Settings::default();
        let report = syncer(&fake).run(&mut settings).await.unwrap();
        assert_eq!(report.pulled, 1);
        // The feed named the chat and nothing else: no message or window request.
        let sent = fake.sent();
        assert_eq!(sent[0].0, "/api/sync/v2/changes?since=0&limit=100");
        assert!(
            sent.iter()
                .all(|(path, _)| !path.contains("/window") && !path.contains("/messages")),
            "{sent:?}"
        );
        assert!(
            !fake
                .documents
                .lock()
                .unwrap()
                .contains_key(&crate::chats::chat_key("chat_9")),
            "a chat the account only named has no document yet"
        );
        let index = crate::chats::index(&fake).await.unwrap();
        assert_eq!(index.len(), 1);
        assert_eq!(index[0].meta.title, "On the desktop");
        // Opening it answers from the meta, and says the rows are to come.
        let view = rows::view(&fake, "chat_9").await.unwrap();
        assert_eq!(view["ordered"], false);
        assert_eq!(view["messages"].as_array().unwrap().len(), 0);
        assert_eq!(view["hasMoreBefore"], true);
        assert_eq!(view["meta"]["title"], "On the desktop");
    }

    #[tokio::test]
    async fn opening_a_chat_with_no_order_fetches_its_window() {
        let fake = Fake::signed_in();
        let meta = json!({
            "id": "chat_9", "title": "On the desktop", "createdAt": 1, "updatedAt": 9,
            "pinned": false, "messageCount": 2, "preview": "last line",
        });
        // The chat arrived as a stub from the feed: a meta in the list, no rows.
        let mut index = crate::chats::index(&fake).await.unwrap();
        crate::chats::upsert(
            &mut index,
            &Chat {
                meta: serde_json::from_value(meta.clone()).unwrap(),
                messages: Vec::new(),
            },
        );
        crate::chats::save_index(&fake, &index).await.unwrap();

        fake.answer(json!({
            "rev": 2, "orderRev": 1, "meta": meta,
            "order": ["m_1", "m_2"],
            "rows": [
                { "id": "m_1", "role": "user", "content": "hello", "createdAt": 10, "status": "complete" },
                { "id": "m_2", "role": "assistant", "content": "hi", "createdAt": 11, "status": "complete" },
            ],
            "hasMoreBefore": false,
        }));
        let changed = rows::refresh(&fake, "chat_9").await.unwrap();
        assert!(changed);
        let sent = fake.sent();
        assert_eq!(sent[0].0, "/api/sync/v2/chats/chat_9/window?limit=30");

        let stored = rows::state(&fake, "chat_9").await.unwrap().unwrap();
        assert!(stored.sync.ordered);
        assert_eq!(stored.sync.rev, 2);
        assert_eq!(stored.sync.order_rev, 1);
        assert_eq!(stored.sync.order, vec!["m_1".to_string(), "m_2".to_string()]);
        assert_eq!(stored.chat.messages.len(), 2);
        assert_eq!(stored.chat.messages[1].content, "hi");
        // The window is announced as rows, with the order that came with it.
        let events = fake.events();
        let event = events.last().expect("a rows event");
        assert_eq!(event["kind"], "rows");
        assert_eq!(event["chatId"], "chat_9");
        assert_eq!(event["order"], json!(["m_1", "m_2"]));
        assert_eq!(event["rows"].as_array().unwrap().len(), 2);
        assert_eq!(event["meta"]["id"], "chat_9");

        // The next refresh of the same chat is a delta from the revision it adopted.
        fake.answer(json!({ "rev": 2, "orderRev": 1, "hasMore": false, "upserts": [], "removed": [], "meta": meta }));
        fake.sent.lock().unwrap().clear();
        rows::refresh(&fake, "chat_9").await.unwrap();
        assert_eq!(
            fake.sent()[0].0,
            "/api/sync/v2/chats/chat_9/messages?since=2&orev=1&limit=500"
        );
    }

    #[tokio::test]
    async fn the_open_chat_follows_the_account_by_delta_and_closed_ones_stay_metas() {
        let fake = Fake::signed_in();
        let open = chat_written("chat_1", vec![message("m_1", "user", "hello")]);
        synced(&fake, &open, 1, 1).await;
        let closed = chat_written("chat_2", vec![message("n_1", "user", "elsewhere")]);
        synced(&fake, &closed, 1, 1).await;

        let meta_for = |id: &str, title: &str| {
            json!({
                "id": id, "title": title, "createdAt": 1, "updatedAt": 20,
                "pinned": false, "messageCount": 2, "preview": "from the phone",
            })
        };
        fake.answer(json!({
            "cursor": 8,
            "hasMore": false,
            "changes": [
                { "kind": "chat", "id": "chat_1", "seq": 7, "deleted": false, "updatedAt": 20,
                  "rev": 2, "orderRev": 2, "manifest": "x", "meta": meta_for("chat_1", "Named") },
                { "kind": "chat", "id": "chat_2", "seq": 8, "deleted": false, "updatedAt": 20,
                  "rev": 2, "orderRev": 2, "manifest": "y", "meta": meta_for("chat_2", "Other") },
            ],
        }));
        // Only the open chat is asked for its rows.
        fake.answer(json!({
            "rev": 2, "orderRev": 2, "hasMore": false,
            "order": ["m_1", "m_2"],
            "upserts": [{ "id": "m_2", "role": "assistant", "content": "from the phone", "createdAt": 20, "status": "complete" }],
            "removed": [],
            "meta": meta_for("chat_1", "Named"),
        }));

        let mut settings = Settings::default();
        let runner = Syncer {
            backend: &fake,
            open: Some("chat_1".into()),
        };
        let report = runner.run(&mut settings).await.unwrap();
        assert!(report.pulled >= 2);

        let sent = fake.sent();
        assert_eq!(sent[0].0, "/api/sync/v2/changes?since=0&limit=100");
        assert_eq!(
            sent[1].0, "/api/sync/v2/chats/chat_1/messages?since=1&orev=1&limit=500",
            "the open chat pulls its delta from the revision it holds"
        );
        assert!(
            sent.iter().all(|(path, _)| !path.contains("chat_2/messages")),
            "a closed chat stays a meta until it is opened"
        );

        let open_state = rows::state(&fake, "chat_1").await.unwrap().unwrap();
        assert_eq!(open_state.chat.messages.len(), 2);
        assert_eq!(open_state.chat.messages[1].content, "from the phone");
        assert_eq!(open_state.chat.meta.title, "Named");
        assert_eq!(open_state.sync.rev, 2);
        assert_eq!(open_state.sync.order, vec!["m_1".to_string(), "m_2".to_string()]);
        // The closed chat's meta arrived; none of its rows did.
        let closed_state = rows::state(&fake, "chat_2").await.unwrap().unwrap();
        assert_eq!(closed_state.chat.meta.title, "Other");
        assert_eq!(closed_state.chat.messages.len(), 1, "only what this device held");
        assert_eq!(closed_state.sync.rev, 1, "its revision waits for it to be opened");
        let index = crate::chats::index(&fake).await.unwrap();
        assert_eq!(index.len(), 2);
    }

    #[tokio::test]
    async fn a_delta_removes_what_the_account_removed_and_keeps_local_changes() {
        let fake = Fake::signed_in();
        let chat = chat_written(
            "chat_1",
            vec![
                message("m_1", "user", "hello"),
                message("m_2", "assistant", "hi"),
                message("m_3", "user", "mine"),
            ],
        );
        synced(&fake, &chat, 1, 1).await;
        // m_3 is changed here and not pushed yet; the account says it removed it.
        let before = rows::state(&fake, "chat_1").await.unwrap().unwrap();
        let mut next = before.chat.clone();
        next.messages[2].content = "mine, edited here".into();
        next.touch();
        rows::commit(&fake, &before, &next).await.unwrap();

        let mut state = rows::state(&fake, "chat_1").await.unwrap().unwrap();
        let delta = rows::Delta::from_value(&json!({
            "rev": 2, "orderRev": 2, "order": ["m_1"], "upserts": [], "removed": ["m_2", "m_3"],
        }));
        let applied = rows::apply_delta(&fake, &mut state, &delta).await.unwrap();
        assert!(applied.changed);
        let stored = rows::state(&fake, "chat_1").await.unwrap().unwrap();
        assert_eq!(stored.chat.messages.len(), 2, "m_2 went, m_3 stayed");
        assert_eq!(stored.chat.messages[1].content, "mine, edited here");
        assert_eq!(stored.sync.rev, 2);
        assert_eq!(applied.event["removed"], json!(["m_2"]));
    }

    #[tokio::test]
    async fn older_pages_come_from_the_account_when_needed_and_are_kept() {
        let fake = Fake::signed_in();
        let rows: Vec<Message> = (1..=6)
            .map(|index| message(&format!("m_{index}"), "user", &format!("line {index}")))
            .collect();
        let mut chat = Chat::new("chat_1");
        chat.messages = rows.clone();
        crate::chats::save(&fake, &chat).await.unwrap();
        // The tail window: the whole order is known, only the newest 3 rows held.
        let sync = ChatSync {
            rev: 3,
            order_rev: 2,
            ordered: true,
            order: rows.iter().map(|message| message.id.clone()).collect(),
            ..Default::default()
        };
        rows::save_sync(&fake, "chat_1", &sync).await.unwrap();
        let tail = Chat {
            meta: chat.meta.clone(),
            messages: rows[3..].to_vec(),
        };
        crate::chats::save_doc(&fake, &tail).await.unwrap();

        // The page before m_4 is m_1..m_3: m_1 and m_2 are not here, so the
        // account's history endpoint answers, and the rows are kept.
        fake.answer(json!({
            "rev": 3, "orderRev": 2, "meta": chat.meta,
            "order": rows.iter().map(|message| message.id.clone()).collect::<Vec<_>>(),
            "rows": [serde_json::to_value(&rows[0]).unwrap(), serde_json::to_value(&rows[1]).unwrap()],
            "hasMoreBefore": true,
        }));
        let page = rows::before(&fake, "chat_1", "m_4", 2).await.unwrap();
        assert_eq!(page["messages"].as_array().unwrap().len(), 2);
        assert_eq!(page["messages"][0]["id"], "m_1");
        assert_eq!(page["hasMoreBefore"], true);
        let sent = fake.sent();
        assert_eq!(sent[0].0, "/api/sync/v2/chats/chat_1/window?before=m_4&limit=2");
        let stored = rows::state(&fake, "chat_1").await.unwrap().unwrap();
        assert_eq!(stored.chat.messages.len(), 5, "the page was kept");
        assert_eq!(stored.chat.messages[0].id, "m_1");

        // Now the page before m_3 is m_1..m_2, both here: no request at all.
        let asked = fake.sent().len();
        let page = rows::before(&fake, "chat_1", "m_3", 2).await.unwrap();
        assert_eq!(page["messages"].as_array().unwrap().len(), 2);
        assert_eq!(page["messages"][1]["id"], "m_2");
        assert_eq!(page["hasMoreBefore"], false);
        assert_eq!(fake.sent().len(), asked, "answered from the store");

        // An anchor the conversation does not hold is a stale window.
        let error = rows::before(&fake, "chat_1", "gone", 2).await.unwrap_err();
        assert_eq!(error, "stale_window");
    }

    #[tokio::test]
    async fn a_stale_window_answer_from_the_account_is_a_retryable_stale_window() {
        let fake = Fake::signed_in();
        let mut chat = Chat::new("chat_1");
        chat.messages = vec![message("m_1", "user", "a"), message("m_2", "user", "b")];
        crate::chats::save(&fake, &chat).await.unwrap();
        rows::save_sync(
            &fake,
            "chat_1",
            &ChatSync {
                rev: 1,
                order_rev: 1,
                ordered: true,
                order: vec!["m_1".into(), "m_2".into()],
                ..Default::default()
            },
        )
        .await
        .unwrap();
        // m_1's body is not here: the page before m_2 has to be asked for.
        let tail = Chat {
            meta: chat.meta.clone(),
            messages: vec![message("m_2", "user", "b")],
        };
        crate::chats::save_doc(&fake, &tail).await.unwrap();
        fake.status(
            409,
            json!({ "error": { "code": "stale_window", "message": "The conversation order changed; reload its window." } }),
        );
        let error = rows::before(&fake, "chat_1", "m_2", 10).await.unwrap_err();
        assert_eq!(error, "stale_window");
    }

    #[tokio::test]
    async fn the_migration_compares_manifest_hashes() {
        // Two conversations written before rows existed: neither has a sync
        // record, so both look unsynced to the first v2 cycle.
        let fake = Fake::signed_in();
        let same = chat_written(
            "chat_same",
            vec![message("m_1", "user", "hello"), message("m_2", "assistant", "hi")],
        );
        let different = chat_written("chat_diff", vec![message("n_1", "user", "edited offline")]);
        crate::chats::save(&fake, &same).await.unwrap();
        crate::chats::save(&fake, &different).await.unwrap();
        let mut state = state_of(&fake).await;
        state.layout = LAYOUT;
        syncer(&fake).save_state(&state).await.unwrap();

        // The account's side: chat_same with the manifest this device hashes to
        // (a different title, which is all that has to travel), chat_diff with
        // another device's copy.
        let same_order: Vec<String> = same.messages.iter().map(|message| message.id.clone()).collect();
        let same_manifest = rows::manifest(&same_order, &same.messages).unwrap();
        let mut server_meta = same.meta.clone();
        server_meta.title = "Named on the desktop".into();
        let server_meta = serde_json::to_value(&server_meta).unwrap();
        let mut diff_meta = same.meta.clone();
        diff_meta.id = "chat_diff".into();
        let diff_meta = serde_json::to_value(&diff_meta).unwrap();
        fake.answer(json!({
            "cursor": 12,
            "hasMore": false,
            "changes": [
                { "kind": "chat", "id": "chat_same", "seq": 10, "deleted": false, "updatedAt": 1,
                  "rev": 4, "orderRev": 3, "manifest": same_manifest, "meta": server_meta },
                { "kind": "chat", "id": "chat_diff", "seq": 12, "deleted": false, "updatedAt": 1,
                  "rev": 2, "orderRev": 2, "manifest": "something-else", "meta": server_meta },
            ],
        }));
        // The push that follows carries chat_diff whole, against revision 0,
        // and chat_same's meta only (its title differs).
        fake.answer(json!({
            "cursor": 14,
            "results": [
                { "id": "chat_diff", "deleted": false, "rev": 3, "orderRev": 3, "meta": diff_meta, "order": ["n_1"] },
                { "id": "chat_same", "deleted": false, "rev": 5, "orderRev": 3, "meta": server_meta },
            ],
        }));
        fake.answer(json!({ "cursor": 14, "hasMore": false, "changes": [] }));

        let mut settings = Settings::default();
        syncer(&fake).run(&mut settings).await.unwrap();

        let sent = fake.sent();
        assert_eq!(sent[0].0, "/api/sync/v2/changes?since=0&limit=100", "one feed scan from the start");
        assert_eq!(sent[1].0, "/api/sync/v2/chats");
        let entries = sent[1].1["chats"].as_array().unwrap();
        let pushed = entries
            .iter()
            .find(|entry| entry["id"] == "chat_diff")
            .expect("the different chat travels");
        assert_eq!(pushed["baseRev"], 0);
        assert_eq!(pushed["baseOrderRev"], 0);
        assert_eq!(pushed["order"], json!(["n_1"]));
        assert_eq!(pushed["rows"].as_array().unwrap().len(), 1);
        let meta_only = entries
            .iter()
            .find(|entry| entry["id"] == "chat_same")
            .expect("the same chat uploads its meta");
        assert!(meta_only.get("rows").is_none(), "the rows were the same, none sent");
        assert!(meta_only.get("order").is_none());

        let same_state = rows::state(&fake, "chat_same").await.unwrap().unwrap();
        assert_eq!(same_state.sync.rev, 5, "the account's revision was adopted, then the push's");
        assert_eq!(same_state.sync.order_rev, 3);
        let diff_state = rows::state(&fake, "chat_diff").await.unwrap().unwrap();
        assert_eq!(diff_state.sync.rev, 3);
        assert_eq!(diff_state.chat.messages[0].content, "edited offline");
        assert!(state_of(&fake).await.dirty.is_empty());
    }

    #[tokio::test]
    async fn a_delete_travels_as_a_tombstone_and_a_remote_delete_is_forgotten() {
        let fake = Fake::signed_in();
        let kept = chat_written("chat_2", vec![message("n_1", "user", "kept")]);
        synced(&fake, &kept, 1, 1).await;
        // A conversation this tab deleted: its document is already gone, its
        // place in the list with it, and only the tombstone is left to send.
        let mut index = crate::chats::index(&fake).await.unwrap();
        crate::chats::upsert(&mut index, &Chat::new("chat_1"));
        crate::chats::save_index(&fake, &index).await.unwrap();
        let mut state = state_of(&fake).await;
        state.deleted.insert("chat_1".into(), 40);
        syncer(&fake).save_state(&state).await.unwrap();

        fake.answer(json!({ "cursor": 9, "results": [{ "id": "chat_1", "deleted": true }] }));
        fake.answer(json!({
            "cursor": 9,
            "hasMore": false,
            "changes": [{ "kind": "chat", "id": "chat_2", "seq": 9, "deleted": true, "updatedAt": 50 }],
        }));

        let mut settings = Settings::default();
        let report = syncer(&fake).run(&mut settings).await.unwrap();
        assert_eq!(report.deleted, 1);
        let stored = crate::chats::all(&fake).await.unwrap();
        assert!(
            stored.iter().all(|chat| chat.id() != "chat_2"),
            "the remotely deleted conversation is gone"
        );
        let sent = fake.sent();
        assert_eq!(sent[0].0, "/api/sync/v2/chats");
        assert_eq!(sent[0].1["chats"][0]["id"], "chat_1");
        assert_eq!(sent[0].1["chats"][0]["deleted"], true);
        assert_eq!(sent[0].1["chats"][0]["updatedAt"], 40);
        let state = state_of(&fake).await;
        assert!(state.deleted.is_empty(), "the tombstone was acknowledged");
        assert!(fake
            .events()
            .iter()
            .any(|event| event["kind"] == "chat_deleted" && event["chatId"] == "chat_2"));
        let documents = fake.documents.lock().unwrap();
        assert!(!documents.contains_key(&crate::chats::chat_key("chat_2")));
        assert!(!documents.contains_key(&rows::sync_key("chat_2")));
    }

    #[tokio::test]
    async fn a_chat_from_an_older_build_is_repaired_and_pushed_again() {
        let fake = Fake::signed_in();
        // What an older tab stored: an empty title, the engine's parsed
        // arguments and rows with no id of their own — each of which the
        // account service or the desktop refused.
        let mut old = chat_written("chat_1", vec![message("", "user", "hello")]);
        old.meta.title = String::new();
        let mut call = Message::new("assistant", "");
        call.id = String::new();
        call.created_at = 10;
        call.tool_calls = Some(json!([
            { "id": "call_1", "name": "execute_code", "arguments": { "machine": "BMO" } }
        ]));
        old.messages.push(call);
        old.touch();
        crate::chats::save(&fake, &old).await.unwrap();
        let mut state = state_of(&fake).await;
        state.reconciled = true;
        syncer(&fake).save_state(&state).await.unwrap();

        fake.answer(json!({ "cursor": 5, "results": [{ "id": "chat_1", "deleted": false, "rev": 1, "orderRev": 1 }] }));
        fake.answer(json!({ "cursor": 5, "hasMore": false, "changes": [] }));
        let mut settings = Settings::default();
        syncer(&fake).run(&mut settings).await.unwrap();

        let sent = fake.sent();
        assert_eq!(sent[0].0, "/api/sync/v2/chats", "the repaired chat is queued without a local edit");
        let pushed = &sent[0].1["chats"][0];
        assert_eq!(pushed["meta"]["title"], "Untitled");
        assert_eq!(pushed["baseRev"], 0);
        let rows_pushed = pushed["rows"].as_array().unwrap();
        assert_eq!(rows_pushed.len(), 2);
        let text = rows_pushed[1]["toolCalls"][0]["arguments"]
            .as_str()
            .expect("arguments stored as the JSON text the desktop reads");
        assert_eq!(serde_json::from_str::<Value>(text).unwrap()["machine"], "BMO");
        let user_id = rows_pushed[0]["id"].as_str().expect("an id on the user row");
        let call_id = rows_pushed[1]["id"].as_str().expect("an id on the call row");
        assert!(crate::store::safe_id(user_id), "{user_id:?}");
        assert!(crate::store::safe_id(call_id), "{call_id:?}");
        assert_ne!(user_id, call_id, "no two rows share an id");
        assert!(
            !pushed["removed"]
                .as_array()
                .map(|ids| ids.iter().any(|id| id == ""))
                .unwrap_or(false),
            "an empty id is never sent as a removal"
        );

        // And the repaired copy is what this tab keeps.
        let stored = rows::state(&fake, "chat_1").await.unwrap().unwrap();
        assert_eq!(stored.chat.meta.title, "Untitled");
        assert_eq!(stored.chat.messages[0].id, user_id, "the pushed id is the stored one");
        assert_eq!(stored.sync.rev, 1);
    }

    #[tokio::test]
    async fn a_push_that_answers_delta_more_pulls_the_delta() {
        let fake = Fake::signed_in();
        let chat = chat_written("chat_1", vec![message("m_1", "user", "hello")]);
        synced(&fake, &chat, 3, 3).await;
        let before = rows::state(&fake, "chat_1").await.unwrap().unwrap();
        let mut next = before.chat.clone();
        next.messages.push(message("m_2", "assistant", "answer"));
        next.touch();
        rows::commit(&fake, &before, &next).await.unwrap();
        note_dirty(&fake, "chat_1").await.unwrap();

        fake.answer(json!({
            "cursor": 6,
            "results": [{ "id": "chat_1", "deleted": false, "rev": 4, "orderRev": 4,
                "meta": next.meta, "order": ["m_1", "m_2"], "deltaMore": true }],
        }));
        fake.answer(json!({
            "rev": 4, "orderRev": 4, "hasMore": false,
            "order": ["m_1", "m_2"],
            "upserts": [{ "id": "m_2", "role": "assistant", "content": "answer from here", "createdAt": 20, "status": "complete" }],
            "removed": [],
        }));
        fake.answer(json!({ "cursor": 6, "hasMore": false, "changes": [] }));
        let mut settings = Settings::default();
        syncer(&fake).run(&mut settings).await.unwrap();

        let sent = fake.sent();
        assert_eq!(sent[0].0, "/api/sync/v2/chats");
        assert_eq!(sent[1].0, "/api/sync/v2/chats/chat_1/messages?since=3&orev=3&limit=500");
        let stored = rows::state(&fake, "chat_1").await.unwrap().unwrap();
        assert_eq!(stored.chat.messages.len(), 2);
        assert_eq!(stored.chat.messages[1].content, "answer from here");
        assert_eq!(stored.sync.rev, 4);
    }

    #[tokio::test]
    async fn the_accounts_settings_are_adopted_without_overwriting_the_local_key() {
        let fake = Fake::signed_in();
        // A cycle over a tab with no conversations: the feed, then the
        // account's own answers.
        fake.answer(json!({ "cursor": 0, "hasMore": false, "changes": [] }));
        fake.answer(json!({ "user": { "advancedMode": true, "cloudSync": true } }));
        fake.answer(json!({
            "providers": [{
                "id": "mine", "name": "Mine", "baseUrl": "https://api.example.com/v1",
                "models": ["model-a"], "apiKey": "sk-account", "updatedAt": 1,
            }],
        }));

        let mut settings = Settings::default();
        let report = syncer(&fake).run(&mut settings).await.unwrap();
        assert_eq!(report.pushed, 0);
        assert!(settings.advanced, "advanced mode is the account's answer");
        let endpoint = settings.endpoint.clone().unwrap();
        assert_eq!(endpoint.base_url, "https://api.example.com/v1");
        assert_eq!(endpoint.key, "sk-account");

        // A key typed in this browser stays: it belongs to this tab.
        let fake = Fake::signed_in();
        fake.answer(json!({ "cursor": 0, "hasMore": false, "changes": [] }));
        fake.answer(json!({ "user": { "advancedMode": false } }));
        fake.answer(json!({ "providers": [{ "id": "x", "baseUrl": "https://other/v1", "models": ["m"] }] }));
        let mut settings = Settings {
            endpoint: Some(Endpoint {
                base_url: "https://this-browser/v1".into(),
                models: vec!["local".into()],
                key: "sk-local".into(),
            }),
            ..Default::default()
        };
        syncer(&fake).run(&mut settings).await.unwrap();
        assert_eq!(settings.endpoint.unwrap().key, "sk-local");
        assert!(!settings.advanced);
    }

    #[test]
    fn a_tie_goes_to_the_account_and_a_newer_local_copy_wins() {
        let mine = chat_written("chat_1", vec![message("m_1", "user", "mine")]);
        let mut theirs = chat_written("chat_1", vec![message("m_1", "user", "theirs")]);
        theirs.meta.updated_at = mine.meta.updated_at;
        assert!(!local_is_newer(&mine, &theirs));
        let mut newer = mine.clone();
        newer.meta.updated_at = theirs.meta.updated_at + 1;
        assert!(local_is_newer(&newer, &theirs));
    }
}