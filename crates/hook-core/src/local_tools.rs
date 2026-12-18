//! The filesystem, the shell, the working directory and the conversation's
//! scratch.
//!
//! These are the functions a coding agent lives on. They are host functions,
//! not sandbox capabilities: the script has no ambient authority, and every
//! read, write and process goes through `EngineHost::call`.
//!
//! Paths resolve against the conversation's working directory on this machine
//! (`settings.json`), which is the one piece of state a `cd` changes. A turn
//! names the machine, so a path never has to mean the same thing everywhere.
//! `scratch.*` is the odd one out: its data belongs to the conversation rather
//! than to a folder, so it lives in `scratch.rs` and is only dispatched here.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use regex::RegexBuilder;
use serde_json::{json, Value};

use crate::provider::CancelToken;
use crate::state::AppState;

// `fs.*`, `shell.run`, `cwd.*` and `scratch.*` are the machine-local family; the
// schema is in `hook_api`, the implementation below.
pub use hook_api::schemas::local::handles;

const READ_LIMIT_LINES: u64 = 2_000;
const MAX_READ_BYTES: u64 = 16 * 1024 * 1024;
const SHELL_OUTPUT_BYTES: usize = 64 * 1024;
const SHELL_DEFAULT_MS: u64 = 120_000;
const SHELL_MAX_MS: u64 = 600_000;
const LIST_LIMIT: usize = 2_000;

/// How many matching lines `fs.search` returns when the caller does not say.
const SEARCH_DEFAULT_RESULTS: usize = 200;
/// The most a caller may ask for.
const SEARCH_MAX_RESULTS: usize = 1_000;
/// How many files one search may read before it stops and says it truncated.
const SEARCH_MAX_FILES: usize = 20_000;
/// A file bigger than this is data, not text worth grepping.
const SEARCH_MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
/// A matching line is shortened to this, so a minified file cannot dump itself
/// into the conversation.
const SEARCH_LINE_CHARS: usize = 400;
/// The folders that are a build's or a checkout's, never the person's text.
const SEARCH_SKIP_DIRS: &[&str] = &[
    ".git",
    ".hg",
    ".svn",
    "node_modules",
    "target",
    "dist",
    "build",
    "vendor",
    "__pycache__",
    ".venv",
    "venv",
    ".next",
    ".nuxt",
    ".tox",
    "coverage",
];

pub fn activity(path: &str, args: &Value) -> Option<String> {
    let text = match path {
        "fs.read" => format!("Reading {}", short(args, "path")),
        "fs.write" => format!("Writing {}", short(args, "path")),
        "fs.list" => format!("Listing {}", short(args, "path")),
        "fs.stat" => format!("Checking {}", short(args, "path")),
        "fs.mkdir" => format!("Creating {}", short(args, "path")),
        "fs.remove" => format!("Removing {}", short(args, "path")),
        "fs.rename" => format!("Moving {}", short(args, "from")),
        "fs.search" => match short(args, "regex") {
            pattern if pattern.is_empty() => "Searching the files".into(),
            pattern => format!("Searching the files for “{pattern}”"),
        },
        "shell.run" => format!("Running {}", short(args, "command")),
        "cwd.set" => "Changing the working directory".into(),
        "cwd.get" => "Reading the working directory".into(),
        "scratch.set" => "Saving a working value".into(),
        "scratch.get" => "Reading a working value".into(),
        "scratch.list" => "Looking at the working values".into(),
        "scratch.delete" => "Dropping a working value".into(),
        "scratch.clear" => "Clearing the conversation's scratch".into(),
        "scratch.dir" => "Opening the conversation's working folder".into(),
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
        "fs.search" => search(state, chat_id, args, cancel),
        "shell.run" => shell(state, chat_id, args, cancel, deadline),
        "cwd.get" => Ok(json!({
            "cwd": display(&state.settings.default_cwd(chat_id)),
        })),
        "cwd.set" => {
            let path = state.settings.set_chat_cwd(chat_id, arg_str(args, "path")?)?;
            Ok(json!({ "cwd": display(&path) }))
        }
        other if other.starts_with("scratch.") => {
            crate::scratch::execute(&state.scratch, chat_id, other, args)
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

/// Find a pattern in the text under a folder, without a shell reading the
/// pattern first.
///
/// This exists because `grep` is one quoting rule per platform away from a
/// silent empty answer, and an empty answer from a shell could equally mean
/// "no matches", "the command was mangled" or "grep is not installed". Here an
/// empty `matches` is one thing: the files were read and none of them matched.
fn search(
    state: &AppState,
    chat_id: &str,
    args: &Value,
    cancel: &CancelToken,
) -> Result<Value, String> {
    let root = resolve(
        state,
        chat_id,
        args.get("path").and_then(Value::as_str).unwrap_or("."),
    )?;
    search_tree(&root, args, cancel)
}

/// The search itself, over one folder: it holds no state, so a test points it
/// at a folder it made.
fn search_tree(root: &Path, args: &Value, cancel: &CancelToken) -> Result<Value, String> {
    // A regex is not trimmed: a leading or trailing space is part of what the
    // caller asked to find. Only an empty one is refused.
    let pattern = args
        .get("regex")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "`regex` is required.".to_string())?;
    let ignore_case = args
        .get("ignoreCase")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let max_results = args
        .get("maxResults")
        .and_then(Value::as_u64)
        .unwrap_or(SEARCH_DEFAULT_RESULTS as u64)
        .clamp(1, SEARCH_MAX_RESULTS as u64) as usize;
    let glob = args
        .get("glob")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|glob| !glob.is_empty());
    if !root.is_dir() {
        return Err(format!("{} is not a folder.", display(root)));
    }
    let regex = RegexBuilder::new(pattern)
        .case_insensitive(ignore_case)
        .build()
        .map_err(|error| format!("`{pattern}` is not a regular expression: {error}"))?;

    let mut matches: Vec<Value> = Vec::new();
    let mut files_searched = 0usize;
    let mut truncated = false;
    let mut pending = vec![root.to_path_buf()];
    'walk: while let Some(folder) = pending.pop() {
        if cancel.is_cancelled() {
            truncated = true;
            break;
        }
        let Ok(entries) = std::fs::read_dir(&folder) else {
            continue;
        };
        let mut children: Vec<PathBuf> = entries.flatten().map(|entry| entry.path()).collect();
        // Sorted so the same tree answers in the same order every time.
        children.sort();
        for path in children {
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            // A symlink is never followed: one that points at a parent would
            // walk forever, and following one would search a tree the person
            // did not name.
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                if !skipped_folder(&path) {
                    pending.push(path);
                }
                continue;
            }
            if !meta.is_file() || meta.len() > SEARCH_MAX_FILE_BYTES {
                continue;
            }
            if let Some(glob) = glob {
                if !glob_matches(glob, root, &path) {
                    continue;
                }
            }
            let Ok(bytes) = std::fs::read(&path) else {
                continue;
            };
            // A NUL byte in the first block is how a text file is told from a
            // binary one; a file that is not UTF-8 is skipped for the same
            // reason.
            if bytes.iter().take(8 * 1024).any(|byte| *byte == 0) {
                continue;
            }
            let Ok(text) = String::from_utf8(bytes) else {
                continue;
            };
            files_searched += 1;
            for (index, line) in text.lines().enumerate() {
                if !regex.is_match(line) {
                    continue;
                }
                matches.push(json!({
                    "path": display(&path),
                    "line": index + 1,
                    "text": line_text(line),
                }));
                if matches.len() >= max_results {
                    truncated = true;
                    break 'walk;
                }
            }
            if files_searched >= SEARCH_MAX_FILES {
                truncated = true;
                break;
            }
        }
    }
    matches.sort_by(|left, right| {
        left["path"]
            .as_str()
            .cmp(&right["path"].as_str())
            .then(left["line"].as_u64().cmp(&right["line"].as_u64()))
    });

    Ok(json!({
        "path": display(root),
        "matches": matches,
        "filesSearched": files_searched,
        "truncated": truncated,
    }))
}

/// A build's or a checkout's folder, never the person's text.
fn skipped_folder(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    SEARCH_SKIP_DIRS
        .iter()
        .any(|skip| name.eq_ignore_ascii_case(skip))
}

/// A glob with `*`, `?` and `**`, matched against the file's name, or against
/// its path under the search root when the glob contains a `/`.
fn glob_matches(pattern: &str, root: &Path, path: &Path) -> bool {
    let relative = path
        .strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/");
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default();
    let pattern = pattern.replace('\\', "/");
    let target = if pattern.contains('/') { relative } else { name };
    let pattern_parts: Vec<&str> = pattern.split('/').collect();
    let target_parts: Vec<&str> = target.split('/').collect();
    glob_parts(&pattern_parts, &target_parts)
}

fn glob_parts(pattern: &[&str], target: &[&str]) -> bool {
    match pattern.split_first() {
        None => target.is_empty(),
        // `**` is any number of folders, including none.
        Some((&"**", rest)) => {
            glob_parts(rest, target) || (!target.is_empty() && glob_parts(pattern, &target[1..]))
        }
        Some((segment, rest)) => match target.split_first() {
            Some((name, tail)) => wildcard(segment, name) && glob_parts(rest, tail),
            None => false,
        },
    }
}

fn wildcard(pattern: &str, text: &str) -> bool {
    let pattern: Vec<char> = pattern.chars().collect();
    let text: Vec<char> = text.chars().collect();
    wildcard_chars(&pattern, &text)
}

fn wildcard_chars(pattern: &[char], text: &[char]) -> bool {
    match pattern.split_first() {
        None => text.is_empty(),
        Some(('*', rest)) => {
            let mut index = 0;
            loop {
                if wildcard_chars(rest, &text[index..]) {
                    return true;
                }
                if index == text.len() {
                    return false;
                }
                index += 1;
            }
        }
        Some(('?', rest)) => !text.is_empty() && wildcard_chars(rest, &text[1..]),
        Some((expected, rest)) => {
            text.first() == Some(expected) && wildcard_chars(rest, &text[1..])
        }
    }
}

/// One matching line, trimmed at the end and cut so a minified file cannot
/// dump itself into the conversation.
fn line_text(line: &str) -> String {
    let trimmed = line.trim_end();
    let mut text: String = trimmed.chars().take(SEARCH_LINE_CHARS).collect();
    if trimmed.chars().count() > SEARCH_LINE_CHARS {
        text.push('…');
    }
    text
}

/// The interpreters `shell.run` can name.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Shell {
    Cmd,
    PowerShell,
    Sh,
    Bash,
}

impl Shell {
    /// The platform default, so a call that names no shell keeps behaving as it
    /// always has: `cmd` on Windows, `sh` everywhere else.
    fn platform_default() -> Self {
        if cfg!(windows) {
            Self::Cmd
        } else {
            Self::Sh
        }
    }

    fn parse(requested: Option<&str>) -> Result<Self, String> {
        let shell = match requested.map(str::trim).filter(|name| !name.is_empty()) {
            None => Self::platform_default(),
            Some("cmd") => Self::Cmd,
            // `pwsh` is PowerShell on a system that does not call it
            // `powershell`; the result always names the shell `powershell`.
            Some("powershell") | Some("pwsh") => Self::PowerShell,
            Some("sh") => Self::Sh,
            Some("bash") => Self::Bash,
            Some(other) => {
                return Err(format!(
                    "`{other}` is not a shell Hook can run. Use `cmd`, `powershell`, `sh` or `bash`."
                ))
            }
        };
        if shell == Self::Cmd && !cfg!(windows) {
            return Err("`cmd` is Windows' own shell; use `sh` or `bash` here.".into());
        }
        Ok(shell)
    }

    fn name(self) -> &'static str {
        match self {
            Self::Cmd => "cmd",
            Self::PowerShell => "powershell",
            Self::Sh => "sh",
            Self::Bash => "bash",
        }
    }

    /// The executable that reads the command.
    fn program(self) -> &'static str {
        match self {
            Self::Cmd => "cmd",
            Self::PowerShell => {
                if cfg!(windows) {
                    "powershell"
                } else {
                    "pwsh"
                }
            }
            Self::Sh => "sh",
            Self::Bash => "bash",
        }
    }

    /// `cmd` re-parses a command line it is handed, and PowerShell's `-c` has a
    /// quoting language of its own. Both read a temporary script instead: one
    /// parse, and the caller's text arrives exactly as it was written. A POSIX
    /// shell's `-c` already takes the command as one argument, so it needs no
    /// file and gets none.
    fn writes_script(self) -> bool {
        matches!(self, Self::Cmd | Self::PowerShell)
    }

    fn script_name(self) -> &'static str {
        match self {
            Self::Cmd => "command.cmd",
            Self::PowerShell => "command.ps1",
            _ => "command.sh",
        }
    }
}

/// The folder a command's script is written into, removed however the run ends.
/// A dropped guard, not a line after `wait`: a timed-out or cancelled command
/// leaves nothing behind either.
struct TempScript {
    dir: PathBuf,
}

impl TempScript {
    /// A fresh folder under the system's temporary directory.
    fn create() -> Result<Self, String> {
        Self::create_in(&std::env::temp_dir())
    }

    /// The seam a test uses to put the script somewhere with a space in the
    /// path, which is what a Windows profile folder looks like and what `cmd`
    /// is worst at.
    fn create_in(root: &Path) -> Result<Self, String> {
        let dir = root.join(format!("hook-shell-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).map_err(|error| {
            format!("Could not create a folder for the temporary script: {error}")
        })?;
        Ok(Self { dir })
    }

    fn write(&self, name: &str, text: &str) -> Result<PathBuf, String> {
        let path = self.dir.join(name);
        std::fs::write(&path, text)
            .map_err(|error| format!("Could not write the temporary script: {error}"))?;
        Ok(path)
    }
}

impl Drop for TempScript {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// Everything a `shell.run` result is built from.
struct ShellOutcome {
    stdout: String,
    stderr: String,
    stdout_truncated: bool,
    stderr_truncated: bool,
    exit_code: Option<i32>,
    timed_out: bool,
    cancelled: bool,
}

fn shell(
    state: &AppState,
    chat_id: &str,
    args: &Value,
    cancel: &CancelToken,
    deadline: Option<Instant>,
) -> Result<Value, String> {
    let line = arg_str(args, "command")?;
    let kind = Shell::parse(args.get("shell").and_then(Value::as_str))?;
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

    let outcome = run_shell(kind, line, &cwd, limit, cancel)?;
    // `ok` is the one thing a caller should not have to infer: the command ran
    // and said yes. Empty output with `ok: true` really did find nothing.
    let ok = !outcome.timed_out && !outcome.cancelled && outcome.exit_code == Some(0);

    Ok(json!({
        "shell": kind.name(),
        "shellPath": shell_path(kind),
        "command": line,
        "cwd": display(&cwd),
        "exitCode": outcome.exit_code,
        "ok": ok,
        "stdout": outcome.stdout,
        "stderr": outcome.stderr,
        "stdoutTruncated": outcome.stdout_truncated,
        "stderrTruncated": outcome.stderr_truncated,
        "timedOut": outcome.timed_out,
        "cancelled": outcome.cancelled,
        "durationMs": started.elapsed().as_millis() as u64,
    }))
}

/// Run one command through one shell, and say exactly what happened.
fn run_shell(
    kind: Shell,
    line: &str,
    cwd: &Path,
    limit: Instant,
    cancel: &CancelToken,
) -> Result<ShellOutcome, String> {
    run_shell_in(kind, line, cwd, limit, cancel, &std::env::temp_dir())
}

fn run_shell_in(
    kind: Shell,
    line: &str,
    cwd: &Path,
    limit: Instant,
    cancel: &CancelToken,
    temp_root: &Path,
) -> Result<ShellOutcome, String> {
    let temp = if kind.writes_script() {
        Some(TempScript::create_in(temp_root)?)
    } else {
        None
    };
    let mut command = match kind {
        Shell::Cmd => {
            // `@echo off` keeps the script's own lines out of stdout, so what
            // comes back is the command's output and nothing else.
            let script = temp
                .as_ref()
                .expect("cmd runs a script")
                .write(kind.script_name(), &format!("@echo off\r\n{line}\r\n"))?;
            let mut command = Command::new(kind.program());
            // `call` is what makes a script path with a space in it work: with
            // `/C` alone, `cmd` splits the path at the space and reports the
            // first half as a missing command. A profile folder is
            // `C:\Users\John Smith\…`, so this is the ordinary case, not an
            // edge one.
            command
                .arg("/D")
                .arg("/S")
                .arg("/C")
                .arg("call")
                .arg(script);
            command
        }
        Shell::PowerShell => {
            // PowerShell's `-File` exits 0 for a script whose command was not
            // found, which is exactly the "looks like a clean nothing" this
            // tool exists to stop. Two lines after the caller's own answer what
            // failed; a native command's own exit code still wins.
            let script = temp
                .as_ref()
                .expect("powershell runs a script")
                .write(
                    kind.script_name(),
                    &format!(
                        "{line}\r\n\
                         if (-not $?) {{ if ($LASTEXITCODE) {{ exit $LASTEXITCODE }} else {{ exit 1 }} }}\r\n\
                         exit 0\r\n"
                    ),
                )?;
            let mut command = Command::new(kind.program());
            command
                .arg("-NoProfile")
                .arg("-NonInteractive")
                .arg("-ExecutionPolicy")
                .arg("Bypass")
                .arg("-File")
                .arg(script);
            command
        }
        Shell::Sh | Shell::Bash => {
            let mut command = Command::new(kind.program());
            command.arg("-c").arg(line);
            command
        }
    };
    command
        .current_dir(cwd)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // No console window for a background command in a Windows desktop build.
    // The same flag the git launcher uses.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }

    let mut child = command
        .spawn()
        .map_err(|error| format!("Could not run {}: {error}", kind.program()))?;
    let stdout_reader = child
        .stdout
        .take()
        .map(|pipe| spawn_reader(pipe, SHELL_OUTPUT_BYTES));
    let stderr_reader = child
        .stderr
        .take()
        .map(|pipe| spawn_reader(pipe, SHELL_OUTPUT_BYTES));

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

    // Normally the readers are done the moment the child is: its pipes close.
    // A grandchild the shell left behind (`cmd` and `ping`, say) keeps them
    // open after a kill, and waiting for it would make a 200 ms timeout last as
    // long as the command did. A short grace, then whatever arrived is the
    // answer.
    settle(stdout_reader.as_ref());
    settle(stderr_reader.as_ref());
    let (stdout, stdout_truncated) = take_output(&stdout_reader);
    let (stderr, stderr_truncated) = take_output(&stderr_reader);

    Ok(ShellOutcome {
        stdout,
        stderr,
        stdout_truncated,
        stderr_truncated,
        exit_code: status.and_then(|status| status.code()),
        timed_out,
        cancelled,
    })
}

/// Where the shell actually is, so a caller never has to guess which copy of
/// `bash` read its command. The bare name when it is not on `PATH`; the spawn
/// then fails with the same name in the error.
fn shell_path(kind: Shell) -> String {
    let program = kind.program();
    match resolve_program(program) {
        Some(path) => display(&path),
        None => program.to_string(),
    }
}

fn resolve_program(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    let extensions: Vec<String> = if cfg!(windows) {
        std::env::var("PATHEXT")
            .unwrap_or_else(|_| ".EXE;.CMD;.BAT".into())
            .split(';')
            .filter(|extension| !extension.is_empty())
            .map(|extension| extension.to_lowercase())
            .collect()
    } else {
        vec![String::new()]
    };
    for directory in std::env::split_paths(&path) {
        for extension in &extensions {
            let candidate = directory.join(format!("{name}{extension}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// One stream's reader: a thread that drains the pipe into a buffer the caller
/// can look at without waiting for it to finish.
struct PipeReader {
    thread: std::thread::JoinHandle<()>,
    sink: Arc<Mutex<Vec<u8>>>,
    truncated: Arc<AtomicBool>,
}

fn spawn_reader<R: Read + Send + 'static>(mut pipe: R, limit: usize) -> PipeReader {
    let sink = Arc::new(Mutex::new(Vec::new()));
    let truncated = Arc::new(AtomicBool::new(false));
    let thread = {
        let sink = sink.clone();
        let truncated = truncated.clone();
        std::thread::spawn(move || {
            let mut buffer = [0u8; 8192];
            loop {
                match pipe.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(read) => {
                        let mut kept = sink.lock().unwrap_or_else(|error| error.into_inner());
                        if kept.len() < limit {
                            let room = limit - kept.len();
                            let take = room.min(read);
                            kept.extend_from_slice(&buffer[..take]);
                            if take < read {
                                truncated.store(true, Ordering::Relaxed);
                            }
                        } else {
                            truncated.store(true, Ordering::Relaxed);
                        }
                    }
                    Err(_) => break,
                }
            }
        })
    };
    PipeReader {
        thread,
        sink,
        truncated,
    }
}

/// Wait a moment for a reader to see the end of its pipe, then let it go. The
/// thread is not leaked for good: it ends on its own when the last writer — a
/// grandchild the shell started — exits.
fn settle(reader: Option<&PipeReader>) {
    let Some(reader) = reader else { return };
    let deadline = Instant::now() + Duration::from_millis(500);
    while !reader.thread.is_finished() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn take_output(reader: &Option<PipeReader>) -> (String, bool) {
    let Some(reader) = reader else {
        return (String::new(), false);
    };
    let kept = reader
        .sink
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    (
        String::from_utf8_lossy(&kept).to_string(),
        reader.truncated.load(Ordering::Relaxed),
    )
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

    /// A folder that cleans up after itself.
    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "hook-local-tools-test-{}",
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&path).expect("a temp folder");
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn limit() -> Instant {
        Instant::now() + Duration::from_secs(60)
    }

    /// Every shell this machine can actually run, so a test covers the ones a
    /// caller may name rather than only the default.
    ///
    /// A name on `PATH` is not an interpreter. `C:\Windows\System32\bash.exe` is
    /// Windows' WSL launcher, which exits 1 with "no installed distributions"
    /// when none is — so a test that trusted `PATH` would fail on a runner for a
    /// shell it does not have, and would be asserting the wrong thing anyway.
    fn runnable_shells() -> Vec<Shell> {
        let mut shells = Vec::new();
        for kind in [Shell::platform_default(), Shell::Bash, Shell::PowerShell] {
            if shells.contains(&kind) || resolve_program(kind.program()).is_none() {
                continue;
            }
            if speaks(kind) {
                shells.push(kind);
            }
        }
        assert!(!shells.is_empty(), "this machine has no usable shell");
        shells
    }

    /// Whether a shell answers for itself: exit 0 and `ok` on stdout.
    fn speaks(kind: Shell) -> bool {
        let line = match kind {
            Shell::PowerShell => "Write-Output ok",
            _ => "echo ok",
        };
        run_shell(
            kind,
            line,
            &std::env::temp_dir(),
            Instant::now() + Duration::from_secs(60),
            &CancelToken::new(),
        )
        .map(|outcome| outcome.exit_code == Some(0) && outcome.stdout.trim() == "ok")
        .unwrap_or(false)
    }

    #[test]
    fn every_local_function_says_what_it_is_doing() {
        let args = json!({
            "path": "src/main.rs",
            "from": "src/old.rs",
            "command": "cargo test",
            "regex": "needle"
        });
        for tool in hook_api::schemas::local::definitions() {
            let name = tool["function"]["name"].as_str().expect("a name");
            assert!(
                activity(name, &args).is_some(),
                "{name} has no activity label"
            );
        }
    }

    #[test]
    fn output_is_capped_but_the_pipe_is_drained() {
        let reader = spawn_reader(std::io::Cursor::new(vec![b'x'; 100]), 10);
        settle(Some(&reader));
        let (text, truncated) = take_output(&Some(reader));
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

    #[test]
    fn the_platform_default_shell_is_what_it_always_was() {
        let shell = Shell::parse(None).expect("a default");
        assert_eq!(shell.name(), if cfg!(windows) { "cmd" } else { "sh" });
        assert_eq!(Shell::parse(Some("  ")).unwrap(), shell);
        assert_eq!(Shell::parse(Some("bash")).unwrap(), Shell::Bash);
    }

    #[test]
    fn an_unknown_shell_is_named_back_at_the_caller() {
        let error = Shell::parse(Some("fish")).unwrap_err();
        assert!(error.contains("`fish`"), "{error}");
        assert!(error.contains("cmd"), "{error}");
    }

    #[cfg(windows)]
    #[test]
    fn cmd_reads_quotes_pipes_and_variables_as_written() {
        let dir = TempDir::new();
        // Quotes, `&`, `|` and a percent variable on their own lines: every one
        // of these used to be a chance for `cmd /C` to re-read the argument.
        let line = "set HOOK_TEST=hello\r\n\
                    echo \"a & b | c\"\r\n\
                    echo %HOOK_TEST%\r\n\
                    echo one | findstr one";
        let outcome = run_shell(Shell::Cmd, line, &dir.0, limit(), &CancelToken::new())
            .expect("a run");
        assert_eq!(outcome.exit_code, Some(0), "{:?}", outcome.stderr);
        let lines: Vec<&str> = outcome.stdout.lines().map(str::trim_end).collect();
        assert_eq!(
            lines,
            vec!["\"a & b | c\"", "hello", "one"],
            "{:?}",
            outcome.stdout
        );
    }

    #[cfg(windows)]
    #[test]
    fn a_script_path_with_a_space_still_runs_and_is_cleaned_up() {
        let dir = TempDir::new();
        let temp = dir.0.join("a folder with spaces");
        std::fs::create_dir_all(&temp).expect("a temp folder");
        let outcome = run_shell_in(
            Shell::Cmd,
            "echo spaced",
            &dir.0,
            limit(),
            &CancelToken::new(),
            &temp,
        )
        .expect("a run");
        assert_eq!(outcome.exit_code, Some(0), "{:?}", outcome.stderr);
        assert_eq!(outcome.stdout.trim(), "spaced");
        assert_eq!(
            std::fs::read_dir(&temp).expect("the temp folder").count(),
            0,
            "the temporary script is gone"
        );
    }

    #[cfg(windows)]
    #[test]
    fn powershell_reads_quotes_and_pipes_as_written() {
        let dir = TempDir::new();
        let line = "Write-Output \"a & b | c\"\nWrite-Output (1 + 1)";
        let outcome = run_shell(Shell::PowerShell, line, &dir.0, limit(), &CancelToken::new())
            .expect("a run");
        assert_eq!(outcome.exit_code, Some(0), "{:?}", outcome.stderr);
        let lines: Vec<&str> = outcome.stdout.lines().collect();
        assert_eq!(lines, vec!["a & b | c", "2"], "{:?}", outcome.stdout);
    }

    #[cfg(unix)]
    #[test]
    fn sh_reads_quotes_and_pipes_as_written() {
        let dir = TempDir::new();
        let line = "printf '%s\\n' \"a & b | c\"\necho one | tr a-z A-Z";
        let outcome = run_shell(Shell::Sh, line, &dir.0, limit(), &CancelToken::new())
            .expect("a run");
        assert_eq!(outcome.exit_code, Some(0), "{:?}", outcome.stderr);
        let lines: Vec<&str> = outcome.stdout.lines().collect();
        assert_eq!(lines, vec!["a & b | c", "ONE"], "{:?}", outcome.stdout);
    }

    #[test]
    fn every_shell_runs_in_the_folder_it_was_given() {
        let dir = TempDir::new();
        std::fs::write(dir.0.join("hello.txt"), "hello from the folder").expect("a file");
        let cancel = CancelToken::new();
        for kind in runnable_shells() {
            let line = match kind {
                Shell::Cmd => "type hello.txt",
                Shell::PowerShell => "Get-Content hello.txt",
                _ => "cat hello.txt",
            };
            let outcome = run_shell(kind, line, &dir.0, limit(), &cancel).expect("a run");
            assert_eq!(outcome.exit_code, Some(0), "{}", kind.name());
            assert!(
                outcome.stdout.contains("hello from the folder"),
                "{}: {:?}",
                kind.name(),
                outcome.stdout
            );
        }
    }

    #[test]
    fn a_command_that_does_not_exist_is_a_failure_with_a_reason() {
        let dir = TempDir::new();
        let cancel = CancelToken::new();
        for kind in runnable_shells() {
            let outcome = run_shell(
                kind,
                "hook-command-that-does-not-exist-9f",
                &dir.0,
                limit(),
                &cancel,
            )
            .expect("a run");
            assert_ne!(outcome.exit_code, Some(0), "{}", kind.name());
            assert!(
                !outcome.stdout.trim().is_empty() || !outcome.stderr.trim().is_empty(),
                "{} said nothing about a missing command",
                kind.name()
            );
        }
    }

    #[test]
    fn a_command_that_outlives_its_timeout_comes_back_promptly() {
        let dir = TempDir::new();
        let cancel = CancelToken::new();
        for kind in runnable_shells() {
            let line = match kind {
                // A grandchild, which is the case that used to hold the pipes
                // open long after the kill.
                Shell::Cmd => "ping -n 4 127.0.0.1 > NUL",
                Shell::PowerShell => "Start-Sleep -Seconds 4",
                _ => "sleep 4",
            };
            let started = Instant::now();
            let outcome = run_shell(
                kind,
                line,
                &dir.0,
                Instant::now() + Duration::from_millis(200),
                &cancel,
            )
            .expect("a run");
            assert!(outcome.timed_out, "{}", kind.name());
            assert_eq!(outcome.exit_code, None, "{}", kind.name());
            assert!(
                started.elapsed() < Duration::from_secs(3),
                "{} waited {} ms for a 200 ms timeout",
                kind.name(),
                started.elapsed().as_millis()
            );
        }
    }

    fn searchable_tree(root: &Path) {
        std::fs::create_dir_all(root.join("src")).expect("src");
        std::fs::create_dir_all(root.join("node_modules/pkg")).expect("node_modules");
        std::fs::create_dir_all(root.join(".git")).expect(".git");
        std::fs::write(
            root.join("src/main.rs"),
            "fn main() {\n    let needle = 1;\n}\n",
        )
        .expect("main.rs");
        std::fs::write(root.join("src/lib.rs"), "pub fn needle() {}\n").expect("lib.rs");
        std::fs::write(root.join("notes.md"), "a needle in a markdown file\n").expect("notes");
        std::fs::write(root.join("node_modules/pkg/index.js"), "needle\n").expect("vendor");
        std::fs::write(root.join(".git/config"), "needle\n").expect("git");
        std::fs::write(root.join("blob.bin"), [0u8, 1, 2, 3]).expect("binary");
    }

    fn paths(answer: &Value) -> Vec<String> {
        answer["matches"]
            .as_array()
            .expect("matches")
            .iter()
            .map(|result| result["path"].as_str().unwrap_or_default().to_string())
            .collect()
    }

    #[test]
    fn a_search_finds_text_and_says_where_it_is() {
        let dir = TempDir::new();
        searchable_tree(&dir.0);
        let answer =
            search_tree(&dir.0, &json!({ "regex": "needle" }), &CancelToken::new()).expect("a search");
        let paths = paths(&answer);
        assert!(paths.iter().any(|path| path.ends_with("main.rs")), "{paths:?}");
        assert!(paths.iter().any(|path| path.ends_with("lib.rs")), "{paths:?}");
        assert!(paths.iter().any(|path| path.ends_with("notes.md")), "{paths:?}");
        // A checkout's and a build's folders are not the person's text, and a
        // file with a NUL is not text at all.
        assert!(!paths.iter().any(|path| path.contains("node_modules")), "{paths:?}");
        assert!(!paths.iter().any(|path| path.contains(".git")), "{paths:?}");
        assert!(!paths.iter().any(|path| path.ends_with("blob.bin")), "{paths:?}");
        assert_eq!(answer["filesSearched"], 3);
        assert_eq!(answer["truncated"], false);

        let main = answer["matches"]
            .as_array()
            .expect("matches")
            .iter()
            .find(|result| result["path"].as_str().unwrap_or_default().ends_with("main.rs"))
            .expect("main.rs matched");
        assert_eq!(main["line"], 2);
        assert!(
            main["text"].as_str().unwrap_or_default().contains("let needle"),
            "{main}"
        );
    }

    #[test]
    fn an_empty_answer_means_searched_and_found_nothing() {
        let dir = TempDir::new();
        searchable_tree(&dir.0);
        let answer = search_tree(
            &dir.0,
            &json!({ "regex": "zzz-not-here" }),
            &CancelToken::new(),
        )
        .expect("a search");
        assert!(paths(&answer).is_empty());
        assert_eq!(answer["filesSearched"], 3);
        assert_eq!(answer["truncated"], false);
    }

    #[test]
    fn a_glob_narrows_the_files() {
        let dir = TempDir::new();
        searchable_tree(&dir.0);
        let answer = search_tree(
            &dir.0,
            &json!({ "regex": "needle", "glob": "*.rs" }),
            &CancelToken::new(),
        )
        .expect("a search");
        let found = paths(&answer);
        assert_eq!(found.len(), 2, "{found:?}");
        assert!(found.iter().all(|path| path.ends_with(".rs")), "{found:?}");

        // A glob with a folder in it matches the path under the search root.
        let answer = search_tree(
            &dir.0,
            &json!({ "regex": "needle", "glob": "src/**/*.rs" }),
            &CancelToken::new(),
        )
        .expect("a search");
        assert_eq!(paths(&answer).len(), 2);
    }

    #[test]
    fn case_is_optional_and_results_are_capped() {
        let dir = TempDir::new();
        std::fs::write(dir.0.join("a.txt"), "Needle\nneedle\nneedle\n").expect("a file");
        let answer = search_tree(
            &dir.0,
            &json!({ "regex": "needle", "maxResults": 1 }),
            &CancelToken::new(),
        )
        .expect("a search");
        assert_eq!(paths(&answer).len(), 1);
        assert_eq!(answer["truncated"], true);

        let answer = search_tree(
            &dir.0,
            &json!({ "regex": "^needle$", "ignoreCase": true }),
            &CancelToken::new(),
        )
        .expect("a search");
        assert_eq!(paths(&answer).len(), 3);
    }

    #[test]
    fn a_long_line_is_shortened() {
        let dir = TempDir::new();
        std::fs::write(
            dir.0.join("min.js"),
            format!("needle{}\n", "x".repeat(1000)),
        )
        .expect("a file");
        let answer =
            search_tree(&dir.0, &json!({ "regex": "needle" }), &CancelToken::new()).expect("a search");
        let text = answer["matches"][0]["text"].as_str().unwrap_or_default();
        assert!(text.chars().count() <= SEARCH_LINE_CHARS + 1, "{}", text.len());
        assert!(text.ends_with('…'), "{text}");
    }

    #[test]
    fn a_broken_pattern_says_so() {
        let dir = TempDir::new();
        let error = search_tree(&dir.0, &json!({ "regex": "(" }), &CancelToken::new())
            .expect_err("a refusal");
        assert!(error.contains("not a regular expression"), "{error}");
    }

    #[test]
    fn a_glob_knows_folders_question_marks_and_double_stars() {
        assert!(glob_parts(&["*.rs"], &["main.rs"]));
        assert!(!glob_parts(&["*.rs"], &["main.ts"]));
        assert!(glob_parts(&["main.?s"], &["main.rs"]));
        assert!(glob_parts(&["src", "**", "*.rs"], &["src", "a", "b", "c.rs"]));
        assert!(glob_parts(&["**", "c.rs"], &["c.rs"]));
        assert!(!glob_parts(&["src", "*.rs"], &["src", "a", "b.rs"]));
    }
}
