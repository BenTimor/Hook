//! The conversation's own history, and its own context.
//!
//! `chats.*` reads the conversations this account keeps on this machine: what
//! was said, in which chat, and when. `context.compact` is the agent folding the
//! conversation it is in, so a long run can keep going.
//!
//! Schemas only: what a function takes and returns. The code that runs one stays
//! in `hook-core`, next to the store it reads.

use serde_json::{json, Value};

pub fn handles(path: &str) -> bool {
    matches!(
        path,
        "chats.list" | "chats.find" | "chats.read" | "context.compact"
    )
}

pub fn definitions() -> Vec<Value> {
    vec![
        json!({
            "type": "function",
            "function": {
                "name": "chats.list",
                "description": "The conversations on this account and this machine, newest first: id, title, when it was last written, and the start of it. Use it to find a chat the person half-remembers, or to see what they were working on lately. `query` keeps only the titles containing those words; `offset` pages through the rest.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": { "type": "string", "description": "Words to look for in the titles, in the user's own terms. Leave it out to list every conversation." },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 50, "description": "How many to return. 20 by default." },
                        "offset": { "type": "integer", "minimum": 0, "description": "How many to skip, for the next page. 0 by default." }
                    },
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "chats.find",
                "description": "Search what was actually said in earlier conversations, with a regular expression — all of them, or the ids you name, where [\"this\"] is the conversation you are in. Use it when the person refers to something from a past chat, asks what you discussed or decided before, or when you need a detail that was folded out of this one. Returns chat ids, message ids, who said it, when, and a snippet. Read the conversation with chats.read before quoting it.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "regex": { "type": "string", "description": "A JavaScript-style regular expression, e.g. 'invoice|receipt' or 'port \\\\d+'. `\\\\b` and `\\\\d` work; it is matched against each message on its own." },
                        "chat_ids": { "type": "array", "items": { "type": "string" }, "description": "Only these conversations. Leave it out to search every conversation on this machine; [\"this\"] searches only the conversation you are in." },
                        "in": { "type": "string", "enum": ["content", "title", "both"], "description": "Search the messages, the titles, or both. 'both' by default." },
                        "case_sensitive": { "type": "boolean", "description": "Off by default, which is almost always what you want." },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 40, "description": "How many matches to return. 20 by default." },
                        "offset": { "type": "integer", "minimum": 0, "description": "How many matches to skip, for the next page. 0 by default." }
                    },
                    "required": ["regex"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "chats.read",
                "description": "Read one conversation's messages, oldest first, with their ids and times. `chat_id` set to \"this\" reads the conversation you are in, which is the way back into anything a fold took out of your context. Page with `offset`, or name the `ids` a chats.find result gave you.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "chat_id": { "type": "string", "description": "The conversation to read. `this` is the conversation you are in — the one that is running right now, and the one whose older turns a fold hid from you." },
                        "offset": { "type": "integer", "minimum": 0, "description": "How many messages to skip. 0 by default." },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 40, "description": "How many messages to return. 20 by default." },
                        "ids": { "type": "array", "items": { "type": "string" }, "description": "Exact messages to return instead of a page, from a chats.find result." }
                    },
                    "required": ["chat_id"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "context.compact",
                "description": "Fold this conversation into a summary you write, so the run can continue with a small context. Call it as the only statement in the script, when you reach a natural stopping point: after a finished step, never between a script and its result and never in the middle of an edit. Write everything that must survive: what the person wants and their requirements, decisions and why, facts, paths and identifiers, what failed, and what is next. What you fold is not lost: chats.read on this conversation returns it. When the context is getting full, a line at the start of the turn says how full it is.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "summary": {
                            "type": "string",
                            "description": "The summary that replaces everything before this point, in the language of the conversation. A few hundred words, in the shape a new assistant could continue from without seeing the messages it replaces."
                        }
                    },
                    "required": ["summary"],
                    "additionalProperties": false
                }
            }
        }),
    ]
}
