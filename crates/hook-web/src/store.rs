//! What a tab keeps, and what "local only" means.
//!
//! A browser tab has no folder and no file. It has one key/value store — the
//! browser's own — and this module is the only place that decides what goes in
//! it. Two rules shape it:
//!
//! 1. **Storage is behind the data.** Nothing here is a filesystem, and nothing
//!    here is offered to the model; `fs.*` is refused (`host.rs`). A chat, a
//!    setting, a draft and a memory entry are documents under a key, the way the
//!    desktop has a chat file, a `settings.json` and a memory folder.
//! 2. **Signed out still works.** Everything a tab needs to run a conversation
//!    is here: the chat, its title and model, the settings, the drafts and the
//!    memories. Only the account's own data — Workspace, machines, the model
//!    catalogue Hook sells — needs a session, and without one the model is one
//!    the person typed in themselves.
//!
//! The shape is deliberately the same as `hook-core`'s where it can be, so the
//! two read the same way; a tab is a product with the same data model, not a
//! third one.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// The keys a tab writes. They are the whole namespace.
pub const CHATS_KEY: &str = "chats";
pub const SETTINGS_KEY: &str = "settings";
pub const MEMORY_KEY: &str = "memory";
pub const DRAFTS_KEY: &str = "drafts";

/// One message, as it is kept.
///
/// The roles are the engine's, plus the two a conversation needs that a model
/// never sees: `tool` and `question`. A hidden message is kept and not drawn,
/// which is how memory frames and compaction summaries survive a reload.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct StoredMessage {
    pub role: String,
    #[serde(default)]
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Value>,
    #[serde(default, skip_serializing_if = "::std::vec::Vec::is_empty")]
    pub images: Vec<String>,
    #[serde(default)]
    pub hidden: bool,
    #[serde(default)]
    pub created_at: i64,
    /// Set on a tool result: the call it answers. Without it a replayed
    /// conversation sends a tool message with no `tool_call_id`, and the
    /// endpoint refuses every later message in that chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    #[serde(default)]
    pub is_error: bool,
}

impl StoredMessage {
    pub fn new(role: &str, content: impl Into<String>) -> Self {
        Self {
            role: role.into(),
            content: content.into(),
            created_at: crate::now_ms(),
            ..Default::default()
        }
    }
}

/// One conversation.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Chat {
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub messages: Vec<StoredMessage>,
    /// The model this conversation uses. A tab falls back to the device default
    /// when this is unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
}

impl Chat {
    pub fn new(id: impl Into<String>) -> Self {
        let now = crate::now_ms();
        Self {
            id: id.into(),
            title: String::new(),
            messages: Vec::new(),
            model: None,
            created_at: now,
            updated_at: now,
        }
    }

    /// What a list row shows. An unnamed chat is `Untitled`, exactly as on a
    /// desktop — the model names it with `set_title`, and until then a guess at
    /// the first words is not a title.
    pub fn display_title(&self) -> String {
        if self.title.trim().is_empty() {
            "Untitled".into()
        } else {
            self.title.clone()
        }
    }

    pub fn push(&mut self, message: StoredMessage) {
        self.updated_at = crate::now_ms();
        self.messages.push(message);
    }

    /// The last line worth showing in a list, which is the desktop's rule: no
    /// tool results, nothing hidden, nothing blank.
    pub fn preview(&self) -> String {
        self.messages
            .iter()
            .rev()
            .filter(|message| !message.hidden && message.role != "tool")
            .find(|message| !message.content.trim().is_empty())
            .map(|message| {
                let line = message.content.replace('\n', " ");
                let collapsed = line.split_whitespace().collect::<Vec<_>>().join(" ");
                let mut out: String = collapsed.chars().take(160).collect();
                if collapsed.chars().count() > 160 {
                    out.push('…');
                }
                out
            })
            .unwrap_or_default()
    }
}

/// The device's own settings. Absent fields mean the default, so a new field
/// never invalidates a stored document.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Settings {
    /// The default model for a new conversation. A ref is `provider/model`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// A personal endpoint: the base URL, the model names it serves, and the key.
    /// This is the signed-out path: without an account, Hook serves no model.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<Endpoint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub theme: Option<String>,
    /// Thinking and tool calls drawn in the conversation.
    #[serde(default)]
    pub advanced: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Endpoint {
    pub base_url: String,
    #[serde(default)]
    pub models: Vec<String>,
    /// Kept in this tab's storage and sent only to that endpoint, exactly as the
    /// desktop keeps it in `settings.json` rather than the account file.
    #[serde(default)]
    pub key: String,
}

/// The conversations, newest first, as a list row needs them.
pub fn list(chats: &[Chat]) -> Value {
    let mut rows: Vec<&Chat> = chats.iter().collect();
    rows.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    Value::Array(
        rows.into_iter()
            .map(|chat| {
                json!({
                    "id": chat.id,
                    "title": chat.display_title(),
                    "preview": chat.preview(),
                    "updated_at": chat.updated_at,
                })
            })
            .collect(),
    )
}

/// `chats.search` — find something said earlier.
///
/// The rule matches `hook-core`'s: a case-insensitive match on any word of the
/// query, newest first, capped. A tab has no index, and a conversation list is
/// small enough that scanning it is the honest implementation.
pub fn search_chats(chats: &[Chat], args: &Value) -> Value {
    let query = args
        .get("query")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_lowercase();
    let words: Vec<&str> = query.split_whitespace().filter(|word| !word.is_empty()).collect();
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(5)
        .clamp(1, 12) as usize;

    if words.is_empty() {
        return json!({ "matches": [], "note": "A query is required." });
    }

    let mut ordered: Vec<&Chat> = chats.iter().collect();
    ordered.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));

    let mut matches = Vec::new();
    for chat in ordered {
        for message in chat.messages.iter().rev() {
            if message.hidden || message.role == "tool" {
                continue;
            }
            let haystack = message.content.to_lowercase();
            if !words.iter().all(|word| haystack.contains(word)) {
                continue;
            }
            matches.push(json!({
                "chat_id": chat.id,
                "title": chat.display_title(),
                "role": message.role,
                "text": excerpt(&message.content, &words),
                "when": message.created_at,
            }));
            if matches.len() >= limit {
                return json!({ "matches": matches });
            }
        }
    }
    json!({ "matches": matches })
}

/// The sentence around the first word that matched, so a result reads as a
/// quotation rather than a wall of text.
fn excerpt(text: &str, words: &[&str]) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let lower = collapsed.to_lowercase();
    let at = words
        .iter()
        .filter_map(|word| lower.find(word))
        .min()
        .unwrap_or(0);
    let start = collapsed[..at].char_indices().rev().nth(120).map(|(index, _)| index).unwrap_or(0);
    let mut out: String = collapsed[start..].chars().take(240).collect();
    if start > 0 {
        out.insert(0, '…');
    }
    if collapsed[start..].chars().count() > 240 {
        out.push('…');
    }
    out
}

/// A draft is the composer's text, kept per chat so a reload does not lose it.
pub fn set_draft(drafts: &mut serde_json::Map<String, Value>, chat_id: &str, text: &str) {
    if text.trim().is_empty() {
        drafts.remove(chat_id);
    } else {
        drafts.insert(chat_id.to_string(), json!(text));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chat(id: &str, when: i64, lines: &[(&str, &str)]) -> Chat {
        let mut chat = Chat::new(id);
        for (role, content) in lines {
            chat.push(StoredMessage {
                role: role.to_string(),
                content: content.to_string(),
                created_at: when,
                ..Default::default()
            });
        }
        // After the pushes, which stamp the clock themselves.
        chat.updated_at = when;
        chat
    }

    #[test]
    fn an_unnamed_chat_is_untitled_until_the_model_names_it() {
        let mut fresh = Chat::new("chat_1");
        assert_eq!(fresh.display_title(), "Untitled");
        fresh.title = "  ".into();
        assert_eq!(fresh.display_title(), "Untitled");
        fresh.title = "Invoice parser".into();
        assert_eq!(fresh.display_title(), "Invoice parser");
    }

    #[test]
    fn a_preview_skips_hidden_messages_and_tool_results() {
        let mut chat = Chat::new("chat_1");
        chat.push(StoredMessage::new("user", "hello"));
        chat.push(StoredMessage {
            role: "tool".into(),
            content: "[stderr]".into(),
            ..Default::default()
        });
        chat.push(StoredMessage {
            role: "assistant".into(),
            content: "Done.  The board\nhas the task.".into(),
            ..Default::default()
        });
        assert_eq!(chat.preview(), "Done. The board has the task.");
    }

    #[test]
    fn the_list_is_newest_first_and_carries_what_a_row_draws() {
        let chats = vec![
            chat("a", 10, &[("user", "first")]),
            chat("b", 20, &[("user", "second")]),
        ];
        let rows = list(&chats);
        assert_eq!(rows[0]["id"], "b");
        assert_eq!(rows[0]["preview"], "second");
        assert_eq!(rows[0]["title"], "Untitled");
    }

    #[test]
    fn a_search_finds_words_across_conversations_and_quotes_them() {
        let chats = vec![
            chat("a", 10, &[("user", "the invoice parser is broken")]),
            chat("b", 20, &[("assistant", "the parser passes now")]),
        ];
        let found = search_chats(&chats, &json!({ "query": "parser" }));
        let matches = found["matches"].as_array().unwrap();
        assert_eq!(matches.len(), 2);
        // Newest first, so the conversation that mentions it last is first.
        assert_eq!(matches[0]["chat_id"], "b");
        assert!(matches[1]["text"].as_str().unwrap().contains("invoice parser"));

        // Every word has to be there, which is what makes a two-word query useful.
        let exact = search_chats(&chats, &json!({ "query": "invoice broken" }));
        assert_eq!(exact["matches"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn a_search_respects_the_cap_and_says_nothing_about_an_empty_query() {
        let chats: Vec<Chat> = (0..20)
            .map(|index| chat(&format!("c{index}"), index as i64, &[("user", "the word")]))
            .collect();
        let found = search_chats(&chats, &json!({ "query": "word", "limit": 3 }));
        assert_eq!(found["matches"].as_array().unwrap().len(), 3);
        let empty = search_chats(&chats, &json!({ "query": "   " }));
        assert_eq!(empty["matches"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn a_draft_is_kept_per_chat_and_removed_when_it_is_emptied() {
        let mut drafts = serde_json::Map::new();
        set_draft(&mut drafts, "chat_1", "half a sentence");
        assert_eq!(drafts["chat_1"], "half a sentence");
        set_draft(&mut drafts, "chat_1", "   ");
        assert!(!drafts.contains_key("chat_1"));
    }

    #[test]
    fn a_stored_chat_survives_a_round_trip_without_losing_a_field() {
        let mut original = chat("chat_1", 5, &[("user", "hi")]);
        original.title = "Named".into();
        original.model = Some("hook/some-model".into());
        let text = serde_json::to_string(&original).unwrap();
        let back: Chat = serde_json::from_str(&text).unwrap();
        assert_eq!(original, back);
        // An older document without the newer fields still loads.
        let older: Chat = serde_json::from_str(r#"{"id":"chat_2","messages":[]}"#).unwrap();
        assert_eq!(older.title, "");
        assert_eq!(older.model, None);
    }
}
