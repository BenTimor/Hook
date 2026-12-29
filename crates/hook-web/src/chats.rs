//! The tab's conversations, one document each.
//!
//! The page's storage is a flat key/value store. The first shape kept every
//! conversation in one document under `chats`, so opening one chat read,
//! stringified and parsed every conversation this browser held — twice, on the
//! page's own thread — and the click's delay grew with the whole history. The
//! desktop has never done that: it keeps one file per conversation
//! (`chats/<id>.json` in `hook-core`). This is the same shape in a key/value
//! store:
//!
//! - `chats` is the index the sidebar draws: every chat's `meta`, no messages.
//! - `chat/<id>` is one conversation, messages and all.
//! - `chat/<id>/sync` is where that conversation stands with the account
//!   (`rows.rs`: its revision, its order, what changed here and has not been
//!   pushed).
//! - `chat/<id>/title` is the title an agent chose mid-turn (`host.rs` writes
//!   it; the turn's final save reads it into the meta).
//!
//! An index entry is a `Chat` with no messages, so `store::list` and the sync
//! stamps read the shape they always did. A copy an older build wrote — the
//! messages inline in `chats` — is split into its own documents by [`index`] on
//! the first read, and the index is rewritten without them.

use crate::host::Backend;
use crate::store::{Chat, CHATS_KEY};

/// One conversation's document.
pub fn chat_key(chat_id: &str) -> String {
    format!("chat/{chat_id}")
}

/// The title an agent chose for one conversation while its turn ran.
pub fn title_key(chat_id: &str) -> String {
    format!("chat/{chat_id}/title")
}

/// A chat's index entry: its meta, without its messages.
pub fn meta_of(chat: &Chat) -> Chat {
    Chat {
        meta: chat.meta.clone(),
        messages: Vec::new(),
    }
}

/// Puts a chat's meta in an index held in memory: replaces the entry with the
/// same id, or adds one. Says whether anything there changed.
pub fn upsert(index: &mut Vec<Chat>, chat: &Chat) -> bool {
    let meta = meta_of(chat);
    match index.iter_mut().find(|entry| entry.id() == meta.id()) {
        Some(entry) if *entry == meta => false,
        Some(entry) => {
            *entry = meta;
            true
        }
        None => {
            index.push(meta);
            true
        }
    }
}

/// Takes a chat out of an index held in memory; says whether it was there.
pub fn remove(index: &mut Vec<Chat>, chat_id: &str) -> bool {
    let before = index.len();
    index.retain(|entry| entry.id() != chat_id);
    index.len() != before
}

/// The index: every conversation's meta, with the messages of a one-document
/// copy split out into their own documents first.
pub async fn index(backend: &dyn Backend) -> Result<Vec<Chat>, String> {
    let stored = backend.load(CHATS_KEY).await?;
    let mut chats: Vec<Chat> = stored
        .and_then(|value| serde_json::from_value(value).ok())
        .unwrap_or_default();
    if !chats.iter().any(|chat| !chat.messages.is_empty()) {
        return Ok(chats);
    }
    // An older build kept the messages in the index itself. One document per
    // conversation now, and the index keeps only what the sidebar draws.
    let mut index = Vec::with_capacity(chats.len());
    for mut chat in chats.drain(..) {
        save_doc(backend, &chat).await?;
        chat.messages = Vec::new();
        index.push(chat);
    }
    save_index(backend, &index).await?;
    Ok(index)
}

/// Writes the index.
pub async fn save_index(backend: &dyn Backend, index: &[Chat]) -> Result<(), String> {
    let document = serde_json::to_value(index).map_err(|error| error.to_string())?;
    backend.save(CHATS_KEY, &document).await
}

/// Writes one conversation's document, without touching the index.
pub async fn save_doc(backend: &dyn Backend, chat: &Chat) -> Result<(), String> {
    let document = serde_json::to_value(chat).map_err(|error| error.to_string())?;
    backend.save(&chat_key(chat.id()), &document).await
}

/// Reads one conversation — its own document and nothing else.
pub async fn load(backend: &dyn Backend, chat_id: &str) -> Result<Option<Chat>, String> {
    let stored = backend.load(&chat_key(chat_id)).await?;
    Ok(stored.and_then(|value| serde_json::from_value::<Chat>(value).ok()))
}

/// Writes one conversation and its place in the index — what saving a
/// conversation does.
pub async fn save(backend: &dyn Backend, chat: &Chat) -> Result<(), String> {
    save_doc(backend, chat).await?;
    let mut index = index(backend).await?;
    upsert(&mut index, chat);
    save_index(backend, &index).await
}

/// Forgets one conversation's documents — the chat, where it stood with the
/// account, and its title — without reading the index.
pub async fn delete_doc(backend: &dyn Backend, chat_id: &str) -> Result<(), String> {
    backend
        .save(&chat_key(chat_id), &serde_json::Value::Null)
        .await?;
    backend
        .save(&title_key(chat_id), &serde_json::Value::Null)
        .await?;
    backend
        .save(&crate::rows::sync_key(chat_id), &serde_json::Value::Null)
        .await
}

/// Forgets one conversation: its documents and its index entry. Says whether
/// the index had it.
pub async fn delete(backend: &dyn Backend, chat_id: &str) -> Result<bool, String> {
    let mut index = index(backend).await?;
    let had = remove(&mut index, chat_id);
    if had {
        save_index(backend, &index).await?;
    }
    delete_doc(backend, chat_id).await?;
    Ok(had)
}

/// Every conversation with its messages — the whole-store questions only
/// (searching, the footprint, the model's `chats.find`). Opening one chat
/// reads that chat's own document and never this.
pub async fn all(backend: &dyn Backend) -> Result<Vec<Chat>, String> {
    let index = index(backend).await?;
    let mut out = Vec::with_capacity(index.len());
    for entry in index {
        match load(backend, entry.id()).await? {
            Some(chat) => out.push(chat),
            // A chat whose document is missing or unreadable still exists as
            // far as the list goes; it simply has no messages here.
            None => out.push(entry),
        }
    }
    Ok(out)
}
