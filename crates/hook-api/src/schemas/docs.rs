//! The self-describing part of the API: search and read.
//!
//! The full declaration is still generated from the same schemas, but only the
//! hot functions sit in the request prefix. Everything else is found through
//! `api.search` (case-insensitive regular expression over names and full
//! documentation) and read through `api.read` before it is called.

use serde_json::{json, Value};

pub fn handles(path: &str) -> bool {
    matches!(
        path,
        "api.search"
            | "api.read"
            | "extensions.call"
            | "extensions.list"
            | "extensions.install"
            | "extensions.set_enabled"
            | "extensions.remove"
    )
}

pub fn definitions() -> Vec<Value> {
    vec![
        json!({
            "type": "function",
            "function": {
                "name": "api_search",
                "description": "Search the complete Hook API and its built-in guides: function names, summaries, full descriptions, guide text and parameter names. The pattern is a case-insensitive regular expression. Returns compact matches; call api_read with one match's path to get its signature, parameters, return notes and examples, or a guide's full text. Use this before calling a function that is not in the system message's short API list, and to find extension development docs.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pattern": { "type": "string", "description": "A case-insensitive regular expression, e.g. 'task|board' or 'shell\\.run|command'." },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 50, "description": "The most matches to return. 10 by default." }
                    },
                    "required": ["pattern"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "api_read",
                "description": "Read the documentation for one Hook API function or built-in guide: a function's exact TypeScript signature, parameter schema, full description and return notes, or a guide's full Markdown text. A namespace name such as 'fs' or 'workspace.tasks' lists its functions instead. Do this before calling a function you found with api_search or one you have not seen in this conversation.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "A function path from api_search, e.g. 'fs.edit', a guide such as 'guide.extensions', or a namespace such as 'workspace.tasks'." }
                    },
                    "required": ["path"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "extensions_call",
                "description": "Call a tool provided by an installed Hook extension. Find extension tools with api_search; api_read explains what they do. The extension must be enabled, and its declared permissions are enforced by Hook.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "extension": { "type": "string", "description": "The extension id, e.g. 'com.example.notes'." },
                        "tool": { "type": "string", "description": "The tool name the extension registered." },
                        "input": { "type": "object", "description": "Arguments for the tool, matching its input schema." }
                    },
                    "required": ["extension", "tool"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "extensions_list",
                "description": "List installed Hook extensions: id, name, version, description, enabled state, declared permissions, tools, commands, hooks, settings schema and values, status, load error and security warnings. Use this before installing, enabling or removing one, and after changing an extension to check that it loaded.",
                "parameters": {
                    "type": "object",
                    "properties": {},
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "extensions_install",
                "description": "Install a Hook extension from a folder or .zip on this machine. Relative paths resolve against the conversation's working directory. The installed copy starts disabled unless enable is true; enabling trusts the extension's code and declared permissions. Returns the extension view with permissions, warnings, tools and any load error.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Folder or .zip containing hook-extension.json, absolute or relative to the working directory." },
                        "enable": { "type": "boolean", "description": "Enable it immediately after installing. Default false." }
                    },
                    "required": ["path"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "extensions_set_enabled",
                "description": "Enable or disable an installed extension on this computer. Enabling loads its sandboxed runtime and returns its view; call again with enabled true to reload after editing the extension. Disabling stops its tools, commands and hooks without deleting anything.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "description": "The extension id from extensions.list or its manifest." },
                        "enabled": { "type": "boolean", "description": "true to enable and load, false to disable." }
                    },
                    "required": ["id", "enabled"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "extensions_remove",
                "description": "Remove an installed extension: delete its installed folder, saved settings, storage and status permanently. Disabling is reversible and keeps everything. Ask the user first unless they already asked for this extension to be removed.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "description": "The extension id from extensions.list." }
                    },
                    "required": ["id"],
                    "additionalProperties": false
                }
            }
        }),
    ]
}