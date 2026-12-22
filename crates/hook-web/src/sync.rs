//! What a tab shares with the account, and how two copies of a conversation
//! become one.
//!
//! A tab is a sign-in-able product, not a scratchpad: a conversation begun on a
//! phone continues here, and one begun here is on the desktop tonight. That is
//! the desktop's contract (`crates/hook-core/src/sync.rs`, `server/sync.mjs`),
//! and a tab keeps it with the same rules — because the rules are what make two
//! devices safe, not the language they are written in:
//!
//! 1. **The server merges, the client never does.** A push sends the conversation
//!    and takes back whatever the account decided, including a newer copy some
//!    other device wrote while this one was offline.
//! 2. **Newest wins, by the conversation's own stamp.** `meta.updatedAt` is what
//!    both sides compare; the clock is the one shared fact.
//! 3. **A delete is a tombstone, not an absence.** Without one the next pull puts
//!    the conversation back, which is how a deletion used to undo itself.
//! 4. **Off means off.** Signed out, or with the account's sync switch off, this
//!    module does nothing at all — no request, no cursor, no error in the way.
//!
//! The account also owns two settings a tab draws: advanced mode (a preference
//! every product shares) and the personal endpoint (a key the account keeps
//! encrypted so a phone can use it without it being typed twice). Both are read
//! here for the same reason: they are the account's answer, not this tab's.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::host::{Backend, HttpCall};
use crate::memory::{self, Entry, Memory};
use crate::store::{Chat, Endpoint, Settings, CHATS_KEY, SETTINGS_KEY};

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
    /// Conversations changed in this tab and not yet accepted by the account.
    /// The value is the stamp the push carries, so a later edit is not cleared
    /// by an older acknowledgement.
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
        // pushed or pulled, so a cycle over a small change stays small.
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
                let Some(mut chat) = crate::chats::load(self.backend, entry.id()).await? else {
                    continue;
                };
                if crate::store::repair(&mut chat) {
                    chat.touch();
                    crate::chats::save_doc(self.backend, &chat).await?;
                    mark_dirty(&mut state, &chat);
                    crate::chats::upsert(&mut index, &chat);
                }
            }
            state.layout = LAYOUT;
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

    // ---- push -------------------------------------------------------------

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
        let mut sent: Vec<(String, i64)> = Vec::new();

        for (id, stamp) in state.deleted.iter().take(PUSH_BATCH) {
            bodies.push(json!({ "id": id, "deleted": true, "updatedAt": stamp }));
            sent.push((id.clone(), *stamp));
        }
        let dirty: Vec<(String, i64)> = state
            .dirty
            .iter()
            .take(PUSH_BATCH)
            .map(|(id, stamp)| (id.clone(), *stamp))
            .collect();
        for (id, stamp) in dirty {
            let Some(mut chat) = crate::chats::load(self.backend, &id).await? else {
                // Deleted here between the mark and the push: the tombstone is
                // what the account needs, and `deleted` already carries it.
                continue;
            };
            // A conversation written before the layout was checked could still
            // carry the old shape; only the document is written, no stamp moved.
            crate::store::repair(&mut chat);
            // The stamp travels with the conversation, so an answer to an older
            // edit cannot be mistaken for an answer to this one.
            let mut body = serde_json::to_value(&chat).map_err(|error| error.to_string())?;
            if let Some(meta) = body.get_mut("meta").and_then(Value::as_object_mut) {
                meta.insert("updatedAt".into(), json!(stamp.max(chat.updated_at())));
            }
            bodies.push(body);
            sent.push((chat.id().to_string(), stamp));
        }

        if bodies.is_empty() {
            return Ok(());
        }

        let answer = self
            .backend
            .http(HttpCall {
                method: "POST",
                path: "/api/sync/chats".into(),
                body: Some(json!({ "chats": bodies })),
            })
            .await?;

        for (id, stamp) in sent {
            // Only a push at least as new as the mark clears it: a save that
            // happened while the request was in flight stays queued.
            if state.dirty.get(&id).copied().unwrap_or(-1) > stamp {
                continue;
            }
            state.dirty.remove(&id);
            state.deleted.remove(&id);
        }

        if let Some(results) = answer.get("results").and_then(Value::as_array) {
            for result in results {
                let Some(id) = result.get("id").and_then(Value::as_str) else {
                    continue;
                };
                let deleted = result.get("deleted").and_then(Value::as_bool).unwrap_or(false);
                if deleted {
                    crate::chats::delete_doc(self.backend, id).await?;
                    if crate::chats::remove(index, id) {
                        report.deleted += 1;
                    }
                    continue;
                }
                let Some(copy) = result.get("chat").cloned() else {
                    continue;
                };
                let Ok(mut theirs) = serde_json::from_value::<Chat>(copy) else {
                    continue;
                };
                crate::store::repair(&mut theirs);
                // The account's copy is the merged one: it may have a message
                // from another device that this tab has never seen.
                crate::chats::save_doc(self.backend, &theirs).await?;
                crate::chats::upsert(index, &theirs);
                report.pushed += 1;
            }
        }

        if let Some(cursor) = answer.get("cursor").and_then(Value::as_i64) {
            state.cursor = state.cursor.max(cursor);
        }
        Ok(())
    }

    // ---- pull -------------------------------------------------------------

    async fn pull(
        &self,
        state: &mut SyncState,
        index: &mut Vec<Chat>,
        report: &mut Report,
    ) -> Result<(), String> {
        // A page, then another while the service says there is more: a first
        // sign-in on an account with years of conversations is hundreds of rows.
        for _ in 0..50 {
            let answer = self
                .backend
                .http(HttpCall {
                    method: "GET",
                    path: format!("/api/sync/changes?since={}", state.cursor),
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
                        if !id.is_empty() && !state.dirty.contains_key(&id) {
                            crate::chats::delete_doc(self.backend, &id).await?;
                            if crate::chats::remove(index, &id) {
                                report.deleted += 1;
                            }
                        }
                    }
                    "chat" => {
                        let Some(copy) = change.get("chat").cloned() else {
                            continue;
                        };
                        let Ok(mut theirs) = serde_json::from_value::<Chat>(copy) else {
                            continue;
                        };
                        crate::store::repair(&mut theirs);
                        match index.iter().find(|entry| entry.id() == theirs.id()) {
                            // This tab has a newer copy: it is the one that has
                            // to travel, so it is queued rather than replaced.
                            Some(mine) if mine.updated_at() > theirs.updated_at() => {
                                state.dirty.insert(mine.id().to_string(), mine.updated_at());
                            }
                            _ => {
                                crate::chats::save_doc(self.backend, &theirs).await?;
                                crate::chats::upsert(index, &theirs);
                                report.pulled += 1;
                            }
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

// ---- the merge rules, as functions --------------------------------------
//
// The server merges and this crate takes its answer, so there is one merge
// algorithm and not two. What is left here are the two decisions a client still
// makes, and they are the ones that lose data when they are wrong.

/// Is the local copy the one that has to travel?
///
/// Strictly newer: on a tie the account's copy wins, because it is the one that
/// may already carry another device's message.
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
        (Some(mine), Some(theirs)) if mine != theirs => MineOrTheirs::mine(mine > theirs),
        (Some(_), None) => true,
        (None, Some(_)) => false,
        _ => MineOrTheirs::mine(mine.updated_at() > theirs.updated_at()),
    }
}

enum MineOrTheirs {}
impl MineOrTheirs {
    fn mine(value: bool) -> bool {
        value
    }
}

/// A conversation deleted here must stay deleted through the pull that follows.
pub fn is_tombstoned(state: &SyncState, chat_id: &str) -> bool {
    state.deleted.contains_key(chat_id)
}

/// Mark a conversation as changed here. The stamp is the one that will travel, so
/// a second edit while the first push is in flight is not cleared by its answer.
pub fn mark_dirty(state: &mut SyncState, chat: &Chat) {
    state.dirty.insert(chat.id().to_string(), chat.updated_at());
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

/// The keys a cycle may touch besides each conversation's own document
/// (`chats::chat_key`), for a caller that has to invalidate a cache.
pub const TOUCHED: [&str; 4] = [CHATS_KEY, SETTINGS_KEY, memory::KEY, SYNC_KEY];

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Message;
    use std::sync::Mutex;

    /// A page, as a test: documents in a map, answers in a queue.
    #[derive(Default)]
    struct Fake {
        documents: Mutex<BTreeMap<String, Value>>,
        answers: Mutex<Vec<Value>>,
        sent: Mutex<Vec<(String, Value)>>,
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
            self.answers.lock().unwrap().push(value);
        }
    }

    #[async_trait::async_trait]
    impl Backend for Fake {
        async fn http(&self, call: HttpCall) -> Result<Value, String> {
            self.sent
                .lock()
                .unwrap()
                .push((call.path.clone(), call.body.unwrap_or(Value::Null)));
            let mut answers = self.answers.lock().unwrap();
            if answers.is_empty() {
                return Ok(Value::Null);
            }
            Ok(answers.remove(0))
        }
        async fn load(&self, key: &str) -> Result<Option<Value>, String> {
            Ok(self.documents.lock().unwrap().get(key).cloned())
        }
        async fn save(&self, key: &str, value: &Value) -> Result<(), String> {
            self.documents
                .lock()
                .unwrap()
                .insert(key.to_string(), value.clone());
            Ok(())
        }
        fn token(&self) -> Option<String> {
            self.token.clone()
        }
    }

    fn chat(id: &str, when: i64, text: &str) -> Chat {
        let mut chat = Chat::new(id);
        let mut message = Message::new("user", text);
        message.created_at = when;
        chat.push(message);
        chat.meta.updated_at = when;
        chat
    }

    #[tokio::test]
    async fn a_signed_out_tab_sends_nothing() {
        let fake = Fake::default();
        let mut settings = Settings::default();
        let report = Syncer { backend: &fake }.run(&mut settings).await.unwrap();
        assert_eq!(report, Report::default());
        assert!(fake.sent.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_dirty_chat_is_pushed_with_the_account_copy_adopted() {
        let fake = Fake::signed_in();
        let mine = chat("chat_1", 10, "hello");
        fake.documents.lock().unwrap().insert(
            CHATS_KEY.into(),
            serde_json::to_value(vec![mine.clone()]).unwrap(),
        );
        let mut state = SyncState::default();
        mark_dirty(&mut state, &mine);
        fake.documents
            .lock()
            .unwrap()
            .insert(SYNC_KEY.into(), serde_json::to_value(&state).unwrap());

        // The account merges and answers with the conversation, plus a message
        // another device added, and a cursor.
        let mut merged = mine.clone();
        let mut reply = Message::new("assistant", "hi from the phone");
        reply.created_at = 20;
        merged.push(reply);
        merged.meta.updated_at = 20;
        fake.answer(json!({
            "cursor": 7,
            "results": [{ "id": "chat_1", "seq": 7, "deleted": false, "chat": merged }],
        }));
        fake.answer(json!({ "cursor": 7, "hasMore": false, "changes": [] }));

        let mut settings = Settings::default();
        let report = Syncer { backend: &fake }.run(&mut settings).await.unwrap();
        assert_eq!(report.pushed, 1);
        assert_eq!(report.cursor, 7);

        let sent = fake.sent.lock().unwrap().clone();
        assert_eq!(sent[0].0, "/api/sync/chats");
        assert_eq!(sent[0].1["chats"][0]["meta"]["id"], "chat_1");
        // A message carries what the service requires of one.
        assert!(sent[0].1["chats"][0]["messages"][0]["id"].is_string());
        assert_eq!(sent[0].1["chats"][0]["messages"][0]["status"], "complete");
        assert!(sent[0].1["chats"][0]["messages"][0]["createdAt"].is_number());

        let stored = Syncer { backend: &fake }.chats().await.unwrap();
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0].messages.len(), 2, "the other device's reply arrived");
        let state = Syncer { backend: &fake }.state().await.unwrap();
        assert!(state.dirty.is_empty(), "the push was acknowledged");
        assert_eq!(state.cursor, 7);
    }

    #[tokio::test]
    async fn a_chat_from_an_older_build_is_repaired_and_pushed_again() {
        let fake = Fake::signed_in();
        // What an older tab stored: an empty title, the engine's parsed
        // arguments and rows with no id of their own — each of which the
        // account service or the desktop refused.
        let mut old = chat("chat_1", 10, "hello");
        old.meta.title = String::new();
        old.messages[0].id = String::new();
        let mut call = Message::new("assistant", "");
        call.id = String::new();
        call.tool_calls = Some(json!([
            { "id": "call_1", "name": "execute_code", "arguments": { "machine": "BMO" } }
        ]));
        old.push(call);
        old.meta.updated_at = 10;
        fake.documents.lock().unwrap().insert(
            CHATS_KEY.into(),
            serde_json::to_value(vec![old]).unwrap(),
        );

        let mut settings = Settings::default();
        let _ = Syncer { backend: &fake }.run(&mut settings).await.unwrap();
        let sent = fake.sent.lock().unwrap().clone();
        assert_eq!(
            sent[0].0, "/api/sync/chats",
            "the repaired chat is queued without a local edit"
        );
        let pushed = &sent[0].1["chats"][0];
        assert_eq!(pushed["meta"]["title"], "Untitled");
        let text = pushed["messages"][1]["toolCalls"][0]["arguments"]
            .as_str()
            .expect("arguments stored as the JSON text the desktop reads");
        assert_eq!(serde_json::from_str::<Value>(text).unwrap()["machine"], "BMO");
        let user_id = pushed["messages"][0]["id"].as_str().expect("an id on the user row");
        let call_id = pushed["messages"][1]["id"].as_str().expect("an id on the call row");
        assert!(crate::store::safe_id(user_id), "{user_id:?}");
        assert!(crate::store::safe_id(call_id), "{call_id:?}");
        assert_ne!(user_id, call_id, "no two rows share an id");

        // And the repaired copy is what this tab keeps, with a newer stamp so
        // the account takes it over the old one.
        let stored = Syncer { backend: &fake }.chats().await.unwrap();
        assert_eq!(stored[0].meta.title, "Untitled");
        assert_eq!(stored[0].messages[0].id, user_id, "the pushed id is the stored one");
        assert!(stored[0].meta.updated_at > 10);
        assert!(Syncer { backend: &fake }.state().await.unwrap().dirty.is_empty());
    }

    #[tokio::test]
    async fn a_newer_local_chat_is_queued_instead_of_replaced() {
        let fake = Fake::signed_in();
        let mine = chat("chat_1", 30, "written offline");
        fake.documents.lock().unwrap().insert(
            CHATS_KEY.into(),
            serde_json::to_value(vec![mine.clone()]).unwrap(),
        );
        // Nothing to push yet: the tab has not been marked dirty.
        fake.answer(json!({
            "cursor": 3,
            "hasMore": false,
            "changes": [{
                "kind": "chat", "id": "chat_1", "seq": 3, "deleted": false,
                "updatedAt": 10, "chat": chat("chat_1", 10, "older"),
            }],
        }));

        let mut settings = Settings::default();
        let report = Syncer { backend: &fake }.run(&mut settings).await.unwrap();
        assert_eq!(report.pulled, 0);
        let stored = Syncer { backend: &fake }.chats().await.unwrap();
        assert_eq!(stored[0].messages[0].content, "written offline");
        // Queued, so the next cycle sends it.
        let state = Syncer { backend: &fake }.state().await.unwrap();
        assert_eq!(state.dirty.get("chat_1"), Some(&30));
    }

    #[tokio::test]
    async fn a_deletion_travels_as_a_tombstone_and_a_remote_delete_removes_the_file() {
        let fake = Fake::signed_in();
        fake.documents.lock().unwrap().insert(
            CHATS_KEY.into(),
            serde_json::to_value(vec![chat("chat_1", 10, "gone"), chat("chat_2", 12, "kept")])
                .unwrap(),
        );
        let mut state = SyncState::default();
        state.deleted.insert("chat_1".into(), 40);
        fake.documents
            .lock()
            .unwrap()
            .insert(SYNC_KEY.into(), serde_json::to_value(&state).unwrap());

        fake.answer(json!({ "cursor": 9, "results": [{ "id": "chat_1", "deleted": true }] }));
        fake.answer(json!({
            "cursor": 9,
            "hasMore": false,
            "changes": [{
                "kind": "chat", "id": "chat_2", "seq": 9, "deleted": true, "updatedAt": 50,
            }],
        }));

        let mut settings = Settings::default();
        let report = Syncer { backend: &fake }.run(&mut settings).await.unwrap();
        assert_eq!(report.deleted, 2);
        let stored = Syncer { backend: &fake }.chats().await.unwrap();
        assert!(stored.is_empty(), "both copies are gone");
        let sent = fake.sent.lock().unwrap().clone();
        assert_eq!(sent[0].1["chats"][0]["deleted"], true);
        assert_eq!(sent[0].1["chats"][0]["id"], "chat_1");
    }

    #[tokio::test]
    async fn the_accounts_settings_are_adopted_without_overwriting_the_local_key() {
        let fake = Fake::signed_in();
        // The cycle pulls first, then reads the account's own answers.
        fake.answer(json!({ "cursor": 0, "hasMore": false, "changes": [] }));
        fake.answer(json!({ "user": { "advancedMode": true, "cloudSync": true } }));
        fake.answer(json!({
            "providers": [{
                "id": "mine", "name": "Mine", "baseUrl": "https://api.example.com/v1",
                "models": ["model-a"], "apiKey": "sk-account", "updatedAt": 1,
            }],
        }));

        let mut settings = Settings::default();
        let report = Syncer { backend: &fake }.run(&mut settings).await.unwrap();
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
        Syncer { backend: &fake }.run(&mut settings).await.unwrap();
        assert_eq!(settings.endpoint.unwrap().key, "sk-local");
        assert!(!settings.advanced);
    }

    #[test]
    fn a_tie_goes_to_the_account_and_a_newer_local_copy_wins() {
        let mine = chat("chat_1", 10, "mine");
        let theirs = chat("chat_1", 10, "theirs");
        assert!(!local_is_newer(&mine, &theirs));
        let newer = chat("chat_1", 11, "newer");
        assert!(local_is_newer(&newer, &theirs));
    }
}