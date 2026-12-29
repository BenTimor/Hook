//! The machine-local family: `fs.*`, `shell.run`, `cwd.*` and `scratch.*`.
//!
//! Schemas only: what a function takes and returns. The code that runs one
//! stays in `hook-core`, next to the data it reads.

use serde_json::{json, Value};


pub fn handles(path: &str) -> bool {
    matches!(
        path,
        "fs.read"
            | "fs.write"
            | "fs.edit"
            | "fs.list"
            | "fs.stat"
            | "fs.mkdir"
            | "fs.remove"
            | "fs.rename"
            | "fs.search"
            | "shell.run"
            | "cwd.get"
            | "cwd.set"
            | "scratch.set"
            | "scratch.get"
            | "scratch.list"
            | "scratch.delete"
            | "scratch.clear"
            | "scratch.dir"
    )
}


pub fn definitions() -> Vec<Value> {
    vec![
        json!({
            "type": "function",
            "function": {
                "name": "fs.read",
                "description": "Read a text file. A relative path resolves against the working directory. `offset` is a 1-based line number and `limit` a line count, so a large file can be read in pieces. Returns the path, the text, the first line and the total line count.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "File to read." },
                        "offset": { "type": "integer", "minimum": 1, "description": "The first line to return. 1 by default." },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 20000, "description": "How many lines to return. 2000 by default." }
                    },
                    "required": ["path"],
                    "additionalProperties": false
                }
            },
            "documentation": {
                "returns": {
                    "type": "object",
                    "note": "The slice of the file that was read. The whole file is never returned at once beyond 2000 lines unless limit asks for more.",
                    "fields": [
                        { "name": "path", "type": "string", "note": "The resolved absolute path." },
                        { "name": "content", "type": "string", "note": "The selected lines joined with \n; empty when offset is past the end." },
                        { "name": "offset", "type": "number", "note": "The 1-based line number of the first line returned (at least 1)." },
                        { "name": "lines", "type": "number", "note": "How many lines content holds." },
                        { "name": "totalLines", "type": "number", "note": "How many lines the whole file has." },
                        { "name": "truncated", "type": "boolean", "note": "true when lines exist after the returned slice." }
                    ]
                },
                "errors": [
                    "`path` is required. — the argument is missing or blank.",
                    "A path is required. — the path resolved to an empty string.",
                    "Could not read {path}: {os error} — the file does not exist, is unreadable or is a folder.",
                    "{path} is {bytes} bytes; read it with a shell command or in pieces. — the file is larger than 16 MB.",
                    "{path} is not text ({bytes} bytes); use a shell command to inspect it. — the file is not valid UTF-8."
                ],
                "notes": [
                    "Runs on the machine named on execute_code; a relative path resolves against that conversation's working directory there (cwd.set changes it per conversation).",
                    "On a phone and in Hook Web the whole local family is refused with: This machine has no project folder. Run this script on a computer.",
                    "A background job (background: true) and a remote machine run the same call on the machine that runs the script."
                ]
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "fs.write",
                "description": "Write a text file, replacing it and creating parent folders. A relative path resolves against the working directory. Read a file before replacing it when you are changing existing work.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "File to write." },
                        "content": { "type": "string", "description": "The complete new text." }
                    },
                    "required": ["path", "content"],
                    "additionalProperties": false
                }
            },
            "documentation": {
              "returns": {
                "type": "object",
                "note": "Always the resolved path and the number of bytes written; there is no truncation or line info.",
                "fields": [
                  {
                    "name": "path",
                    "type": "string",
                    "note": "The resolved absolute path."
                  },
                  {
                    "name": "bytes",
                    "type": "number",
                    "note": "How many UTF-8 bytes of content were written."
                  }
                ]
              },
              "errors": [
                "`path` is required. — the path argument is missing or blank.",
                "Could not create {parent}: {os error} — a parent folder could not be created.",
                "Could not write {path}: {os error} — the file could not be written (permission denied, the path is a folder, disk full)."
              ],
              "notes": [
                "Runs on the machine named on execute_code, against that conversation's working directory there; a relative path resolves against it (cwd.set changes it for this conversation only).",
                "On a phone and in Hook Web the local family is refused: This machine has no project folder. Run this script on a computer. Hook Web refuses scratch.* with: A browser tab keeps no working files: scratch belongs to a computer. Run this script there.",
                "Hook Browser's host (no project folder of its own) forwards the call to the Hook app on the same computer, one call at a time; with no Hook app running it answers This machine has no project folder. Run this script on a computer.",
                "Replaces the whole file and creates missing parent folders. A missing or non-string `content` writes an empty file rather than erroring — always pass a string."
              ]
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "fs.edit",
                "description": "Change a text file by replacing exact runs of text, without rewriting the whole file. Each edit names `old`, the exact text to find, and `new`, what goes in its place (an empty `new` removes it). An edit whose `old` is missing, or matches more than once and names no `occurrence`, is refused with the lines that are close, and nothing is written. Line endings do not have to match: an anchor or a replacement written with plain newlines is matched and written in the file's own (LF or CRLF). `ifUnchangedSince` takes the `modified` number a previous call returned and refuses the edit when the file has changed since, so another writer's work is not overwritten. Edits run in order, each on the result of the one before. Returns the line each edit changed, the file's new size and its new `modified`.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "File to edit." },
                        "edits": {
                            "type": "array",
                            "minItems": 1,
                            "description": "The replacements, applied in order.",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "old": { "type": "string", "description": "The exact text to replace. It must appear once, unless `occurrence` says which match." },
                                    "new": { "type": "string", "description": "What to put in its place. An empty string removes the text." },
                                    "occurrence": { "type": "integer", "minimum": 1, "description": "Which match to replace, counting from 1, when `old` appears more than once." }
                                },
                                "required": ["old", "new"],
                                "additionalProperties": false
                            }
                        },
                        "ifUnchangedSince": { "type": "integer", "description": "Refuse the edit unless the file's `modified` is still this number, as `fs.stat` and `fs.edit` return it." }
                    },
                    "required": ["path", "edits"],
                    "additionalProperties": false
                }
            },
            "documentation": {
              "returns": {
                "type": "object",
                "note": "Written only when every edit applied; a refusal leaves the file untouched.",
                "fields": [
                  {
                    "name": "path",
                    "type": "string",
                    "note": "The resolved absolute path."
                  },
                  {
                    "name": "edits",
                    "type": "number",
                    "note": "How many edits were applied."
                  },
                  {
                    "name": "changes",
                    "type": "array",
                    "note": "One entry per edit, in order.",
                    "items": {
                      "type": "object",
                      "fields": [
                        {
                          "name": "line",
                          "type": "number",
                          "note": "1-based line number where this edit started in the text as it stood before this edit."
                        },
                        {
                          "name": "linesRemoved",
                          "type": "number",
                          "note": "How many lines the replaced text spanned."
                        },
                        {
                          "name": "linesAdded",
                          "type": "number",
                          "note": "How many lines the replacement spans."
                        }
                      ]
                    }
                  },
                  {
                    "name": "bytes",
                    "type": "number",
                    "note": "New file size in UTF-8 bytes."
                  },
                  {
                    "name": "modified",
                    "type": "number",
                    "note": "New modification time in milliseconds since the Unix epoch; pass to ifUnchangedSince on a later edit."
                  }
                ]
              },
              "errors": [
                "`path` is required. — missing or blank path.",
                "`edits` is a non-empty array of { old, new, occurrence? }. — edits missing, not an array, or empty.",
                "`ifUnchangedSince` is the `modified` number a previous call returned. — the value is not an integer.",
                "{path} does not exist. fs.edit changes a file that is there; fs.write creates one.",
                "{path} is a folder, not a file.",
                "{path} is {bytes} bytes; change it with a shell command or in pieces. — larger than 16 MB.",
                "{path} has changed since you last saw it (`modified` is {seen}, not {expected}). Read it again, then edit the text that is there now.",
                "{path} is not text ({bytes} bytes); use a shell command to inspect it. — not valid UTF-8.",
                "edits[{i}] needs `old`: the exact text to replace.",
                "edits[{i}].old is empty: name the text to replace.",
                "edits[{i}] needs `new`: the text to put in its place (an empty string removes it).",
                "edits[{i}] replaces the text with itself.",
                "edits[{i}].occurrence is a match number, counting from 1.",
                "edits[{i}]: the text to replace was not found in {path}. It is compared exactly, so spacing, punctuation and case all count. — may be followed by hints such as Line 12 has the same text with different spacing. or Line 12 contains it inside a longer line.",
                "edits[{i}].occurrence is {n}, but the text appears {count} in {path} (lines {list}).",
                "edits[{i}]: the text to replace appears {count} in {path} (lines {list}). Include more of the surrounding text so it matches once, or set `occurrence` to pick one.",
                "The edits leave {path} unchanged. — the new text equals the old text, so nothing was written.",
                "Could not write {path}: {os error} — the temporary file or the rename over the file failed."
              ],
              "notes": [
                "Runs on the machine named on execute_code, against that conversation's working directory there; a relative path resolves against it (cwd.set changes it for this conversation only).",
                "On a phone and in Hook Web the local family is refused: This machine has no project folder. Run this script on a computer. Hook Web refuses scratch.* with: A browser tab keeps no working files: scratch belongs to a computer. Run this script there.",
                "Hook Browser's host (no project folder of its own) forwards the call to the Hook app on the same computer, one call at a time; with no Hook app running it answers This machine has no project folder. Run this script on a computer.",
                "Edits run in order, each against the result of the previous one. Line endings may be written with \\n even in a CRLF file; they are adapted to the file's own endings without rewriting the rest.",
                "The write is atomic (temp file beside it then rename), preserving the file's permissions. A failed edit writes nothing at all.",
                "A missing or unchanged anchor is refused with the near-miss lines, never guessed; `occurrence` picks the 1-based match when the anchor appears several times."
              ]
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "fs.list",
                "description": "List a folder: names, paths, whether each entry is a file or a folder, and the size of a file. Folders come first. Use it to find your way; read a file before changing it.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Folder to list. The working directory by default." }
                    },
                    "additionalProperties": false
                }
            },
            "documentation": {
              "returns": {
                "type": "object",
                "fields": [
                  {
                    "name": "path",
                    "type": "string",
                    "note": "The resolved absolute folder path."
                  },
                  {
                    "name": "entries",
                    "type": "array",
                    "note": "At most 2000 entries, folders first then by name.",
                    "items": {
                      "type": "object",
                      "fields": [
                        {
                          "name": "name",
                          "type": "string",
                          "note": "Entry name."
                        },
                        {
                          "name": "path",
                          "type": "string",
                          "note": "Absolute path of the entry."
                        },
                        {
                          "name": "kind",
                          "type": "string",
                          "note": "One of \"folder\", \"file\" or \"other\"."
                        },
                        {
                          "name": "bytes",
                          "type": "number | null",
                          "note": "File size in bytes for a file; null for a folder or other entry."
                        }
                      ]
                    }
                  },
                  {
                    "name": "truncated",
                    "type": "boolean",
                    "note": "true when more than 2000 entries exist and some were dropped."
                  }
                ]
              },
              "errors": [
                "`path` is required. / A path is required. — the path argument is blank (the argument is optional; omitting it lists the working directory).",
                "Could not list {path}: {os error} — the path does not exist, is a file, or cannot be read."
              ],
              "notes": [
                "Runs on the machine named on execute_code, against that conversation's working directory there; a relative path resolves against it (cwd.set changes it for this conversation only).",
                "On a phone and in Hook Web the local family is refused: This machine has no project folder. Run this script on a computer. Hook Web refuses scratch.* with: A browser tab keeps no working files: scratch belongs to a computer. Run this script there.",
                "Hook Browser's host (no project folder of its own) forwards the call to the Hook app on the same computer, one call at a time; with no Hook app running it answers This machine has no project folder. Run this script on a computer.",
                "Includes hidden files; does not recurse."
              ]
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "fs.stat",
                "description": "Say whether a path exists, whether it is a file or a folder, its size and when it was last modified. A missing path answers `exists: false` instead of an error.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" }
                    },
                    "required": ["path"],
                    "additionalProperties": false
                }
            },
            "documentation": {
              "returns": {
                "type": "object",
                "note": "A missing or unreadable path is not an error: it answers { path, exists: false } with no other fields. When exists is true the extra fields below are present.",
                "fields": [
                  {
                    "name": "path",
                    "type": "string",
                    "note": "The resolved absolute path."
                  },
                  {
                    "name": "exists",
                    "type": "boolean",
                    "note": "false when the path cannot be stat'ed (missing or unreadable)."
                  },
                  {
                    "name": "kind",
                    "type": "string",
                    "optional": true,
                    "note": "Present when exists is true: \"folder\", \"file\" or \"other\"."
                  },
                  {
                    "name": "bytes",
                    "type": "number | null",
                    "optional": true,
                    "note": "Present when exists is true: file size in bytes, or null when not a file."
                  },
                  {
                    "name": "modified",
                    "type": "number",
                    "optional": true,
                    "note": "Present when exists is true: modification time in milliseconds since the Unix epoch (0 when unknown)."
                  }
                ]
              },
              "errors": [
                "`path` is required. — missing or blank path."
              ],
              "notes": [
                "Runs on the machine named on execute_code, against that conversation's working directory there; a relative path resolves against it (cwd.set changes it for this conversation only).",
                "On a phone and in Hook Web the local family is refused: This machine has no project folder. Run this script on a computer. Hook Web refuses scratch.* with: A browser tab keeps no working files: scratch belongs to a computer. Run this script there.",
                "Hook Browser's host (no project folder of its own) forwards the call to the Hook app on the same computer, one call at a time; with no Hook app running it answers This machine has no project folder. Run this script on a computer.",
                "Any metadata failure (including permission denied) answers exists: false rather than an error."
              ]
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "fs.mkdir",
                "description": "Create a folder and any missing parents.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" }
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
                    "name": "path",
                    "type": "string",
                    "note": "The resolved absolute folder path."
                  },
                  {
                    "name": "created",
                    "type": "boolean",
                    "note": "Always true; creating an existing folder succeeds silently."
                  }
                ]
              },
              "errors": [
                "`path` is required. — missing or blank path.",
                "Could not create {path}: {os error} — cannot create the folder (permission denied, a file exists at the path)."
              ],
              "notes": [
                "Runs on the machine named on execute_code, against that conversation's working directory there; a relative path resolves against it (cwd.set changes it for this conversation only).",
                "On a phone and in Hook Web the local family is refused: This machine has no project folder. Run this script on a computer. Hook Web refuses scratch.* with: A browser tab keeps no working files: scratch belongs to a computer. Run this script there.",
                "Hook Browser's host (no project folder of its own) forwards the call to the Hook app on the same computer, one call at a time; with no Hook app running it answers This machine has no project folder. Run this script on a computer.",
                "Creates parent folders as needed (like mkdir -p)."
              ]
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "fs.remove",
                "description": "Remove a file or a folder. A folder needs `recursive: true` and is then removed with everything in it. This is permanent: ask the user first when they did not name the thing to delete.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" },
                        "recursive": { "type": "boolean", "description": "Remove a folder and its contents. Required for a non-empty folder." }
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
                    "name": "path",
                    "type": "string",
                    "note": "The resolved absolute path removed."
                  },
                  {
                    "name": "removed",
                    "type": "boolean",
                    "note": "Always true when it returns."
                  }
                ]
              },
              "errors": [
                "`path` is required. — missing or blank path.",
                "Could not remove {path}: {os error} — the path does not exist, a non-empty folder was given without recursive: true, or permission was denied."
              ],
              "notes": [
                "Runs on the machine named on execute_code, against that conversation's working directory there; a relative path resolves against it (cwd.set changes it for this conversation only).",
                "On a phone and in Hook Web the local family is refused: This machine has no project folder. Run this script on a computer. Hook Web refuses scratch.* with: A browser tab keeps no working files: scratch belongs to a computer. Run this script there.",
                "Hook Browser's host (no project folder of its own) forwards the call to the Hook app on the same computer, one call at a time; with no Hook app running it answers This machine has no project folder. Run this script on a computer.",
                "A folder needs recursive: true to remove it when non-empty; files and symlinks are removed directly (a symlink itself, not its target). Permanent, not the trash."
              ]
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "fs.rename",
                "description": "Move or rename a file or folder. The destination's parent folders are created.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "from": { "type": "string" },
                        "to": { "type": "string" }
                    },
                    "required": ["from", "to"],
                    "additionalProperties": false
                }
            },
            "documentation": {
              "returns": {
                "type": "object",
                "fields": [
                  {
                    "name": "from",
                    "type": "string",
                    "note": "The resolved absolute source path."
                  },
                  {
                    "name": "to",
                    "type": "string",
                    "note": "The resolved absolute destination path."
                  }
                ]
              },
              "errors": [
                "`from` is required. — missing or blank source.",
                "`to` is required. — missing or blank destination.",
                "Could not create {parent}: {os error} — the destination's parent folder could not be created.",
                "Could not move {from} to {to}: {os error} — source missing, destination is a non-empty folder, cross-device move refused, or permission denied."
              ],
              "notes": [
                "Runs on the machine named on execute_code, against that conversation's working directory there; a relative path resolves against it (cwd.set changes it for this conversation only).",
                "On a phone and in Hook Web the local family is refused: This machine has no project folder. Run this script on a computer. Hook Web refuses scratch.* with: A browser tab keeps no working files: scratch belongs to a computer. Run this script there.",
                "Hook Browser's host (no project folder of its own) forwards the call to the Hook app on the same computer, one call at a time; with no Hook app running it answers This machine has no project folder. Run this script on a computer.",
                "Creates the destination's parent folders first. An existing destination file is replaced where the OS allows it; a folder move follows the OS's rules (same volume)."
              ]
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "fs.search",
                "description": "Search the text of files under a folder for a regular expression, returning every matching line with its path and line number. An empty `matches` means searched and found nothing. `glob` narrows the files (e.g. `*.ts`, `src/**/*.rs`). Binary files and `.git`, `node_modules`, `target`, `dist`, `build`, `vendor` and `__pycache__` are skipped.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Folder to search. The working directory by default." },
                        "regex": { "type": "string", "description": "The pattern to look for, as a regular expression." },
                        "glob": { "type": "string", "description": "Only files whose name (or path, when the glob contains `/`) matches. `**` crosses folders." },
                        "ignoreCase": { "type": "boolean", "description": "Compare without regard to case. False by default." },
                        "maxResults": { "type": "integer", "minimum": 1, "maximum": 1000, "description": "The most matching lines to return. 200 by default; `truncated` says when more were found." }
                    },
                    "required": ["regex"],
                    "additionalProperties": false
                }
            },
            "documentation": {
              "returns": {
                "type": "object",
                "fields": [
                  {
                    "name": "path",
                    "type": "string",
                    "note": "The resolved absolute folder searched."
                  },
                  {
                    "name": "matches",
                    "type": "array",
                    "note": "Sorted by path then line. An empty array means the files were read and none matched.",
                    "items": {
                      "type": "object",
                      "fields": [
                        {
                          "name": "path",
                          "type": "string",
                          "note": "Absolute path of the matching file."
                        },
                        {
                          "name": "line",
                          "type": "number",
                          "note": "1-based line number."
                        },
                        {
                          "name": "text",
                          "type": "string",
                          "note": "The matching line, trailing whitespace trimmed, cut at 400 characters with …."
                        }
                      ]
                    }
                  },
                  {
                    "name": "filesSearched",
                    "type": "number",
                    "note": "How many text files were read."
                  },
                  {
                    "name": "truncated",
                    "type": "boolean",
                    "note": "true when maxResults (or the 1000 ceiling), 20000 files, or a cancellation stopped the scan early."
                  }
                ]
              },
              "errors": [
                "A path is required. — the optional path was given as a blank string.",
                "`regex` is required. — regex missing or empty (it is not trimmed; spaces count).",
                "{path} is not a folder.",
                "`{pattern}` is not a regular expression: {regex error}"
              ],
              "notes": [
                "Runs on the machine named on execute_code, against that conversation's working directory there; a relative path resolves against it (cwd.set changes it for this conversation only).",
                "On a phone and in Hook Web the local family is refused: This machine has no project folder. Run this script on a computer. Hook Web refuses scratch.* with: A browser tab keeps no working files: scratch belongs to a computer. Run this script there.",
                "Hook Browser's host (no project folder of its own) forwards the call to the Hook app on the same computer, one call at a time; with no Hook app running it answers This machine has no project folder. Run this script on a computer.",
                "Skips symlink folders, files larger than 2 MB, binary (NUL byte) and non-UTF-8 files, and folders named .git, .hg, .svn, node_modules, target, dist, build, vendor, __pycache__, .venv, venv, .next, .nuxt, .tox, coverage. `glob` supports *, ? and ** and matches the file name unless it contains / (then the path relative to the search root). ignoreCase defaults to false; maxResults defaults to 200 (ceil 1000)."
              ]
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "shell.run",
                "description": "Run a shell command and return what ran, its exit status and both output streams. `shell` picks the interpreter: `cmd` (the default on Windows), `powershell`, `sh` (the default elsewhere) or `bash`. `cmd` and `powershell` read the command from a temporary script file, so quotes, pipes and `%VAR%` mean exactly what they say.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "command": { "type": "string", "description": "The command, exactly as the chosen shell would read it. Not a command line that has already been quoted for a shell." },
                        "shell": {
                            "type": "string",
                            "enum": ["cmd", "powershell", "sh", "bash"],
                            "description": "Which interpreter reads the command. `cmd` on Windows and `sh` elsewhere by default."
                        },
                        "cwd": { "type": "string", "description": "Run here instead of the working directory." },
                        "timeout_ms": { "type": "integer", "minimum": 1000, "maximum": 600000, "description": "How long to let it run. 120000 by default; the execution's own timeout can end it sooner." }
                    },
                    "required": ["command"],
                    "additionalProperties": false
                }
            },
            "documentation": {
              "returns": {
                "type": "object",
                "note": "Always resolves with the outcome object, even when the command failed, timed out or was cancelled; only the setup errors below reject.",
                "fields": [
                  {
                    "name": "shell",
                    "type": "string",
                    "note": "The shell that ran: \"cmd\", \"powershell\", \"sh\" or \"bash\"."
                  },
                  {
                    "name": "shellPath",
                    "type": "string",
                    "note": "The resolved executable path, or the bare program name when it is not on PATH."
                  },
                  {
                    "name": "command",
                    "type": "string",
                    "note": "The exact command line that was run."
                  },
                  {
                    "name": "cwd",
                    "type": "string",
                    "note": "The absolute working directory the command ran in."
                  },
                  {
                    "name": "exitCode",
                    "type": "number | null",
                    "note": "Exit code, or null when timed out, cancelled or killed by a signal."
                  },
                  {
                    "name": "ok",
                    "type": "boolean",
                    "note": "true only when exitCode is 0 and the command was not timed out or cancelled."
                  },
                  {
                    "name": "stdout",
                    "type": "string",
                    "note": "Captured stdout (UTF-8 lossy), at most 64 KB."
                  },
                  {
                    "name": "stderr",
                    "type": "string",
                    "note": "Captured stderr (UTF-8 lossy), at most 64 KB."
                  },
                  {
                    "name": "stdoutTruncated",
                    "type": "boolean",
                    "note": "true when stdout exceeded 64 KB."
                  },
                  {
                    "name": "stderrTruncated",
                    "type": "boolean",
                    "note": "true when stderr exceeded 64 KB."
                  },
                  {
                    "name": "timedOut",
                    "type": "boolean",
                    "note": "true when timeout_ms or the execute_code deadline killed it."
                  },
                  {
                    "name": "cancelled",
                    "type": "boolean",
                    "note": "true when Stop or cancellation killed it."
                  },
                  {
                    "name": "durationMs",
                    "type": "number",
                    "note": "How long the command ran, in milliseconds."
                  }
                ]
              },
              "errors": [
                "`command` is required. — missing or blank command.",
                "`{other}` is not a shell Hook can run. Use `cmd`, `powershell`, `sh` or `bash`.",
                "`cmd` is Windows' own shell; use `sh` or `bash` here. — on macOS/Linux.",
                "A path is required. — the optional cwd was given as a blank string.",
                "Could not create a folder for the temporary script: {error}",
                "Could not write the temporary script: {error}",
                "Could not run {program}: {os error} — the shell executable was not found or could not start.",
                "Could not wait for the command: {error}"
              ],
              "notes": [
                "Runs on the machine named on execute_code, against that conversation's working directory there; a relative path resolves against it (cwd.set changes it for this conversation only).",
                "On a phone and in Hook Web the local family is refused: This machine has no project folder. Run this script on a computer. Hook Web refuses scratch.* with: A browser tab keeps no working files: scratch belongs to a computer. Run this script there.",
                "Hook Browser's host (no project folder of its own) forwards the call to the Hook app on the same computer, one call at a time; with no Hook app running it answers This machine has no project folder. Run this script on a computer.",
                "Default shell: cmd on Windows, sh elsewhere. pwsh is accepted and reported as powershell. cmd and powershell run a temporary script under the system temp folder (removed afterwards) so quoting is not re-parsed; sh/bash run `-c`.",
                "timeout_ms defaults to 120000, is clamped to 1000..600000, and is further limited by the remaining execute_code deadline. stdin is closed; GIT_TERMINAL_PROMPT=0. On Windows no console window is shown.",
                "A missing executable or a failed command is still a normal result with a non-zero exitCode and ok:false, not a thrown error."
              ]
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "cwd.get",
                "description": "The directory this conversation's scripts and relative paths resolve against, on this machine.",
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
                    "name": "cwd",
                    "type": "string",
                    "note": "The absolute working directory this conversation uses on this machine (projects folder by default)."
                  }
                ]
              },
              "errors": [
                "This machine has no project folder. Run this script on a computer. — on a phone or Hook Browser's host with no app running; Hook Web refuses similarly."
              ],
              "notes": [
                "No arguments. The working directory is per conversation and per machine, device-local and not synced."
              ]
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "cwd.set",
                "description": "Move this conversation's working directory on this machine. A path means nothing on another machine, so each machine keeps its own.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" }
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
                    "name": "cwd",
                    "type": "string",
                    "note": "The canonical absolute path now used by this conversation on this machine."
                  }
                ]
              },
              "errors": [
                "`path` is required. — missing or blank path.",
                "Choose a folder. — path is empty after trimming.",
                "Could not open {path}: {os error} — the path does not exist or cannot be resolved.",
                "{path} is not a folder.",
                "Could not save settings: {os error} — the setting could not be written to disk.",
                "This machine has no project folder. Run this script on a computer. — on a phone or Hook Browser's host with no app running; Hook Web refuses similarly."
              ],
              "notes": [
                "Persists for this conversation on this machine only (settings.json, not synced). Pass an absolute path: a relative path is resolved against the app's process directory, not the current working directory.",
                "All later relative paths in fs.* and shell.run use this folder; the tool result's [ran on …] tag shows it."
              ]
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "scratch.set",
                "description": "Store a JSON value under a key for this conversation. It survives between scripts and app restarts, is never shared with another conversation, and stays on this machine.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "key": { "type": "string", "description": "The name to store it under, e.g. `roadmap-tasks`." },
                        "value": { "description": "Any JSON value: a string, a number, a list or an object. 64 KB at most, and 1 MB in the whole conversation." }
                    },
                    "required": ["key", "value"],
                    "additionalProperties": false
                }
            },
            "documentation": {
              "returns": {
                "type": "object",
                "note": "The totals after the write, not the old ones.",
                "fields": [
                  {
                    "name": "key",
                    "type": "string",
                    "note": "The key written."
                  },
                  {
                    "name": "bytes",
                    "type": "number",
                    "note": "Serialized JSON size of this value."
                  },
                  {
                    "name": "keys",
                    "type": "number",
                    "note": "How many keys this conversation now holds."
                  },
                  {
                    "name": "totalBytes",
                    "type": "number",
                    "note": "Serialized size of all values after the write."
                  },
                  {
                    "name": "maxTotalBytes",
                    "type": "number",
                    "note": "Always 1048576."
                  }
                ]
              },
              "errors": [
                "Invalid chat id",
                "`key` is required: the name to store the value under.",
                "A key is at most 128 characters.",
                "A key cannot contain control characters.",
                "`value` is required: any JSON value to keep. — the value property is missing (null is allowed).",
                "One scratch value is at most 65536 bytes; that one is {bytes}. Keep large working data in the working folder (`scratch.dir()`).",
                "This conversation's scratch is full: 1048576 bytes at most, and this would make it {total}. Delete a key, or keep large working data in the working folder (`scratch.dir()`).",
                "This conversation already holds 200 scratch values, which is the most it may. Delete one to make room.",
                "Could not read this conversation's scratch: {error} / This conversation's scratch is not valid JSON: {error} / Could not create this conversation's scratch: {error} / Could not write this conversation's scratch: {error}"
              ],
              "notes": [
                "The data belongs to this conversation on this machine (product data folder, scratch/<chat id>/); it is device-local, never synced with the account, and deleted with the conversation.",
                "A sub-agent is its own conversation and has its own scratch; pass data in the spawn task or through a shared file.",
                "On a phone and in Hook Browser's host with no app running: This machine has no project folder. Run this script on a computer. In Hook Web: A browser tab keeps no working files: scratch belongs to a computer. Run this script there.",
                "Accepts any JSON value (string, number, boolean, null, array, object); replacing a key is allowed. Refusals happen before anything is written, so data is never lost."
              ]
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "scratch.get",
                "description": "Read a value this conversation stored. `found: false` means nothing is stored under that key, which is not an error.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "key": { "type": "string" }
                    },
                    "required": ["key"],
                    "additionalProperties": false
                }
            },
            "documentation": {
              "returns": {
                "type": "object",
                "note": "A missing key is not an error: it answers { key, found: false } with no value or bytes field.",
                "fields": [
                  {
                    "name": "key",
                    "type": "string",
                    "note": "The key looked up."
                  },
                  {
                    "name": "found",
                    "type": "boolean",
                    "note": "true when a value is stored under the key."
                  },
                  {
                    "name": "value",
                    "type": "unknown",
                    "optional": true,
                    "note": "Present only when found is true: the stored JSON value as it was saved."
                  },
                  {
                    "name": "bytes",
                    "type": "number",
                    "optional": true,
                    "note": "Present only when found is true: serialized JSON size."
                  }
                ]
              },
              "errors": [
                "Invalid chat id",
                "`key` is required: the name to store the value under.",
                "A key is at most 128 characters.",
                "A key cannot contain control characters.",
                "Could not read this conversation's scratch: {error} / This conversation's scratch is not valid JSON: {error}"
              ],
              "notes": [
                "The data belongs to this conversation on this machine (product data folder, scratch/<chat id>/); it is device-local, never synced with the account, and deleted with the conversation.",
                "A sub-agent is its own conversation and has its own scratch; pass data in the spawn task or through a shared file.",
                "On a phone and in Hook Browser's host with no app running: This machine has no project folder. Run this script on a computer. In Hook Web: A browser tab keeps no working files: scratch belongs to a computer. Run this script there."
              ]
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "scratch.list",
                "description": "List what this conversation stores: each key, its JSON type and its size, with the totals and the size limits.",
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
                    "name": "entries",
                    "type": "array",
                    "note": "All keys, sorted by key.",
                    "items": {
                      "type": "object",
                      "fields": [
                        {
                          "name": "key",
                          "type": "string",
                          "note": "The key."
                        },
                        {
                          "name": "type",
                          "type": "string",
                          "note": "JSON type: \"null\", \"boolean\", \"number\", \"string\", \"array\" or \"object\"."
                        },
                        {
                          "name": "bytes",
                          "type": "number",
                          "note": "Serialized JSON size."
                        }
                      ]
                    }
                  },
                  {
                    "name": "count",
                    "type": "number",
                    "note": "Number of keys."
                  },
                  {
                    "name": "totalBytes",
                    "type": "number",
                    "note": "Serialized size of all values."
                  },
                  {
                    "name": "dir",
                    "type": "string",
                    "note": "Absolute path of this conversation's working folder (the same path scratch.dir returns)."
                  },
                  {
                    "name": "limits",
                    "type": "object",
                    "note": "The caps for this conversation.",
                    "fields": [
                      {
                        "name": "maxValueBytes",
                        "type": "number",
                        "note": "65536."
                      },
                      {
                        "name": "maxTotalBytes",
                        "type": "number",
                        "note": "1048576."
                      },
                      {
                        "name": "maxKeys",
                        "type": "number",
                        "note": "200."
                      }
                    ]
                  }
                ]
              },
              "errors": [
                "Invalid chat id",
                "Could not read this conversation's scratch: {error} / This conversation's scratch is not valid JSON: {error}"
              ],
              "notes": [
                "The data belongs to this conversation on this machine (product data folder, scratch/<chat id>/); it is device-local, never synced with the account, and deleted with the conversation.",
                "A sub-agent is its own conversation and has its own scratch; pass data in the spawn task or through a shared file.",
                "On a phone and in Hook Browser's host with no app running: This machine has no project folder. Run this script on a computer. In Hook Web: A browser tab keeps no working files: scratch belongs to a computer. Run this script there."
              ]
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "scratch.delete",
                "description": "Remove one value this conversation stored. `existed` says whether there was anything to remove.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "key": { "type": "string" }
                    },
                    "required": ["key"],
                    "additionalProperties": false
                }
            },
            "documentation": {
              "returns": {
                "type": "object",
                "fields": [
                  {
                    "name": "key",
                    "type": "string",
                    "note": "The key."
                  },
                  {
                    "name": "existed",
                    "type": "boolean",
                    "note": "true when a value was removed; false when the key was already absent."
                  },
                  {
                    "name": "totalBytes",
                    "type": "number",
                    "note": "Serialized size of all remaining values."
                  }
                ]
              },
              "errors": [
                "Invalid chat id",
                "`key` is required: the name to store the value under.",
                "A key is at most 128 characters.",
                "A key cannot contain control characters.",
                "Could not read this conversation's scratch: {error} / Could not write this conversation's scratch: {error}"
              ],
              "notes": [
                "The data belongs to this conversation on this machine (product data folder, scratch/<chat id>/); it is device-local, never synced with the account, and deleted with the conversation.",
                "A sub-agent is its own conversation and has its own scratch; pass data in the spawn task or through a shared file.",
                "On a phone and in Hook Browser's host with no app running: This machine has no project folder. Run this script on a computer. In Hook Web: A browser tab keeps no working files: scratch belongs to a computer. Run this script there.",
                "Deleting a missing key succeeds with existed: false."
              ]
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "scratch.clear",
                "description": "Empty this conversation's scratch: every stored value and every file in its working folder. Nothing else is touched, so it is the way to start a long job over.",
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
                    "name": "cleared",
                    "type": "number",
                    "note": "How many stored values were removed."
                  },
                  {
                    "name": "dir",
                    "type": "string",
                    "note": "Absolute path of the conversation's working folder (the folder itself was deleted; it is recreated by the next scratch.dir())."
                  }
                ]
              },
              "errors": [
                "Invalid chat id",
                "Could not read this conversation's scratch: {error} / This conversation's scratch is not valid JSON: {error}",
                "Could not clear this conversation's scratch: {error}"
              ],
              "notes": [
                "The data belongs to this conversation on this machine (product data folder, scratch/<chat id>/); it is device-local, never synced with the account, and deleted with the conversation.",
                "A sub-agent is its own conversation and has its own scratch; pass data in the spawn task or through a shared file.",
                "On a phone and in Hook Browser's host with no app running: This machine has no project folder. Run this script on a computer. In Hook Web: A browser tab keeps no working files: scratch belongs to a computer. Run this script there.",
                "Removes both the stored values and every file in the working folder."
              ]
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "scratch.dir",
                "description": "A folder this conversation alone owns, for files one script should leave for the next. It is created on first use and removed when the conversation is deleted.",
                "parameters": {
                    "type": "object",
                    "properties": {},
                    "additionalProperties": false
                }
            },
            "documentation": {
              "returns": {
                "type": "object",
                "note": "An object with a path field, not a string — read result.path before joining file names.",
                "fields": [
                  {
                    "name": "path",
                    "type": "string",
                    "note": "Absolute path of this conversation's working folder on this machine; created on first use."
                  }
                ]
              },
              "errors": [
                "Invalid chat id",
                "Could not create the working folder: {os error}"
              ],
              "notes": [
                "The data belongs to this conversation on this machine (product data folder, scratch/<chat id>/); it is device-local, never synced with the account, and deleted with the conversation.",
                "A sub-agent is its own conversation and has its own scratch; pass data in the spawn task or through a shared file.",
                "On a phone and in Hook Browser's host with no app running: This machine has no project folder. Run this script on a computer. In Hook Web: A browser tab keeps no working files: scratch belongs to a computer. Run this script there.",
                "The folder is not cleared between scripts; files written there stay for the conversation until clear or deletion."
              ]
            }
        }),
    ]
}