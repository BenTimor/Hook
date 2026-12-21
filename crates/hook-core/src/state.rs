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
    /// Scanned ChatGPT / Claude exports, kept between the preview and the
    /// confirmation so a large archive is parsed once.
    pub imports: Arc<crate::import::Importer>,
    /// Hook Workspace's data, reached over the account API. Shared with the
    /// chat agent's tools, which work without Workspace installed.
    pub workspace: Arc<crate::workspace::WorkspaceClient>,
    /// What the user is looking at, written by the product's window. Ephemeral:
    /// it rides on the next request only, and is never stored in a chat.
    pub context: Arc<Mutex<Option<String>>>,
    /// The band of the window each conversation was last reminded at, so the
    /// "you may fold this yourself" line appears once per 20% instead of on
    /// every request. Memory only: it is a reminder, and a restart that forgets
    /// it costs one extra line.
    pub compact_reminded: Arc<Mutex<HashMap<String, u8>>>,
    /// The queue this machine's Hook Browser polls for page work
    /// (`browser.rs`). A task is a tool waiting on a tab; the answer is the
    /// page's text. Empty on a product with no browser.
    pub browser: Arc<crate::browser::BrowserTasks>,
    /// Which product this backend is serving (see `Product`).
    pub product: crate::Product,
    /// What this product's chat agent may do (see `Capabilities`).
    pub capabilities: crate::Capabilities,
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

    /// The live context block, if the product set one.
    pub fn chat_context(&self) -> Option<String> {
        lock(&self.context).clone()
    }

    /// Sets the trailing context frame (the browser's active tab, Workspace's
    /// board). Trimmed and capped: it is appended to every turn, so it must not
    /// be able to eat the prompt.
    pub fn set_chat_context(&self, context: &str) {
        let trimmed = context.trim();
        let value = if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.chars().take(4000).collect::<String>())
        };
        *lock(&self.context) = value;
    }
}
