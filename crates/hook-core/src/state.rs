//! What every part of the backend shares.
//!
//! `AppState` lives here rather than in `commands.rs` because it is not an IPC
//! concept: the sync engine, the relay, the turn, the coding-agent supervisor
//! and the browser channel all hold it. `commands.rs` is one of its clients (and
//! the only Tauri-typed one), which is why the state cannot live there once the
//! host binary has to build one without a window.
//!
//! It holds no `AppHandle`. A product says what happened through
//! `events::EventSink`, and that is the whole of what the backend needs from a
//! window.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};

use crate::subagents::SubAgentManager;
use crate::auth::AuthStore;
use crate::config;
use crate::events::EventSink;
use crate::preview::PreviewManager;
use crate::projects::ProjectsStore;
use crate::provider::{self, CancelToken};
use crate::settings::SettingsStore;
use crate::store::Store;
use crate::turn::{self, TurnState};

pub struct AppState {
    /// Where this process says what happened: a Tauri window, or nothing.
    pub events: Arc<dyn EventSink>,
    pub store: Arc<Store>,
    /// What a conversation keeps between its own scripts, and the folder for
    /// its working files (`scratch.rs`). Device-local and unsynced, like `cwd`.
    pub scratch: Arc<crate::scratch::ScratchStore>,
    pub settings: Arc<SettingsStore>,
    /// Installed extensions and their sandboxed runtimes.
    pub extensions: Arc<crate::extensions::ExtensionManager>,
    pub projects: Arc<ProjectsStore>,
    /// What the chat agent remembers between conversations. Shared by both
    /// products: it lives beside the account file, not beside the chats.
    pub memory: Arc<crate::memory::MemoryStore>,
    /// The sub-agents this process is running. Their conversations live in the
    /// store; this only holds the live waits and the parent wakes.
    pub subagents: Arc<SubAgentManager>,
    /// Scripts a conversation moved to the background (jobs.rs): running on
    /// this process, visible in the window and reachable from `jobs.*`.
    pub jobs: Arc<crate::jobs::JobBoard>,
    /// Cleanup code a turn registered (cleanup.rs), kept until the turn ends
    /// and the machine runs it, and on disk so a quit before it ran is
    /// recovered at the next start.
    pub cleanup: Arc<crate::cleanup::CleanupBoard>,
    /// The steering channel of each chat whose turn is running right now: the
    /// inbox a new message is pushed into, and the ids of the messages written
    /// into the chat while it runs. Present only while a turn runs.
    pub steers: Arc<Mutex<HashMap<String, TurnSteer>>>,
    pub preview: Arc<PreviewManager>,
    pub streams: Arc<Mutex<HashMap<String, CancelToken>>>,
    pub turns: TurnState,
    /// The questions an agent is blocked on right now. A question is a message
    /// in the chat; this is the parked tool call waiting for its answer, and it
    /// is the only place an answer can be delivered — see `question.rs`.
    pub questions: Arc<crate::question::QuestionDesk>,
    /// The compiled-in harness config (provider, model, auth origin).
    pub cfg: Arc<config::HarnessConfig>,
    /// The signed-in account and its API token.
    pub auth: Arc<AuthStore>,
    /// Background conversation and project sync.
    pub sync: Arc<crate::sync::SyncEngine>,
    /// The loopback surface Hook Browser reads (channel.rs).
    pub channel: Arc<crate::channel::Channel>,
    /// The live account connection: presence, remote commands and chat fan-out.
    pub relay: Arc<crate::relay::RelayClient>,
    /// Chats a controller is driving on this machine. Their live turn and agent
    /// events are mirrored to the relay; a chat used only here never leaves the
    /// process.
    pub remote_chats: Arc<Mutex<HashSet<String>>>,
    /// Chats whose turn this process is running under a lease the relay granted
    /// it. What they write is mirrored too, whichever product this is: a phone
    /// running the turn of a message written on it is no less a turn the other
    /// devices watching the chat should see.
    pub leased_chats: Arc<Mutex<HashSet<String>>>,
    /// Deltas waiting for the next relay frame of a chat this machine hosts.
    /// Coalesced so a fast model cannot outrun the relay's frame budget.
    pub mirror: turn::MirrorState,
    /// What each model's `/models` card said — whether it reads pictures, and the
    /// window it has — one answer per endpoint and model, because a conversation
    /// on a vision model and one on a text-only model share this process
    /// (`provider::ModelCards`).
    pub cards: Arc<provider::ModelCards>,
    /// Set when the endpoint refused a context frame sent as a trailing
    /// `system` message, so later turns send it as `user` instead. A card can
    /// promise more than the endpoint delivers; so can a config.
    pub context_role_off: Arc<std::sync::atomic::AtomicBool>,
    /// Whether this process reported its one launch analytics event
    /// (`analytics::app_opened`). A launch that starts on the signed-out login
    /// screen owes it until a sign-in or a local choice gives it an identity.
    pub app_opened_reported: std::sync::atomic::AtomicBool,
    /// When this process reported its launch event: a phone window's first
    /// resume right after boot belongs to that launch, not to a return visit.
    pub app_opened_at: std::sync::Mutex<Option<std::time::Instant>>,
    /// Scanned ChatGPT / Claude exports, kept between the preview and the
    /// confirmation so a large archive is parsed once.
    pub imports: Arc<crate::import::Importer>,
    /// Hook Workspace's data, reached over the account API. Shared with the
    /// chat agent's tools, which work without Workspace installed.
    pub workspace: Arc<crate::workspace::WorkspaceClient>,
    /// What the user is looking at, as the product's own window last said
    /// through the `set_chat_context` command (Workspace's board, an open
    /// document). Ephemeral: it rides on the next request sent from that window,
    /// and is never stored in a chat. Only a window writes it — the browser's
    /// dock sends its context with the message instead (`turn_context`), so a
    /// dock send can never leave its frame behind in this window's turns.
    pub context: Arc<Mutex<Option<String>>>,
    /// The context that belongs to the next turn of each chat, put there by the
    /// send that asked for that turn (Hook Browser's dock: the active tab; a
    /// window sending with its own context: the same text as `context`). Taken
    /// by the turn when it starts, so it lives for exactly one request and
    /// dies with the message it came with. Memory only, never synced: it
    /// describes a window on this computer.
    pub turn_context: TurnContexts,
    /// The chats whose next turn continues an interrupted reply. Set by
    /// `turn::continue_chat`, taken by the turn that actually runs — the frame
    /// that tells the model where it stopped is written by that machine and by
    /// no other (see `PendingContinues`).
    pub continues: PendingContinues,
    /// The queue this machine's Hook Browser polls for page work
    /// (`browser.rs`). A task is a tool waiting on a tab; the answer is the
    /// page's text. Empty on a product with no browser.
    pub browser: Arc<crate::browser::BrowserTasks>,
    /// Which product this backend is serving (see `Product`).
    pub product: crate::Product,
    /// What this product's chat agent may do (see `Capabilities`).
    pub capabilities: crate::Capabilities,
    /// This process launch's own id (one random uuid per boot). The account's
    /// device id names the computer; every product on it shares that. This is
    /// what tells the processes apart: a turn's lease belongs to the pair
    /// (device, instance), so Hook in the tray and Hook Browser's host on the
    /// same computer are two owners, and a Stop or a message meant for the
    /// process running a turn can name it. Sent in the relay's `hello`.
    pub instance_id: String,
}

/// One running turn's way in: where a message that arrives mid-turn goes, and
/// the row ids of everything written into the chat while the turn ran, so the
/// next checkpoint puts each of them where the reader saw it.
#[derive(Clone)]
pub struct TurnSteer {
    pub steer: hook_engine::SteerHandle,
    pub mid: Arc<Mutex<Vec<String>>>,
}

/// A poisoned lock is a bug, not a reason to stop working: the state behind it
/// is still readable, and refusing every later request would be worse.
pub(crate) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Drop everything that belonged to the signed-in account: live coding agents,
/// in-flight chat streams and the preview server. Used when the token is revoked
/// server-side or the user signs out.
pub(crate) fn revoke_local(state: &AppState) {
    crate::subagents::kill_all(state);
    crate::jobs::cancel_all(state);
    state.preview.stop();
    state.relay.disconnect();
    for token in lock(&state.streams).values() {
        token.cancel();
    }
    lock(&state.streams).clear();
}

impl AppState {
    /// Advanced mode: the account's answer, and this device's only when the
    /// account has none (a signed-out window, or a server that never sent it).
    /// One definition, because the Settings sheet, the slash commands and every
    /// dock ask the same question.
    /// The model one conversation answers with: its own choice, else this
    /// computer's (`Settings::model`). `None` means the default — the first
    /// personal endpoint if there is one, else whatever Hook's build serves.
    pub fn model_for(&self, chat_id: &str) -> Option<String> {
        let chosen = self
            .store
            .load(chat_id)
            .ok()
            .and_then(|chat| chat.meta.model);
        chosen.or_else(|| self.settings.model())
    }

    /// The thinking level a conversation asks for.
    ///
    /// `None` in the simple view on purpose: the control that writes this lives
    /// behind advanced mode, and a person who never opened it gets the model's
    /// own default. A chat that keeps a level from an earlier advanced session
    /// simply stops asking for it when the switch goes off.
    pub fn thinking_for(&self, chat_id: &str) -> Option<String> {
        if !self.advanced_mode() {
            return None;
        }
        let chosen = self
            .store
            .load(chat_id)
            .ok()
            .and_then(|chat| chat.meta.thinking);
        chosen.or_else(|| self.settings.thinking())
    }

    pub fn advanced_mode(&self) -> bool {
        self.auth
            .advanced_mode()
            .unwrap_or_else(|| self.settings.advanced_mode())
    }

    /// How this window folds long conversations: the account's answer, field by
    /// field, and this product's own where the account has none. One answer for
    /// every caller — the turn, `/compact`, the agent's own `context.compact` and
    /// the Settings sheet — so a switch can never disagree with the mechanism it
    /// is drawn for.
    pub fn compact_preferences(&self) -> crate::compact::Preference {
        let local = self.settings.compact_preferences();
        let account = self.auth.compact_preferences();
        crate::compact::Preference {
            auto: account.auto.or(local.auto),
            at_percent: account.at_percent.or(local.at_percent),
            self_compact: account.self_compact.or(local.self_compact),
        }
    }

    /// The compaction rules this conversation obeys right now: its model's window
    /// and whether that model is the person's own endpoint, resolved the way a
    /// turn resolves them. Used by the paths that fold outside a turn — `/compact`
    /// and the agent's own `context.compact` — so the cut and the threshold are
    /// the ones the next turn will use.
    pub fn compact_rules(&self, chat_id: &str) -> crate::compact::Rules {
        let target = self.target_for(chat_id);
        let cfg = target
            .as_ref()
            .map(|target| &target.cfg)
            .unwrap_or(&self.cfg);
        let card = self.cards.window(&provider::ModelKey::of(cfg));
        crate::compact::Rules::resolve(cfg, self.compact_preferences(), card)
    }

    /// Where this conversation's messages go, resolved the way a turn resolves
    /// it. A tool that runs outside the turn (the `pictures` family, a picture
    /// handed to a directly-driven agent) needs the same answer, and it belongs
    /// to the chat's model, not to the process.
    pub fn target_for(&self, chat_id: &str) -> Option<provider::ProviderTarget> {
        provider::ProviderTarget::resolve_for(
            &self.cfg,
            &self.settings.providers(),
            self.auth.token(),
            self.model_for(chat_id).as_deref(),
        )
        .ok()
    }

    /// Whether the model this conversation answers with can be handed a picture.
    pub fn sees_images(&self, chat_id: &str) -> bool {
        self.target_for(chat_id)
            .map(|target| self.cards.sees(&provider::ModelKey::of(&target.cfg)))
            .unwrap_or(false)
    }

    /// The live context block the product's window set, if any.
    pub fn chat_context(&self) -> Option<String> {
        lock(&self.context).clone()
    }

    /// Sets the window's context block (Workspace's board, an open document).
    /// Trimmed and capped: it is appended to the turns sent from this window,
    /// so it must not be able to eat the prompt. The browser channel never
    /// calls this: a dock message carries its own context to its own turn.
    pub fn set_chat_context(&self, context: &str) {
        *lock(&self.context) = normalize_context(context);
    }

    /// Records (or, for `None`, clears) the context for the next turn of one
    /// chat: what the message that asked for it was sent with.
    pub fn set_turn_context(&self, chat_id: &str, context: Option<&str>) {
        self.turn_context.set(chat_id, context);
    }

    /// The context recorded for the next turn of this chat, if one was.
    pub fn take_turn_context(&self, chat_id: &str) -> Option<String> {
        self.turn_context.take(chat_id)
    }

    /// Say that this chat's next turn continues an interrupted reply.
    pub fn set_continue_pending(&self, chat_id: &str) {
        self.continues.set(chat_id);
    }

    /// Whether the turn starting now is the continue of an interrupted reply —
    /// and so the one that has to write the frame. Taken, so it is used once.
    pub fn take_continue_pending(&self, chat_id: &str) -> bool {
        self.continues.take(chat_id)
    }
}

/// Chats whose next turn continues an interrupted reply, one entry per chat.
///
/// `turn::continue_chat` only records the intention. The frame that tells the
/// model where its reply stopped — `turn::continue_frame` — is written by the
/// machine that runs the turn, once the turn holds the chat (a lease it was
/// granted, or no lease at all). A machine that stands down for another
/// machine's lease never writes it, so a continue that could not run here
/// leaves the conversation exactly as it found it: no frame in the history, and
/// nothing to push to the other devices.
#[derive(Default)]
pub struct PendingContinues {
    chats: Mutex<HashSet<String>>,
}

impl PendingContinues {
    pub(crate) fn set(&self, chat_id: &str) {
        lock(&self.chats).insert(chat_id.to_string());
    }

    pub(crate) fn take(&self, chat_id: &str) -> bool {
        lock(&self.chats).remove(chat_id)
    }

    pub fn clear(&self) {
        lock(&self.chats).clear();
    }
}

/// Trimmed, capped, empty-is-none: one definition for every context block,
/// whether it is a window's or a message's.
fn normalize_context(context: &str) -> Option<String> {
    let trimmed = context.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.chars().take(4000).collect::<String>())
    }
}

/// Context waiting for the turn of each chat, one entry per chat, from the send
/// that requested that turn until the turn reads it.
///
/// A single process-wide slot used to hold this, and the browser dock wrote it
/// through the same setter as a product window: after a dock send the frame
/// stayed set, so every later message from the desktop window carried a stale
/// "Browser: Hook Browser" tab it had never looked at. A context now belongs to
/// a chat's next turn and is taken when that turn starts; a send without a
/// context clears whatever was waiting for that chat.
#[derive(Default)]
pub struct TurnContexts {
    by_chat: Mutex<HashMap<String, String>>,
}

impl TurnContexts {
    pub(crate) fn set(&self, chat_id: &str, context: Option<&str>) {
        let value = context.and_then(normalize_context);
        let mut by_chat = lock(&self.by_chat);
        match value {
            Some(value) => {
                by_chat.insert(chat_id.to_string(), value);
            }
            None => {
                by_chat.remove(chat_id);
            }
        }
    }

    pub(crate) fn take(&self, chat_id: &str) -> Option<String> {
        lock(&self.by_chat).remove(chat_id)
    }

    pub fn clear(&self) {
        lock(&self.by_chat).clear();
    }
}

/// A backend for unit tests: the real stores on a fresh folder, no window, no
/// relay connection and no background work started. Enough for the pieces that
/// read state: a lease, a steer, a turn's busy flag, a stop.
#[cfg(test)]
pub(crate) fn test_state(tag: &str) -> Arc<AppState> {
    let data_dir = std::env::temp_dir().join(format!(
        "hook-state-{tag}-{}",
        uuid::Uuid::new_v4()
    ));
    test_state_at(&data_dir)
}

/// The same backend on a folder the caller chose: the restart tests point a
/// second state at the folder the first one wrote.
#[cfg(test)]
pub(crate) fn test_state_at(data_folder: &std::path::Path) -> Arc<AppState> {
    let data_dir = data_folder.to_path_buf();
    let shared = data_dir.join("shared");
    let _ = std::fs::create_dir_all(&shared);
    let store = Arc::new(Store::new(data_dir.clone()).expect("a test store"));
    let settings = Arc::new(SettingsStore::new(&data_dir));
    let extensions = Arc::new(crate::extensions::ExtensionManager::new(&data_dir));
    let projects = Arc::new(ProjectsStore::new(&data_dir));
    let cfg = Arc::new(config::get().expect("harness.config.toml").clone());
    let memory = Arc::new(crate::memory::MemoryStore::new(
        &data_dir,
        Some(shared.clone()),
        cfg.memory.clone(),
    ));
    let auth = Arc::new(AuthStore::new(
        &data_dir,
        Some(shared),
        &cfg.auth.base_url,
        false,
        "",
    ));
    let emit: crate::relay::Emitter = Arc::new(|_, _| {});
    let relay = Arc::new(crate::relay::RelayClient::new(emit));
    let sync_emit: crate::sync::Emitter = Arc::new(|_, _| {});
    let sync = Arc::new(crate::sync::SyncEngine::new(
        sync_emit,
        &data_dir,
        auth.clone(),
        store.clone(),
        projects.clone(),
        settings.clone(),
        memory.clone(),
        None,
    ));
    let preview_emit: crate::preview::Emitter = Arc::new(|_| {});
    let workspace = Arc::new(crate::workspace::WorkspaceClient::new(&cfg, auth.clone()));
    Arc::new(AppState {
        events: Arc::new(crate::events::NoopSink),
        store,
        scratch: Arc::new(crate::scratch::ScratchStore::new(data_dir.clone())),
        settings,
        extensions,
        projects,
        memory,
        subagents: Arc::new(SubAgentManager::default()),
        jobs: Arc::new(crate::jobs::JobBoard::default()),
        cleanup: Arc::new(crate::cleanup::CleanupBoard::new(&data_dir)),
        steers: Arc::new(Mutex::new(HashMap::new())),
        preview: Arc::new(PreviewManager::new(preview_emit)),
        streams: Arc::new(Mutex::new(HashMap::new())),
        turns: TurnState::default(),
        questions: Arc::new(crate::question::QuestionDesk::new()),
        cfg,
        auth,
        sync,
        channel: Arc::new(crate::channel::Channel::new()),
        relay,
        remote_chats: Arc::new(Mutex::new(HashSet::new())),
        leased_chats: Arc::new(Mutex::new(HashSet::new())),
        mirror: Default::default(),
        cards: Arc::new(Default::default()),
        context_role_off: Arc::new(Default::default()),
        app_opened_reported: Default::default(),
        app_opened_at: Mutex::new(None),
        imports: Arc::new(crate::import::Importer::new()),
        workspace,
        context: Arc::new(Mutex::new(None)),
        turn_context: Default::default(),
        continues: Default::default(),
        browser: Arc::new(crate::browser::BrowserTasks::new()),
        product: crate::Product::Chat,
        capabilities: crate::Capabilities::chat(),
        instance_id: uuid::Uuid::new_v4().to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const BROWSER: &str = "Browser: Hook Browser\nTab: 1 of 1\nTitle: hookcode.io";

    #[test]
    fn a_context_is_trimmed_capped_and_empty_is_none() {
        assert_eq!(normalize_context("  "), None);
        assert_eq!(normalize_context("  the board  ").as_deref(), Some("the board"));
        assert_eq!(normalize_context(&"x".repeat(5000)).unwrap().chars().count(), 4000);
    }

    #[test]
    fn a_turn_context_is_used_once_and_only_by_its_own_chat() {
        let turn = TurnContexts::default();
        turn.set("chat-a", Some(BROWSER));
        assert_eq!(turn.take("chat-b"), None, "another chat never sees it");
        assert_eq!(turn.take("chat-a").as_deref(), Some(BROWSER));
        assert_eq!(turn.take("chat-a"), None, "the next turn has none of it");
    }

    #[test]
    fn a_desktop_send_leaves_no_browser_frame_behind() {
        let turn = TurnContexts::default();
        // The dock sends with the browser frame: it rides on that message's turn.
        turn.set("chat-a", Some(BROWSER));
        // The desktop window sends with no context (it never set one): the send
        // clears whatever an earlier message left for this chat.
        turn.set("chat-a", None);
        assert_eq!(turn.take("chat-a"), None);
        // And the window's own persistent slot is a separate thing entirely:
        // nothing a dock send does reaches it.
    }

    #[test]
    fn a_pending_continue_is_taken_once_and_only_by_its_own_chat() {
        let continues = PendingContinues::default();
        continues.set("chat-a");
        assert!(!continues.take("chat-b"), "another chat never sees it");
        assert!(continues.take("chat-a"), "the turn that runs takes it");
        assert!(!continues.take("chat-a"), "the turn after it is not a continue");
        continues.set("chat-b");
        continues.clear();
        assert!(!continues.take("chat-b"), "a cleared continue is gone");
    }
}
