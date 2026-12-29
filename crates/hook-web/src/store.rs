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
/// What a conversation is called until its agent names it — the desktop's own
/// `DEFAULT_TITLE`, stored in the document rather than left empty, so the two
/// read the same file.
pub const DEFAULT_TITLE: &str = "Untitled";
pub const SETTINGS_KEY: &str = "settings";
pub const MEMORY_KEY: &str = "memory";
pub const DRAFTS_KEY: &str = "drafts";

/// One message, as it is kept.
///
/// **This is `hook-core`'s document, not a tab's own.** It was a private shape
/// once, and that is exactly why a tab could not sync: the account service (and
/// the desktop reading the answer back) wants `role`, `content`, `status` and
/// `createdAt` on a message with an `id` of its own, and a chat filed under
/// `meta`. Field for field this mirrors `hook_core::store::Message`, so a chat a
/// tab writes is a chat the server stores and the desktop opens, with nothing in
/// between that has to be kept in step.
///
/// Only what a tab can produce is here: a browser has no attachments (yet) and
/// no compaction, and a question stays a question only while a turn is parked on
/// it, which a tab does not do.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub role: String,
    #[serde(default)]
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_field: Option<String>,
    pub created_at: i64,
    /// complete | streaming | error | aborted
    #[serde(default = "complete")]
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Assistant tool calls, replayed verbatim to the provider.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Value>,
    /// Set on `role: "tool"` results: the call it answers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    /// Internal bookkeeping (memory frames, tool traffic) the user never sees.
    #[serde(default, skip_serializing_if = "is_false")]
    pub hidden: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// Everything else the document carries.
    ///
    /// A tab is not the only writer: a conversation that came from a desktop has
    /// `origin`, `usage`, `attachments`, `compaction` and a question card on its
    /// messages, and a phone may add a field tomorrow. The tab does not render
    /// those, so it must not delete them either — a copy that dropped them and
    /// pushed itself back would quietly strip a compacted chat's summary or a
    /// message's pictures off every device.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

fn complete() -> String {
    "complete".into()
}

fn is_false(value: &bool) -> bool {
    !*value
}

impl Message {
    pub fn new(role: &str, content: impl Into<String>) -> Self {
        Self {
            id: crate::next_id("m"),
            role: role.into(),
            content: content.into(),
            created_at: crate::now_ms(),
            status: "complete".into(),
            ..Default::default()
        }
    }

    /// A message the model sees and the reader does not.
    pub fn hidden(role: &str, content: impl Into<String>) -> Self {
        Self {
            hidden: true,
            ..Self::new(role, content)
        }
    }
}

/// What a conversation is, apart from its messages.
///
/// The subset of `hook_core::store::ChatMeta` a tab writes. Every required field
/// of that struct is here (`messageCount` has no default there, so leaving it
/// out makes the desktop refuse the file), and the fields only a desktop can
/// have — a coding folder, a remote owner, a sub-agent parent — are absent,
/// because a browser has none of them and `normalizeChat` fills what a device
/// omits.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMeta {
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_at: Option<i64>,
    /// Kept in step on every save; the server rewrites it on the way back.
    #[serde(default)]
    pub message_count: usize,
    #[serde(default)]
    pub preview: String,
    /// The model this conversation uses, as a ref. Absent means the device's
    /// default, exactly as on a desktop.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// The desktop's own fields — a sub-agent parent, a coding folder, an
    /// imported conversation's source — kept exactly as they arrived.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

/// One conversation: the desktop's file, which is also the account's row.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Chat {
    #[serde(default)]
    pub meta: ChatMeta,
    #[serde(default)]
    pub messages: Vec<Message>,
}

impl ChatMeta {
    /// What a list row shows for this meta: an unnamed chat is `Untitled`,
    /// exactly as on a desktop — the model names it with `set_title`, and
    /// until then a guess at the first words is not a title.
    pub fn display_title(&self) -> String {
        if self.title.trim().is_empty() {
            DEFAULT_TITLE.into()
        } else {
            self.title.clone()
        }
    }
}

impl Chat {
    pub fn new(id: impl Into<String>) -> Self {
        let now = crate::now_ms();
        Self {
            meta: ChatMeta {
                id: id.into(),
                title: DEFAULT_TITLE.into(),
                created_at: now,
                updated_at: now,
                ..Default::default()
            },
            messages: Vec::new(),
        }
    }

    pub fn id(&self) -> &str {
        &self.meta.id
    }

    pub fn updated_at(&self) -> i64 {
        self.meta.updated_at
    }

    /// What a list row shows. An unnamed chat is `Untitled`, exactly as on a
    /// desktop — the model names it with `set_title`, and until then a guess at
    /// the first words is not a title.
    pub fn display_title(&self) -> String {
        self.meta.display_title()
    }

    pub fn push(&mut self, message: Message) {
        self.messages.push(message);
        self.touch();
    }

    /// The stamp every save and every change writes, so the list order and the
    /// account's merge both have one answer.
    pub fn touch(&mut self) {
        self.meta.updated_at = crate::now_ms();
        self.meta.message_count = self.messages.len();
        self.meta.preview = self.preview();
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
    /// Share anonymous usage analytics from this tab. Absent means on; the
    /// choice is device-local and never an account preference.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub analytics_enabled: Option<bool>,
    /// Thinking and tool calls drawn in the conversation. Signed in, this is the
    /// account's answer (`sync.rs` adopts it); signed out it is this device's.
    #[serde(default)]
    pub advanced: bool,
    /// The account's cloud-sync switch, as this tab last read it. Absent means
    /// nobody has asked yet, which is not the same as "off".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cloud_sync: Option<bool>,
    /// The account's compaction preferences. Absent on a device that has never
    /// had one; an account with no answer leaves the defaults here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compact_auto: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compact_at_percent: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compact_self: Option<bool>,
    /// Whether memory is used in this tab's chats. Absent means on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_enabled: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Endpoint {
    pub base_url: String,
    #[serde(default)]
    pub models: Vec<String>,
    /// Kept in this tab's storage and sent only to that endpoint — directly when
    /// it is a local http one, through Hook's BYOK relay when it is https — and
    /// to the account's encrypted copy when signed in. Never anywhere else.
    #[serde(default)]
    pub key: String,
}

/// One conversation as a sidebar row. The list and the event that tells the
/// page a chat was just created both draw this shape.
pub fn row(chat: &Chat) -> Value {
    meta_row(&chat.meta)
}

/// One conversation's row, from its meta alone: what a sidebar draws and what
/// a `rows` event carries when a chat's meta changed.
pub fn meta_row(meta: &ChatMeta) -> Value {
    json!({
        "id": meta.id,
        "title": meta.display_title(),
        "preview": meta.preview,
        "updated_at": meta.updated_at,
        "pinned": meta.pinned,
    })
}

/// The conversations, newest first, as a list row needs them.
pub fn list(chats: &[Chat]) -> Value {
    let mut rows: Vec<&Chat> = chats.iter().collect();
    rows.sort_by(|a, b| b.meta.updated_at.cmp(&a.meta.updated_at));
    Value::Array(rows.into_iter().map(row).collect())
}

/// An id the account service accepts: one to sixty-four ASCII letters,
/// digits, underscores or hyphens. A chat with any message whose id is empty,
/// outside this set or shared with another message is refused as a whole (400),
/// which leaves it stuck in the tab forever, re-pushed on every sync cycle.
pub(crate) fn safe_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// Brings a conversation stored by an older build up to the desktop's document.
///
/// Three drifts made a tab's chat unreadable to the desktop, whose `Chat` is
/// the account's own shape: a tool call's `arguments` was stored as the
/// engine's parsed JSON value instead of the JSON text the provider sent, a new
/// chat's title was `""` instead of the desktop's `Untitled`, and a turn's
/// rows could be stored with an empty id (or two rows with the same one) —
/// the account service refuses such a chat outright. Reading any of them back is
/// fine here, so this only rewrites them. Returns whether anything changed,
/// which is the caller's cue to stamp the chat and queue it for the account
/// again.
pub fn repair(chat: &mut Chat) -> bool {
    let mut changed = false;
    if chat.meta.title.trim().is_empty() {
        chat.meta.title = DEFAULT_TITLE.into();
        changed = true;
    }
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    for message in &mut chat.messages {
        if !safe_id(&message.id) || !seen.insert(message.id.clone()) {
            message.id = crate::next_id("m");
            seen.insert(message.id.clone());
            changed = true;
        }
    }
    for message in &mut chat.messages {
        let Some(calls) = message
            .tool_calls
            .as_mut()
            .and_then(|value| value.as_array_mut())
        else {
            continue;
        };
        for call in calls {
            let Some(object) = call.as_object_mut() else {
                continue;
            };
            let text = match object.get("arguments") {
                Some(value) if value.is_string() => continue,
                Some(value) => hook_engine::history::arguments_text(value),
                None => "{}".into(),
            };
            object.insert("arguments".into(), Value::String(text));
            changed = true;
        }
    }
    changed
}

/// The list's own search: conversations whose messages match every word of
/// `query`, newest first.
///
/// This is the sidebar, not the tool. `chats.find` takes one pattern from a
/// model; a person typing in a search box types words, and every one of them
/// has to be there.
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
    ordered.sort_by(|a, b| b.meta.updated_at.cmp(&a.meta.updated_at));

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
                "chat_id": chat.meta.id,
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

/// The conversation tools, over the chats this tab holds.
///
/// The three questions are the desktop's (`hook-core/src/history.rs`): which
/// conversations are there, where were these words said, and what was actually
/// said there. The answers are the same shape, so a model reads one and then the
/// other without learning a second dialect.
///
/// The one difference is the pattern: a page has no regular-expression engine, so
/// `chats.find` matches the words themselves. The note in the answer says so
/// rather than letting a caller believe `\d+` worked.
pub fn chats(chats: &[Chat], path: &str, args: &Value) -> Value {
    match path {
        "chats.list" => list_conversations(chats, args),
        "chats.find" => find_in_conversations(chats, args),
        _ => read_conversation(chats, args),
    }
}

fn list_conversations(chats: &[Chat], args: &Value) -> Value {
    let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(20).clamp(1, 50) as usize;
    let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
    let query = args
        .get("query")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_lowercase();
    let mut ordered: Vec<&Chat> = chats
        .iter()
        .filter(|chat| query.is_empty() || chat.display_title().to_lowercase().contains(&query))
        .collect();
    ordered.sort_by(|a, b| b.meta.updated_at.cmp(&a.meta.updated_at));
    let total = ordered.len();
    let rows: Vec<Value> = ordered
        .into_iter()
        .skip(offset)
        .take(limit)
        .map(|chat| {
            json!({
                "chatId": chat.meta.id,
                "title": chat.display_title(),
                "updatedAt": chat.meta.updated_at,
                "preview": chat.meta.preview,
            })
        })
        .collect();
    let mut answer = json!({ "conversations": rows, "total": total, "offset": offset });
    if offset + limit < total {
        answer["nextOffset"] = json!(offset + limit);
    }
    answer
}

fn find_in_conversations(chats: &[Chat], args: &Value) -> Value {
    let pattern = args
        .get("regex")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_lowercase();
    if pattern.trim().is_empty() {
        return json!({ "error": "`regex` is required: the words to look for." });
    }
    let scope = args.get("in").and_then(Value::as_str).unwrap_or("both");
    let in_content = matches!(scope, "content" | "both");
    let in_title = matches!(scope, "title" | "both");
    let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(20).clamp(1, 40) as usize;
    let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
    let only: Option<Vec<&str>> = args
        .get("chat_ids")
        .and_then(Value::as_array)
        .map(|ids| ids.iter().filter_map(Value::as_str).collect())
        .filter(|ids: &Vec<&str>| !ids.is_empty());

    let mut ordered: Vec<&Chat> = chats
        .iter()
        .filter(|chat| {
            only
                .as_ref()
                .map_or(true, |ids| ids.contains(&chat.meta.id.as_str()))
        })
        .collect();
    ordered.sort_by(|a, b| b.meta.updated_at.cmp(&a.meta.updated_at));

    let mut seen = 0usize;
    let mut matches = Vec::new();
    for chat in ordered {
        if in_title && chat.display_title().to_lowercase().contains(&pattern) {
            seen += 1;
            if seen > offset && matches.len() < limit {
                matches.push(json!({
                    "chatId": chat.meta.id,
                    "title": chat.display_title(),
                    "messageId": Value::Null,
                    "role": "title",
                    "at": chat.meta.updated_at,
                    "snippet": chat.display_title(),
                }));
            }
        }
        if !in_content {
            continue;
        }
        for message in chat.messages.iter().rev() {
            if message.hidden || message.role == "tool" {
                continue;
            }
            if !message.content.to_lowercase().contains(&pattern) {
                continue;
            }
            seen += 1;
            if seen <= offset || matches.len() >= limit {
                continue;
            }
            matches.push(json!({
                "chatId": chat.meta.id,
                "title": chat.display_title(),
                "messageId": message.id,
                "role": message.role,
                "at": message.created_at,
                "snippet": excerpt(&message.content, &[pattern.as_str()]),
            }));
        }
        if matches.len() >= limit {
            break;
        }
    }
    let mut answer = json!({
        "regex": pattern,
        "matches": matches,
        "offset": offset,
        "note": "A browser tab matches the words themselves, not a regular expression.",
    });
    if matches_len(&answer) >= limit {
        answer["truncated"] = json!(true);
    }
    answer
}

fn matches_len(answer: &Value) -> usize {
    answer["matches"].as_array().map(Vec::len).unwrap_or(0)
}

fn read_conversation(chats: &[Chat], args: &Value) -> Value {
    let Some(id) = args.get("chat_id").and_then(Value::as_str) else {
        return json!({ "error": "`chat_id` is required: which conversation to read." });
    };
    let Some(chat) = chats.iter().find(|chat| chat.meta.id == id) else {
        return json!({ "error": format!("There is no conversation {id} in this tab.") });
    };
    let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(20).clamp(1, 40) as usize;
    let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
    let selected: Vec<&Message> = match args.get("ids").and_then(Value::as_array) {
        Some(ids) if !ids.is_empty() => {
            let wanted: Vec<&str> = ids.iter().filter_map(Value::as_str).collect();
            wanted
                .iter()
                .filter_map(|id| chat.messages.iter().find(|message| &message.id == id))
                .collect()
        }
        _ => chat.messages.iter().skip(offset).take(limit).collect(),
    };
    let messages: Vec<Value> = selected
        .iter()
        .map(|message| {
            json!({
                "id": message.id,
                "role": message.role,
                "at": message.created_at,
                "text": message.content.chars().take(2_000).collect::<String>(),
            })
        })
        .collect();
    let mut answer = json!({
        "chatId": chat.meta.id,
        "title": chat.display_title(),
        "messages": messages,
        "total": chat.messages.len(),
        "offset": offset,
    });
    if args.get("ids").and_then(Value::as_array).is_none() && offset + limit < chat.messages.len()
    {
        answer["nextOffset"] = json!(offset + limit);
    }
    answer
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
            chat.push(Message {
                role: role.to_string(),
                content: content.to_string(),
                created_at: when,
                ..Message::new(role, *content)
            });
        }
        // After the pushes, which stamp the clock themselves.
        chat.meta.updated_at = when;
        chat
    }

    #[test]
    fn an_unnamed_chat_is_untitled_until_the_model_names_it() {
        let mut fresh = Chat::new("chat_1");
        // The desktop's own sentinel, stored in the document and not only
        // filled in when a row is drawn.
        assert_eq!(fresh.meta.title, "Untitled");
        assert_eq!(fresh.display_title(), "Untitled");
        fresh.meta.title = "  ".into();
        assert_eq!(fresh.display_title(), "Untitled");
        fresh.meta.title = "Invoice parser".into();
        assert_eq!(fresh.display_title(), "Invoice parser");
    }

    #[test]
    fn repair_writes_the_desktop_document_and_only_once() {
        let mut chat = Chat::new("chat_1");
        // What an older build wrote: an empty title and the parsed arguments.
        chat.meta.title = String::new();
        let mut call = Message::new("assistant", "");
        call.tool_calls = Some(json!([
            {
                "id": "call_1",
                "name": "execute_code",
                "arguments": { "machine": "Hook Web", "code": "1 + 1", "timeout": 10 }
            }
        ]));
        chat.push(call);
        assert!(repair(&mut chat));
        assert_eq!(chat.meta.title, "Untitled");
        let text = chat.messages[0].tool_calls.as_ref().unwrap()[0]["arguments"]
            .as_str()
            .expect("arguments stored as the JSON text");
        let parsed: serde_json::Value = serde_json::from_str(text).unwrap();
        assert_eq!(parsed["machine"], "Hook Web");
        assert!(!repair(&mut chat), "a repaired chat is left alone");
    }

    #[test]
    fn repair_gives_every_row_a_safe_id_of_its_own() {
        let mut chat = Chat::new("chat_1");
        // What the row-id bug wrote: a tool call and its result with empty ids,
        // and two rows sharing one id. The account service refuses the whole
        // chat for either.
        let mut user = Message::new("user", "go");
        user.id = "m_kept".into();
        chat.push(user);
        let mut call = Message::new("assistant", "");
        call.id = String::new();
        chat.push(call);
        let mut result = Message::new("tool", "1");
        result.id = String::new();
        chat.push(result);
        let mut first = Message::new("assistant", "one");
        first.id = "m_twice".into();
        chat.push(first);
        let mut second = Message::new("assistant", "two");
        second.id = "m_twice".into();
        chat.push(second);
        let mut odd = Message::new("assistant", "three");
        odd.id = "not a safe id!".into();
        chat.push(odd);

        assert!(repair(&mut chat));
        assert_eq!(chat.messages[0].id, "m_kept", "a good id stays as it was");
        let mut seen = std::collections::HashSet::new();
        for message in &chat.messages {
            assert!(safe_id(&message.id), "unsafe id {:?}", message.id);
            assert!(seen.insert(message.id.clone()), "duplicate id {:?}", message.id);
        }
        assert_eq!(chat.messages[3].id, "m_twice", "the first holder keeps it");
        assert!(!repair(&mut chat), "a repaired chat is left alone");
    }

    #[test]
    fn a_preview_skips_hidden_messages_and_tool_results() {
        let mut chat = Chat::new("chat_1");
        chat.push(Message::new("user", "hello"));
        chat.push(Message::new("tool", "[stderr]"));
        chat.push(Message::new("assistant", "Done.  The board\nhas the task."));
        // A change stamps the message count and the preview together.
        chat.touch();
        assert_eq!(chat.meta.preview, "Done. The board has the task.");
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
    fn a_desktop_chat_keeps_the_fields_a_tab_does_not_draw() {
        // A conversation written on a desktop: a sub-agent parent on the meta, a
        // compaction summary, an attachment and a usage block on the messages.
        // The tab must hand all of it back exactly as it arrived — it draws none
        // of it, and deleting it would strip the desktop's chat on the way back.
        let document = r#"{
            "meta": {
                "id": "chat_1",
                "title": "Named elsewhere",
                "createdAt": 10,
                "updatedAt": 20,
                "pinned": true,
                "messageCount": 2,
                "preview": "hello",
                "agent": { "parent": "chat_0", "task": "look it up" },
                "deviceId": "dev_1"
            },
            "messages": [
                { "id": "m_1", "role": "user", "content": "hello", "createdAt": 10,
                  "status": "complete",
                  "attachments": [{ "picture": "pic_abc", "name": "shot.png" }] },
                { "id": "m_2", "role": "compaction", "content": "summary", "createdAt": 20,
                  "status": "complete", "hidden": true,
                  "compaction": { "messages": 8, "before": 9000, "after": 900 },
                  "usage": { "inputTokens": 9000, "outputTokens": 200 } }
            ]
        }"#;
        let chat: Chat = serde_json::from_str(document).unwrap();
        assert_eq!(chat.meta.id, "chat_1");
        assert!(chat.meta.pinned);
        assert_eq!(chat.messages.len(), 2);
        // The summary is a compaction message: `content` is read, the rest kept.
        assert_eq!(chat.messages[1].role, "compaction");
        assert!(chat.messages[1].hidden);

        let back = serde_json::to_value(&chat).unwrap();
        assert_eq!(back["meta"]["agent"]["task"], "look it up");
        assert_eq!(back["meta"]["deviceId"], "dev_1");
        assert_eq!(back["messages"][0]["attachments"][0]["picture"], "pic_abc");
        assert_eq!(back["messages"][1]["compaction"]["before"], 9000);
        assert_eq!(back["messages"][1]["usage"]["inputTokens"], 9000);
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
        original.meta.title = "Named".into();
        original.meta.model = Some("hook/some-model".into());
        let text = serde_json::to_string(&original).unwrap();
        let back: Chat = serde_json::from_str(&text).unwrap();
        assert_eq!(original, back);
        // An older document without the newer fields still loads.
        let older: Chat = serde_json::from_str(r#"{"meta":{"id":"chat_2"},"messages":[]}"#).unwrap();
        assert_eq!(older.meta.title, "");
        assert_eq!(older.meta.model, None);
    }

    #[test]
    fn the_conversation_tools_answer_the_three_questions() {
        let chats = vec![
            chat("a", 10, &[("user", "the invoice is late"), ("assistant", "I will chase it")]),
            chat("b", 20, &[("user", "port 5174 is taken")]),
        ];

        let listed = chats_of(&chats, "chats.list", &json!({ "limit": 1 }));
        assert_eq!(listed["total"], json!(2));
        assert_eq!(listed["conversations"][0]["chatId"], json!("b"));
        assert_eq!(listed["nextOffset"], json!(1));

        // A tab matches the words themselves, and says so once.
        let found = chats_of(&chats, "chats.find", &json!({ "regex": "invoice" }));
        assert_eq!(found["matches"].as_array().unwrap().len(), 1);
        assert_eq!(found["matches"][0]["chatId"], json!("a"));
        assert!(found["note"]
            .as_str()
            .unwrap()
            .contains("not a regular expression"));

        let named = chats_of(
            &chats,
            "chats.find",
            &json!({ "regex": "invoice", "chat_ids": ["b"] }),
        );
        assert_eq!(named["matches"].as_array().unwrap().len(), 0);

        let read = chats_of(&chats, "chats.read", &json!({ "chat_id": "a" }));
        assert_eq!(read["messages"].as_array().unwrap().len(), 2);
        assert_eq!(read["messages"][1]["text"], json!("I will chase it"));
    }

    fn chats_of(list: &[Chat], path: &str, args: &Value) -> Value {
        chats(list, path, args)
    }
}
