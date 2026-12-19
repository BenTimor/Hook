//! Looking through the conversations this account keeps on this machine.
//!
//! Three functions, one question each: which conversations are there
//! (`chats.list`), where were these words said (`chats.find`), and what was
//! actually said there (`chats.read`). They are how the agent gets at its own
//! folded history — a compaction marker hides the older turns from the *request*,
//! never from the store — and how it helps someone who half-remembers a chat.
//!
//! The search reads the same store the chat list and the account's sync use, so
//! what the person can find, the agent can find. It is bounded like any other tool
//! answer: a chat is read one page at a time, and a pattern is a regular
//! expression with the same limits `fs.search` puts on one, because a runaway
//! search blocks the turn that asked for it.

use regex::RegexBuilder;
use serde_json::{json, Value};

use crate::store::{plain_text, truncate, Chat, Message, Store};

/// Most conversations one scan reads. The store's own search stops at 24 hits;
/// this is a different question — a pattern can match nothing in a chat — so the
/// bound is on the work, and the answer says when it was reached.
const MAX_SCAN_CHATS: usize = 400;

/// Longest single message handed back. A message is a step of a conversation, not
/// a file: one that no longer fits is read from the store's own file by whoever
/// needs it, and the agent gets the part around the match.
const MAX_MESSAGE_CHARS: usize = 2_000;

/// Longest snippet around a match.
const SNIPPET_CHARS: usize = 180;

/// Longest pattern accepted, and the compiled size ceiling. `fs.search` uses the
/// same idea: a pattern is data from a model, and a compiled automaton is memory.
const MAX_PATTERN_CHARS: usize = 300;
const MAX_REGEX_BYTES: usize = 1 << 20;

pub fn handles(path: &str) -> bool {
    matches!(path, "chats.list" | "chats.find" | "chats.read")
}

/// Run one `chats.*` call and return the JSON handed back to the model.
///
/// `current` is the conversation the turn is running in. A model does not see its
/// own chat id, so the word `this` (or leaving it out) means that chat — which is
/// the one an agent reaches for after folding itself.
pub fn execute(store: &Store, path: &str, args: &Value, current: &str) -> String {
    match path {
        "chats.list" => list(store, args),
        "chats.find" => find(store, args, current),
        "chats.read" => read(store, args, current),
        other => json!({ "error": format!("Unknown conversation tool: {other}") }).to_string(),
    }
}

/// `this` and `here`, in any case the model writes them, mean the conversation
/// the turn is in. Anything else is an id from a previous result.
fn resolve_id<'a>(raw: &'a str, current: &'a str) -> &'a str {
    match raw.trim() {
        "" | "this" | "here" | "this chat" | "this conversation" => current,
        other => other,
    }
}

/// `chats.list`: the conversations, newest first.
fn list(store: &Store, args: &Value) -> String {
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(20)
        .clamp(1, 50) as usize;
    let offset = args
        .get("offset")
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    let query = args
        .get("query")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default()
        .to_lowercase();

    let metas = match store.list() {
        Ok(metas) => metas,
        Err(error) => return json!({ "error": format!("Could not read your chats: {error}") }).to_string(),
    };
    let matching: Vec<_> = metas
        .into_iter()
        .filter(|meta| query.is_empty() || meta.title.to_lowercase().contains(&query))
        .collect();
    let total = matching.len();
    let page: Vec<Value> = matching
        .iter()
        .skip(offset)
        .take(limit)
        .map(|meta| {
            json!({
                "chatId": meta.id,
                "title": meta.title,
                "updatedAt": meta.updated_at,
                "createdAt": meta.created_at,
                "messages": meta.message_count,
                "preview": truncate(&plain_text(&meta.preview), 160),
            })
        })
        .collect();
    let mut answer = json!({
        "conversations": page,
        "total": total,
        "offset": offset,
    });
    if offset + limit < total {
        answer["nextOffset"] = json!(offset + limit);
    }
    if total == 0 {
        answer["note"] = json!(
            "No conversation has that in its title. List without a query, or search what was said with chats.find."
        );
    }
    answer.to_string()
}

/// `chats.find`: a regular expression over the messages, the titles, or both.
fn find(store: &Store, args: &Value, current: &str) -> String {
    let Some(pattern) = args.get("regex").and_then(Value::as_str) else {
        return json!({ "error": "`regex` is required: the pattern to look for." }).to_string();
    };
    if pattern.trim().is_empty() || pattern.chars().count() > MAX_PATTERN_CHARS {
        return json!({
            "error": format!(
                "`regex` must be 1 to {MAX_PATTERN_CHARS} characters."
            )
        })
        .to_string();
    }
    let case_sensitive = args
        .get("case_sensitive")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let regex = match RegexBuilder::new(pattern)
        .case_insensitive(!case_sensitive)
        .size_limit(MAX_REGEX_BYTES)
        .build()
    {
        Ok(regex) => regex,
        Err(error) => {
            return json!({ "error": format!("That is not a regular expression Hook can run: {error}") })
                .to_string()
        }
    };
    let scope = args.get("in").and_then(Value::as_str).unwrap_or("both");
    let in_content = matches!(scope, "content" | "both");
    let in_title = matches!(scope, "title" | "both");
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(20)
        .clamp(1, 40) as usize;
    let offset = args
        .get("offset")
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    let only: Option<Vec<String>> = args
        .get("chat_ids")
        .and_then(Value::as_array)
        .map(|ids| {
            ids.iter()
                .filter_map(Value::as_str)
                .map(|id| resolve_id(id, current).to_string())
                .collect()
        })
        .filter(|ids: &Vec<String>| !ids.is_empty());

    let metas = match store.list() {
        Ok(metas) => metas,
        Err(error) => return json!({ "error": format!("Could not read your chats: {error}") }).to_string(),
    };
    let mut scanned = 0usize;
    let mut matches: Vec<Value> = Vec::new();
    let mut seen = 0usize;
    let mut capped = false;
    for meta in metas {
        if only
            .as_ref()
            .is_some_and(|ids| !ids.iter().any(|id| id == &meta.id))
        {
            continue;
        }
        if scanned >= MAX_SCAN_CHATS {
            capped = true;
            break;
        }
        scanned += 1;
        let title_hit = in_title && regex.is_match(&meta.title);
        let Ok(chat) = store.load(&meta.id) else {
            continue;
        };
        let mut hits: Vec<Value> = Vec::new();
        if title_hit {
            hits.push(json!({
                "messageId": Value::Null,
                "role": "title",
                "at": meta.updated_at,
                "snippet": meta.title,
            }));
        }
        if in_content {
            for message in &chat.messages {
                let Some(found) = hit(&regex, message) else {
                    continue;
                };
                hits.push(found);
                // One conversation cannot flood a page: the others matter as
                // much, and a chat that repeats a word 200 times has said it.
                if hits.len() >= limit {
                    capped = true;
                    break;
                }
            }
        }
        if hits.is_empty() {
            continue;
        }
        for hit in hits {
            seen += 1;
            if seen <= offset {
                continue;
            }
            if matches.len() >= limit {
                capped = true;
                break;
            }
            let mut entry = hit;
            entry["chatId"] = json!(meta.id);
            entry["title"] = json!(meta.title);
            matches.push(entry);
        }
        if matches.len() >= limit {
            capped = true;
            break;
        }
    }

    let mut answer = json!({
        "regex": pattern,
        "matches": matches,
        "scanned": scanned,
        "offset": offset,
    });
    if capped {
        answer["truncated"] = json!(true);
        answer["note"] = json!(
            "There are more matches. Page with `offset`, narrow the pattern, or name `chat_ids`."
        );
    }
    if seen == 0 {
        answer["note"] = json!(
            "Nothing matches. Say you could not find it instead of guessing; a different word from the person's own sentence usually helps."
        );
    }
    answer.to_string()
}

/// One message that matches, or `None`. The snippet is the point: enough to
/// recognise what was said, without loading the conversation.
fn hit(regex: &regex::Regex, message: &Message) -> Option<Value> {
    let text = if message.content.trim().is_empty() {
        return None;
    } else {
        &message.content
    };
    let found = regex.find(text)?;
    Some(json!({
        "messageId": message.id,
        "role": message.role,
        "at": message.created_at,
        "snippet": snippet_around(text, found.start(), found.end()),
    }))
}

fn snippet_around(text: &str, start: usize, end: usize) -> String {
    let half = SNIPPET_CHARS / 2;
    let start_byte = floor_char_boundary(text, start.saturating_sub(half));
    let end_byte = ceil_char_boundary(text, (end + half).min(text.len()));
    // A snippet is read, not searched: flatten the Markdown so a match inside a
    // table or a code fence still reads as a sentence.
    let flat = plain_text(&text[start_byte..end_byte]);
    let mut out = String::new();
    if start_byte > 0 {
        out.push('…');
    }
    out.push_str(&truncate(&flat, SNIPPET_CHARS * 2));
    if end_byte < text.len() {
        out.push('…');
    }
    out
}

fn floor_char_boundary(text: &str, mut index: usize) -> usize {
    index = index.min(text.len());
    while index > 0 && !text.is_char_boundary(index) {
        index -= 1;
    }
    index
}

fn ceil_char_boundary(text: &str, mut index: usize) -> usize {
    index = index.min(text.len());
    while index < text.len() && !text.is_char_boundary(index) {
        index += 1;
    }
    index
}

/// `chats.read`: one conversation, a page at a time.
fn read(store: &Store, args: &Value, current: &str) -> String {
    let chat_id = resolve_id(
        args.get("chat_id").and_then(Value::as_str).unwrap_or_default(),
        current,
    );
    let chat: Chat = match store.load(chat_id) {
        Ok(chat) => chat,
        Err(_) => {
            return json!({
                "error": format!("There is no conversation {chat_id} on this machine. chats.list says which ones there are.")
            })
            .to_string()
        }
    };
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(20)
        .clamp(1, 40) as usize;

    // Named ids are answered in the order they were asked for, which is how the
    // model reads a set of find results without another page.
    let selected: Vec<&Message> = match args.get("ids").and_then(Value::as_array) {
        Some(ids) if !ids.is_empty() => {
            let wanted: Vec<&str> = ids.iter().filter_map(Value::as_str).collect();
            wanted
                .iter()
                .filter_map(|id| chat.messages.iter().find(|message| &message.id == id))
                .collect()
        }
        _ => {
            let offset = args
                .get("offset")
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize;
            chat.messages.iter().skip(offset).take(limit).collect()
        }
    };
    let offset = args
        .get("offset")
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    let messages: Vec<Value> = selected
        .iter()
        .map(|message| {
            json!({
                "id": message.id,
                "role": message.role,
                "at": message.created_at,
                "text": truncate(message.content.trim(), MAX_MESSAGE_CHARS),
            })
        })
        .collect();
    let mut answer = json!({
        "chatId": chat.meta.id,
        "title": chat.meta.title,
        "messages": messages,
        "total": chat.messages.len(),
        "offset": offset,
    });
    if args.get("ids").and_then(Value::as_array).is_none() && offset + limit < chat.messages.len()
    {
        answer["nextOffset"] = json!(offset + limit);
    }
    answer.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> (Store, tempdir::TempDir) {
        let dir = tempdir::TempDir::new().unwrap();
        (Store::new(dir.path().to_path_buf()).unwrap(), dir)
    }

    /// A tiny stand-in for the tempfile crate, which this workspace does not
    /// depend on: a directory under the temp folder that removes itself.
    mod tempdir {
        use std::path::{Path, PathBuf};

        pub struct TempDir(PathBuf);

        impl TempDir {
            pub fn new() -> std::io::Result<Self> {
                let path = std::env::temp_dir().join(format!(
                    "hook-history-{}",
                    uuid::Uuid::new_v4()
                ));
                std::fs::create_dir_all(&path)?;
                Ok(Self(path))
            }

            pub fn path(&self) -> &Path {
                &self.0
            }
        }

        impl Drop for TempDir {
            fn drop(&mut self) {
                std::fs::remove_dir_all(&self.0).ok();
            }
        }
    }

    fn write_chat(store: &Store, title: &str, lines: &[(&str, &str)]) -> String {
        let mut chat = Chat::new();
        chat.meta.title = title.to_string();
        for (role, content) in lines {
            chat.messages
                .push(Message::new(role, *content, "complete"));
        }
        store.save(&mut chat).unwrap();
        chat.meta.id
    }

    #[test]
    fn a_list_is_newest_first_and_pages() {
        let (store, _dir) = store();
        write_chat(&store, "Invoices", &[("user", "hello")]);
        std::thread::sleep(std::time::Duration::from_millis(5));
        let id = write_chat(&store, "Port numbers", &[("user", "it is 5174")]);

        let answer: Value =
            serde_json::from_str(&list(&store, &json!({ "limit": 1 }))).unwrap();
        assert_eq!(answer["conversations"][0]["chatId"], json!(id));
        assert_eq!(answer["total"], json!(2));
        assert_eq!(answer["nextOffset"], json!(1));

        let filtered: Value =
            serde_json::from_str(&list(&store, &json!({ "query": "invoice" }))).unwrap();
        assert_eq!(filtered["total"], json!(1));
        assert_eq!(filtered["conversations"][0]["title"], json!("Invoices"));
    }

    #[test]
    fn a_find_matches_every_chat_or_the_ones_named() {
        let (store, _dir) = store();
        let invoices = write_chat(&store, "Invoices", &[("user", "the invoice is late")]);
        let ports = write_chat(&store, "Ports", &[("user", "port 5174 is taken")]);

        let all: Value =
            serde_json::from_str(&find(&store, &json!({ "regex": "port \\d+" }), "current")).unwrap();
        assert_eq!(all["matches"].as_array().unwrap().len(), 1);
        assert_eq!(all["matches"][0]["chatId"], json!(ports));

        let named: Value = serde_json::from_str(&find(
            &store,
            &json!({ "regex": "invoice", "chat_ids": [invoices], "in": "content" }),
            "current",
        ))
        .unwrap();
        assert_eq!(named["matches"][0]["chatId"], json!(invoices));
        assert!(named["matches"][0]["snippet"]
            .as_str()
            .unwrap()
            .contains("invoice"));
    }

    #[test]
    fn a_title_search_does_not_read_the_messages() {
        let (store, _dir) = store();
        write_chat(&store, "Quarterly plan", &[("user", "nothing to see")]);
        let answer: Value = serde_json::from_str(&find(
            &store,
            &json!({ "regex": "quarterly", "in": "title" }), "current",
        ))
        .unwrap();
        assert_eq!(answer["matches"][0]["role"], json!("title"));
        assert_eq!(answer["matches"][0]["messageId"], Value::Null);

        let nothing: Value = serde_json::from_str(&find(
            &store,
            &json!({ "regex": "quarterly", "in": "content" }), "current",
        ))
        .unwrap();
        assert_eq!(nothing["matches"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn a_bad_pattern_is_refused_not_run() {
        let (store, _dir) = store();
        let answer: Value =
            serde_json::from_str(&find(&store, &json!({ "regex": "([a-z" }), "current")).unwrap();
        assert!(answer["error"].as_str().unwrap().contains("regular expression"));
    }

    #[test]
    fn a_read_pages_and_reads_named_ids() {
        let (store, _dir) = store();
        let lines: Vec<(&str, &str)> = (0..5)
            .map(|index| ("user", ["one", "two", "three", "four", "five"][index]))
            .collect();
        let id = write_chat(&store, "Counting", &lines);

        let page: Value = serde_json::from_str(&read(
            &store,
            &json!({ "chat_id": id, "offset": 1, "limit": 2 }), "current",
        ))
        .unwrap();
        assert_eq!(page["messages"].as_array().unwrap().len(), 2);
        assert_eq!(page["messages"][0]["text"], json!("two"));
        assert_eq!(page["nextOffset"], json!(3));

        let second = page["messages"][1]["id"].as_str().unwrap().to_string();
        let named: Value = serde_json::from_str(&read(
            &store,
            &json!({ "chat_id": id, "ids": [second] }), "current",
        ))
        .unwrap();
        assert_eq!(named["messages"].as_array().unwrap().len(), 1);
        assert_eq!(named["messages"][0]["text"], json!("three"));
    }

    /// A model never sees its own chat id. `this` is the whole reason an agent can
    /// get back what it folded away during the run that folded it.
    #[test]
    fn this_means_the_conversation_the_turn_is_in() {
        let (store, _dir) = store();
        let mine = write_chat(&store, "This one", &[("user", "the plan is settled")]);
        let other = write_chat(&store, "Another", &[("user", "the plan is settled")]);

        let read: Value = serde_json::from_str(&execute(
            &store,
            "chats.read",
            &json!({ "chat_id": "this" }),
            &mine,
        ))
        .unwrap();
        assert_eq!(read["chatId"], json!(mine));

        let found: Value = serde_json::from_str(&execute(
            &store,
            "chats.find",
            &json!({ "regex": "plan", "chat_ids": ["this"], "in": "content" }),
            &mine,
        ))
        .unwrap();
        let matches = found["matches"].as_array().unwrap();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0]["chatId"], json!(mine));
        assert_ne!(matches[0]["chatId"], json!(other));
    }

    #[test]
    fn an_unknown_chat_is_an_error_that_says_where_to_look() {
        let (store, _dir) = store();
        let answer: Value = serde_json::from_str(&read(
            &store,
            &json!({ "chat_id": "nope" }), "current",
        ))
        .unwrap();
        assert!(answer["error"].as_str().unwrap().contains("chats.list"));
    }
}
