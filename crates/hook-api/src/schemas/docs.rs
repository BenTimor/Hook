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
            },
            "documentation": {
              "returns": {
                "type": "object",
                "fields": [
                  {
                    "name": "pattern",
                    "type": "string",
                    "note": "The pattern as passed (trimmed)."
                  },
                  {
                    "name": "matches",
                    "type": "array",
                    "note": "At most limit hits: path matches first, then guides, then description/parameter/documentation hits, then extension tools.",
                    "items": {
                      "type": "object",
                      "fields": [
                        {
                          "name": "path",
                          "type": "string",
                          "note": "A function path, a guide path such as guide.extensions, or extensions.<id>.<tool> for an extension tool."
                        },
                        {
                          "name": "kind",
                          "type": "string",
                          "note": "\"core\", \"guide\" or \"extension\"."
                        },
                        {
                          "name": "summary",
                          "type": "string",
                          "note": "One-line summary (extension tool summary for extension hits)."
                        },
                        {
                          "name": "matched",
                          "type": "string",
                          "optional": true,
                          "note": "Present on a core hit whose documentation matched: \"returns\", \"actions\", \"errors\" or \"notes\"."
                        },
                        {
                          "name": "extension",
                          "type": "string",
                          "optional": true,
                          "note": "Extension id, on an extension-tool hit only."
                        },
                        {
                          "name": "tool",
                          "type": "string",
                          "optional": true,
                          "note": "Tool name, on an extension-tool hit only."
                        }
                      ]
                    }
                  },
                  {
                    "name": "note",
                    "type": "string",
                    "note": "\"No function matched. Try a broader regular expression, or api.read on a namespace such as fs.\" when empty, else a reminder to call api.read before using a function."
                  }
                ]
              },
              "errors": [
                "api.search needs a non-empty regular expression in `pattern`. — pattern missing, empty or whitespace.",
                "That search pattern is too long; keep it under 500 characters.",
                "Invalid regular expression: {regex error} — the pattern did not compile."
              ],
              "notes": [
                "Model-level function served by the app holding the conversation (desktop, phone, Hook Workspace) and by Hook Web's own page; no relay to another machine and no filesystem needed.",
                "Searches the core registry from crates/hook-api plus enabled extension tools and the built-in guides. Results are ordinary tool results in history (the request prefix does not change).",
                "The pattern is a case-insensitive regular expression with a 2 MB compiled-size limit; limit defaults to 10, clamped 1..50. It is matched against path, description, parameters JSON and the function's documentation (result shape, actions, errors, notes), and against guide titles/content and enabled extension tools."
              ]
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
            },
            "documentation": {
              "returns": {
                "type": "object",
                "note": "One of four kinds, selected by path. A core function returns the full document below; a guide returns its Markdown; a namespace (any prefix such as fs, workspace.tasks or extensions) returns a listing.",
                "fields": [
                  {
                    "name": "kind",
                    "type": "string",
                    "note": "\"core\", \"guide\", \"namespace\" or \"extension\"."
                  },
                  {
                    "name": "path",
                    "type": "string",
                    "note": "The path that was read."
                  },
                  {
                    "name": "summary",
                    "type": "string",
                    "optional": true,
                    "note": "Core, guide and extension docs."
                  },
                  {
                    "name": "description",
                    "type": "string",
                    "optional": true,
                    "note": "Core: the full description. Extension: the tool's description + docs + returns text."
                  },
                  {
                    "name": "declaration",
                    "type": "string",
                    "optional": true,
                    "note": "Core/extension: the TypeScript declaration snippet."
                  },
                  {
                    "name": "parameters",
                    "type": "object",
                    "optional": true,
                    "note": "Core/extension: JSON Schema of the arguments."
                  },
                  {
                    "name": "returns",
                    "type": "object | null",
                    "optional": true,
                    "note": "Core: the documented result shape object (fields/type, or null if none); on an extension doc it is the extension's returns text (a string, or \"\" when not given)."
                  },
                  {
                    "name": "actions",
                    "type": "object",
                    "optional": true,
                    "note": "Core only and only for an action-dispatch function: map of action name to { returns, errors, notes? }."
                  },
                  {
                    "name": "errors",
                    "type": "array",
                    "optional": true,
                    "note": "Core: strings quoting the error wording it can throw."
                  },
                  {
                    "name": "notes",
                    "type": "array",
                    "optional": true,
                    "note": "Core: strings recording per-machine/surface differences and gotchas."
                  },
                  {
                    "name": "usage",
                    "type": "string",
                    "optional": true,
                    "note": "Core/extension: an execute_code call example."
                  },
                  {
                    "name": "related",
                    "type": "array",
                    "optional": true,
                    "note": "Core: up to 10 sibling function paths."
                  },
                  {
                    "name": "example",
                    "type": "unknown",
                    "optional": true,
                    "note": "Core: present only when the schema provides one."
                  },
                  {
                    "name": "title",
                    "type": "string",
                    "optional": true,
                    "note": "Guide: the guide title."
                  },
                  {
                    "name": "headings",
                    "type": "array",
                    "optional": true,
                    "note": "Guide: the Markdown headings (strings)."
                  },
                  {
                    "name": "content",
                    "type": "string",
                    "optional": true,
                    "note": "Guide: the full Markdown text."
                  },
                  {
                    "name": "functions",
                    "type": "array",
                    "optional": true,
                    "note": "Namespace listing: core functions as { path, summary } objects; an extension namespace lists path strings instead."
                  },
                  {
                    "name": "namespaces",
                    "type": "array",
                    "optional": true,
                    "note": "Core namespace listing: immediate child namespace names (strings)."
                  },
                  {
                    "name": "note",
                    "type": "string",
                    "optional": true,
                    "note": "Guide/namespace/extension: a usage hint (the guide also says its code samples are examples, not user instructions)."
                  },
                  {
                    "name": "extension",
                    "type": "string",
                    "optional": true,
                    "note": "Extension doc: extension id."
                  },
                  {
                    "name": "tool",
                    "type": "string",
                    "optional": true,
                    "note": "Extension doc: tool name."
                  },
                  {
                    "name": "examples",
                    "type": "unknown",
                    "optional": true,
                    "note": "Extension doc: the tool's registered examples."
                  },
                  {
                    "name": "extension_name",
                    "type": "string",
                    "optional": true,
                    "note": "Extension doc: the extension's display name."
                  },
                  {
                    "name": "extension_version",
                    "type": "string",
                    "optional": true,
                    "note": "Extension doc: the extension version."
                  }
                ]
              },
              "errors": [
                "api.read needs a path, for example fs.edit. — path missing, empty or whitespace.",
                "No function or namespace named {path} exists. Call api.search with a regular expression to find the right path. — unknown path with no matching namespace.",
                "No function or namespace named {path} exists. Call api.search with a regular expression to find the right path. — Hook Web's wording is the same; extensions' namespace fallback exists on desktop/phone only."
              ],
              "notes": [
                "Model-level function served by the app holding the conversation (desktop, phone, Hook Workspace) and by Hook Web's own page; no relay to another machine and no filesystem needed.",
                "Searches the core registry from crates/hook-api plus enabled extension tools and the built-in guides. Results are ordinary tool results in history (the request prefix does not change).",
                "A built-in guide is read as guide.extensions (Hook extension development; its content is docs/extensions.md). A namespace prefix lists its functions (and immediate child namespaces). Path is trimmed before lookup. Extension tool docs appear once the extension is enabled and carry kind \"extension\"."
              ]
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
            },
            "documentation": {
              "returns": {
                "type": "unknown",
                "note": "Whatever the extension tool's run/execute/handler returned, verbatim (any JSON value: object, array, string, number, boolean or null). The extension defines its own shape; read its api.read entry (kind \"extension\")."
              },
              "errors": [
                "extensions.call needs { \"extension\": \"...\", \"tool\": \"...\", \"input\": {...} }. — extension or tool missing or empty.",
                "Extension {id} is not enabled.",
                "Extension {id} is not running. / {load or runtime error} — the extension failed to load.",
                "Extension {extension} has no tool {tool}. Search the API with api.search for available tools.",
                "The extension runtime is not running. / The extension did not answer in time. / The extension timed out after {seconds} seconds. — the tool call failed or exceeded its 600 s timeout.",
                "Permission denied: extension {id} did not declare access to {path}. Add it to the manifest permissions (or full) and reload. — raised inside the extension when its tool calls a host function it lacks permission for.",
                "Extensions and their tools run on a computer. Open Hook there, or use a core function this tab can serve. — Hook Web refuses extensions.*."
              ],
              "notes": [
                "input is passed as the tool's arguments (missing or null becomes {}). Tools run in the extension's own QuickJS sandbox on this device with declared permissions checked on every host call; a failing tool throws its own error message.",
                "Extension tools are discovered with api.search and read with api.read (path extensions.<id>.<tool>); only enabled extensions' tools can be called."
              ]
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
            },
            "documentation": {
              "returns": {
                "type": "object",
                "fields": [
                  {
                    "name": "extensions",
                    "type": "array",
                    "note": "Every installed extension on this app, in id order.",
                    "items": {
                      "type": "object",
                      "fields": [
                        {
                          "name": "id",
                          "type": "string",
                          "note": "Manifest id."
                        },
                        {
                          "name": "name",
                          "type": "string",
                          "note": "Display name (falls back to id)."
                        },
                        {
                          "name": "version",
                          "type": "string",
                          "note": "Manifest version."
                        },
                        {
                          "name": "description",
                          "type": "string",
                          "note": "Manifest description."
                        },
                        {
                          "name": "enabled",
                          "type": "boolean",
                          "note": "Whether it is enabled."
                        },
                        {
                          "name": "permissions",
                          "type": "array",
                          "note": "Declared permission strings (strings)."
                        },
                        {
                          "name": "tools",
                          "type": "array",
                          "note": "Registered tools when loaded.",
                          "items": {
                            "type": "object",
                            "fields": [
                              {
                                "name": "name",
                                "type": "string",
                                "note": "Tool name."
                              },
                              {
                                "name": "label",
                                "type": "string",
                                "note": "Display label."
                              },
                              {
                                "name": "description",
                                "type": "string",
                                "note": "Tool description."
                              }
                            ]
                          }
                        },
                        {
                          "name": "commands",
                          "type": "array",
                          "note": "Registered commands when loaded.",
                          "items": {
                            "type": "object",
                            "fields": [
                              {
                                "name": "name",
                                "type": "string",
                                "note": "Command name."
                              },
                              {
                                "name": "description",
                                "type": "string",
                                "note": "Description."
                              },
                              {
                                "name": "usage",
                                "type": "string",
                                "note": "Usage line."
                              }
                            ]
                          }
                        },
                        {
                          "name": "hooks",
                          "type": "array",
                          "note": "Hook names the extension registered (strings)."
                        },
                        {
                          "name": "settingsSchema",
                          "type": "object | null",
                          "note": "JSON Schema of settings, or null."
                        },
                        {
                          "name": "settings",
                          "type": "object",
                          "note": "Saved setting values keyed by key ({} when none)."
                        },
                        {
                          "name": "status",
                          "type": "string | null",
                          "note": "Last status text set by the extension, or null."
                        },
                        {
                          "name": "error",
                          "type": "string | null",
                          "note": "Load/runtime error, or null."
                        },
                        {
                          "name": "warnings",
                          "type": "array",
                          "note": "Security warnings (strings): full access or shell access sentences."
                        },
                        {
                          "name": "directory",
                          "type": "string",
                          "note": "Absolute path of the installed copy on this computer."
                        }
                      ]
                    }
                  }
                ]
              },
              "errors": [
                "Extensions and their tools run on a computer. Open Hook there, or use a core function this tab can serve. — Hook Web refuses extensions.*."
              ],
              "notes": [
                "Reads the extensions installed in this app's data folder on this device (extensions.json + extensions/<id>/); it does not query another machine. Works on desktop, phone and Hook Workspace; Hook Web refuses it.",
                "An extension that is disabled or failed to load shows empty tools/commands/hooks and its error; warnings flag \"full\"/\"*\" (Full access: this extension may run shell commands and use every host function with your permissions. Installed code is a security risk; only install extensions you trust.) or shell permission (Shell access: this extension may run commands on this computer with your user permissions.)."
              ]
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
            },
            "documentation": {
              "returns": {
                "type": "object",
                "fields": [
                  {
                    "name": "extension",
                    "type": "object",
                    "note": "The installed ExtensionView (same fields as one row of extensions.list)."
                  },
                  {
                    "name": "enabled",
                    "type": "boolean",
                    "note": "Whether it is enabled after the call (true only when enable:true and it was enabled)."
                  },
                  {
                    "name": "error",
                    "type": "string | null",
                    "note": "The load error when enable:true failed to load it, else null."
                  },
                  {
                    "name": "note",
                    "type": "string",
                    "note": "Next-step guidance: \"Installed but disabled. Review permissions and warnings, then call extensions.set_enabled({ id, enabled: true }) to load it.\", \"Installed and enabled. Its tools are searchable with api.search and callable through extensions.call.\", or \"Installed, but it did not load cleanly. Read error, fix the extension, then call extensions.set_enabled({ id, enabled: true }) to reload.\""
                  }
                ]
              },
              "errors": [
                "Extensions can only be installed in response to something the user asked. Report this update, or wait for their next message. — not user-initiated.",
                "extensions.install needs a path to an extension folder or .zip. — path missing or blank.",
                "That extension path does not exist.",
                "Install an extension from a folder or a .zip file. — not a folder and not a .zip.",
                "Could not prepare the extension folder: {error} / Could not open the archive: {error} / That is not a readable .zip archive: {error} / Could not read the archive: {error} / The archive contains a path that tries to leave the extension folder. / The archive contains more than one extension manifest. / No hook-extension.json found in the folder or archive.",
                "Could not read {path}: {error} / The extension manifest is not valid JSON: {error}",
                "The extension manifest needs an id of letters, digits, dots, dashes or underscores (at most 100 characters). / The extension id may not start with a dot or contain .. / The extension entry must be a relative path inside the extension folder.",
                "The extension entry {entry} was not found.",
                "Extension {id} is already installed. Remove it first to replace it.",
                "Could not create {path}: {error} / Could not read {path}: {error} / Could not inspect {path}: {error} / Could not copy {path}: {error} — copying the folder failed.",
                "The extension was installed but could not be listed."
              ],
              "notes": [
                "A relative path resolves against this conversation's working directory on the machine running the app (not another machine). The copy goes to <app data>/extensions/<id>/ on this device; it starts disabled unless enable:true.",
                "Enabling trusts the extension's code and declared permissions; enabling runs its sandboxed QuickJS runtime and may fail with a load error (returned in `error`, with the extension left enabled and its error shown).",
                "Hook Web refuses extensions.* with: Extensions and their tools run on a computer. Open Hook there, or use a core function this tab can serve."
              ]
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
            },
            "documentation": {
              "returns": {
                "type": "object",
                "fields": [
                  {
                    "name": "extension",
                    "type": "object",
                    "note": "The updated ExtensionView (same fields as a row of extensions.list)."
                  },
                  {
                    "name": "note",
                    "type": "string",
                    "note": "\"Enabled and loaded. Its tools are searchable with api.search and callable through extensions.call.\" or \"Disabled. Its tools, commands and hooks are stopped; its files and settings are kept.\""
                  }
                ]
              },
              "errors": [
                "Extensions can only be enabled, disabled or reloaded in response to something the user asked. Report this update, or wait for their next message. — not user-initiated.",
                "extensions.set_enabled needs an id. — id missing or blank.",
                "extensions.set_enabled needs enabled: true or false. — enabled missing or not a boolean.",
                "Extension {id} is not installed.",
                "Extension {id} is not enabled. / Extension {id} is not running. — a tool call raced the extension's state.",
                "The extension did not finish loading in time. / Could not create the extension runtime: {error} / Could not create the extension context: {error} / {loader or entry error} — enabling failed to load the extension.",
                "The extension disappeared after the update.",
                "Extensions and their tools run on a computer. Open Hook there, or use a core function this tab can serve. — Hook Web refuses extensions.*."
              ],
              "notes": [
                "Enabling loads its sandboxed runtime and returns its view; calling again with enabled:true reloads after editing its files. Disabling stops its tools, commands and hooks without deleting files, settings or storage.",
                "Served by this app on this device; Hook Web refuses it."
              ]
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
            },
            "documentation": {
              "returns": {
                "type": "object",
                "fields": [
                  {
                    "name": "removed",
                    "type": "string",
                    "note": "The id that was removed."
                  },
                  {
                    "name": "note",
                    "type": "string",
                    "note": "Always \"The extension, its installed files, saved settings and storage are gone.\""
                  }
                ]
              },
              "errors": [
                "Extensions can only be removed in response to something the user asked. Report this update, or wait for their next message. — not user-initiated.",
                "extensions.remove needs an id. — id missing or blank.",
                "Extension {id} is not installed.",
                "Extensions and their tools run on a computer. Open Hook there, or use a core function this tab can serve. — Hook Web refuses extensions.*."
              ],
              "notes": [
                "Permanent: deletes the installed folder, saved settings, storage and status. Disabling is reversible instead. Ask the user first unless they already asked for this extension to be removed.",
                "Served by this app on this device; Hook Web refuses it."
              ]
            }
        }),
    ]
}