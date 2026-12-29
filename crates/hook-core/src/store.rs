use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// What a conversation is called until its agent names it. A title is written
/// by the model itself, with the `set_title` tool (see
/// [`Chat::set_agent_title`]); Hook never names a conversation after the
/// user's first message.
pub const DEFAULT_TITLE: &str = "Untitled";

/// The longest title an agent may write. Long enough for a sentence, short
/// enough to stay one line in the sidebar.
pub const MAX_GENERATED_TITLE: usize = 72;

/// A conversation the user has with one coding agent directly, without the
/// chat agent in between. It lives in the same list as every other chat; the
/// kind is what sends its turns to `pi` instead of the model, what keeps it out
/// of the other products' quick-access panel, and what hides it from the
/// sidebar while advanced mode is off. It is also local-only: the agent's
/// process, session file and folder exist on one machine, and half of that
/// arriving on another would be worse than not arriving at all.
pub const KIND_CODING: &str = "coding";

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    /// Input tokens the turn's rounds reported, summed: what it spent.
    #[serde(default)]
    pub prompt_tokens: u32,
    /// Output tokens the turn generated, summed.
    #[serde(default)]
    pub completion_tokens: u32,
    /// Input tokens of the turn's last round: how large the context the model
    /// last answered from was. Zero on messages saved before this was kept, so
    /// a reader falls back to the conversation's own estimate
    /// (`compact::request_size`) rather than to the turn's spend above.
    #[serde(default)]
    pub context_tokens: u32,
    /// Milliseconds the provider's streams were live during the turn, summed
    /// over its rounds. Script time between rounds is not part of it, which is
    /// what makes `completionTokens / streamMs` a generation speed.
    #[serde(default)]
    pub stream_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallRecord {
    pub id: String,
    pub name: String,
    /// Raw JSON arguments exactly as the model produced them.
    ///
    /// Always written as text; read as text *or* as the parsed value an older
    /// Hook Web stored in its own copy, so a chat one build wrote is a chat this
    /// build can read instead of a row the pull skips.
    #[serde(default = "no_arguments", deserialize_with = "arguments_as_text")]
    pub arguments: String,
}

fn no_arguments() -> String {
    "{}".into()
}

fn arguments_as_text<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(match value {
        serde_json::Value::String(text) => text,
        other => serde_json::to_string(&other).unwrap_or_else(|_| "{}".into()),
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub role: String,
    pub content: String,
    /// The device the person wrote this on, e.g. "Hook on Ben's laptop".
    /// It is stored on the message rather than put in the system prompt: the
    /// same conversation read on another host keeps one prefix, and the model
    /// still learns where the person is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
    /// Field the reasoning was streamed in (`reasoning_content` / `reasoning`).
    /// Thinking-mode providers require it back in the same field on replay.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_field: Option<String>,
    pub created_at: i64,
    /// complete | streaming | error | aborted
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<Usage>,
    /// Assistant tool calls, replayed verbatim to the provider.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ToolCallRecord>>,
    /// Set on `role: "tool"` results.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    /// Internal bookkeeping (agent events, tool traffic) the user never sees.
    #[serde(default, skip_serializing_if = "is_false")]
    pub hidden: bool,
    /// What a hidden context message is for: `memory` for a memory frame, empty
    /// for a coding-agent note. Both are replayed in order like any other
    /// message — that is what keeps the request prefix stable — and the kind is
    /// how the prompt tells "is a note waiting" from "is this a frame".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// Pictures that belong to this message.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<Attachment>,
    /// Files and folders the person pointed the agent at when they wrote this
    /// message. They are part of the message, not of the conversation: the
    /// composer sends them with it, the thread draws them above the text, and
    /// the engine appends each path (with its kind) to the text the model reads.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub paths: Vec<MessagePath>,
    /// Set on `role: "compaction"`: what the summary folded and how big the
    /// context was on either side. The summary itself is `content`. A
    /// compaction message is `hidden`, so it never counts as a message or
    /// becomes a chat's preview; the thread draws it in advanced mode only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compaction: Option<Compaction>,
    /// Set on `role: "question"`: what the agent asked, and — once it is
    /// answered — what the user said. The message is the card the thread draws,
    /// and it is `waiting` only while a turn is parked on it (`question.rs`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub question: Option<crate::question::Questionnaire>,
}

/// How much context one compaction took away. Token counts are estimates
/// (`compact::estimate`), kept to show the reader what happened.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Compaction {
    /// Messages folded into the summary.
    pub messages: usize,
    pub tokens_before: u64,
    pub tokens_after: u64,
    /// Who asked for the summary: `agent` when the conversation's own agent
    /// folded itself with `context.compact`, `user` when /compact did, absent
    /// when Hook folded the turns on its own. The thread says which, because a
    /// reader looking at a fold wants to know whether the agent chose it — and a
    /// fold the person asked for is brought into view.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
}

/// One picture pasted, dropped or picked in a composer: a data URL and the size
/// the window downscaled it to. Stored with [`Store::save_incoming`]; nothing
/// else ever sees the data URL.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingImage {
    /// `data:image/png;base64,...`
    pub data_url: String,
    #[serde(default)]
    pub width: u32,
    #[serde(default)]
    pub height: u32,
}

/// What a path attached to a message points at.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum PathKind {
    #[default]
    File,
    Folder,
}

/// One file or folder the composer attached to a message. Only the path and
/// whether it is a file or a folder travel with the message; the file itself
/// stays where it is, because the agent reaches it through its tools.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessagePath {
    pub path: String,
    #[serde(default)]
    pub kind: PathKind,
}

/// One picture attached to a message. Bytes live on disk; the chat file only
/// keeps the reference, so a conversation with screenshots stays small and
/// readable.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    pub id: String,
    /// File name inside `<data>/images/<chat id>/`.
    pub file: String,
    pub mime: String,
    /// Display hints for the UI (and for the text placeholder when the model
    /// cannot see images).
    #[serde(default)]
    pub width: u32,
    #[serde(default)]
    pub height: u32,
    #[serde(default)]
    pub bytes: u64,
    /// What the picture is, when known: "screenshot", "user", ...
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// Content address used by the sync service. Computed on the first upload,
    /// then kept so every device can recognise the same picture.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// The pictures a conversation shows, by id: what deleting it may be able to
/// forget.
fn shown_pictures(chat: &Chat) -> Vec<String> {
    chat.messages
        .iter()
        .flat_map(|message| message.attachments.iter())
        .flat_map(|attachment| {
            let mut ids = Vec::new();
            if crate::pictures::is_picture_id(&attachment.id) {
                ids.push(attachment.id.clone());
            }
            if let Some(id) = crate::pictures::picture_id(attachment) {
                if !ids.contains(&id) {
                    ids.push(id);
                }
            }
            ids
        })
        .collect()
}

impl Message {
    pub fn new(role: &str, content: &str, status: &str) -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            role: role.to_string(),
            content: content.to_string(),
            origin: None,
            reasoning: None,
            reasoning_field: None,
            created_at: now_ms(),
            status: status.to_string(),
            error: None,
            usage: None,
            tool_calls: None,
            tool_call_id: None,
            hidden: false,
            kind: None,
            attachments: Vec::new(),
            paths: Vec::new(),
            compaction: None,
            question: None,
        }
    }

    /// A compaction marker: hidden, so it never counts as a message and never
    /// becomes a preview, but it sits where the cut happened and carries the
    /// summary every later request starts from.
    pub fn compaction(summary: &str) -> Self {
        Self::hidden("compaction", summary)
    }

    /// A message that participates in the model's history but is never drawn.
    pub fn hidden(role: &str, content: &str) -> Self {
        let mut message = Self::new(role, content, "complete");
        message.hidden = true;
        message
    }

    /// A context frame: a hidden message with a kind, so the prompt can tell a
    /// memory frame from a coding-agent note.
    pub fn frame(kind: &str, content: &str) -> Self {
        let mut message = Self::hidden("system", content);
        message.kind = Some(kind.to_string());
        message
    }
}

/// Convert direct coding chats written by the `pi` era into ordinary
/// conversations. The engine can continue their transcript; the folder becomes
/// the conversation's working directory on this computer. A cached copy of a
/// chat another machine owned is dropped: its owner either still has the real
/// conversation or has already deleted it, and a tombstone here must never
/// delete the owner's copy.
pub fn migrate_legacy_coding(store: &Store, settings: &crate::settings::SettingsStore) {
    let Ok(chats) = store.list() else {
        return;
    };
    for meta in chats {
        if meta.kind.as_deref() != Some(KIND_CODING) {
            continue;
        }
        if meta.remote {
            let _ = store.remove_synced(&meta.id);
            continue;
        }
        let folder = meta.project_path.clone();
        let _ = store.update(&meta.id, |chat| {
            chat.meta.kind = None;
            chat.meta.project_path = None;
            chat.meta.session_id = None;
            chat.meta.device_id = None;
            chat.meta.device_name = None;
            chat.meta.remote = false;
            chat.meta.stub_state = None;
            for message in &mut chat.messages {
                if message.status == "streaming" {
                    message.status = "error".into();
                    message.error = Some("The old coding engine stopped before this reply finished.".into());
                }
            }
            chat.meta.updated_at = now_ms();
        });
        if let Some(folder) = folder {
            let _ = settings.set_chat_cwd(&meta.id, &folder);
        }
    }
}

/// A conversation a sub-agent owns.
///
/// The child is an ordinary chat: its messages, title and model sync like any
/// other. This field is what makes it a child — who asked for it, what it was
/// asked to do, and how it ended. It is account data, not a device path: the
/// working directory stays in `settings.json` because a path on one computer
/// means nothing on another.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubAgentMeta {
    /// The conversation that spawned this one.
    pub parent: String,
    /// The complete brief, as the parent wrote it.
    pub task: String,
    /// A short label for the tree, before the child names itself.
    pub title: String,
    /// The machine the child's work is meant for.
    pub machine: String,
    /// `running`, `done`, `failed` or `stopped`.
    pub state: String,
    pub started_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// How many parents deep this child is. A conversation's own turn is 0.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub depth: u32,
    /// Whether the process that spawned this child is the one driving the
    /// parent conversation. A script relayed to another machine can start a
    /// child there, but only the parent's own host may wake the parent: two
    /// copies answering the same note would fork the conversation.
    #[serde(default)]
    pub parent_owned: bool,
}

fn is_zero(value: &u32) -> bool {
    *value == 0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMeta {
    pub id: String,
    pub title: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub pinned: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_at: Option<i64>,
    pub message_count: usize,
    #[serde(default)]
    pub preview: String,
    /// Where an imported conversation came from: "chatgpt" or "claude".
    /// Absent on chats written in Hook (and on chats imported by a build that
    /// predates import); the id is still derived from the source, so a re-import
    /// finds the same chat either way.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// The conversation id at the source, so a re-import can tell that this
    /// chat is the same one the export is describing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
    /// The source's own `updated_at` at the moment of the last import. Equal to
    /// `updated_at` while nobody has touched the chat since, which is how a
    /// re-import knows it may replace the contents.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_updated_at: Option<i64>,
    /// `"coding"` when the user talks to a coding agent directly. Absent on
    /// every ordinary chat, so old files need no migration.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// The folder a coding agent works in. Absolute and machine-local: it is
    /// never uploaded, because another computer has no such folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_path: Option<String>,
    /// The pi session this coding chat continues after a restart or a settle.
    /// Also local: the session file lives in the app's data folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// The machine that owns a direct coding chat. Set on the host that created
    /// it and on a viewer's cached copy; absent on ordinary chats and on coding
    /// chats written before machines existed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    /// The account's name for that machine at the time the copy was made. A
    /// display hint; the account service's registry is authoritative.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_name: Option<String>,
    /// This device holds a cached copy of a chat owned by `device_id`, not the
    /// original. Its messages and folder never upload; only the owner's stub
    /// travels through the account.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub remote: bool,
    /// The last live state the owner reported (`idle`, `running`,
    /// `needs_input`, `error`) for a remote stub. Absent on the owner.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stub_state: Option<String>,
    /// Present when this conversation was started as a sub-agent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<SubAgentMeta>,
    /// The model this conversation is answered by, as `provider/model` — a ref
    /// from Hook's catalogue, or `<provider-id>/<model>` for one of the user's
    /// own endpoints. Absent means "whatever this computer has chosen"
    /// (`Settings::model`), which is what every chat written before the picker
    /// says, so a chat is never rewritten just to move with a setting.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// The thinking level this conversation asks for, when advanced mode is on
    /// (`off`, `low`, `medium`, `high`, `max`, or whatever the model's card
    /// calls them). Absent means the model's own default: the simple view never
    /// writes one, and the request then carries the build's level or nothing at
    /// all, exactly as it did before the control existed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
    /// The machine holding this conversation's turn lease, written on every
    /// save while the turn runs and on the turn's own last save. Absent on a
    /// chat no machine has leased.
    ///
    /// The account service hands out an `epoch` with each claim and bumps it on
    /// every hand-over; sync compares the pair before deciding whose copy of a
    /// chat wins, so a phone that was suspended mid-turn cannot write its stale
    /// rounds over the laptop that took the conversation on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lease_device: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lease_epoch: Option<i64>,
}

impl ChatMeta {
    /// The user talks to a coding agent directly in this conversation.
    pub fn is_coding(&self) -> bool {
        self.kind.as_deref() == Some(KIND_CODING)
    }

    /// This machine is the original of a direct coding chat, so it is the one
    /// that pushes the stub the account sees.
    pub fn is_owned_coding(&self, device_id: &str) -> bool {
        self.is_coding()
            && !self.remote
            && self.device_id.as_deref() == Some(device_id)
    }

    /// Chats that belong to this computer only. The account never learns about
    /// their content: see `SyncEngine::push_chats`. A cached remote copy is just
    /// as local — the owner's stub is what the account holds.
    pub fn is_local_only(&self) -> bool {
        self.is_coding() || self.remote
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Chat {
    pub meta: ChatMeta,
    pub messages: Vec<Message>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub chat: ChatMeta,
    pub snippet: String,
}

impl Chat {
    pub fn new() -> Self {
        let now = now_ms();
        Self {
            meta: ChatMeta {
                id: uuid::Uuid::new_v4().to_string(),
                title: DEFAULT_TITLE.to_string(),
                created_at: now,
                updated_at: now,
                pinned: false,
                pinned_at: None,
                message_count: 0,
                preview: String::new(),
                source: None,
                source_id: None,
                source_updated_at: None,
                kind: None,
                project_path: None,
                session_id: None,
                device_id: None,
                device_name: None,
                remote: false,
                stub_state: None,
                agent: None,
                model: None,
                thinking: None,
                lease_device: None,
                lease_epoch: None,
            },
            messages: Vec::new(),
        }
    }

    /// A conversation with a coding agent in `path`, before it has said
    /// anything. It is untitled like any other chat: the agent names it in its
    /// first reply, and the folder stays where it already is, in
    /// `projectPath` (the window shows it beside the title).
    pub fn new_coding(path: &Path) -> Self {
        let mut chat = Self::new();
        chat.meta.kind = Some(KIND_CODING.to_string());
        chat.meta.project_path = Some(path.to_string_lossy().to_string());
        chat
    }

    /// Name the conversation, or rename it, from the agent's own `set_title`.
    ///
    /// The agent writes the title itself instead of Hook taking the first line
    /// of the user's message: a few words about what the conversation is for
    /// beat a truncated question, and a direct coding agent's folder name says
    /// nothing about the work. The prompt asks for it in the first reply and
    /// after that only when the user asks for a different name; the store does
    /// not enforce either, so someone can always say "call this one X".
    pub fn set_agent_title(&mut self, title: &str) -> Result<String, String> {
        let title = clean_title(title)?;
        self.meta.title = title.clone();
        self.meta.updated_at = now_ms();
        Ok(title)
    }

    /// Recompute derived metadata from the message list.
    pub fn refresh_meta(&mut self) {
        // A remote copy keeps the owner's count: a stub has no messages, and a
        // partial cache still knows how many the host has. The preview is ours
        // to compute when there is something to summarise.
        if !self.meta.remote {
            self.meta.message_count = self
                .messages
                .iter()
                .filter(|m| !m.hidden && m.role != "tool")
                .count();
        }
        self.meta.preview = self
            .messages
            .iter()
            .rev()
            .filter(|m| !m.hidden && m.role != "tool")
            .find(|m| !m.content.trim().is_empty())
            .map(|m| truncate(&m.content.replace('\n', " "), 160))
            .unwrap_or_default();
    }
}

/// Rust canonicalizes Windows paths to verbatim form (`\\?\C:\...`).
/// Strip the prefix so paths stay readable and match what pi writes.
pub fn strip_verbatim(path: impl AsRef<std::path::Path>) -> std::path::PathBuf {
    let path = path.as_ref();
    let Some(text) = path.to_str() else {
        return path.to_path_buf();
    };
    // The verbatim forms Windows hands out for long or UNC paths are not
    // understood by everything we launch, Node included.
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return std::path::PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        return std::path::PathBuf::from(rest);
    }
    path.to_path_buf()
}

/// A title the model wrote, made fit for the sidebar: one line, no wrapping
/// quotes, no trailing full stop, a bounded length.
fn clean_title(raw: &str) -> Result<String, String> {
    let line = raw.lines().next().unwrap_or("").trim();
    let quoted = line
        .trim_matches(|c: char| matches!(c, '"' | '\'' | '\u{201c}' | '\u{201d}' | '\u{2018}' | '\u{2019}'))
        .trim();
    let sentence = quoted.trim_end_matches('.').trim();
    let collapsed = sentence.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return Err("set_title needs a title of a few words.".into());
    }
    Ok(truncate(&collapsed, MAX_GENERATED_TITLE))
}

pub fn truncate(s: &str, max_chars: usize) -> String {
    let trimmed = s.trim();
    let mut out: String = trimmed.chars().take(max_chars).collect();
    if trimmed.chars().count() > max_chars {
        out.push('…');
    }
    out
}

/// The sidebar's view of one conversation: its meta and where its local
/// history stands.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatView {
    pub meta: ChatMeta,
    /// The rows the local store holds: the last page of history, or all of it.
    pub messages: Vec<Message>,
    /// There are older messages than the ones here (not fetched yet, or not
    /// stored locally).
    pub has_more_before: bool,
    /// The chat's server revision the local copy is based on.
    pub rev: i64,
    pub order_rev: i64,
    /// The local order is the chat's whole order (false for a chat that is
    /// only a row from the account's list, not opened here yet).
    pub ordered: bool,
}

/// One page of older history, read backwards from an anchor message.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatPage {
    pub messages: Vec<Message>,
    pub has_more_before: bool,
    /// Every row of this page is stored locally (false when the page still has
    /// to be fetched from the account).
    #[serde(skip)]
    pub complete: bool,
}

/// A chat's row without its messages.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatHead {
    pub meta: ChatMeta,
    pub rev: i64,
    pub order_rev: i64,
    pub ordered: bool,
    pub trashed: bool,
}

pub struct Store {
    root: PathBuf,
    /// Every picture this computer holds, whatever put it there.
    pictures: crate::pictures::PictureStore,
    /// Conversations, their message rows and the sync bookkeeping: one SQLite
    /// file (chats.db) next to the pictures.
    db: crate::chatdb::ChatDb,
    /// One lock per chat, held across load → change → save.
    ///
    /// A chat has more than one writer: a tool call (`set_title`, the bridge)
    /// on the blocking pool, the run's own records on the async runtime, the
    /// user's composer, and the sync engine's merge. Each one used to load the
    /// chat, change its copy and write it back, so the last save won and the
    /// other writer's change was gone. `Store::update` is the one cycle that
    /// holds this lock, and every writer goes through it.
    writes: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    /// When the trash was last swept.
    swept: Mutex<i64>,
    /// Where row changes are announced (hook://chat-rows). Set once by the
    /// product at boot; a store in a test has none.
    changes: std::sync::OnceLock<ChangeEmitter>,
    /// The newest row-change payloads of each chat, for a watcher the event
    /// sink cannot reach (Hook Browser's channel stream reads this instead of
    /// polling the conversation): the same payloads hook://chat-rows carries,
    /// with a sequence number, in a bounded ring.
    change_log: Mutex<HashMap<String, ChangeLog>>,
}

/// The last row changes of one conversation. `seq` is the newest sequence
/// handed out; `events` keeps the newest payloads with their sequence and
/// size; `dropped_through` is the highest sequence dropped to stay within
/// the caps (0 when nothing was dropped).
struct ChangeLog {
    seq: u64,
    events: std::collections::VecDeque<(u64, serde_json::Value, usize)>,
    bytes: usize,
    dropped_through: u64,
}

/// How much of one chat's change history stays in memory: a watcher that falls
/// further behind than this resyncs from a fresh snapshot instead.
const CHANGE_LOG_EVENTS: usize = 256;
const CHANGE_LOG_BYTES: usize = 1024 * 1024;

/// The product's event sink as the store needs it: one event name and a JSON
/// payload.
pub type ChangeEmitter = Arc<dyn Fn(&str, serde_json::Value) + Send + Sync>;

const TRASH_MS: i64 = 7 * 24 * 60 * 60 * 1000;

impl Store {
    pub fn new(root: PathBuf) -> Result<Self, String> {
        fs::create_dir_all(&root).map_err(|e| format!("create data dir: {e}"))?;
        fs::create_dir_all(root.join("images")).map_err(|e| format!("create images dir: {e}"))?;
        let db = crate::chatdb::ChatDb::open(&root.join("chats.db"))?;
        let store = Self {
            pictures: crate::pictures::PictureStore::new(&root),
            root: root.clone(),
            db,
            writes: Mutex::new(HashMap::new()),
            swept: Mutex::new(0),
            changes: std::sync::OnceLock::new(),
            change_log: Mutex::new(HashMap::new()),
        };
        store.migrate_legacy_files()?;
        store.sweep_trash();
        Ok(store)
    }

    /// The pictures this computer holds, shared by every conversation and every
    /// document that names one.
    pub fn pictures(&self) -> &crate::pictures::PictureStore {
        &self.pictures
    }

    /// The product's event sink for row changes: hook://chat-rows fires for
    /// every local write that changed a chat's rows, order or meta, so any
    /// window drawing the chat follows without polling.
    pub fn on_change(&self, emitter: ChangeEmitter) {
        let _ = self.changes.set(emitter);
    }

    fn emit_change(
        &self,
        chat_id: &str,
        rows: &[Message],
        removed: &[String],
        order: Option<&Vec<String>>,
        meta: Option<&ChatMeta>,
    ) {
        if rows.is_empty() && removed.is_empty() && order.is_none() && meta.is_none() {
            return;
        }
        let payload =
            crate::sync::chat_rows_json(chat_id, rows, removed, order.map(|o| o.as_slice()), meta);
        self.log_change(chat_id, &payload);
        if let Some(emitter) = self.changes.get() {
            emitter("hook://chat-rows", payload);
        }
    }

    /// Keep one change payload in the chat's ring, dropping the oldest when the
    /// ring is over its event or byte cap.
    fn log_change(&self, chat_id: &str, payload: &serde_json::Value) {
        let size = serde_json::to_vec(payload).map(|bytes| bytes.len()).unwrap_or(0);
        let mut logs = self.change_log.lock().unwrap_or_else(|e| e.into_inner());
        let log = logs.entry(chat_id.to_string()).or_insert_with(|| ChangeLog {
            seq: 0,
            events: std::collections::VecDeque::new(),
            bytes: 0,
            dropped_through: 0,
        });
        log.seq += 1;
        let seq = log.seq;
        log.events.push_back((seq, payload.clone(), size));
        log.bytes += size;
        while log.events.len() > CHANGE_LOG_EVENTS
            || (log.bytes > CHANGE_LOG_BYTES && log.events.len() > 1)
        {
            if let Some((old_seq, _, old_size)) = log.events.pop_front() {
                log.bytes = log.bytes.saturating_sub(old_size);
                log.dropped_through = old_seq;
            }
        }
    }

    /// The sequence of the chat's latest row change: 0 before any was logged.
    pub(crate) fn change_head(&self, chat_id: &str) -> u64 {
        self.change_log
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(chat_id)
            .map(|log| log.seq)
            .unwrap_or(0)
    }

    /// The row-change payloads after `since`, oldest first, plus the current
    /// sequence. `truncated` is true when `since` fell behind what the ring
    /// kept: some changes after it are gone, so the caller must resync from a
    /// fresh snapshot instead of applying the remainder.
    pub(crate) fn changes_since(
        &self,
        chat_id: &str,
        since: u64,
    ) -> (Vec<serde_json::Value>, u64, bool) {
        let logs = self.change_log.lock().unwrap_or_else(|e| e.into_inner());
        let Some(log) = logs.get(chat_id) else {
            return (Vec::new(), since, false);
        };
        let truncated = since < log.dropped_through;
        let events = log
            .events
            .iter()
            .filter(|(seq, _, _)| *seq > since)
            .map(|(_, payload, _)| payload.clone())
            .collect();
        (events, log.seq, truncated)
    }

    /// Forget a deleted chat's change ring.
    pub(crate) fn clear_changes(&self, chat_id: &str) {
        self.change_log
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(chat_id);
    }

    /// True while a reply is marked streaming in this chat (a turn running
    /// here or on another machine, or one that ended without settling).
    pub fn has_streaming(&self, chat_id: &str) -> bool {
        self.db.has_streaming(chat_id)
    }

    /// True for a chat that never syncs (a coding chat, a cached copy of
    /// another machine's).
    pub fn is_local_only(&self, chat_id: &str) -> bool {
        self.db
            .row(chat_id)
            .ok()
            .flatten()
            .map(|row| row.meta.is_local_only())
            .unwrap_or(false)
    }

    /// The slot a chat is written through. Cloned out of the map so the map's
    /// own lock is not held while a chat is being written.
    fn write_slot(&self, id: &str) -> Arc<Mutex<()>> {
        let mut writes = self.writes.lock().unwrap_or_else(|e| e.into_inner());
        writes.entry(id.to_string()).or_default().clone()
    }

    /// Read every conversation a previous version kept as chats/<id>.json into
    /// the database, once, then remove the files. Idempotent: a chat already in
    /// the database is left alone. Trash files join the trash.
    fn migrate_legacy_files(&self) -> Result<(), String> {
        let chats = self.root.join("chats");
        if chats.is_dir() {
            let mut entries: Vec<PathBuf> = fs::read_dir(&chats)
                .map_err(|e| format!("read chats: {e}"))?
                .flatten()
                .map(|entry| entry.path())
                .filter(|path| path.extension().and_then(|e| e.to_str()) == Some("json"))
                .collect();
            entries.sort();
            for path in entries {
                let Ok(bytes) = fs::read(&path) else { continue };
                let Ok(chat) = serde_json::from_slice::<Chat>(&bytes) else {
                    eprintln!("hook: skipping an unreadable chat file {:?}", path);
                    continue;
                };
                if self.db.row(&chat.meta.id)?.is_none() {
                    // Not synced with the row protocol yet: no rev, nothing
                    // dirty. The first sync reconciles it with the account.
                    self.db.save_chat(&chat, false)?;
                }
                let _ = fs::remove_file(&path);
            }
        }
        let trash = self.root.join("trash");
        if trash.is_dir() {
            let mut entries: Vec<PathBuf> = fs::read_dir(&trash)
                .map_err(|e| format!("read trash: {e}"))?
                .flatten()
                .map(|entry| entry.path())
                .filter(|path| path.extension().and_then(|e| e.to_str()) == Some("json"))
                .collect();
            entries.sort();
            for path in entries {
                let Ok(bytes) = fs::read(&path) else { continue };
                let Ok(chat) = serde_json::from_slice::<Chat>(&bytes) else {
                    eprintln!("hook: skipping an unreadable trash file {:?}", path);
                    continue;
                };
                let when = fs::metadata(&path)
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or_else(now_ms);
                if self.db.row(&chat.meta.id)?.is_none() {
                    self.db.save_chat(&chat, false)?;
                    let _ = self.db.trash_chat(&chat.meta.id, when);
                }
                let _ = fs::remove_file(&path);
            }
        }
        Ok(())
    }

    /// Trashed conversations whose week is over are forgotten (at most hourly;
    /// a listing calls this).
    fn sweep_trash(&self) {
        let now = now_ms();
        {
            let mut last = self.swept.lock().unwrap_or_else(|e| e.into_inner());
            if now.saturating_sub(*last) < 60 * 60 * 1000 && *last != 0 {
                return;
            }
            *last = now;
        }
        if let Ok(ids) = self.db.purge_trash(now - TRASH_MS) {
            for id in ids {
                let _ = fs::remove_dir_all(self.image_dir(&id));
            }
        }
    }

    /// Change one chat and save it, with its write lock held across the whole
    /// cycle, and hand back what was written.
    ///
    /// This is the only way to change a chat that already exists. `load`
    /// followed by `save` is not enough: another writer can save between them,
    /// and this save would then put the older copy back over it. Keep the
    /// closure to the change itself — no `await`, and nothing that reaches
    /// back into the store for the same chat, which would wait for the lock
    /// this one holds.
    pub fn update<F>(&self, id: &str, change: F) -> Result<Chat, String>
    where
        F: FnOnce(&mut Chat),
    {
        self.update_traced(id, change).map(|(chat, _)| chat)
    }

    /// `update` that also reports what changed, so an open window can be told
    /// exactly the rows that moved (hook://chat-rows).
    pub fn update_traced<F>(
        &self,
        id: &str,
        change: F,
    ) -> Result<(Chat, crate::chatdb::SaveOutcome), String>
    where
        F: FnOnce(&mut Chat),
    {
        let slot = self.write_slot(id);
        let _held = slot.lock().unwrap_or_else(|e| e.into_inner());
        let mut chat = self.load(id)?;
        change(&mut chat);
        let outcome = self.save_inner(&mut chat, true)?;
        self.emit_change(id, &outcome.rows, &outcome.removed, outcome.order.as_ref(), outcome.meta.as_ref());
        Ok((chat, outcome))
    }

    /// Change a chat's meta only — a rename, a pin, a model choice, the lease
    /// stamp — without reading or touching a single message row.
    pub fn update_meta<F>(&self, id: &str, change: F) -> Result<ChatMeta, String>
    where
        F: FnOnce(&mut ChatMeta),
    {
        let slot = self.write_slot(id);
        let _held = slot.lock().unwrap_or_else(|e| e.into_inner());
        let row = self
            .db
            .row(id)?
            .ok_or_else(|| "Chat not found".to_string())?;
        let mut meta = row.meta;
        change(&mut meta);
        if self.db.set_meta(id, &meta, true)? {
            self.emit_change(id, &[], &[], None, Some(&meta));
        }
        Ok(meta)
    }

    /// Write a chat that has no rows yet (or replace the whole of an existing
    /// one, diffing what changed). A chat that already exists in the common
    /// case is changed with `Store::update` or the targeted methods below.
    pub fn create(&self, chat: &mut Chat) -> Result<(), String> {
        let slot = self.write_slot(&chat.meta.id);
        let _held = slot.lock().unwrap_or_else(|e| e.into_inner());
        let outcome = self.save_inner(chat, true)?;
        let id = chat.meta.id.clone();
        let order = self.db.order(&id).ok();
        self.emit_change(&id, &outcome.rows, &outcome.removed, order.as_ref(), outcome.meta.as_ref());
        Ok(())
    }

    pub fn list(&self) -> Result<Vec<ChatMeta>, String> {
        self.sweep_trash();
        let mut metas = self.db.meta_list()?;
        sort_metas(&mut metas);
        Ok(metas)
    }

    /// One chat's meta and sync standing, without its messages.
    pub fn head(&self, id: &str) -> Result<Option<ChatHead>, String> {
        Ok(self.db.row(id)?.map(|row| ChatHead {
            meta: row.meta,
            rev: row.rev,
            order_rev: row.order_rev,
            ordered: row.ordered,
            trashed: row.trashed_at.is_some() || row.tombstone,
        }))
    }

    /// The whole chat: every row stored locally, in order. A chat that has
    /// only ever been seen in the account's list (not opened here yet) has no
    /// rows; `tail` tells a window what to draw instead.
    pub fn load(&self, id: &str) -> Result<Chat, String> {
        if !is_safe_id(id) {
            return Err("Invalid chat id".into());
        }
        match self.db.load(id)? {
            Some((row, messages)) if row.trashed_at.is_none() && !row.tombstone => Ok(Chat {
                meta: row.meta,
                messages,
            }),
            _ => Err("Chat not found".to_string()),
        }
    }

    /// The last `limit` messages of a chat, for opening it: the sidebar shows
    /// the title at once and the thread draws the tail before the rest is
    /// fetched.
    pub fn tail(&self, id: &str, limit: usize) -> Result<ChatView, String> {
        if !is_safe_id(id) {
            return Err("Invalid chat id".into());
        }
        let Some((row, messages, has_more_before)) = self.db.window(id, limit)? else {
            return Err("Chat not found".to_string());
        };
        if row.trashed_at.is_some() || row.tombstone {
            return Err("Chat not found".to_string());
        }
        Ok(ChatView {
            meta: row.meta,
            messages,
            has_more_before,
            rev: row.rev,
            order_rev: row.order_rev,
            ordered: row.ordered,
        })
    }

    /// The page of history before `before_id`, read from the local store.
    /// `complete: false` means some of those rows still live only on the
    /// account and have to be fetched (chat_before does that).
    pub fn page_before(
        &self,
        id: &str,
        before_id: &str,
        limit: usize,
    ) -> Result<Option<ChatPage>, String> {
        if !is_safe_id(id) {
            return Err("Invalid chat id".into());
        }
        Ok(self.db.before(id, before_id, limit)?.map(|(messages, complete, has_more_before)| {
            ChatPage {
                messages,
                has_more_before,
                complete,
            }
        }))
    }

    /// True when every id in the chat's order has a local body: the turn
    /// engine (and search) may rely on `load` giving the whole transcript.
    pub fn is_complete(&self, id: &str) -> bool {
        match self.db.row(id) {
            Ok(Some(row)) if row.ordered => match self.db.loaded_count(id) {
                Ok((have, total)) => have >= total,
                Err(_) => false,
            },
            _ => false,
        }
    }

    /// The chat's message ids in order.
    pub fn order(&self, id: &str) -> Result<Vec<String>, String> {
        self.db.order(id)
    }

    /// One stored message row.
    pub fn message(&self, chat_id: &str, message_id: &str) -> Option<Message> {
        let conn_msg = self.db.message(chat_id, message_id).ok().flatten()?;
        Some(conn_msg)
    }

    /// Change one message row in place — the streaming placeholder being kept
    /// warm — without loading or touching the rest of the chat.
    pub fn update_message<F>(
        &self,
        chat_id: &str,
        message_id: &str,
        change: F,
    ) -> Result<Message, String>
    where
        F: FnOnce(&mut Message),
    {
        let slot = self.write_slot(chat_id);
        let _held = slot.lock().unwrap_or_else(|e| e.into_inner());
        let mut message = self
            .db
            .message(chat_id, message_id)?
            .ok_or_else(|| "Message not found".to_string())?;
        change(&mut message);
        self.db.set_message(chat_id, &message, true)?;
        // Announced like any other row write: a watching stream (Hook Browser's
        // rows channel) grows the reply from these, and a window that draws the
        // row from its own copy stays in step with what is on disk.
        self.emit_change(chat_id, &[message.clone()], &[], None, None);
        Ok(message)
    }

    /// Append a new message at the end of the chat's order and queue it. Only
    /// the new row is written; the rest of the conversation is not read.
    pub fn append_message(&self, chat_id: &str, message: &Message) -> Result<ChatMeta, String> {
        let slot = self.write_slot(chat_id);
        let _held = slot.lock().unwrap_or_else(|e| e.into_inner());
        let row = self
            .db
            .row(chat_id)?
            .ok_or_else(|| "Chat not found".to_string())?;
        self.db.append_message(chat_id, message, true)?;
        let updated_at = now_ms();
        let mut meta = row.meta;
        meta.updated_at = updated_at;
        meta.message_count = meta.message_count + if !message.hidden && message.role != "tool" { 1 } else { 0 };
        if !message.hidden && message.role != "tool" && !message.content.trim().is_empty() {
            meta.preview = truncate(&message.content.replace('\n', " "), 160);
        }
        self.db.set_meta(chat_id, &meta, true)?;
        self.emit_change(chat_id, &[message.clone()], &[], None, Some(&meta));
        Ok(meta)
    }

    /// Write a chat the caller already holds. Prefer `Store::update`: this
    /// only serialises the write itself, not the change that led to it.
    pub fn save(&self, chat: &mut Chat) -> Result<(), String> {
        let slot = self.write_slot(&chat.meta.id);
        let _held = slot.lock().unwrap_or_else(|e| e.into_inner());
        let id = chat.meta.id.clone();
        let outcome = self.save_inner(chat, true)?;
        self.emit_change(&id, &outcome.rows, &outcome.removed, outcome.order.as_ref(), outcome.meta.as_ref());
        Ok(())
    }

    /// Write a version that arrived from the account (a whole chat). It is
    /// already the canonical one, so it must not be queued for upload again.
    ///
    /// Returns false when this machine has moved past that copy, in which case
    /// nothing is written. (The row protocol uses `apply_delta` /
    /// `apply_window`; this stays for the coding-chat stubs and the tests.)
    pub fn save_remote(&self, chat: &mut Chat) -> Result<bool, String> {
        let slot = self.write_slot(&chat.meta.id);
        let _held = slot.lock().unwrap_or_else(|e| e.into_inner());
        self.save_remote_inner(chat)
    }

    /// The comparison and the write are one step under the chat's lock: a reply
    /// the turn writes in between must not be overwritten by the snapshot this
    /// check has just called newer than.
    fn save_remote_inner(&self, chat: &mut Chat) -> Result<bool, String> {
        if let Some(local) = self.db.row(&chat.meta.id)? {
            let local_epoch = local.meta.lease_epoch.unwrap_or(0);
            let remote_epoch = chat.meta.lease_epoch.unwrap_or(0);
            // The machine holding the newer turn lease owns the chat: its copy
            // is applied even when this machine wrote a stale round later.
            if local_epoch != remote_epoch {
                if local_epoch > remote_epoch {
                    return Ok(false);
                }
            } else if local.meta.updated_at > chat.meta.updated_at {
                return Ok(false);
            }
        }
        let outcome = self.save_inner(chat, false)?;
        let id = chat.meta.id.clone();
        self.emit_change(&id, &outcome.rows, &outcome.removed, outcome.order.as_ref(), outcome.meta.as_ref());
        Ok(true)
    }

    /// Apply a remote coding-chat stub. The owner's row is the only copy the
    /// account holds; this device keeps its messages, if it has any, and only
    /// takes the label, the count and the live state. A stub for a chat this
    /// device owns is ignored — the owner is authoritative.
    pub fn apply_stub(&self, stub: ChatMeta) -> Result<bool, String> {
        let slot = self.write_slot(&stub.id);
        let _held = slot.lock().unwrap_or_else(|e| e.into_inner());
        match self.db.row(&stub.id)? {
            Some(row) => {
                if !row.meta.remote {
                    return Ok(false);
                }
                let mut local = row.meta;
                local.title = stub.title;
                local.message_count = stub.message_count;
                local.stub_state = stub.stub_state;
                local.device_id = stub.device_id;
                local.device_name = stub.device_name;
                local.updated_at = local.updated_at.max(stub.updated_at);
                self.db.set_meta(&stub.id, &local, false)?;
                Ok(true)
            }
            None => {
                let mut chat = Chat {
                    meta: stub,
                    messages: Vec::new(),
                };
                chat.meta.remote = true;
                self.db.save_chat(&chat, false)?;
                Ok(true)
            }
        }
    }

    fn save_inner(
        &self,
        chat: &mut Chat,
        dirty: bool,
    ) -> Result<crate::chatdb::SaveOutcome, String> {
        chat.refresh_meta();
        self.keep_existing_title(chat);
        if !is_safe_id(&chat.meta.id) {
            return Err("Invalid chat id".into());
        }
        self.db.save_chat(chat, dirty)
    }

    /// A save must not un-name a chat.
    ///
    /// A chat has more than one writer: a tool call (`set_title`, on the
    /// blocking pool) and the run's own records (`message_update`,
    /// `tool_execution_end`, the plan, on the async runtime). Each one loads,
    /// changes and saves, and the last save wins with whatever copy it held — so
    /// a copy loaded before the agent named the conversation wrote `Untitled`
    /// back over the real title, and the name vanished from the list partway
    /// through its first reply.
    fn keep_existing_title(&self, chat: &mut Chat) {
        if chat.meta.title != DEFAULT_TITLE {
            return;
        }
        let Ok(Some(row)) = self.db.row(&chat.meta.id) else {
            return;
        };
        if !row.meta.title.trim().is_empty() && row.meta.title != DEFAULT_TITLE {
            chat.meta.title = row.meta.title;
        }
    }

    // ── the account's side of the store (sync engine) ────────────────────

    /// Apply a chat's meta from the account's list feed. Returns
    /// (existed before, meta changed). An unknown chat becomes a stub: its
    /// title is in the sidebar, its messages are fetched when it is opened.
    pub fn apply_feed_meta(&self, id: &str, meta: &ChatMeta) -> Result<(bool, bool), String> {
        let slot = self.write_slot(id);
        let _held = slot.lock().unwrap_or_else(|e| e.into_inner());
        let (existed, changed) = self.db.apply_feed_meta(id, meta)?;
        if changed {
            self.emit_change(id, &[], &[], None, Some(meta));
        }
        Ok((existed, changed))
    }

    /// Apply the account's copy of a chat's first page: the full order, the
    /// tail rows and their rev.
    pub fn apply_window(
        &self,
        id: &str,
        meta: Option<&ChatMeta>,
        rev: i64,
        order_rev: i64,
        order: &[String],
        rows: &[Message],
    ) -> Result<crate::chatdb::ApplyOutcome, String> {
        let slot = self.write_slot(id);
        let _held = slot.lock().unwrap_or_else(|e| e.into_inner());
        let outcome = self.db.apply_window(id, meta, rev, order_rev, order, rows)?;
        self.emit_change(id, &outcome.rows, &outcome.removed, outcome.order.as_ref(), outcome.meta.as_ref());
        Ok(outcome)
    }

    /// Apply rows changed on the account since this chat's local rev.
    pub fn apply_delta(
        &self,
        id: &str,
        rev: i64,
        order_rev: i64,
        order: Option<&[String]>,
        upserts: &[Message],
        removed: &[String],
        meta: Option<&ChatMeta>,
    ) -> Result<crate::chatdb::ApplyOutcome, String> {
        let slot = self.write_slot(id);
        let _held = slot.lock().unwrap_or_else(|e| e.into_inner());
        let outcome = self.db.apply_delta(id, rev, order_rev, order, upserts, removed, meta)?;
        self.emit_change(id, &outcome.rows, &outcome.removed, outcome.order.as_ref(), outcome.meta.as_ref());
        Ok(outcome)
    }

    /// Store the rows of a history page fetched from the account.
    ///
    /// The page's ids are already in the chat's order (the tail window brought
    /// the whole order); only their bodies were missing. The event carries
    /// that whole order, so a window drawing the chat places the page above
    /// what it shows instead of appending it to the end of the list.
    pub fn apply_page(&self, id: &str, rows: &[Message]) -> Result<Vec<Message>, String> {
        let slot = self.write_slot(id);
        let _held = slot.lock().unwrap_or_else(|e| e.into_inner());
        let changed = self.db.apply_page(id, rows)?;
        if !changed.is_empty() {
            let order = self.db.order(id)?;
            self.emit_change(id, &changed, &[], Some(&order), None);
        }
        Ok(changed)
    }

    /// Chats with something to upload.
    pub fn dirty_ids(&self) -> Vec<String> {
        self.db.dirty_ids().unwrap_or_default()
    }

    pub fn pending_count(&self) -> usize {
        self.db.pending_count().unwrap_or(0)
    }

    /// The rows, meta and order to upload for one chat, if anything is due.
    pub fn push_payload(&self, id: &str) -> Result<Option<crate::chatdb::PushPayload>, String> {
        let slot = self.write_slot(id);
        let _held = slot.lock().unwrap_or_else(|e| e.into_inner());
        self.db.push_payload(id)
    }

    /// Clear the dirty flags of what the account accepted, leaving anything
    /// that changed here since it was sent.
    pub fn clear_sent(&self, sent: &crate::chatdb::PushPayload) -> Result<(), String> {
        let slot = self.write_slot(&sent.id);
        let _held = slot.lock().unwrap_or_else(|e| e.into_inner());
        self.db.clear_sent(sent)
    }

    /// Record the account revision this chat is now based on.
    pub fn set_rev(&self, id: &str, rev: i64, order_rev: i64) -> Result<(), String> {
        let slot = self.write_slot(id);
        let _held = slot.lock().unwrap_or_else(|e| e.into_inner());
        self.db.set_rev(id, rev, order_rev)
    }

    /// Adopt the account's meta after a push merged it (only when this machine
    /// has no unsent meta changes).
    pub fn set_meta_from_server(&self, id: &str, meta: &ChatMeta) -> Result<bool, String> {
        let slot = self.write_slot(id);
        let _held = slot.lock().unwrap_or_else(|e| e.into_inner());
        self.db.set_meta_from_server(id, meta)
    }

    /// The manifest hash of the local copy (the v1 migration compares it with
    /// the account's).
    pub fn manifest(&self, id: &str) -> Option<String> {
        self.db.manifest(id).ok().flatten()
    }

    /// Live chats with rows that have no account revision yet: what the
    /// one-time reconcile compares with the account.
    pub fn unsynced_chats(&self) -> Result<Vec<(String, ChatMeta, Option<String>)>, String> {
        self.db.unsynced_chats()
    }

    /// Where a history-page fetch anchors to fill a hole in a partly loaded chat.
    pub fn fill_anchor(&self, id: &str) -> Result<Option<String>, String> {
        self.db.fill_anchor(id)
    }

    /// The local copy is the account's copy: mark everything synced at rev.
    pub fn adopt_synced(
        &self,
        id: &str,
        rev: i64,
        order_rev: i64,
        meta: &ChatMeta,
        meta_dirty: bool,
    ) -> Result<(), String> {
        let slot = self.write_slot(id);
        let _held = slot.lock().unwrap_or_else(|e| e.into_inner());
        self.db.adopt_synced(id, rev, order_rev, meta, meta_dirty)
    }

    /// Queue a whole chat for upload (its rows, order and meta): a local chat
    /// the account has never seen, or one the migration could not match.
    pub fn mark_chat_dirty(&self, id: &str) -> Result<(), String> {
        let slot = self.write_slot(id);
        let _held = slot.lock().unwrap_or_else(|e| e.into_inner());
        self.db.mark_chat_dirty(id)
    }

    pub fn mark_all_dirty(&self) {
        let _ = self.db.mark_all_dirty();
    }

    /// Folder holding the pictures of one chat.
    pub fn image_dir(&self, chat_id: &str) -> PathBuf {
        self.root.join("images").join(chat_id)
    }

    /// True when the picture's bytes are already on this machine.
    pub fn image_exists(&self, chat_id: &str, attachment_id: &str) -> bool {
        self.image_file(chat_id, attachment_id).is_ok()
    }

    /// Store bytes that arrived from the account under the attachment's own
    /// file name. The mime decides the extension when the record has none.
    pub fn write_remote_image(
        &self,
        chat_id: &str,
        attachment: &Attachment,
        bytes: &[u8],
    ) -> Result<(), String> {
        if !is_safe_id(chat_id) || !is_safe_id(&attachment.id) {
            return Err("Invalid image id".into());
        }
        if bytes.is_empty() || bytes.len() > MAX_IMAGE_BYTES {
            return Err("The synced picture has an unusable size.".into());
        }
        if crate::pictures::is_picture_id(&attachment.id) {
            // The account names a picture by its digest, and so does this
            // machine: bytes that do not answer to their id are not written
            // under it.
            let picture = self.pictures.put(bytes, Some(&attachment.mime))?;
            if picture.id != attachment.id {
                return Err("The synced picture does not match its id.".into());
            }
            return Ok(());
        }
        // A chat written before pictures had one home: the attachment's own
        // file name in the chat's folder is where its devices expect it.
        let file = if is_safe_file(&attachment.file) {
            attachment.file.clone()
        } else {
            format!(
                "{}.{}",
                attachment.id,
                extension_for(&attachment.mime).unwrap_or("png")
            )
        };
        let dir = self.image_dir(chat_id);
        fs::create_dir_all(&dir).map_err(|e| format!("create image dir: {e}"))?;
        write_atomic(&dir.join(file), bytes)
    }

    /// Remove a chat because the account says it was deleted elsewhere. No
    /// trash entry: a restore from this device would revive it for everyone.
    pub fn remove_synced(&self, id: &str) {
        if !is_safe_id(id) {
            return;
        }
        let slot = self.write_slot(id);
        let _held = slot.lock().unwrap_or_else(|e| e.into_inner());
        // A chat this machine deleted and still holds in its trash stays there
        // for its week: the account's tombstone confirms the deletion, it does
        // not empty the trash.
        if let Ok(Some(row)) = self.db.row(id) {
            if row.trashed_at.is_some() {
                let _ = self.db.clear_tombstone(id);
                return;
            }
        }
        let _ = self.db.remove_chat(id);
        self.clear_changes(id);
        let _ = fs::remove_dir_all(self.image_dir(id));
    }

    /// Move every conversation that belongs to the previous account aside.
    /// Project folders are left alone; they are the user's own files.
    pub fn quarantine(&self, dest: &Path) -> Result<(), String> {
        fs::create_dir_all(dest).map_err(|e| format!("create account folder: {e}"))?;
        self.db.quarantine_to(dest)?;
        self.change_log
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        for name in ["images", "pictures", "chats", "trash"] {
            let from = self.root.join(name);
            let to = dest.join(name);
            if !from.is_dir() {
                continue;
            }
            let _ = fs::remove_dir_all(&to);
            fs::rename(&from, &to).map_err(|e| format!("move {name}: {e}"))?;
            fs::create_dir_all(&from).map_err(|e| format!("recreate {name}: {e}"))?;
        }
        Ok(())
    }

    /// Remove every conversation, picture and trash entry on this machine.
    ///
    /// A signed-out computer keeps its local copy, but an account that is
    /// deleted takes its copy with it. The folders are recreated empty so the
    /// next sign-in starts from a clean store.
    pub fn clear_all(&self) -> Result<(), String> {
        self.db.clear()?;
        self.change_log
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        for name in ["images", "pictures", "chats", "trash"] {
            let dir = self.root.join(name);
            if dir.exists() {
                fs::remove_dir_all(&dir).map_err(|e| format!("remove {name}: {e}"))?;
            }
            if name == "images" || name == "pictures" {
                fs::create_dir_all(&dir).map_err(|e| format!("recreate {name}: {e}"))?;
            }
        }
        Ok(())
    }

    /// Store encoded bytes as a picture that belongs to `chat_id`.
    ///
    /// The bytes are not stored per chat: every picture lives once, in
    /// `Store::pictures`, under the id the bytes name. The attachment is the
    /// chat's list of which pictures it shows.
    pub fn save_image(
        &self,
        chat_id: &str,
        mime: &str,
        data: &[u8],
        width: u32,
        height: u32,
        kind: Option<&str>,
    ) -> Result<Attachment, String> {
        if !is_safe_id(chat_id) {
            return Err("Invalid chat id".into());
        }
        let picture = self.pictures.put(data, Some(mime))?;
        Ok(Attachment {
            id: picture.id.clone(),
            file: format!("{}.{}", picture.id, extension_for(&picture.mime)?),
            mime: picture.mime,
            // A caller that did not measure the bytes (`0`) still gets a hint.
            width: if width > 0 { width } else { picture.width },
            height: if height > 0 { height } else { picture.height },
            bytes: picture.bytes,
            kind: kind.map(str::to_string),
            sha256: Some(sha256_hex(data)),
        })
    }

    /// Store the pictures a composer sent, in the order they arrived.
    ///
    /// The bytes come back with each attachment because a direct coding chat
    /// hands the same picture to its engine, and reading it off disk again to do
    /// that would only be a second copy of the same bytes.
    pub fn save_incoming(
        &self,
        chat_id: &str,
        images: &[IncomingImage],
    ) -> Result<Vec<(Attachment, Vec<u8>)>, String> {
        let mut stored = Vec::with_capacity(images.len());
        for image in images {
            let mime = image
                .data_url
                .split_once(':')
                .and_then(|(_, rest)| rest.split_once(';'))
                .map(|(mime, _)| mime.to_string())
                .unwrap_or_else(|| "image/png".to_string());
            let bytes = base64_decode(&image.data_url)?;
            let attachment = self.save_image(
                chat_id,
                &mime,
                &bytes,
                image.width,
                image.height,
                Some("user"),
            )?;
            stored.push((attachment, bytes));
        }
        Ok(stored)
    }

    /// Copy a picture from somewhere on disk (a coding agent's screenshot) into
    /// the chat that should show it.
    pub fn adopt_image(
        &self,
        chat_id: &str,
        source: &Path,
        kind: Option<&str>,
    ) -> Result<Attachment, String> {
        let meta = fs::metadata(source).map_err(|e| format!("{}: {e}", source.display()))?;
        if !meta.is_file() {
            return Err(format!("{} is not a file", source.display()));
        }
        if meta.len() as usize > MAX_IMAGE_BYTES {
            return Err(format!(
                "{} is {:.1} MB; the limit is {} MB.",
                source.display(),
                meta.len() as f64 / 1_048_576.0,
                MAX_IMAGE_BYTES / 1_048_576
            ));
        }
        let mime = mime_for_path(source)?;
        let data = fs::read(source).map_err(|e| format!("{}: {e}", source.display()))?;
        let (width, height) = image_size(&data).unwrap_or((0, 0));
        self.save_image(chat_id, mime, &data, width, height, kind)
    }

    /// The file behind an attachment, so it can be read, copied or handed to
    /// the OS.
    ///
    /// A picture is looked up in the shared picture folder first. A chat from
    /// before pictures had one home keeps its own copy under
    /// `<data>/images/<chat>/`, and that is still read.
    pub fn image_file(&self, chat_id: &str, attachment_id: &str) -> Result<PathBuf, String> {
        if !is_safe_id(chat_id) || !is_safe_id(attachment_id) {
            return Err("Invalid image id".into());
        }
        if let Some(path) = self.pictures.path(attachment_id) {
            return Ok(path);
        }
        let dir = self.image_dir(chat_id);
        let prefix = format!("{attachment_id}.");
        let entry = fs::read_dir(&dir)
            .map_err(|_| "Image not found".to_string())?
            .flatten()
            .find(|e| e.file_name().to_string_lossy().starts_with(&prefix))
            .ok_or_else(|| "Image not found".to_string())?;
        Ok(entry.path())
    }

    pub fn read_image(&self, chat_id: &str, attachment_id: &str) -> Result<String, String> {
        let path = self.image_file(chat_id, attachment_id)?;
        let bytes = fs::read(&path).map_err(|_| "Image not found".to_string())?;
        let mime = mime_for_path(&path).unwrap_or("image/png");
        Ok(format!("data:{mime};base64,{}", base64_encode(&bytes)))
    }

    pub fn rename(&self, id: &str, title: &str) -> Result<ChatMeta, String> {
        let title = title.trim();
        let title = if title.is_empty() {
            DEFAULT_TITLE.to_string()
        } else {
            truncate(title, 120)
        };
        self.update_meta(id, |meta| {
            meta.title = title;
            meta.updated_at = now_ms();
        })
    }

    pub fn set_pinned(&self, id: &str, pinned: bool) -> Result<ChatMeta, String> {
        self.update_meta(id, |meta| {
            meta.pinned = pinned;
            meta.pinned_at = if pinned { Some(now_ms()) } else { None };
            meta.updated_at = now_ms();
        })
    }

    pub fn delete(&self, id: &str) -> Result<(), String> {
        if !is_safe_id(id) {
            return Err("Invalid chat id".into());
        }
        let slot = self.write_slot(id);
        let _held = slot.lock().unwrap_or_else(|e| e.into_inner());
        let shown = self
            .load(id)
            .map(|chat| shown_pictures(&chat))
            .unwrap_or_default();
        self.db.trash_chat(id, now_ms())?;
        // What the conversation kept for its own scripts goes with it. The path
        // is `scratch::chat_dir`'s, so a sub-agent's deletion and this one agree.
        let _ = fs::remove_dir_all(crate::scratch::chat_dir(&self.root, id));
        self.prune_pictures(shown);
        Ok(())
    }

    /// Forget the pictures a deleted chat showed, unless another conversation
    /// still shows one of them.
    ///
    /// A document that uses a picture is safe: its copy is in the document's
    /// project on the account, and the next read fetches it again. What this
    /// stops is the other half — a decade of screenshots from deleted chats
    /// filling the folder with pictures nothing can ever name.
    fn prune_pictures(&self, candidates: Vec<String>) {
        if candidates.is_empty() {
            return;
        }
        let mut keep: HashSet<String> = HashSet::new();
        if let Ok(metas) = self.list() {
            for meta in metas {
                if let Ok(chat) = self.load(&meta.id) {
                    keep.extend(shown_pictures(&chat));
                }
            }
        }
        for id in candidates {
            if !keep.contains(&id) {
                self.pictures.remove(&id);
            }
        }
    }

    pub fn restore(&self, id: &str) -> Result<ChatMeta, String> {
        if !is_safe_id(id) {
            return Err("Invalid chat id".into());
        }
        let slot = self.write_slot(id);
        let _held = slot.lock().unwrap_or_else(|e| e.into_inner());
        let row = self
            .db
            .row(id)?
            .ok_or_else(|| "That chat is not in the trash.".to_string())?;
        if row.trashed_at.is_none() {
            return Err("That chat is not in the trash.".into());
        }
        let mut meta = row.meta;
        meta.updated_at = now_ms();
        self.db.restore_chat(id, &meta)?;
        Ok(meta)
    }

    pub fn search(&self, query: &str) -> Result<Vec<SearchHit>, String> {
        let needle = query.trim().to_lowercase();
        if needle.is_empty() {
            return Ok(Vec::new());
        }
        let mut hits = Vec::new();
        for meta in self.list()? {
            if hits.len() >= 24 {
                break;
            }
            let title_match = meta.title.to_lowercase().contains(&needle);
            let Ok(chat) = self.load(&meta.id) else {
                continue;
            };
            let content_match = chat
                .messages
                .iter()
                .filter(|m| !m.hidden)
                .find(|m| m.content.to_lowercase().contains(&needle));
            // A chat whose rows were never fetched here is matched by its name
            // and by the preview the list carries; its content is not on this
            // machine to search yet.
            if title_match || (content_match.is_none() && meta.preview.to_lowercase().contains(&needle)) {
                hits.push(SearchHit {
                    snippet: if meta.preview.is_empty() {
                        "Title match".to_string()
                    } else {
                        truncate(&plain_text(&meta.preview), 150)
                    },
                    chat: meta,
                });
            } else if let Some(msg) = content_match {
                hits.push(SearchHit {
                    snippet: snippet_around(&msg.content, &needle, 110),
                    chat: meta,
                });
            }
        }
        Ok(hits)
    }
}

fn is_safe_file(file: &str) -> bool {
    !file.is_empty()
        && file.len() <= 128
        && file
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        && !file.starts_with('.')
        && !file.contains("..")
}

pub(crate) fn is_safe_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Hard cap for one picture. Bigger than any screenshot or phone photo needs
/// to be after the UI has downscaled it.
pub(crate) const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;

pub(crate) fn extension_for(mime: &str) -> Result<&'static str, String> {
    match mime {
        "image/png" => Ok("png"),
        "image/jpeg" | "image/jpg" => Ok("jpg"),
        "image/webp" => Ok("webp"),
        "image/gif" => Ok("gif"),
        other => Err(format!("Unsupported image type: {other}")),
    }
}

pub(crate) fn mime_for_path(path: &Path) -> Result<&'static str, String> {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("png") => Ok("image/png"),
        Some("jpg") | Some("jpeg") => Ok("image/jpeg"),
        Some("webp") => Ok("image/webp"),
        Some("gif") => Ok("image/gif"),
        other => Err(format!("Unsupported image type: {}", other.unwrap_or("?"))),
    }
}

/// Width and height straight from the file header. No decoder needed: only the
/// three formats Hook accepts, and only for a display hint.
pub fn image_size(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() > 24 && bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        let width = u32::from_be_bytes(bytes[16..20].try_into().ok()?);
        let height = u32::from_be_bytes(bytes[20..24].try_into().ok()?);
        return Some((width, height));
    }
    if bytes.len() > 10 && bytes.starts_with(b"GIF8") {
        let width = u16::from_le_bytes(bytes[6..8].try_into().ok()?) as u32;
        let height = u16::from_le_bytes(bytes[8..10].try_into().ok()?) as u32;
        return Some((width, height));
    }
    if bytes.len() > 4 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
        // JPEG: walk the segment markers until a start-of-frame.
        let mut i = 2;
        while i + 9 < bytes.len() {
            if bytes[i] != 0xFF {
                i += 1;
                continue;
            }
            let marker = bytes[i + 1];
            if (0xC0..=0xCF).contains(&marker) && marker != 0xC4 && marker != 0xC8 && marker != 0xCC {
                let height = u16::from_be_bytes(bytes[i + 5..i + 7].try_into().ok()?) as u32;
                let width = u16::from_be_bytes(bytes[i + 7..i + 9].try_into().ok()?) as u32;
                return Some((width, height));
            }
            let len = u16::from_be_bytes(bytes[i + 2..i + 4].try_into().ok()?) as usize;
            if len < 2 {
                return None;
            }
            i += 2 + len;
        }
        return None;
    }
    if bytes.len() > 30 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        if &bytes[12..16] == b"VP8X" {
            let width = 1 + u32::from_le_bytes([bytes[24], bytes[25], bytes[26], 0]);
            let height = 1 + u32::from_le_bytes([bytes[27], bytes[28], bytes[29], 0]);
            return Some((width, height));
        }
    }
    None
}

/// Minimal base64 encoder: no newline wrapping, standard alphabet.
pub fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((bytes.len() + 2) / 3 * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[(triple >> 18) as usize & 63] as char);
        out.push(TABLE[(triple >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            TABLE[(triple >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[triple as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

/// Minimal base64 decoder that tolerates data URLs and whitespace.
pub fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    let raw = input
        .rsplit(',')
        .next()
        .unwrap_or(input)
        .chars()
        .filter(|c| !c.is_whitespace());
    let mut out = Vec::new();
    let mut buffer: u32 = 0;
    let mut bits = 0;
    for ch in raw {
        let value = match ch {
            'A'..='Z' => ch as u32 - 'A' as u32,
            'a'..='z' => ch as u32 - 'a' as u32 + 26,
            '0'..='9' => ch as u32 - '0' as u32 + 52,
            '+' => 62,
            '/' => 63,
            '=' => break,
            _ => return Err("Invalid base64 image data".into()),
        };
        buffer = (buffer << 6) | value;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buffer >> bits) as u8);
        }
    }
    Ok(out)
}

pub(crate) fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    // A unique temp name, never one shared per target: two writers (a turn and
    // the sync engine, on different threads) would otherwise fill the same file
    // and the rename would commit whichever bytes landed last — a lost update
    // that put an older copy back on disk under a newer save.
    let tmp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4().simple()));
    fs::write(&tmp, bytes).map_err(|e| format!("write: {e}"))?;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("commit: {e}")
    })
}

/// The digest the account names a picture by. Computed when the picture is
/// stored, so a chat never has to be re-saved to learn it.
pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn sort_metas(metas: &mut [ChatMeta]) {
    metas.sort_by(|a, b| {
        b.pinned
            .cmp(&a.pinned)
            .then_with(|| b.pinned_at.unwrap_or(0).cmp(&a.pinned_at.unwrap_or(0)))
            .then_with(|| b.updated_at.cmp(&a.updated_at))
    });
}

fn snippet_around(content: &str, needle: &str, radius: usize) -> String {
    let lower = content.to_lowercase();
    let Some(pos) = lower.find(needle) else {
        return truncate(&plain_text(content), radius);
    };
    let start_byte = floor_char_boundary(content, pos.saturating_sub(radius / 2));
    let end_byte = ceil_char_boundary(content, (pos + needle.len() + radius / 2).min(content.len()));
    let slice = plain_text(&content[start_byte..end_byte]);
    let mut out = String::new();
    if start_byte > 0 {
        out.push('…');
    }
    out.push_str(&truncate(&slice, radius));
    if end_byte < content.len() {
        out.push('…');
    }
    out
}

/// Flattens markdown into a single readable line for search snippets.
pub(crate) fn plain_text(input: &str) -> String {
    let mut kept = String::with_capacity(input.len());
    let mut fenced = false;
    for line in input.lines() {
        if line.trim_start().starts_with("```") {
            fenced = !fenced;
            continue;
        }
        if fenced {
            continue;
        }
        kept.push_str(line);
        kept.push(' ');
    }
    let stripped: String = kept
        .chars()
        .map(|c| match c {
            '`' | '*' | '#' | '>' | '|' | '_' => ' ',
            other => other,
        })
        .collect();
    stripped.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn floor_char_boundary(s: &str, mut i: usize) -> usize {
    if i >= s.len() {
        return s.len();
    }
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

fn ceil_char_boundary(s: &str, mut i: usize) -> usize {
    if i >= s.len() {
        return s.len();
    }
    while i < s.len() && !s.is_char_boundary(i) {
        i += 1;
    }
    i
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 1x1 pixel PNG.
    const PNG: &[u8] = &[
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F,
        0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00,
        0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49,
        0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ];

    #[test]
    fn deleting_a_chat_takes_its_scratch_with_it() {
        let root = std::env::temp_dir().join(format!(
            "hook-delete-scratch-{}",
            uuid::Uuid::new_v4()
        ));
        let store = Store::new(root.clone()).unwrap();
        let mut chat = Chat::new();
        store.save(&mut chat).unwrap();
        let scratch = crate::scratch::chat_dir(&root, &chat.meta.id);
        std::fs::create_dir_all(scratch.join("files")).unwrap();
        std::fs::write(scratch.join("values.json"), b"{\"values\":{}}").unwrap();

        store.delete(&chat.meta.id).unwrap();

        assert!(!scratch.exists(), "a deleted conversation keeps no scratch");
        assert!(store.load(&chat.meta.id).is_err(), "a deleted chat leaves the list");
        assert!(store.list().unwrap().iter().all(|m| m.id != chat.meta.id));
        // ...and its scratch stays gone after it is restored.
        let meta = store.restore(&chat.meta.id).unwrap();
        assert_eq!(meta.id, chat.meta.id);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_save_cannot_un_name_a_chat() {
        // Two writers share one chat: the agent's `set_title` and the run's own
        // saves. The run holds a copy loaded before the title existed, so its
        // next save used to put `Untitled` back over the name already on screen.
        let root = std::env::temp_dir().join(format!("hook-title-{}", uuid::Uuid::new_v4()));
        let store = Store::new(root.clone()).unwrap();
        let mut chat = Chat::new();
        store.save(&mut chat).unwrap();
        chat.set_agent_title("Switching provider to OpenCode").unwrap();
        store.save(&mut chat).unwrap();

        let mut stale = chat.clone();
        stale.meta.title = DEFAULT_TITLE.to_string();
        stale
            .messages
            .push(Message::new("assistant", "a later reply", "complete"));
        store.save(&mut stale).unwrap();

        let reloaded = store.load(&chat.meta.id).unwrap();
        assert_eq!(reloaded.meta.title, "Switching provider to OpenCode");
        // The stale save is not refused: everything else it carried is written.
        assert!(reloaded
            .messages
            .iter()
            .any(|m| m.content == "a later reply"));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn two_writers_on_one_chat_both_land() {
        // The shape the bug took: a run appends its reply while a tool call
        // names the conversation. Each used to load, change and save its own
        // copy, so whichever saved second put the other writer's work back.
        //
        // One pass proves nothing - the window is sub-millisecond - so this is
        // a barrier and a few hundred rounds, which is also what makes it fail
        // again if the lock ever stops covering the whole cycle.
        let root = std::env::temp_dir().join(format!("hook-race-{}", uuid::Uuid::new_v4()));
        let store = std::sync::Arc::new(Store::new(root.clone()).unwrap());
        let mut chat = Chat::new();
        store.create(&mut chat).unwrap();
        let id = chat.meta.id.clone();

        for round in 0..60 {
            let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));

            let writing = {
                let store = std::sync::Arc::clone(&store);
                let barrier = std::sync::Arc::clone(&barrier);
                let id = id.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    store
                        .update(&id, |chat| {
                            chat.messages.push(Message::new(
                                "assistant",
                                &format!("reply {round}"),
                                "complete",
                            ));
                            chat.meta.updated_at = now_ms();
                        })
                        .unwrap();
                })
            };
            let naming = {
                let store = std::sync::Arc::clone(&store);
                let id = id.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    store
                        .update(&id, |chat| {
                            chat.meta.title = format!("Naming it {round}");
                            chat.meta.updated_at = now_ms();
                        })
                        .unwrap();
                })
            };
            writing.join().unwrap();
            naming.join().unwrap();

            let after = store.load(&id).unwrap();
            assert!(
                after.messages.iter().any(|m| m.content == format!("reply {round}")),
                "the reply of round {round} was lost"
            );
            assert_eq!(
                after.meta.title,
                format!("Naming it {round}"),
                "the name of round {round} was lost"
            );
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_title_from_the_agent_is_cleaned_and_can_change() {
        let mut chat = Chat::new();
        assert_eq!(chat.meta.title, DEFAULT_TITLE);
        chat.messages.push(Message::new("user", "why is my invoice total wrong", "complete"));
        // The model's own punctuation is not part of the name.
        assert_eq!(
            chat.set_agent_title("  \"Fixing the invoice total.\"  ").unwrap(),
            "Fixing the invoice total"
        );
        assert_eq!(chat.meta.title, "Fixing the invoice total");
        // The user asking for a different name is ordinary work, not a special
        // case: a second call replaces the title like the first one set it.
        assert_eq!(chat.set_agent_title("Invoice totals").unwrap(), "Invoice totals");
        assert_eq!(chat.meta.title, "Invoice totals");
        // A title is one line and it is bounded.
        let title = chat
            .set_agent_title(&format!("{}\nsecond line", "word ".repeat(40)))
            .unwrap();
        assert!(!title.contains('\n'));
        // `truncate` marks the cut with one ellipsis.
        assert!(title.chars().count() <= MAX_GENERATED_TITLE + 1);
        // An empty one is refused rather than becoming a blank row.
        assert!(chat.set_agent_title("   ").is_err());
        assert_ne!(chat.meta.title, DEFAULT_TITLE);
    }

    #[test]
    fn a_tool_call_reads_its_arguments_as_text_or_as_the_parsed_value() {
        // The desktop writes the provider's JSON text, and an older Hook Web
        // wrote the engine's parsed value. Both are the same call; neither may
        // make the chat unreadable.
        let call: ToolCallRecord = serde_json::from_value(serde_json::json!({
            "id": "call_1", "name": "execute_code",
            "arguments": { "machine": "Hook Web", "code": "1 + 1", "timeout": 10 }
        }))
        .expect("the parsed value a tab wrote");
        let parsed: serde_json::Value = serde_json::from_str(&call.arguments).unwrap();
        assert_eq!(parsed["machine"], "Hook Web");
        assert_eq!(parsed["code"], "1 + 1");

        let text: ToolCallRecord = serde_json::from_value(serde_json::json!({
            "id": "call_2", "name": "execute_code", "arguments": "{\"code\":\"2\"}"
        }))
        .unwrap();
        assert_eq!(text.arguments, "{\"code\":\"2\"}");

        // And it is stored back as text, never as the value.
        let written = serde_json::to_value(&call).unwrap();
        assert!(written["arguments"].is_string(), "{written}");

        // A whole chat the way an older Hook Web pushed it is still a chat
        // this desktop can read instead of a row the pull skips.
        let chat: Chat = serde_json::from_value(serde_json::json!({
            "meta": {
                "id": "chat_web_1", "title": "Untitled", "createdAt": 1, "updatedAt": 2,
                "pinned": false, "messageCount": 0, "preview": ""
            },
            "messages": [{
                "id": "m_1", "role": "assistant", "content": "", "createdAt": 3,
                "status": "complete",
                "toolCalls": [{
                    "id": "call_1", "name": "execute_code",
                    "arguments": { "machine": "Hook Web", "code": "1" }
                }]
            }]
        }))
        .expect("a tab-shaped chat");
        let read: serde_json::Value = serde_json::from_str(
            &chat.messages[0].tool_calls.as_ref().unwrap()[0].arguments,
        )
        .unwrap();
        assert_eq!(read["machine"], "Hook Web");
    }

    #[test]
    fn a_picture_records_its_digest_when_it_is_stored() {
        // The account names a picture by its digest. Learning it later meant
        // re-saving the chat mid-upload, which could undo a reply the turn had
        // just written.
        let root = std::env::temp_dir().join(format!("hook-digest-{}", uuid::Uuid::new_v4()));
        let store = Store::new(root.clone()).unwrap();
        let mut chat = Chat::new();
        store.save(&mut chat).unwrap();
        let attachment = store.save_image(&chat.meta.id, "image/png", PNG, 1, 1, Some("user")).unwrap();
        assert_eq!(
            attachment.sha256.as_deref(),
            Some(sha256_hex(PNG).as_str()),
            "the digest is known before the first push"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_copy_from_the_account_never_replaces_a_newer_one_here() {
        let root = std::env::temp_dir().join(format!("hook-stamp-{}", uuid::Uuid::new_v4()));
        let store = Store::new(root.clone()).unwrap();
        let mut chat = Chat::new();
        chat.messages.push(Message::new("user", "hello", "complete"));
        store.save(&mut chat).unwrap();
        let older = store.load(&chat.meta.id).unwrap();

        // The turn writes the reply after that copy was taken.
        let mut newer = store.load(&chat.meta.id).unwrap();
        newer.messages.push(Message::new("assistant", "the answer", "complete"));
        newer.meta.updated_at = older.meta.updated_at + 5_000;
        store.save(&mut newer).unwrap();

        // The account's snapshot is from before it.
        let mut stale = older.clone();
        assert!(!store.save_remote(&mut stale).unwrap(), "an older copy must not land");
        let kept = store.load(&chat.meta.id).unwrap();
        assert_eq!(kept.messages.len(), 2, "the reply is still there");

        // A copy the account made later does land.
        let mut fresher = older.clone();
        fresher.meta.updated_at = newer.meta.updated_at + 5_000;
        fresher.messages.push(Message::new("user", "from my laptop", "complete"));
        assert!(store.save_remote(&mut fresher).unwrap());
        let applied = store.load(&chat.meta.id).unwrap();
        assert_eq!(
            applied.messages.last().map(|message| message.content.as_str()),
            Some("from my laptop")
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_coding_chat_stays_on_this_computer() {
        let root = std::env::temp_dir().join(format!("hook-img-{}", uuid::Uuid::new_v4()));
        let store = Store::new(root.clone()).unwrap();
        let path = root.join("demo project");
        std::fs::create_dir_all(&path).unwrap();

        let mut chat = Chat::new_coding(&path);
        assert!(chat.meta.is_coding());
        assert!(chat.meta.is_local_only());
        // The folder is not the title: the agent names the conversation in its
        // first reply, and the folder stays in `projectPath` where the window
        // shows it.
        assert_eq!(chat.meta.title, DEFAULT_TITLE);
        assert!(chat.meta.project_path.as_deref().unwrap().ends_with("demo project"));
        store.save(&mut chat).unwrap();
        // Never queued for upload, so the account cannot be handed a folder
        // path and a session file that only exist here.
        assert!(store.dirty_ids().is_empty());

        // An ordinary chat still is.
        let mut ordinary = Chat::new();
        store.save(&mut ordinary).unwrap();
        assert_eq!(store.dirty_ids(), vec![ordinary.meta.id.clone()]);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_remote_stub_lists_a_chat_without_its_messages() {
        let root = std::env::temp_dir().join(format!("hook-stub-{}", uuid::Uuid::new_v4()));
        let store = Store::new(root.clone()).unwrap();
        let stub = ChatMeta {
            id: "remote-1".into(),
            title: "Fix the parser".into(),
            created_at: 1000,
            updated_at: 2000,
            pinned: false,
            pinned_at: None,
            message_count: 7,
            preview: String::new(),
            source: None,
            source_id: None,
            source_updated_at: None,
            kind: Some(KIND_CODING.into()),
            project_path: None,
            session_id: None,
            device_id: Some("studio".into()),
            device_name: Some("Studio Mac".into()),
            remote: true,
            stub_state: Some("running".into()),
            agent: None,
            model: None,
            thinking: None,
            lease_device: None,
            lease_epoch: None,
        };

        assert!(store.apply_stub(stub.clone()).unwrap());
        let chat = store.load("remote-1").unwrap();
        assert!(chat.messages.is_empty());
        assert_eq!(chat.meta.message_count, 7, "the stub keeps the host's count");
        assert!(chat.meta.remote);
        assert!(chat.meta.is_local_only());
        assert!(store.dirty_ids().is_empty(), "a cache never uploads");

        // A later stub updates the label and the state but keeps the messages
        // this device already fetched.
        let mut cache = chat;
        cache.messages.push(Message::new("user", "hello", "complete"));
        store.save_remote(&mut cache).unwrap();
        let mut next = stub;
        next.title = "Fix the parser again".into();
        next.message_count = 8;
        next.stub_state = Some("idle".into());
        assert!(store.apply_stub(next).unwrap());
        let after = store.load("remote-1").unwrap();
        assert_eq!(after.messages.len(), 1);
        assert_eq!(after.meta.title, "Fix the parser again");
        assert_eq!(after.meta.message_count, 8);
        assert_eq!(after.meta.stub_state.as_deref(), Some("idle"));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_local_coding_chat_is_never_turned_into_a_cache() {
        let root = std::env::temp_dir().join(format!("hook-stub-{}", uuid::Uuid::new_v4()));
        let store = Store::new(root.clone()).unwrap();
        let path = root.join("project");
        std::fs::create_dir_all(&path).unwrap();
        let mut own = Chat::new_coding(&path);
        own.meta.device_id = Some("this".into());
        own.meta.device_name = Some("This computer".into());
        assert!(own.meta.is_owned_coding("this"));
        assert!(!own.meta.is_owned_coding("other"));
        store.save(&mut own).unwrap();

        let mut stub = own.meta.clone();
        stub.remote = true;
        stub.device_id = Some("other".into());
        assert!(!store.apply_stub(stub).unwrap());
        assert!(!store.load(&own.meta.id).unwrap().meta.remote);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn base64_round_trips() {
        assert_eq!(base64_encode(b"a"), "YQ==");
        assert_eq!(base64_encode(b"ab"), "YWI=");
        assert_eq!(base64_encode(b"abc"), "YWJj");
        assert_eq!(base64_decode("YWJj").unwrap(), b"abc");
        assert_eq!(base64_decode("data:image/png;base64,YWI=").unwrap(), b"ab");
        assert!(base64_decode("!!!").is_err());
        assert_eq!(base64_decode(&base64_encode(PNG)).unwrap(), PNG);
    }

    #[test]
    fn image_size_reads_the_header() {
        assert_eq!(image_size(PNG), Some((1, 1)));
        assert_eq!(image_size(b"not an image"), None);
    }

    #[test]
    fn images_are_stored_and_read_back() {
        let root = std::env::temp_dir().join(format!("hook-img-{}", uuid::Uuid::new_v4()));
        let store = Store::new(root.clone()).unwrap();
        let mut chat = Chat::new();
        let id = chat.meta.id.clone();

        let attachment = store
            .save_image(&id, "image/png", PNG, 1, 1, Some("user"))
            .unwrap();
        assert!(attachment.file.ends_with(".png"));
        assert_eq!(attachment.bytes as usize, PNG.len());

        let data_url = store.read_image(&id, &attachment.id).unwrap();
        assert!(data_url.starts_with("data:image/png;base64,"));

        chat.messages.push(Message::new("user", "look", "complete"));
        chat.messages[0].attachments.push(attachment.clone());
        store.save(&mut chat).unwrap();

        let reloaded = store.load(&id).unwrap();
        assert_eq!(reloaded.messages[0].attachments.len(), 1);
        assert_eq!(reloaded.messages[0].attachments[0].id, attachment.id);

        // Unknown ids and refused inputs never guess.
        assert!(store.read_image(&id, "img_nope").is_err());
        assert!(store.save_image("../escape", "image/png", PNG, 1, 1, None).is_err());
        assert!(store.save_image(&id, "image/png", b"not a picture", 1, 1, None).is_err());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_picture_is_one_file_however_many_chats_show_it() {
        let root = std::env::temp_dir().join(format!("hook-img-one-{}", uuid::Uuid::new_v4()));
        let store = Store::new(root.clone()).unwrap();
        let first = Chat::new();
        let second = Chat::new();

        let a = store.save_image(&first.meta.id, "image/png", PNG, 1, 1, Some("user")).unwrap();
        let b = store.save_image(&second.meta.id, "image/png", PNG, 1, 1, Some("user")).unwrap();
        // The id is the picture: two conversations showing the same bytes is one
        // picture, not two copies of it.
        assert_eq!(a.id, b.id);
        assert!(a.id.starts_with(crate::pictures::PREFIX));
        assert!(store.pictures().has(&a.id));
        assert_eq!(store.image_file(&second.meta.id, &b.id).unwrap(), store.image_file(&first.meta.id, &a.id).unwrap());

        let _ = std::fs::remove_dir_all(&root);
    }


    #[test]
    fn a_chat_opens_on_its_newest_page_and_pages_backwards() {
        let root = std::env::temp_dir().join(format!("hook-tail-{}", uuid::Uuid::new_v4()));
        let store = Store::new(root.clone()).unwrap();
        let mut chat = Chat::new();
        for index in 0..60 {
            chat.messages
                .push(Message::new("user", &format!("message {index}"), "complete"));
        }
        store.save(&mut chat).unwrap();
        let id = chat.meta.id.clone();

        let view = store.tail(&id, 30).unwrap();
        assert_eq!(view.messages.len(), 30);
        assert_eq!(view.messages[0].content, "message 30");
        assert_eq!(view.messages[29].content, "message 59");
        assert!(view.has_more_before);
        assert!(view.ordered);

        let page = store
            .page_before(&id, &view.messages[0].id, 30)
            .unwrap()
            .unwrap();
        assert!(page.complete);
        assert_eq!(page.messages.len(), 30);
        assert_eq!(page.messages[0].content, "message 0");
        assert!(!page.has_more_before);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_partly_loaded_chat_keeps_its_unloaded_rows_in_place() {
        let root = std::env::temp_dir().join(format!("hook-partial-{}", uuid::Uuid::new_v4()));
        let store = Store::new(root.clone()).unwrap();
        let id = "chat-partial";
        let meta = ChatMeta {
            id: id.into(),
            title: "Partial".into(),
            created_at: 1,
            updated_at: 1,
            pinned: false,
            pinned_at: None,
            message_count: 10,
            preview: String::new(),
            source: None,
            source_id: None,
            source_updated_at: None,
            kind: None,
            project_path: None,
            session_id: None,
            device_id: None,
            device_name: None,
            remote: false,
            stub_state: None,
            agent: None,
            model: None,
            thinking: None,
            lease_device: None,
            lease_epoch: None,
        };
        let order: Vec<String> = (0..10).map(|index| format!("m{index}")).collect();
        let tail_rows: Vec<Message> = (7..10)
            .map(|index| {
                let mut message = Message::new("user", &format!("tail {index}"), "complete");
                message.id = format!("m{index}");
                message
            })
            .collect();
        let outcome = store
            .apply_window(id, Some(&meta), 3, 2, &order, &tail_rows)
            .unwrap();
        assert!(outcome.changed);
        assert!(!store.is_complete(id));
        let view = store.tail(id, 30).unwrap();
        assert_eq!(view.messages.len(), 3);
        assert!(view.has_more_before);
        assert!(store.page_before(id, "m7", 30).unwrap().unwrap().complete == false);

        // A change on the loaded window (a new reply) keeps the rows this
        // machine never fetched in their place in the order.
        let mut reply = Message::new("assistant", "new reply", "complete");
        reply.id = "m-new".into();
        store
            .update(id, |chat| {
                chat.messages.push(reply);
            })
            .unwrap();
        let order_now = store.order(id).unwrap();
        assert_eq!(order_now.len(), 11);
        assert_eq!(order_now[0], "m0");
        assert_eq!(order_now[9], "m9");
        assert_eq!(order_now[10], "m-new");
        assert!(!store.is_complete(id));

        // Filling the gap makes it complete and load() whole. The page's
        // event names the chat's whole order: a window drawing the newest
        // rows has to put the page above them, not after them.
        let events: std::sync::Arc<std::sync::Mutex<Vec<serde_json::Value>>> =
            std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = events.clone();
        store.on_change(std::sync::Arc::new(move |event, payload| {
            if event == "hook://chat-rows" {
                sink.lock().unwrap().push(payload);
            }
        }));
        let older: Vec<Message> = (0..7)
            .map(|index| {
                let mut message = Message::new("user", &format!("message {index}"), "complete");
                message.id = format!("m{index}");
                message
            })
            .collect();
        store.apply_page(id, &older).unwrap();
        assert!(store.is_complete(id));
        assert_eq!(store.load(id).unwrap().messages.len(), 11);
        let emitted = events.lock().unwrap();
        let page_event = emitted.last().expect("the page was announced");
        assert_eq!(page_event["rows"].as_array().unwrap().len(), 7);
        let announced_order: Vec<String> = serde_json::from_value(page_event["order"].clone()).unwrap();
        assert_eq!(announced_order, order_now, "the whole order travels with the page");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn the_push_payload_carries_only_what_changed() {
        let root = std::env::temp_dir().join(format!("hook-push-{}", uuid::Uuid::new_v4()));
        let store = Store::new(root.clone()).unwrap();
        let mut chat = Chat::new();
        let mut first = Message::new("user", "hello", "complete");
        first.id = "m1".into();
        chat.messages.push(first);
        store.save(&mut chat).unwrap();
        let id = chat.meta.id.clone();

        let sent = store.push_payload(&id).unwrap().expect("a new chat has all of it to send");
        assert_eq!(sent.rows.len(), 1);
        assert!(sent.order.is_some(), "a new chat sends its order too");
        assert_eq!(sent.base_rev, 0);
        store.clear_sent(&sent).unwrap();
        store.set_rev(&id, 1, 1).unwrap();
        assert!(store.push_payload(&id).unwrap().is_none());

        // One edited row: only that row, no order.
        store
            .update_message(&id, "m1", |message| message.content = "edited".into())
            .unwrap();
        let sent = store.push_payload(&id).unwrap().unwrap();
        assert_eq!(sent.rows.len(), 1);
        assert_eq!(sent.rows[0].0, "m1");
        assert!(sent.order.is_none());
        assert!(sent.removed.is_empty());
        assert_eq!(sent.base_rev, 1);
        assert_eq!(sent.base_order_rev, 1);
        store.clear_sent(&sent).unwrap();
        store.set_rev(&id, 2, 1).unwrap();

        // A rename: the meta alone, not a single row.
        store
            .update_meta(&id, |meta| {
                meta.title = "Named".into();
                meta.updated_at += 1;
            })
            .unwrap();
        let sent = store.push_payload(&id).unwrap().unwrap();
        assert!(sent.rows.is_empty());
        assert!(sent.order.is_none());
        assert!(sent.removed.is_empty());
        assert_eq!(sent.meta.title, "Named");
        store.clear_sent(&sent).unwrap();
        store.set_rev(&id, 3, 1).unwrap();

        // A removed row is a tombstone; removing one more queues the tombstone,
        // not the whole chat.
        let mut extra = Message::new("assistant", "second", "complete");
        extra.id = "m2".into();
        store.append_message(&id, &extra).unwrap();
        let sent = store.push_payload(&id).unwrap().unwrap();
        assert_eq!(sent.rows.len(), 1, "only the row just appended");
        store.clear_sent(&sent).unwrap();
        store.set_rev(&id, 4, 2).unwrap();
        store
            .update(&id, |chat| {
                chat.messages.retain(|message| message.id != "m2");
            })
            .unwrap();
        let sent = store.push_payload(&id).unwrap().unwrap();
        assert_eq!(sent.removed, vec!["m2".to_string()]);
        assert!(sent.rows.is_empty());
        assert!(sent.order.is_some());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn the_change_log_keeps_the_payloads_the_row_events_carry() {
        let root = std::env::temp_dir().join(format!("hook-log-{}", uuid::Uuid::new_v4()));
        let store = Store::new(root.clone()).unwrap();
        let mut chat = Chat::new();
        let mut first = Message::new("user", "hello", "complete");
        first.id = "m1".into();
        chat.messages.push(first);
        store.create(&mut chat).unwrap();
        let id = chat.meta.id.clone();
        let head = store.change_head(&id);
        assert!(head >= 1, "creating the chat logged its rows");
        let (events, next, truncated) = store.changes_since(&id, head);
        assert!(events.is_empty());
        assert_eq!(next, head);
        assert!(!truncated);

        store
            .update_message(&id, "m1", |message| message.content = "edited".into())
            .unwrap();
        let (events, next, truncated) = store.changes_since(&id, head);
        assert!(!truncated);
        assert_eq!(events.len(), 1);
        assert!(next > head);
        assert_eq!(events[0]["chatId"], id.as_str());
        assert_eq!(events[0]["rows"][0]["id"], "m1");
        assert_eq!(events[0]["rows"][0]["content"], "edited");
        let _ = std::fs::remove_dir_all(&root);
    }

}