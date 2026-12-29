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
            },
            "documentation": {
              "returns": {
                "type": "object",
                "fields": [
                  {
                    "name": "conversations",
                    "type": "array",
                    "note": "Newest first; the requested page only.",
                    "items": {
                      "type": "object",
                      "fields": [
                        {
                          "name": "chatId",
                          "type": "string",
                          "note": "Conversation id, for chats.read."
                        },
                        {
                          "name": "title",
                          "type": "string",
                          "note": "Title, or \"Untitled\" when never named."
                        },
                        {
                          "name": "updatedAt",
                          "type": "number",
                          "note": "Last write time, ms since the Unix epoch."
                        },
                        {
                          "name": "createdAt",
                          "type": "number",
                          "note": "Creation time, ms since the Unix epoch. Not present from Hook Web."
                        },
                        {
                          "name": "messages",
                          "type": "number",
                          "note": "Message count. Not present from Hook Web."
                        },
                        {
                          "name": "preview",
                          "type": "string",
                          "note": "Start of the conversation, plain text, up to 160 characters (Hook Web returns its stored preview instead)."
                        }
                      ]
                    }
                  },
                  {
                    "name": "total",
                    "type": "number",
                    "note": "How many conversations matched the query (all pages)."
                  },
                  {
                    "name": "offset",
                    "type": "number",
                    "note": "The offset that was requested."
                  },
                  {
                    "name": "nextOffset",
                    "type": "number",
                    "optional": true,
                    "note": "Present only when another page exists."
                  },
                  {
                    "name": "note",
                    "type": "string",
                    "optional": true,
                    "note": "Present when total is 0: suggests listing without a query or searching with chats.find."
                  }
                ]
              },
              "errors": [
                "Could not read your chats: {error} — on desktop and phone. Hook Web returns { error } in the result object instead of throwing."
              ],
              "notes": [
                "The conversations of the signed-in account on this machine. `query` matches titles case-insensitively only (not message text). limit defaults to 20, clamped 1..50; offset defaults to 0.",
                "Hook Web answers from the chats this tab holds, with fewer fields per row (no createdAt/messages), title fallback \"Untitled\", and returns { error } in the result rather than throwing."
              ]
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
            },
            "documentation": {
              "returns": {
                "type": "object",
                "note": "Matches across conversations, each carrying its conversation's chatId and title.",
                "fields": [
                  {
                    "name": "regex",
                    "type": "string",
                    "note": "The pattern that was searched."
                  },
                  {
                    "name": "matches",
                    "type": "array",
                    "note": "Up to limit matches, in conversation then message order.",
                    "items": {
                      "type": "object",
                      "fields": [
                        {
                          "name": "chatId",
                          "type": "string",
                          "note": "Conversation id, for chats.read."
                        },
                        {
                          "name": "title",
                          "type": "string",
                          "note": "Conversation title."
                        },
                        {
                          "name": "messageId",
                          "type": "string | null",
                          "note": "Message id, or null for a title match."
                        },
                        {
                          "name": "role",
                          "type": "string",
                          "note": "Message role, or \"title\" for a title match."
                        },
                        {
                          "name": "at",
                          "type": "number",
                          "note": "Message or title-update time, ms since the Unix epoch."
                        },
                        {
                          "name": "snippet",
                          "type": "string",
                          "note": "Up to about 180 characters around the match (flattened Markdown), with … at either end when clipped."
                        }
                      ]
                    }
                  },
                  {
                    "name": "scanned",
                    "type": "number",
                    "note": "How many conversations were read. Not present from Hook Web."
                  },
                  {
                    "name": "offset",
                    "type": "number",
                    "note": "The offset that was requested."
                  },
                  {
                    "name": "truncated",
                    "type": "boolean",
                    "optional": true,
                    "note": "Present and true when more matches exist (hit limit or the 400-conversation scan cap)."
                  },
                  {
                    "name": "note",
                    "type": "string",
                    "optional": true,
                    "note": "Present when truncated, or when nothing matched (says not to guess)."
                  }
                ]
              },
              "errors": [
                "`regex` is required: the pattern to look for. — regex missing. On desktop/phone this throws; Hook Web returns it in an { error } field.",
                "`regex` must be 1 to 300 characters.",
                "That is not a regular expression Hook can run: {regex error}",
                "Could not read your chats: {error}"
              ],
              "notes": [
                "On desktop and phone: a case-insensitive regular expression (case_sensitive: true to make it case-sensitive) matched against each message on its own, and against titles when in is \"title\" or \"both\"; `in` defaults to \"both\". chat_ids is resolved with \"this\" meaning the conversation you are in. limit defaults 20, clamped 1..40.",
                "In Hook Web the pattern is matched as the literal words (case-insensitive substring), never a regular expression; the answer carries the note \"A browser tab matches the words themselves, not a regular expression.\", has no scanned field, skips hidden/tool messages, and reports { error } in the result rather than throwing. \"this\" is not resolved."
              ]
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
            },
            "documentation": {
              "returns": {
                "type": "object",
                "fields": [
                  {
                    "name": "chatId",
                    "type": "string",
                    "note": "The conversation read."
                  },
                  {
                    "name": "title",
                    "type": "string",
                    "note": "Its title."
                  },
                  {
                    "name": "messages",
                    "type": "array",
                    "note": "Oldest first; only the requested page or the named ids.",
                    "items": {
                      "type": "object",
                      "fields": [
                        {
                          "name": "id",
                          "type": "string",
                          "note": "Message id."
                        },
                        {
                          "name": "role",
                          "type": "string",
                          "note": "user, assistant, tool, system, question, picture…"
                        },
                        {
                          "name": "at",
                          "type": "number",
                          "note": "Creation time, ms since the Unix epoch."
                        },
                        {
                          "name": "text",
                          "type": "string",
                          "note": "Message text, trimmed and cut at 2000 characters (Hook Web cuts at 2000 without trimming)."
                        }
                      ]
                    }
                  },
                  {
                    "name": "total",
                    "type": "number",
                    "note": "How many messages the conversation has in total."
                  },
                  {
                    "name": "offset",
                    "type": "number",
                    "note": "The offset that was requested (0 when ids was used)."
                  },
                  {
                    "name": "nextOffset",
                    "type": "number",
                    "optional": true,
                    "note": "Present only when paging by offset and more messages follow."
                  }
                ]
              },
              "errors": [
                "There is no conversation {chat_id} on this machine. chats.list says which ones there are.",
                "There is no conversation {id} in this tab. — the Hook Web wording.",
                "`chat_id` is required: which conversation to read. — Hook Web only; desktop and phone default an empty/omitted chat_id, \"this\" or \"here\" to the current conversation."
              ],
              "notes": [
                "On desktop and phone, chat_id \"this\" (also \"here\", \"this chat\", \"this conversation\" or empty) reads the conversation the turn is running in — the way back into messages a context.compact fold hid from your context. limit defaults 20, clamped 1..40; ids returns just those messages in the requested order and omits nextOffset.",
                "A browser tab cannot resolve \"this\" and requires chat_id from its own chats.list; it returns { error } in the result instead of throwing. On desktop/phone the error becomes a thrown error."
              ]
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
            },
            "documentation": {
              "returns": {
                "type": "object",
                "fields": [
                  {
                    "name": "compacted",
                    "type": "boolean",
                    "note": "Always true when it returns."
                  },
                  {
                    "name": "note",
                    "type": "string",
                    "note": "Always: \"The conversation is folded into your summary, and this run continues from it. What you folded is still stored: `chats.read` on this conversation returns it.\""
                  }
                ]
              },
              "errors": [
                "`summary` is required: what this conversation must keep after the fold. — summary missing or not a string.",
                "Folding the conversation from inside it is turned off in Settings. Carry on; the conversation is folded between turns when it gets long.",
                "The summary is empty: say what the conversation must keep.",
                "This chat could not be read.",
                "There is nothing to fold yet: this conversation is one exchange.",
                "A browser tab cannot fold its own conversation yet. The desktop and the phone app do that between turns. — Hook Web."
              ],
              "notes": [
                "Call as the only statement in the script at a natural stopping point. Writes a hidden compaction marker with your summary; messages before the cut stay in the store and chats.read on \"this\" returns them. The engine rebuilds its history after the script.",
                "Not available in Hook Web. The self-compaction switch lives in Settings (default on); a sub-agent folds only its own conversation."
              ]
            }
        }),
    ]
}