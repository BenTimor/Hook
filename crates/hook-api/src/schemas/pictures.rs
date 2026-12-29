//! The one picture manager, with an `action`.
//!
//! Schemas only: what a function takes and returns. The code that runs one
//! stays in `hook-core`, next to the data it reads.

use serde_json::{json, Value};


pub fn definitions() -> Vec<Value> {
    vec![json!({
        "type": "function",
        "function": {
            "name": "pictures",
            "description": "Every picture in Hook has one id, pic_…, and this tool works with it: list what the conversation and a document hold, look at one, save one to this computer, or put one into a Hook Workspace document. A picture can be one from the conversation, one a document already uses, a file on this computer, or one generate_image just made. add_to_document uploads it to the document's project first, so the people the document is shared with can see it too.",
            "parameters": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "look", "save", "add_to_document"] },
                    "picture": { "type": "string", "description": "A picture id (pic_…). Omit it for add_to_document only to use `path`." },
                    "path": { "type": "string", "description": "A file on this computer: an image to add to a document, or where `save` writes it (a folder or a full file name)." },
                    "document": { "type": "string", "description": "Document id (dc_…), for add_to_document — and for list, to see the pictures a document uses." },
                    "caption": { "type": "string", "description": "For add_to_document: the alt text stored with the picture. Write what it shows; it is also what a reader sees when the picture cannot load." },
                    "section": { "type": "string", "description": "For add_to_document: a heading to put the picture under (`Pricing > Cards`). Omit to add it at the end of the document." },
                    "occurrence": { "type": "integer", "minimum": 1, "description": "Which heading, when several share the name. 1 by default." }
                },
                "required": ["action"],
                "additionalProperties": false
            }
        },
        "documentation": {
          "actions": {
            "list": {
              "returns": {
                "type": "object",
                "note": "What this conversation shows, numbered the way a reply can point at it; and, when `document` was passed, the pictures that document uses.",
                "fields": [
                  {
                    "name": "chat",
                    "type": "array",
                    "note": "The pictures of this conversation in the order the thread draws them (hidden tool traffic and system/tool/compaction messages skipped). Empty when it shows none.",
                    "items": {
                      "type": "object",
                      "fields": [
                        {
                          "name": "number",
                          "type": "number",
                          "note": "The picture's 1-based number in this conversation — what \"#N\" names in a later call."
                        },
                        {
                          "name": "picture",
                          "type": "string",
                          "note": "Its picture id (pic_…); an older chat attachment with no digest on record falls back to its own attachment id (img_…)."
                        },
                        {
                          "name": "where",
                          "type": "string",
                          "note": "Always \"chat\"."
                        },
                        {
                          "name": "size",
                          "type": "string",
                          "note": "\"WxH format\" (e.g. \"1024x1024 png\"), or just the format (\"png\") when the size is unknown."
                        },
                        {
                          "name": "what",
                          "type": "string | null",
                          "note": "The attachment's kind: \"user\" (pasted), \"generated\", \"attached\", \"picture\" (opened with look), \"screenshot\"; null when the record has no kind."
                        }
                      ]
                    }
                  },
                  {
                    "name": "note",
                    "type": "string",
                    "note": "Always \"A picture in this conversation can also be named as its number (#2) or `#last`.\""
                  },
                  {
                    "name": "document",
                    "type": "object",
                    "optional": true,
                    "note": "Present only when `document` was passed: the document and the pictures its Markdown references (in reading order, each id once).",
                    "fields": [
                      {
                        "name": "id",
                        "type": "string",
                        "note": "The document's id (dc_…), from the workspace record."
                      },
                      {
                        "name": "title",
                        "type": "string",
                        "note": "The document's title."
                      },
                      {
                        "name": "rev",
                        "type": "number",
                        "note": "The document's revision number."
                      },
                      {
                        "name": "pictures",
                        "type": "array",
                        "note": "The pictures the document references, in reading order; empty when it has none.",
                        "items": {
                          "type": "object",
                          "fields": [
                            {
                              "name": "picture",
                              "type": "string",
                              "note": "The picture id."
                            },
                            {
                              "name": "caption",
                              "type": "string",
                              "note": "The alt text between ![ and ] — \"\" when it has none."
                            },
                            {
                              "name": "on_this_computer",
                              "type": "boolean",
                              "note": "true when this machine's picture store already holds the bytes."
                            }
                          ]
                        }
                      }
                    ]
                  }
                ]
              },
              "errors": [
                "Sign in to use Hook Workspace. — no account token is held on this machine.",
                "Could not reach the workspace service: {error} — the request to the Workspace API failed or timed out.",
                "The workspace service refused that request. — the service answered a non-2xx with no message; the service's own message (for example about access or a missing document) is passed through as the error when it has one."
              ],
              "notes": [
                "Lists only: it changes nothing. The conversation's pictures need no account; the `document` half reads the document from the Workspace API as the signed-in user (the service checks the person's role there)."
              ]
            },
            "look": {
              "returns": {
                "type": "object",
                "note": "The picture is shown in the conversation as a picture message. When the model answering can see images it is attached right after this result; when it cannot, the note says so and the user still sees it in the chat.",
                "fields": [
                  {
                    "name": "picture",
                    "type": "string",
                    "note": "The picture id that was asked for, echoed back."
                  },
                  {
                    "name": "size",
                    "type": "string",
                    "note": "\"WxH format\" (e.g. \"1024x1024 png\"), or just the format when the header carried no size."
                  },
                  {
                    "name": "note",
                    "type": "string",
                    "note": "Seeing model: \"The picture is attached right after this result. Answer from what you actually see in it.\" Blind model: \"The picture is in the chat for the user, but this model cannot see images, so say what you know for certain and never guess what it shows.\""
                  }
                ]
              },
              "errors": [
                "look needs a picture id (pic_…). Use list to see the ids. — `picture` is missing or blank.",
                "Invalid chat id — the conversation id is not usable.",
                "`{id}` is not a picture id (they look like pic_1a2b3c…). — a `picture` value that is not pic_ followed by 24 lower-case hex digits.",
                "There is no picture {id} on this machine or in the account's documents. — the id is not in this machine's picture store, not in the chat's older image folder, and the account's documents do not have it (or the caller has no access).",
                "That picture is empty. / That file is not a picture Hook can show (PNG, JPEG, WebP or GIF). / That picture is {x} MB; the limit is 8 MB. / Unsupported image type: {mime} — the bytes could not be stored as a picture."
              ],
              "notes": [
                "Works from the id alone: this machine's picture store first, then the chat's own older image folder, then the account's documents (a document picture is fetched and kept here).",
                "A model that cannot see images is told so in the result and must not guess what the picture shows. The picture is added to the chat either way, so it is numberable (#N) afterwards."
              ]
            },
            "save": {
              "returns": {
                "type": "object",
                "fields": [
                  {
                    "name": "picture",
                    "type": "string",
                    "note": "The picture id that was saved."
                  },
                  {
                    "name": "saved",
                    "type": "string",
                    "note": "The absolute path of the copy written on this computer."
                  },
                  {
                    "name": "note",
                    "type": "string",
                    "note": "Always \"The file is on this computer now; the picture itself stays in Hook.\""
                  }
                ]
              },
              "errors": [
                "save needs a picture id (pic_…). Use list to see the ids. — `picture` is missing or blank.",
                "Could not create {folder}: {error} — the target folder could not be made on this machine.",
                "Could not write {path}: {error} — the copy could not be written.",
                "`{id}` is not a picture id (they look like pic_1a2b3c…). — a `picture` value that is not pic_ followed by 24 lower-case hex digits.",
                "There is no picture {id} on this machine or in the account's documents. — the id is not in this machine's picture store, not in the chat's older image folder, and the account's documents do not have it (or the caller has no access).",
                "That picture is empty. / That file is not a picture Hook can show (PNG, JPEG, WebP or GIF). / That picture is {x} MB; the limit is 8 MB. / Unsupported image type: {mime} — the bytes could not be stored as a picture."
              ],
              "notes": [
                "Writes a copy on the machine the script runs on; the picture itself stays in Hook under the same id, and the original is untouched.",
                "`path` may be a folder (the copy is named from `caption` slugged and lower-cased, with the extension its bytes call for: a-red-panda.png; name-2.png when that exists) or a full file name ending png/jpg/jpeg/webp/gif (kept as given). An existing file is never overwritten. With no `path` the copy goes to Pictures/Hook under the user's home folder.",
                "`caption` is only used to name this file; it is not stored on the picture."
              ]
            },
            "add_to_document": {
              "returns": {
                "type": "object",
                "fields": [
                  {
                    "name": "document",
                    "type": "string",
                    "note": "The document's id (dc_…), echoed back."
                  },
                  {
                    "name": "title",
                    "type": "string",
                    "note": "The document's title as the service returned it after the write."
                  },
                  {
                    "name": "rev",
                    "type": "number",
                    "note": "The document's new revision after the write."
                  },
                  {
                    "name": "picture",
                    "type": "string",
                    "note": "The picture id that was put in the document."
                  },
                  {
                    "name": "size",
                    "type": "string",
                    "note": "\"WxH format\" of the picture, e.g. \"1024x1024 png\"."
                  },
                  {
                    "name": "markdown",
                    "type": "string",
                    "note": "The reference written: ![caption](hook:picture/pic_…)."
                  },
                  {
                    "name": "note",
                    "type": "string",
                    "note": "Always \"The picture is in the document, and in its project, so everyone the document is shared with sees it.\""
                  },
                  {
                    "name": "applied",
                    "type": "string",
                    "note": "What the Markdown edit reported, e.g. \"appended 1 line\" or \"inserted 1 line after \\\"Pricing > Cards\\\"\"."
                  }
                ]
              },
              "errors": [
                "add_to_document needs the document id (dc_…). — `document` is missing or blank.",
                "The workspace service did not say which project that document is in. — the document record has no projectId.",
                "add_to_document needs `picture` (an id) or `path` (a file on this computer). — neither was given.",
                "{path}: {os error} — the file named by `path` could not be read on this machine.",
                "The workspace service refused that picture. — the upload of the bytes to the project was refused with no message; the service's own message (for example not a member of the project) is passed through instead.",
                "`markdown` is empty. Give the block to insert after the section. — the generated reference was empty (never for a valid picture id).",
                "Name the section: its heading text, or a path such as \"Pricing > Cards\". — `section` was blank.",
                "No section \"{spec}\". This document has: {headings, up to 12}. — `section` names no heading in the document.",
                "\"{path}\" has nothing under it. — a heading path was followed into a heading with no children.",
                "\"{path}\" has no section \"{part}\". Under it: {children}. — a heading path segment is not a child of the previous heading.",
                "There is {n} section{s}, not {wanted}. {paths}. — `occurrence` is larger than the number of headings with that name.",
                "The document changed while the picture was being written, so nothing was saved. Read it again and add the picture to the current revision. — the PATCH answered 409; the bytes are already in the project but the Markdown was not written. The payload also carries the document id, the picture id and the markdown block.",
                "`{id}` is not a picture id (they look like pic_1a2b3c…). — a `picture` value that is not pic_ followed by 24 lower-case hex digits.",
                "There is no picture {id} on this machine or in the account's documents. — the id is not in this machine's picture store, not in the chat's older image folder, and the account's documents do not have it (or the caller has no access).",
                "That picture is empty. / That file is not a picture Hook can show (PNG, JPEG, WebP or GIF). / That picture is {x} MB; the limit is 8 MB. / Unsupported image type: {mime} — the bytes could not be stored as a picture.",
                "The workspace service refused that request. — the service answered a non-2xx with no message; the service's own message (for example about access or a missing document) is passed through as the error when it has one."
              ],
              "notes": [
                "Uploads the picture's bytes to the document's project first (POST /api/ws/projects/{projectId}/pictures — content-addressed, so the same picture is stored once), then writes ![caption](hook:picture/pic_…) into the document's Markdown: right after `section` (insert_after_section; `occurrence` picks among headings that share a name, 1 by default) or at the end when no section is named. The PATCH carries baseRev, so a concurrent edit is refused rather than overwritten.",
                "The picture is chosen by `picture` (a pic_… id, looked up on this machine and then in the account) or, when no id is given, by `path` (a file on this machine, stored here and uploaded). `caption` is the alt text written into the Markdown, newlines collapsed to spaces and trimmed; it is also what a reader sees while the picture loads.",
                "Needs a signed-in account with edit access to the document's project: the server checks the person's role, so a viewer's write is refused with the service's own sentence.",
                "The document's preview panel is refreshed at once, exactly as a workspace edit does. A 409 leaves the document as it was (the uploaded picture stays in the project)."
              ]
            }
          },
          "errors": [
            "`{other}` is not a pictures action. Use list, look, save or add_to_document. — an `action` outside the enum (the schema already limits it to the four)."
          ],
          "notes": [
            "Every picture has one id: pic_ plus the first 96 bits of the SHA-256 of its bytes, so the same image is the same id on every machine, in a chat, in a document and in a tool call. A picture cannot be edited, only replaced (which makes a new id).",
            "Desktop app and phone: runs against this machine's picture store and, through the account, the Workspace documents. Hook Web (a browser tab) keeps its pictures in the tab: pictures.manage answers { note: \"A browser tab keeps the pictures in this tab. Ask for one to be attached.\" } for every action.",
            "The action is required. `picture`, `path`, `document`, `caption`, `section` and `occurrence` are used by some actions only; an argument another action uses is ignored here."
          ]
        }
    })]
}
