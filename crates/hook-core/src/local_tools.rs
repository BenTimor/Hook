//! The filesystem, the shell and the working directory.
//!
//! These are the functions a coding agent lives on. They are host functions,
//! not sandbox capabilities: the script has no ambient authority, and every
//! read, write and process goes through `EngineHost::call`.
//!
//! Paths resolve against the conversation's working directory on this machine
//! (`settings.json`), which is the one piece of state a `cd` changes. A turn
//! names the machine, so a path never has to mean the same thing everywhere.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::provider::CancelToken;
use crate::state::AppState;

const READ_LIMIT_LINES: u64 = 2_000;
const MAX_READ_BYTES: u64 = 16 * 1024 * 1024;
const SHELL_OUTPUT_BYTES: usize = 64 * 1024;
const SHELL_DEFAULT_MS: u64 = 120_000;
const SHELL_MAX_MS: u64 = 600_000;
const LIST_LIMIT: usize = 2_000;

pub fn handles(path: &str) -> bool {
    matches!(
        path,
        "fs.read"
            | "fs.write"
            | "fs.list"
            | "fs.stat"
            | "fs.mkdir"
            | "fs.remove"
            | "fs.rename"
            | "shell.run"
            | "cwd.get"
            | "cwd.set"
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
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "shell.run",
                "description": "Run a shell command in the working directory and return its exit code, stdout and stderr. Windows uses `cmd /C`; other systems use `sh -c`. The command gets no stdin, and `GIT_TERMINAL_PROMPT=0`. Output is capped at 64 KB per stream. `timeout_ms` defaults to 120000 and may not exceed 600000; the execution's own timeout can end it sooner.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "command": { "type": "string", "description": "The command line, exactly as a shell would read it." },
                        "cwd": { "type": "string", "description": "Run here instead of the working directory." },
                        "timeout_ms": { "type": "integer", "minimum": 1000, "maximum": 600000 }
                    },
                    "required": ["command"],
                    "additionalProperties": false
                }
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
            }
        }),
    ]
}

pub fn activity(path: &str, args: &Value) -> Option<String> {
    let text = match path {
        "fs.read" => format!("Reading {}", short(args, "path")),
        "fs.write" => format!("Writing {}", short(args, "path")),
        "fs.list" => format!("Listing {}", short(args, "path")),
        "fs.stat" => format!("Checking {}", short(args, "path")),
        "fs.mkdir" => format!("Creating {}", short(args, "path")),
        "fs.remove" => format!("Removing {}", short(args, "path")),
        "fs.rename" => format!("Moving {}", short(args, "from")),
        "shell.run" => format!("Running {}", short(args, "command")),
        "cwd.set" => "Changing the working directory".into(),
        "cwd.get" => "Reading the working directory".into(),
        _ => return None,
    };
    Some(text)
}

fn short(args: &Value, key: &str) -> String {
    let raw = args.get(key).and_then(Value::as_str).unwrap_or_default();
    let mut text: String = raw.chars().take(80).collect();
    if raw.chars().count() > 80 {
        text.push('…');
    }
    text
}

pub fn execute(
    state: &AppState,
    chat_id: &str,
    path: &str,
    args: &Value,
    cancel: &CancelToken,
    deadline: Option<Instant>,
) -> Result<Value, String> {
    match path {
        "fs.read" => read(state, chat_id, args),
        "fs.write" => write(state, chat_id, args),
        "fs.list" => list(state, chat_id, args),
        "fs.stat" => stat(state, chat_id, args),
        "fs.mkdir" => mkdir(state, chat_id, args),
        "fs.remove" => remove(state, chat_id, args),
        "fs.rename" => rename(state, chat_id, args),
        "shell.run" => shell(state, chat_id, args, cancel, deadline),
        "cwd.get" => Ok(json!({
            "cwd": display(&state.settings.default_cwd(chat_id)),
        })),
        "cwd.set" => {
            let path = state.settings.set_chat_cwd(chat_id, arg_str(args, "path")?)?;
            Ok(json!({ "cwd": display(&path) }))
        }
        other => Err(format!("`{other}` is not a local tool.")),
    }
}

fn read(state: &AppState, chat_id: &str, args: &Value) -> Result<Value, String> {
    let path = resolve(state, chat_id, arg_str(args, "path")?)?;
    let meta = std::fs::metadata(&path).map_err(|error| format!("Could not read {}: {error}", display(&path)))?;
    if meta.len() > MAX_READ_BYTES {
        return Err(format!(
            "{} is {} bytes; read it with a shell command or in pieces.",
            display(&path),
            meta.len()
        ));
    }
    let bytes = std::fs::read(&path).map_err(|error| format!("Could not read {}: {error}", display(&path)))?;
    let text = String::from_utf8(bytes).map_err(|_| {
        format!(
            "{} is not text ({} bytes); use a shell command to inspect it.",
            display(&path),
            meta.len()
        )
    })?;

    let total = text.lines().count() as u64;
    let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(1).max(1);
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(READ_LIMIT_LINES)
        .clamp(1, 20_000);
    let content: Vec<&str> = text
        .lines()
        .skip((offset - 1) as usize)
        .take(limit as usize)
        .collect();
    let shown = content.len() as u64;

    Ok(json!({
        "path": display(&path),
        "content": content.join("\n"),
        "offset": offset,
        "lines": shown,
        "totalLines": total,
        "truncated": offset.saturating_sub(1) + shown < total,
    }))
}

fn write(state: &AppState, chat_id: &str, args: &Value) -> Result<Value, String> {
    let path = resolve(state, chat_id, arg_str(args, "path")?)?;
    let content = args.get("content").and_then(Value::as_str).unwrap_or_default();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("Could not create {}: {error}", display(parent)))?;
    }
    std::fs::write(&path, content)
        .map_err(|error| format!("Could not write {}: {error}", display(&path)))?;
    Ok(json!({
        "path": display(&path),
        "bytes": content.len(),
    }))
}

fn list(state: &AppState, chat_id: &str, args: &Value) -> Result<Value, String> {
    let raw = args.get("path").and_then(Value::as_str).unwrap_or(".");
    let path = resolve(state, chat_id, raw)?;
    let mut entries = Vec::new();
    let mut truncated = false;
    let directory = std::fs::read_dir(&path)
        .map_err(|error| format!("Could not list {}: {error}", display(&path)))?;
    for entry in directory.flatten() {
        if entries.len() >= LIST_LIMIT {
            truncated = true;
            break;
        }
        let entry_path = entry.path();
        let meta = entry.metadata().ok();
        let is_dir = meta.as_ref().map(|meta| meta.is_dir()).unwrap_or(false);
        entries.push(json!({
            "name": entry.file_name().to_string_lossy(),
            "path": display(&entry_path),
            "kind": if is_dir { "folder" } else if meta.as_ref().map(|m| m.is_file()).unwrap_or(false) { "file" } else { "other" },
            "bytes": meta.as_ref().filter(|meta| meta.is_file()).map(|meta| meta.len()),
        }));
    }
    entries.sort_by(|left, right| {
        let left_dir = left["kind"] == "folder";
        let right_dir = right["kind"] == "folder";
        right_dir
            .cmp(&left_dir)
            .then_with(|| left["name"].as_str().cmp(&right["name"].as_str()))
    });
    Ok(json!({
        "path": display(&path),
        "entries": entries,
        "truncated": truncated,
    }))
}

fn stat(state: &AppState, chat_id: &str, args: &Value) -> Result<Value, String> {
    let path = resolve(state, chat_id, arg_str(args, "path")?)?;
    let meta = match std::fs::metadata(&path) {
        Ok(meta) => meta,
        Err(_) => return Ok(json!({ "path": display(&path), "exists": false })),
    };
    let modified = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|since| since.as_millis() as i64)
        .unwrap_or(0);
    Ok(json!({
        "path": display(&path),
        "exists": true,
        "kind": if meta.is_dir() { "folder" } else if meta.is_file() { "file" } else { "other" },
        "bytes": if meta.is_file() { Some(meta.len()) } else { None },
        "modified": modified,
    }))
}

fn mkdir(state: &AppState, chat_id: &str, args: &Value) -> Result<Value, String> {
    let path = resolve(state, chat_id, arg_str(args, "path")?)?;
    std::fs::create_dir_all(&path)
        .map_err(|error| format!("Could not create {}: {error}", display(&path)))?;
    Ok(json!({ "path": display(&path), "created": true }))
}

fn remove(state: &AppState, chat_id: &str, args: &Value) -> Result<Value, String> {
    let path = resolve(state, chat_id, arg_str(args, "path")?)?;
    let meta = std::fs::symlink_metadata(&path)
        .map_err(|error| format!("Could not remove {}: {error}", display(&path)))?;
    let recursive = args
        .get("recursive")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if meta.is_dir() {
        if recursive {
            std::fs::remove_dir_all(&path)
        } else {
            std::fs::remove_dir(&path)
        }
    } else {
        std::fs::remove_file(&path)
    }
    .map_err(|error| format!("Could not remove {}: {error}", display(&path)))?;
    Ok(json!({ "path": display(&path), "removed": true }))
}

fn rename(state: &AppState, chat_id: &str, args: &Value) -> Result<Value, String> {
    let from = resolve(state, chat_id, arg_str(args, "from")?)?;
    let to = resolve(state, chat_id, arg_str(args, "to")?)?;
    if let Some(parent) = to.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("Could not create {}: {error}", display(parent)))?;
    }
    std::fs::rename(&from, &to)
        .map_err(|error| format!("Could not move {} to {}: {error}", display(&from), display(&to)))?;
    Ok(json!({ "from": display(&from), "to": display(&to) }))
}

fn shell(
    state: &AppState,
    chat_id: &str,
    args: &Value,
    cancel: &CancelToken,
    deadline: Option<Instant>,
) -> Result<Value, String> {
    let line = arg_str(args, "command")?;
    let cwd = match args.get("cwd").and_then(Value::as_str) {
        Some(cwd) => resolve(state, chat_id, cwd)?,
        None => state.settings.default_cwd(chat_id),
    };
    let requested = args
        .get("timeout_ms")
        .and_then(Value::as_u64)
        .unwrap_or(SHELL_DEFAULT_MS)
        .clamp(1_000, SHELL_MAX_MS);
    let started = Instant::now();
    let mut limit = started + Duration::from_millis(requested);
    if let Some(deadline) = deadline {
        limit = limit.min(deadline);
    }

    let mut command = if cfg!(windows) {
        let mut command = Command::new("cmd");
        command.arg("/C").arg(line);
        // No console window for a background command in a Windows desktop
        // build. The same flag the git launcher uses.
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        command
    } else {
        let mut command = Command::new("sh");
        command.arg("-c").arg(line);
        command
    };
    command
        .current_dir(&cwd)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = command
        .spawn()
        .map_err(|error| format!("Could not run the command: {error}"))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let stdout_reader = stdout.map(|pipe| std::thread::spawn(move || read_capped(pipe, SHELL_OUTPUT_BYTES)));
    let stderr_reader = stderr.map(|pipe| std::thread::spawn(move || read_capped(pipe, SHELL_OUTPUT_BYTES)));

    let mut timed_out = false;
    let mut cancelled = false;
    let status = loop {
        if cancel.is_cancelled() {
            cancelled = true;
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        if Instant::now() >= limit {
            timed_out = true;
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("Could not wait for the command: {error}"));
            }
        }
    };

    // The readers finish when the child's pipes close. A grandchild that keeps
    // them open is the one case this waits on; the shell has no process tree
    // of its own in this crate yet.
    let (stdout, stdout_truncated) = stdout_reader
        .and_then(|reader| reader.join().ok())
        .unwrap_or_default();
    let (stderr, stderr_truncated) = stderr_reader
        .and_then(|reader| reader.join().ok())
        .unwrap_or_default();

    Ok(json!({
        "command": line,
        "cwd": display(&cwd),
        "code": status.and_then(|status| status.code()),
        "stdout": stdout,
        "stderr": stderr,
        "truncated": stdout_truncated || stderr_truncated,
        "timedOut": timed_out,
        "cancelled": cancelled,
    }))
}

fn read_capped<R: Read>(mut reader: R, limit: usize) -> (String, bool) {
    let mut kept = Vec::new();
    let mut truncated = false;
    let mut buffer = [0u8; 8192];
    loop {
        match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => {
                if kept.len() < limit {
                    let room = limit - kept.len();
                    let take = room.min(read);
                    kept.extend_from_slice(&buffer[..take]);
                    if take < read {
                        truncated = true;
                    }
                } else {
                    truncated = true;
                }
            }
            Err(_) => break,
        }
    }
    (String::from_utf8_lossy(&kept).to_string(), truncated)
}

fn resolve(state: &AppState, chat_id: &str, raw: &str) -> Result<PathBuf, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err("A path is required.".into());
    }
    let path = PathBuf::from(raw);
    let full = if path.is_absolute() {
        path
    } else {
        state.settings.default_cwd(chat_id).join(path)
    };
    Ok(crate::store::strip_verbatim(full))
}

fn arg_str<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("`{key}` is required."))
}

fn display(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_local_function_says_what_it_is_doing() {
        let args = json!({
            "path": "src/main.rs",
            "from": "src/old.rs",
            "command": "cargo test"
        });
        for tool in definitions() {
            let name = tool["function"]["name"].as_str().expect("a name");
            assert!(
                activity(name, &args).is_some(),
                "{name} has no activity label"
            );
        }
    }

    #[test]
    fn output_is_capped_but_the_pipe_is_drained() {
        let data = vec![b'x'; 100];
        let (text, truncated) = read_capped(&data[..], 10);
        assert_eq!(text.len(), 10);
        assert!(truncated);
    }

    #[test]
    fn a_long_command_is_shortened_for_the_activity_line() {
        let long = "x".repeat(200);
        let short = short(&json!({ "command": long }), "command");
        assert!(short.chars().count() <= 81);
        assert!(short.ends_with('…'));
    }
}
