//! What the agent remembers, in a tab.
//!
//! The same four kinds a desktop has, the same pins, the same rule that a memory
//! is data rather than a note to itself — and the same three answers, so a model
//! that learned to use `memory.remember` on a laptop does not have to learn a
//! second dialect here.
//!
//! What is different is where it lives and when it reaches a request. A desktop
//! keeps one file per account under the shared folder's `memory\` (`hook_core`'s
//! `lib::shared_dir`; `%USERPROFILE%\.hook` on Windows) and injects a frame into
//! the conversation so the prefix stays append-only. A tab
//! keeps the same document in its own storage and adds the same frame, built by
//! `frames` here: one hidden system message at the top of the request, so a chat
//! that has it never loses it and a chat that does not gain it once.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const KEY: &str = "memory";

/// How much a tab remembers. A desktop's caps are in its config; a tab has one
/// installation and no operator, so they are constants and they are small: the
/// pinned block is part of every request, and a memory that costs more than it
/// saves is a memory that should be forgotten.
pub const MAX_ENTRIES: usize = 200;
pub const MAX_PINNED: usize = 24;
pub const MAX_TEXT_CHARS: usize = 400;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: String,
    pub text: String,
    /// `user` | `feedback` | `project` | `reference`
    #[serde(default = "default_kind")]
    pub kind: String,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat_id: Option<String>,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
    /// Fields this build does not know, kept so a push never strips them.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

fn default_kind() -> String {
    "user".into()
}

/// The whole memory, as one document.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Memory {
    #[serde(default)]
    pub entries: Vec<Entry>,
    /// Bumped on every change, so a frame can say what a chat has been told.
    #[serde(default)]
    pub rev: i64,
}

impl Memory {
    pub fn live(&self) -> impl Iterator<Item = &Entry> {
        self.entries.iter().filter(|entry| !entry.text.trim().is_empty())
    }

    pub fn pinned(&self) -> Vec<&Entry> {
        self.live().filter(|entry| entry.pinned).collect()
    }

    /// The block a chat is told about, in a stable order: pinned first (that is
    /// what pinning is for), then by kind, then oldest first, so the same memory
    /// produces the same bytes on every machine.
    pub fn block(&self) -> String {
        let mut rows: Vec<&Entry> = self.live().collect();
        rows.sort_by(|a, b| {
            b.pinned
                .cmp(&a.pinned)
                .then_with(|| kind_rank(&a.kind).cmp(&kind_rank(&b.kind)))
                .then_with(|| a.created_at.cmp(&b.created_at))
                .then_with(|| a.id.cmp(&b.id))
        });
        rows.iter()
            .map(|entry| {
                let pin = if entry.pinned { " (pinned)" } else { "" };
                format!("- [{}]{} {}", entry.kind, pin, entry.text.trim())
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    /// The hidden frame a conversation carries.
    ///
    /// `hook-core` writes the same text for a desktop, down to the revision
    /// marker: a frame is replayed in place and a chat must be able to tell which
    /// one it already has, so `[memory rev N]` is the contract between them.
    pub fn marker_frame(&self) -> String {
        let rev = self.rev;
        let pinned = self.pinned();
        let mut text = format!("[memory rev {rev}]
");
        if pinned.is_empty() {
            text.push_str(
                "Nothing is pinned yet. Call remember to keep something about this person for later chats.",
            );
            return text;
        }
        text.push_str("Things you already know about this person, in every chat:
");
        let now = crate::now_ms();
        for entry in &pinned {
            text.push_str(&format!("- {} ({})
", entry.text, age(entry.updated_at, now)));
        }
        text.push_str(&format!(
            "({} of {} pinned. memory_search finds the rest; remember saves something new.)",
            pinned.len(),
            MAX_PINNED
        ));
        text
    }

    pub fn search(&self, query: &str, limit: usize) -> Vec<&Entry> {
        let words: Vec<String> = query
            .split_whitespace()
            .map(str::to_lowercase)
            .filter(|word| !word.is_empty())
            .collect();
        if words.is_empty() {
            return Vec::new();
        }
        let mut hits: Vec<&Entry> = self
            .live()
            .filter(|entry| {
                let haystack = entry.text.to_lowercase();
                words.iter().all(|word| haystack.contains(word))
            })
            .collect();
        // Pinned first, then the newest: a memory that is always in the prompt is
        // the one a query is most likely about.
        hits.sort_by(|a, b| {
            b.pinned
                .cmp(&a.pinned)
                .then_with(|| b.updated_at.cmp(&a.updated_at))
        });
        hits.truncate(limit.clamp(1, 12));
        hits
    }
}

fn kind_rank(kind: &str) -> u8 {
    match kind {
        "user" => 0,
        "feedback" => 1,
        "project" => 2,
        "reference" => 3,
        _ => 4,
    }
}

/// `memory.remember` → the answer `hook-core` gives, so one prompt teaches both.
pub fn remember(memory: &mut Memory, args: &Value) -> Result<Value, String> {
    let text = args
        .get("text")
        .and_then(Value::as_str)
        .map(|text| text.split_whitespace().collect::<Vec<_>>().join(" "))
        .unwrap_or_default();
    if text.trim().is_empty() {
        return Err("`text` is required: the fact to remember, in one sentence.".into());
    }
    let text: String = text.chars().take(MAX_TEXT_CHARS).collect();
    let kind = args
        .get("kind")
        .and_then(Value::as_str)
        .filter(|kind| matches!(*kind, "user" | "feedback" | "project" | "reference"))
        .unwrap_or("user")
        .to_string();
    // Who they are and how they want things answered are the two that belong in
    // every conversation; a project fact or a pointer is findable instead.
    let pinned = args
        .get("pin")
        .and_then(Value::as_bool)
        .unwrap_or(matches!(kind.as_str(), "user" | "feedback"));

    // Saving the same thing twice is one memory, not two.
    if let Some(existing) = memory
        .entries
        .iter_mut()
        .find(|entry| entry.text.eq_ignore_ascii_case(&text))
    {
        existing.kind = kind;
        existing.pinned = pinned;
        existing.updated_at = crate::now_ms();
        memory.rev += 1;
        return Ok(json!({
            "saved": true,
            "id": existing.id,
            "pinned": existing.pinned,
            "youKnow": memory.live().count(),
            "note": "This was already remembered; it is up to date now.",
        }));
    }

    if memory.live().count() >= MAX_ENTRIES {
        return Err(format!(
            "Memory is full ({MAX_ENTRIES} facts). Forget something first."
        ));
    }
    if pinned && memory.pinned().len() >= MAX_PINNED {
        return Err(format!(
            "Pinned memory is full ({MAX_PINNED} facts). Unpin one, or merge two into one."
        ));
    }

    let now = crate::now_ms();
    let entry = Entry {
        // The account takes `[A-Za-z0-9_-]{1,64}`, and two tabs can remember
        // something in the same millisecond: `next_id` is the one maker.
        id: crate::next_id("mem"),
        text,
        kind,
        pinned,
        chat_id: args
            .get("chat_id")
            .and_then(Value::as_str)
            .map(str::to_string),
        created_at: now,
        updated_at: now,
        extra: serde_json::Map::new(),
    };
    memory.entries.push(entry.clone());
    memory.rev += 1;
    Ok(json!({
        "saved": true,
        "id": entry.id,
        "pinned": entry.pinned,
        "youKnow": memory.live().count(),
        "pinnedCount": memory.pinned().len(),
        "pinnedLimit": MAX_PINNED,
    }))
}

/// `memory.forget` — by id, or by the text that identifies one entry.
pub fn forget(memory: &mut Memory, args: &Value) -> Result<Value, String> {
    let id = args
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let text = args
        .get("text")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty());

    let target = match (id, text) {
        (Some(id), _) => id.to_string(),
        (None, Some(text)) => {
            let hits = memory.search(text, 4);
            match hits.len() {
                1 => hits[0].id.clone(),
                0 => return Err("Nothing remembered matches that.".into()),
                _ => {
                    return Err(format!(
                        "More than one memory matches: {}. Pick one by id.",
                        hits.iter()
                            .map(|entry| format!("{} ({})", entry.text, entry.id))
                            .collect::<Vec<_>>()
                            .join("; ")
                    ))
                }
            }
        }
        (None, None) => return Err("`id` or `text` is required.".into()),
    };

    let before = memory.entries.len();
    memory.entries.retain(|entry| entry.id != target);
    if memory.entries.len() == before {
        return Err("Nothing remembered has that id.".into());
    }
    memory.rev += 1;
    Ok(json!({ "forgotten": target, "youKnow": memory.live().count() }))
}

/// The view Settings draws: live entries, pinned first then newest.
pub fn view(memory: &Memory, enabled: bool, now: i64) -> Value {
    let mut rows: Vec<&Entry> = memory.live().collect();
    rows.sort_by(|a, b| {
        b.pinned
            .cmp(&a.pinned)
            .then_with(|| b.updated_at.cmp(&a.updated_at))
    });
    let pinned = memory.pinned().len();
    json!({
        "enabled": enabled,
        "available": true,
        "entries": rows
            .iter()
            .map(|entry| json!({
                "id": entry.id,
                "text": entry.text,
                "kind": entry.kind,
                "pinned": entry.pinned,
                "chatId": entry.chat_id,
                "createdAt": entry.created_at,
                "updatedAt": entry.updated_at,
                "age": age(entry.updated_at, now),
            }))
            .collect::<Vec<_>>(),
        "pinned": pinned,
        "maxPinned": MAX_PINNED,
        "maxEntries": MAX_ENTRIES,
    })
}

fn normalise_text(raw: &str) -> String {
    raw.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(MAX_TEXT_CHARS)
        .collect()
}

/// A fact the person typed in Settings (or a one-line memory entry).
pub fn add_entry(memory: &mut Memory, text: &str, pinned: bool) -> Result<Entry, String> {
    let text = normalise_text(text);
    if text.chars().count() < 3 {
        return Err("That is too short to remember.".into());
    }
    let now = crate::now_ms();
    let pinned_now = memory.pinned().len();
    if let Some(existing) = memory
        .entries
        .iter_mut()
        .find(|entry| entry.text.eq_ignore_ascii_case(&text))
    {
        if pinned && !existing.pinned && pinned_now >= MAX_PINNED {
            return Err(format!(
                "Pinned memory is full ({MAX_PINNED} facts). Unpin one, or merge two into one."
            ));
        }
        existing.pinned = pinned;
        existing.updated_at = now;
        memory.rev += 1;
        return Ok(existing.clone());
    }
    if memory.live().count() >= MAX_ENTRIES {
        return Err(format!(
            "Memory is full ({MAX_ENTRIES} facts). Forget something first."
        ));
    }
    if pinned && memory.pinned().len() >= MAX_PINNED {
        return Err(format!(
            "Pinned memory is full ({MAX_PINNED} facts). Unpin one, or merge two into one."
        ));
    }
    let entry = Entry {
        id: crate::next_id("mem"),
        text,
        kind: "user".into(),
        pinned,
        chat_id: None,
        created_at: now,
        updated_at: now,
        extra: serde_json::Map::new(),
    };
    memory.entries.push(entry.clone());
    memory.rev += 1;
    Ok(entry)
}

pub fn update_entry(
    memory: &mut Memory,
    id: &str,
    text: Option<&str>,
    pinned: Option<bool>,
) -> Result<Entry, String> {
    let pinned_now = memory.pinned().len();
    let Some(entry) = memory.entries.iter_mut().find(|entry| entry.id == id) else {
        return Err("That memory no longer exists.".into());
    };
    if let Some(raw) = text {
        let text = normalise_text(raw);
        if text.chars().count() < 3 {
            return Err("A memory needs a few words.".into());
        }
        entry.text = text;
    }
    if let Some(next) = pinned {
        if next && !entry.pinned && pinned_now >= MAX_PINNED {
            return Err(format!(
                "Pinned memory is full ({MAX_PINNED} facts). Unpin something else first."
            ));
        }
        entry.pinned = next;
    }
    entry.updated_at = crate::now_ms();
    memory.rev += 1;
    Ok(entry.clone())
}

pub fn delete_entry(memory: &mut Memory, id: &str) -> Result<Entry, String> {
    let Some(index) = memory.entries.iter().position(|entry| entry.id == id) else {
        return Err("That memory no longer exists.".into());
    };
    let entry = memory.entries.remove(index);
    memory.rev += 1;
    Ok(entry)
}

pub fn clear_entries(memory: &mut Memory) -> Vec<Entry> {
    let removed = std::mem::take(&mut memory.entries);
    if !removed.is_empty() {
        memory.rev += 1;
    }
    removed
}

/// `memory.search` — the same answer as a desktop's.
pub fn search(memory: &Memory, args: &Value) -> Value {
    let query = args
        .get("query")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    if query.is_empty() {
        return json!({ "error": "memory_search needs a query." });
    }
    let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(8) as usize;
    let hits = memory.search(query, limit);
    if hits.is_empty() {
        return json!({
            "query": query,
            "results": [],
            "note": "Nothing remembered matches. Do not invent a memory."
        });
    }
    let now = crate::now_ms();
    json!({
        "query": query,
        "results": hits
            .iter()
            .map(|entry| json!({
                "id": entry.id,
                "text": entry.text,
                "kind": entry.kind,
                "pinned": entry.pinned,
                "age": age(entry.updated_at, now),
            }))
            .collect::<Vec<_>>(),
    })
}

fn age(when: i64, now: i64) -> String {
    let seconds = ((now - when).max(0)) / 1000;
    match seconds {
        0..=59 => "just now".into(),
        60..=3_599 => format!("{} min ago", seconds / 60),
        3_600..=86_399 => format!("{} h ago", seconds / 3600),
        _ => format!("{} d ago", seconds / 86_400),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn memory() -> Memory {
        Memory::default()
    }

    #[test]
    fn a_user_fact_is_pinned_and_a_project_fact_is_not() {
        let mut store = memory();
        let user = remember(&mut store, &json!({ "text": "Prefers short answers" })).unwrap();
        assert_eq!(user["pinned"], true);
        let project = remember(
            &mut store,
            &json!({ "text": "The parser lives in crates/parse", "kind": "project" }),
        )
        .unwrap();
        assert_eq!(project["pinned"], false);
        // The pin can be overridden, which is what the schema says.
        let quiet = remember(
            &mut store,
            &json!({ "text": "Lives in Berlin", "pin": false }),
        )
        .unwrap();
        assert_eq!(quiet["pinned"], false);
    }

    #[test]
    fn saving_the_same_fact_twice_updates_it_instead_of_duplicating_it() {
        let mut store = memory();
        remember(&mut store, &json!({ "text": "Prefers tabs" })).unwrap();
        let second = remember(&mut store, &json!({ "text": "prefers TABS" })).unwrap();
        assert_eq!(second["youKnow"], 1);
        assert_eq!(store.entries.len(), 1);
        assert_eq!(store.rev, 2);
    }

    #[test]
    fn a_memory_that_costs_more_than_it_saves_is_refused_with_a_way_out() {
        let mut store = memory();
        for index in 0..MAX_PINNED {
            remember(&mut store, &json!({ "text": format!("fact {index}") })).unwrap();
        }
        let refused = remember(&mut store, &json!({ "text": "one more" })).unwrap_err();
        assert!(refused.contains("Pinned memory is full"), "{refused}");
        assert!(refused.contains("Unpin"), "{refused}");
    }

    #[test]
    fn the_block_is_pinned_first_and_the_same_bytes_every_time() {
        let mut store = memory();
        remember(&mut store, &json!({ "text": "second", "pin": false })).unwrap();
        remember(&mut store, &json!({ "text": "first" })).unwrap();
        remember(&mut store, &json!({ "text": "feedback here", "kind": "feedback" })).unwrap();
        let block = store.block();
        let pinned_at = block.find("(pinned)").unwrap();
        let unpinned_at = block.find("second").unwrap();
        assert!(pinned_at < unpinned_at, "{block}");
        assert_eq!(block, store.block());
    }

    #[test]
    fn a_query_finds_by_every_word_and_prefers_what_is_pinned() {
        let mut store = memory();
        remember(&mut store, &json!({ "text": "invoice parser is fragile" })).unwrap();
        remember(
            &mut store,
            &json!({ "text": "the invoice format changed", "pin": false }),
        )
        .unwrap();
        let found = search(&store, &json!({ "query": "invoice" }));
        assert_eq!(found["results"].as_array().unwrap().len(), 2);
        assert_eq!(found["results"][0]["pinned"], true);

        let both = search(&store, &json!({ "query": "invoice parser" }));
        assert_eq!(both["results"].as_array().unwrap().len(), 1);

        let nothing = search(&store, &json!({ "query": "spaceship" }));
        assert!(nothing["note"].as_str().unwrap().contains("Do not invent"));
    }

    #[test]
    fn forget_takes_an_id_or_the_one_entry_the_text_identifies() {
        let mut store = memory();
        let saved = remember(&mut store, &json!({ "text": "Uses pnpm" })).unwrap();
        let id = saved["id"].as_str().unwrap().to_string();

        let by_text = forget(&mut store, &json!({ "text": "pnpm" })).unwrap();
        assert_eq!(by_text["forgotten"], id);
        assert_eq!(by_text["youKnow"], 0);

        assert!(forget(&mut store, &json!({ "text": "pnpm" })).is_err());
        assert!(forget(&mut store, &json!({})).is_err());
    }

    #[test]
    fn an_ambiguous_forget_lists_the_candidates_instead_of_guessing() {
        let mut store = memory();
        remember(&mut store, &json!({ "text": "prefers pnpm" })).unwrap();
        remember(&mut store, &json!({ "text": "prefers vitest", "pin": false })).unwrap();
        let error = forget(&mut store, &json!({ "text": "prefers" })).unwrap_err();
        assert!(error.contains("More than one"), "{error}");
        assert_eq!(store.entries.len(), 2);
    }

    #[test]
    fn a_document_written_before_a_field_existed_still_loads() {
        let old: Memory = serde_json::from_str(r#"{"entries":[{"id":"a","text":"hi"}]}"#).unwrap();
        assert_eq!(old.entries[0].kind, "user");
        assert!(!old.entries[0].pinned);
        assert_eq!(old.rev, 0);
    }
}
