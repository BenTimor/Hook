//! Two-way sync of conversations and project metadata.
//!
//! Everything here runs in the background for an account that may sync: a paid
//! plan whose account-wide switch is on. A free account, or one that switched
//! sync off, still has its ownership settled — so the next account cannot
//! inherit its chats — but sends nothing. There is no button: a cycle pulls
//! changes, pushes local ones, and lets the server merge them. Code is not in this module — that is real git, driven by the agents
//! and prepared here (repository, remote, first snapshot, first pull).
//!
//! Order matters. Pushing before pulling means the server always sees a
//! device's latest version and can merge it with the other devices' versions;
//! applying the result afterwards makes every machine converge. A chat that is
//! streaming locally is never pushed or overwritten: its turn finishes first.
//!
//! State lives in `sync.json` (owner, cursor, pending ids). The cursor is the
//! account's monotonic sequence, so one integer describes what this device has
//! seen. The merge itself happens once, on the server (`server/sync.mjs`).

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::Notify;

use crate::auth::AuthStore;
use crate::git::{self, GitRuntime};
use crate::memory::{Entry, MemoryStore};
use crate::projects::ProjectsStore;
use crate::settings::SettingsStore;
use crate::store::{now_ms, sha256_hex, ChatMeta, ChatPage, Message, Store};

const CYCLE: Duration = Duration::from_secs(15);
const MAX_BACKOFF: Duration = Duration::from_secs(120);
/// How often the account itself is checked while the app is running. A plan
/// change or a sync switch flipped in another product must reach this window
/// without a restart; a minute is soon enough for both.
const ACCOUNT_CHECK: Duration = Duration::from_secs(60);
const MAX_BATCH: usize = 10;
const MAX_BATCH_BYTES: usize = 8 * 1024 * 1024;
const MAX_PREPARED_PER_CYCLE: usize = 3;
const MEDIA_MEMORY: usize = 2000;
/// How many messages an opening window carries (the thread's first page).
const TAIL: usize = 30;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// One endpoint from `GET /api/provider/secret`. `None` when the answer is not
/// shaped like one, which is what an older account service sends.
fn provider_from(value: &serde_json::Value) -> Option<crate::settings::CustomProvider> {
    Some(crate::settings::CustomProvider {
        id: value.get("id")?.as_str()?.to_string(),
        name: value
            .get("name")
            .and_then(|name| name.as_str())
            .unwrap_or_default()
            .to_string(),
        base_url: value.get("baseUrl")?.as_str()?.to_string(),
        api_key: value.get("apiKey")?.as_str()?.to_string(),
        model: value.get("model")?.as_str()?.to_string(),
        models: value
            .get("models")
            .and_then(|models| models.as_array())
            .map(|models| {
                models
                    .iter()
                    .filter_map(|model| model.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default(),
        updated_at: value.get("updatedAt").and_then(|at| at.as_i64()).unwrap_or(0),
        synced_at: 0,
    })
}

/// The id shape the account accepts (`server/sync.mjs`), checked before an id is
/// sent so one bad entry cannot reject a whole batch.
fn project_id_ok(id: &str) -> bool {
    (4..=64).contains(&id.len())
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct SyncState {
    /// The account this local workspace belongs to. A different account gets a
    /// fresh workspace; the previous one is moved aside, never uploaded.
    owner: String,
    cursor: i64,
    /// Uploads that have not been accepted yet (a failed batch, a chat that was
    /// streaming). Persisted so a restart resumes instead of forgetting.
    pending_chats: Vec<String>,
    /// Fingerprint of each project's name + description as last accepted.
    project_versions: HashMap<String, String>,
    /// Content hashes already uploaded, so a picture is sent once.
    media: Vec<String>,
    /// Projects whose repository is prepared on this machine.
    prepared: Vec<String>,
    /// Projects deleted here whose row on the account still exists. Sent once,
    /// then forgotten; without the tombstone the next pull creates the folder
    /// again and the account's copy can never be removed.
    #[serde(default)]
    pending_project_deletes: Vec<String>,
    /// Fingerprint of each owned direct chat's stub as last accepted, so an
    /// unchanged stub is not pushed every cycle.
    #[serde(default)]
    stub_versions: HashMap<String, String>,
    /// Stubs whose chat was deleted here; sent once, then forgotten.
    #[serde(default)]
    pending_stub_deletes: Vec<String>,
    /// Whether this workspace has been reconciled with the row-protocol
    /// account state (the one-time manifest compare after the change from
    /// whole-document sync). Reset when a different account takes over.
    #[serde(default)]
    reconciled: bool,
}

/// What the Settings sheet (and support) can show without exposing any git.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncView {
    /// The engine is actually syncing: a paid account whose cloud-sync switch
    /// is on.
    pub enabled: bool,
    /// The plan allows cloud sync at all. A free account has nothing to switch.
    pub available: bool,
    /// Why sync is off, when it is: `free` or `off` (the account's switch).
    /// `None` when sync is running or the build has no account service.
    pub reason: Option<String>,
    /// off | idle | syncing | error
    pub state: String,
    pub cursor: i64,
    pub pending: usize,
    pub last_sync_at: i64,
    pub message: Option<String>,
}

/// `(available, enabled, reason)` for the signed-in account.
///
/// The switch is account state, not product state: it is read from the account
/// and changed through `/api/auth/preferences`, so flipping it in Hook also
/// stops Workspace and the phone. Every signed-in account may sync.
fn policy_for(auth: &AuthStore) -> (bool, bool, Option<&'static str>) {
    // No session, no sync: signing out would otherwise leave the last answer
    // on screen until the next sign-in.
    if !auth.required() || auth.token().is_none() {
        return (false, false, None);
    }
    if auth.cloud_sync() == Some(false) {
        return (true, false, Some("off"));
    }
    (true, true, None)
}

/// How the engine tells the window that something arrived. A closure keeps the
/// engine testable without a running Tauri app.
pub type Emitter = Arc<dyn Fn(&str, Value) + Send + Sync>;

/// Called when a value the window reads from `settings.json` came from the
/// account (the personal endpoint), so the product can probe the new model
/// again. Optional: a headless build and the tests have nothing to poke.
pub type SettingsSignal = Arc<dyn Fn() + Send + Sync>;

pub struct SyncEngine {
    emit: Emitter,
    data_dir: PathBuf,
    auth: Arc<AuthStore>,
    store: Arc<Store>,
    projects: Arc<ProjectsStore>,
    settings: Arc<SettingsStore>,
    memory: Arc<MemoryStore>,
    git: Option<GitRuntime>,
    state: Mutex<SyncState>,
    view: Mutex<SyncView>,
    /// When `/api/auth/me` was last asked. The plan and the sync switch are
    /// account state another product may change, so every window converges.
    account_checked_at: Mutex<i64>,
    notify: Notify,
    client: reqwest::Client,
    configured_token: Mutex<Option<String>>,
    media_seen: Mutex<HashSet<String>>,
    settings_changed: std::sync::OnceLock<SettingsSignal>,
    /// The welcome screen can await the same credential sync as the background loop.
    provider_sync: tokio::sync::Mutex<()>,
    /// One attempt per run to share this window's advanced mode with an account
    /// that has never stored one. A retry loop would only fill the log while the
    /// account service has not learned about the preference yet.
    advanced_seed_attempted: AtomicBool,
    /// The same one-shot for the compaction preferences, which have their own
    /// reason to be seeded: their defaults are "on, 70%, on", so an account that
    /// has never stored one must not be told anything by a device that never
    /// changed one either.
    compact_seed_attempted: AtomicBool,
    /// Chats whose window is open on this device right now (subscribe_chat):
    /// their deltas are pulled as soon as the feed says they changed.
    open_chats: Mutex<HashSet<String>>,
    /// Chats a window asked to refresh now (open_chat): drained at the top of
    /// the next cycle, before the rest of its work.
    refresh: Mutex<HashSet<String>>,
}

impl SyncEngine {
    pub fn new(
        emit: Emitter,
        data_dir: &Path,
        auth: Arc<AuthStore>,
        store: Arc<Store>,
        projects: Arc<ProjectsStore>,
        settings: Arc<SettingsStore>,
        memory: Arc<MemoryStore>,
        git: Option<GitRuntime>,
    ) -> Self {
        let path = data_dir.join("sync.json");
        let state = fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<SyncState>(&raw).ok())
            .unwrap_or_default();
        let media_seen = state.media.iter().cloned().collect();
        let (available, enabled, reason) = policy_for(&auth);
        let view = SyncView {
            enabled,
            available,
            reason: reason.map(str::to_string),
            state: if enabled { "idle".into() } else { "off".into() },
            cursor: state.cursor,
            pending: state.pending_chats.len(),
            last_sync_at: 0,
            message: None,
        };
        let engine = Self {
            emit,
            data_dir: data_dir.to_path_buf(),
            auth,
            store,
            projects,
            settings,
            memory,
            git,
            state: Mutex::new(state),
            view: Mutex::new(view),
            account_checked_at: Mutex::new(0),
            notify: Notify::new(),
            client: reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(10))
                .timeout(Duration::from_secs(45))
                .build()
                .unwrap_or_else(|_| reqwest::Client::new()),
            configured_token: Mutex::new(None),
            media_seen: Mutex::new(media_seen),
            settings_changed: std::sync::OnceLock::new(),
            provider_sync: tokio::sync::Mutex::new(()),
            advanced_seed_attempted: AtomicBool::new(false),
            compact_seed_attempted: AtomicBool::new(false),
            open_chats: Mutex::new(HashSet::new()),
            refresh: Mutex::new(HashSet::new()),
        };
        // A device that has never synced uploads the whole local history once.
        if engine.auth.required() && engine.state.lock().map(|s| s.owner.is_empty()).unwrap_or(true) {
            engine.store.mark_all_dirty();
        }
        engine
    }

    pub fn status(&self) -> SyncView {
        let (available, enabled, reason) = policy_for(&self.auth);
        let mut view = lock(&self.view).clone();
        view.available = available;
        view.enabled = enabled;
        view.reason = reason.map(str::to_string);
        if !enabled {
            // The stored view can still say `idle` from before the switch was
            // flipped. A window that asks now must not draw a lie.
            view.state = "off".into();
            view.message = None;
        }
        view.pending = self.store.pending_count();
        view.cursor = lock(&self.state).cursor;
        view
    }

    /// Ask the loop to run now (sign-in, window focus, a finished turn).
    pub fn wake(&self) {
        self.notify.notify_one();
    }

    /// The product's reaction to an endpoint that arrived from the account.
    pub fn on_settings_changed(&self, signal: SettingsSignal) {
        let _ = self.settings_changed.set(signal);
    }

    /// A deleted direct chat is back. Drop the tombstone that has not been sent
    /// yet and let the next push describe it again.
    pub fn revive_stub(&self, chat_id: &str) {
        {
            let mut state = lock(&self.state);
            state.pending_stub_deletes.retain(|id| id != chat_id);
            state.stub_versions.remove(chat_id);
        }
        let _ = self.save_state();
        self.notify.notify_one();
    }

    /// The owner deleted a direct chat: its stub has to go too, or every other
    /// device keeps listing a conversation that no longer exists. The tombstone
    /// is sent on the next cycle; the chat file is already gone by then.
    pub fn forget_stub(&self, chat_id: &str) {
        {
            let mut state = lock(&self.state);
            if !state.pending_stub_deletes.iter().any(|id| id == chat_id) {
                state.pending_stub_deletes.push(chat_id.to_string());
            }
            state.stub_versions.remove(chat_id);
        }
        if let Err(error) = self.save_state() {
            eprintln!("hook: could not remember a deleted remote stub: {error}");
        }
        self.notify.notify_one();
    }

    pub fn spawn(self: Arc<Self>) {
        crate::rt::spawn(async move {
            let mut failures = 0u32;
            loop {
                if self.auth.token().is_some() {
                    match self.cycle().await {
                        Ok(()) => {
                            failures = 0;
                            let mut view = lock(&self.view);
                            view.state = "idle".into();
                            view.message = None;
                            view.last_sync_at = now_ms();
                        }
                        Err(error) => {
                            failures = failures.saturating_add(1);
                            eprintln!("hook: sync failed: {error}");
                            // One report per failing streak, and never for the
                            // weather: a machine that is merely offline, or a
                            // gateway answering 502/503/504 while the server
                            // restarts for a deploy.
                            if failures == 1 && !transient_sync_failure(&error) {
                                crate::observability::report("sync", &error);
                            }
                            let mut view = lock(&self.view);
                            view.state = "error".into();
                            view.message = Some(error);
                        }
                    }
                }
                let backoff = if failures == 0 {
                    CYCLE
                } else {
                    std::cmp::min(
                        MAX_BACKOFF,
                        Duration::from_secs(2u64.saturating_pow(failures.min(6))),
                    )
                };
                tokio::select! {
                    _ = tokio::time::sleep(backoff) => {}
                    _ = self.notify.notified() => {}
                }
            }
        });
    }

    fn base(&self) -> &str {
        self.auth.base_url().trim_end_matches('/')
    }

    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.base())
    }

    fn save_state(&self) -> Result<(), String> {
        let state = lock(&self.state).clone();
        let raw = serde_json::to_string_pretty(&state).map_err(|e| e.to_string())?;
        crate::store::write_atomic(&self.data_dir.join("sync.json"), raw.as_bytes())
    }

    async fn cycle(&self) -> Result<(), String> {
        if !self.auth.required() {
            return Ok(());
        }
        let Some(token) = self.auth.token() else {
            return Ok(());
        };
        let Some(owner) = self.auth.subject() else {
            return Ok(());
        };
        // Ownership is settled even when nothing may leave this computer. A free
        // account (or an account with the switch off) that signs out must not
        // leave its conversations where the next account would inherit them on
        // its first paid sync. Memory is account data too, and both products read
        // it, so it is bound here rather than after the policy check.
        self.ensure_owner(&owner)?;
        self.memory.bind(Some(&owner));
        // The account is checked even when sync is off: the plan and the switch
        // live on the server, and another product may have changed them.
        self.refresh_account().await;
        let (_, enabled, _) = policy_for(&self.auth);
        if !enabled {
            lock(&self.view).state = "off".into();
            return Ok(());
        }
        lock(&self.view).state = "syncing".into();
        self.configure_git().await;
        // A workspace that synced under the whole-document protocol has no
        // per-chat revisions yet: compare it with the account once (hashes
        // only) before anything is pushed or pulled.
        self.reconcile(&token).await?;
        // What the account changed comes down before anything here goes up:
        // a new chat's title has to reach every device's list at once, and a
        // slow or refused upload must not hold the pull back.
        self.pull(&token).await?;
        // A window that was just opened wants its newest rows before anything
        // else this cycle does.
        self.refresh_wanted(&token).await;
        self.push_chats(&token).await?;
        // A stub is a convenience for other devices; an older account service
        // without the route must not stop ordinary chats from syncing.
        if let Err(error) = self.push_remote_stubs(&token).await {
            eprintln!("hook: remote chat stubs: {error}");
        }
        self.push_projects(&token).await?;
        self.push_memory(&token).await?;
        // The personal endpoint is small but is a credential: push what this
        // device has, then adopt a newer one from another device.
        if let Err(error) = self.sync_provider(&token).await {
            eprintln!("hook: personal endpoint: {error}");
        }
        self.prepare_projects().await;
        Ok(())
    }

    /// Ask the account service who this is now: plan, approval and the
    /// cloud-sync switch. A change is announced on `hook://auth`, which is the
    /// same event sign-in uses, so every window redraws from one place.
    async fn refresh_account(&self) {
        let now = now_ms();
        let due = {
            let mut last = lock(&self.account_checked_at);
            if now.saturating_sub(*last) < ACCOUNT_CHECK.as_millis() as i64 {
                false
            } else {
                *last = now;
                true
            }
        };
        if !due {
            return;
        }
        let before = (
            self.auth.plan(),
            self.auth.cloud_sync(),
            self.auth.advanced_mode(),
            self.auth.compact_preferences(),
        );
        match self.auth.refresh().await {
            crate::auth::RefreshOutcome::Revoked(message) => {
                self.auth.clear_session();
                crate::observability::set_user(Some(self.settings.analytics_id()));
                let view = crate::auth::AuthView::signed_out(Some(message));
                if let Ok(value) = serde_json::to_value(view) {
                    let _ = (self.emit)("hook://auth", value);
                }
                return;
            }
            crate::auth::RefreshOutcome::Unreachable(error) => {
                eprintln!("hook: could not check the account: {error}");
            }
            crate::auth::RefreshOutcome::Valid => {}
        }
        // The account has never stored a display preference, and this window has
        // one switched on: share it. Without this, a computer that already had
        // advanced mode on would not reach the phone until somebody toggled it
        // twice. Only `true` is seeded — `false` is the default everywhere.
        if self.auth.advanced_mode().is_none()
            && self.settings.advanced_mode()
            && !self.advanced_seed_attempted.swap(true, Ordering::SeqCst)
        {
            if let Err(error) = self.auth.set_advanced_mode(true).await {
                eprintln!("hook: could not share advanced mode: {error}");
            }
        }
        // Keep the local fallback in step with the account that just answered,
        // so a signed-out window does not draw a view the account turned off.
        if let Some(enabled) = self.auth.advanced_mode() {
            if self.settings.advanced_mode() != enabled {
                if let Err(error) = self.settings.set_advanced_mode(enabled) {
                    eprintln!("hook: could not cache advanced mode: {error}");
                }
            }
        }
        // Compaction, the same way, except that only a device that actually
        // chose something seeds the account: "on, 70%, on" is the default, and a
        // device that never touched the switch should not overwrite the answer
        // someone gave on another one.
        let local = self.settings.compact_preferences();
        if local.any()
            && !self.auth.compact_preferences().any()
            && !self.compact_seed_attempted.swap(true, Ordering::SeqCst)
        {
            if let Err(error) = self.auth.set_compact_preferences(local).await {
                eprintln!("hook: could not share the compaction settings: {error}");
            }
        }
        let account = self.auth.compact_preferences();
        if account.any() {
            // Field by field: an account that only answered one of the three
            // leaves the others to this computer, which is what the signed-out
            // fallback will read too.
            let merged = crate::compact::Preference {
                auto: account.auto.or(local.auto),
                at_percent: account.at_percent.or(local.at_percent),
                self_compact: account.self_compact.or(local.self_compact),
            };
            if merged != local {
                if let Err(error) = self.settings.set_compact_preferences(merged) {
                    eprintln!("hook: could not cache the compaction settings: {error}");
                }
            }
        }
        if before
            != (
                self.auth.plan(),
                self.auth.cloud_sync(),
                self.auth.advanced_mode(),
                self.auth.compact_preferences(),
            )
        {
            if let Ok(value) = serde_json::to_value(self.auth.view()) {
                let _ = (self.emit)("hook://auth", value);
            }
        }
    }

    fn ensure_owner(&self, owner: &str) -> Result<(), String> {
        let (current, first) = {
            let state = lock(&self.state);
            (state.owner.clone(), state.owner.is_empty())
        };
        if first {
            lock(&self.state).owner = owner.to_string();
            self.store.mark_all_dirty();
            self.save_state()?;
            return Ok(());
        }
        if current == owner {
            return Ok(());
        }
        self.quarantine(owner)
    }

    /// A different account signed in on this machine. Move every conversation
    /// that belongs to the previous one out of the live folders so it can never
    /// be uploaded to the new account. Project folders are the user's files and
    /// stay where they are.
    fn quarantine(&self, owner: &str) -> Result<(), String> {
        let old = lock(&self.state).owner.clone();
        let tag = &sha256_hex(old.as_bytes())[..16];
        let dest = self.data_dir.join("accounts").join(tag);
        fs::create_dir_all(&dest).map_err(|e| format!("create account folder: {e}"))?;
        self.store.quarantine(&dest)?;
        self.projects.clear_notes()?;
        *lock(&self.state) = SyncState {
            owner: owner.to_string(),
            ..SyncState::default()
        };
        lock(&self.media_seen).clear();
        self.save_state()?;
        eprintln!(
            "hook: a different account signed in; previous conversations moved to {}",
            dest.display()
        );
        Ok(())
    }

    async fn configure_git(&self) {
        if !crate::git::ACCOUNT_SYNC {
            return;
        }
        if self.git.is_none() {
            return;
        }
        let token = self.auth.ensure_git_token().await;
        let current = lock(&self.configured_token).clone();
        if current == token {
            return;
        }
        match git::write_agent_config(
            &self.data_dir.join("agent-home"),
            self.auth.base_url(),
            token.as_deref(),
        ) {
            Ok(_) => *lock(&self.configured_token) = token,
            Err(error) => eprintln!("hook: {error}"),
        }
    }

    async fn post(&self, token: &str, path: &str, body: Value) -> Result<Value, String> {
        let response = self
            .client
            .post(self.url(path))
            .bearer_auth(token)
            .header("x-hook-device", self.auth.device_id())
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("Could not reach Hook: {e}"))?;
        self.parse(response).await
    }

    async fn get(&self, token: &str, path: &str) -> Result<Value, String> {
        let response = self
            .client
            .get(self.url(path))
            .bearer_auth(token)
            .header("x-hook-device", self.auth.device_id())
            .send()
            .await
            .map_err(|e| format!("Could not reach Hook: {e}"))?;
        self.parse(response).await
    }

    /// A GET that answers the status too: a chat that is not on the account
    /// (404) or a window whose anchor vanished (409) are answers, not failures.
    async fn get_status(&self, token: &str, path: &str) -> Result<(u16, Value), String> {
        let response = self
            .client
            .get(self.url(path))
            .bearer_auth(token)
            .header("x-hook-device", self.auth.device_id())
            .send()
            .await
            .map_err(|e| format!("Could not reach Hook: {e}"))?;
        let status = response.status().as_u16();
        let value: Value = response.json().await.unwrap_or(Value::Null);
        Ok((status, value))
    }

    async fn put(&self, token: &str, path: &str, body: Value) -> Result<Value, String> {
        let response = self
            .client
            .put(self.url(path))
            .bearer_auth(token)
            .header("x-hook-device", self.auth.device_id())
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("Could not reach Hook: {e}"))?;
        self.parse(response).await
    }

    async fn parse(&self, response: reqwest::Response) -> Result<Value, String> {
        let status = response.status();
        let value: Value = response.json().await.unwrap_or(Value::Null);
        if status.is_success() {
            return Ok(value);
        }
        let message = value
            .get("error")
            .and_then(|error| error.get("message"))
            .and_then(|message| message.as_str())
            .unwrap_or(status.as_str())
            .to_string();
        Err(format!("Hook sync: {message}"))
    }

    // ── push ────────────────────────────────────────────────────────────

    /// Push the existence of this machine's direct coding chats. The stub is
    /// deliberately tiny: a viewer learns there is a conversation, which host
    /// owns it and that it is running, and asks that host for the transcript
    /// over the relay. No message, folder or session id enters the account.
    async fn push_remote_stubs(&self, token: &str) -> Result<(), String> {
        let device = self.auth.device_id();
        let owned: Vec<ChatMeta> = self
            .store
            .list()
            .unwrap_or_default()
            .into_iter()
            .filter(|meta| meta.is_owned_coding(&device))
            .collect();
        let pending = lock(&self.state).pending_stub_deletes.clone();
        let mut chats: Vec<Value> = Vec::new();
        let mut versions: HashMap<String, String> = HashMap::new();
        for meta in owned {
            let state = self.stub_state(&meta.id);
            let fingerprint = format!(
                "{}|{}|{}|{}",
                meta.updated_at, meta.message_count, state, meta.title
            );
            let unchanged = lock(&self.state)
                .stub_versions
                .get(&meta.id)
                .map(|known| known == &fingerprint)
                .unwrap_or(false);
            if unchanged {
                continue;
            }
            chats.push(json!({
                "id": meta.id,
                "title": meta.title,
                "createdAt": meta.created_at,
                "updatedAt": meta.updated_at,
                "state": state,
                "messageCount": meta.message_count,
                "deleted": false,
            }));
            versions.insert(meta.id, fingerprint);
        }
        for id in &pending {
            chats.push(json!({
                "id": id,
                "deleted": true,
                "updatedAt": now_ms(),
            }));
        }
        if chats.is_empty() {
            return Ok(());
        }

        for batch in chats.chunks(MAX_BATCH) {
            let response = self
                .post(token, "/api/sync/remote-chats", json!({ "chats": batch }))
                .await?;
            let accepted: std::collections::HashSet<String> = response["chats"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .filter(|item| item["ok"].as_bool() == Some(true))
                .filter_map(|item| item["id"].as_str().map(str::to_string))
                .collect();
            let mut guard = lock(&self.state);
            for item in batch {
                let Some(id) = item["id"].as_str() else {
                    continue;
                };
                if item["deleted"].as_bool() == Some(true) {
                    if accepted.contains(id) {
                        guard.pending_stub_deletes.retain(|pending| pending != id);
                    }
                } else if accepted.contains(id) {
                    if let Some(fingerprint) = versions.get(id) {
                        guard.stub_versions.insert(id.to_string(), fingerprint.clone());
                    }
                } else {
                    // The server refused (the row belongs to another device).
                    // Retrying the same id would only repeat the refusal; keep
                    // the version we know so the next mutation tries again.
                    guard.stub_versions.remove(id);
                }
            }
        }
        self.save_state()
    }

    /// `running` when the engine is writing, `error` when the last reply is one;
    /// otherwise idle. This is the durable half of the badge a viewer draws from
    /// a stub; live state also arrives over the relay while the chat is open.
    fn stub_state(&self, chat_id: &str) -> String {
        let Ok(chat) = self.store.load(chat_id) else {
            return "idle".into();
        };
        if chat
            .messages
            .iter()
            .any(|message| message.status == "streaming")
        {
            return "running".into();
        }
        match chat
            .messages
            .iter()
            .rev()
            .find(|message| message.role == "assistant")
            .map(|message| message.status.as_str())
        {
            Some("error") => "error".into(),
            _ => "idle".into(),
        }
    }

    /// Push this machine's changed conversations now and wait for the answer.
    /// Used before handing a chat's turn to another machine, so its copy of the
    /// chat is there before the host is asked to run it.
    /// Pull what the account has now and wait for it. A host asked to run a
    /// conversation (`turn.start`) calls this first, so the message the other
    /// device just sent — and the rounds it checkpointed — are here before the
    /// turn decides what to do with them.
    pub async fn pull_now(&self) -> Result<(), String> {
        if !self.auth.required() {
            return Ok(());
        }
        let Some(token) = self.auth.token() else {
            return Ok(());
        };
        self.pull(&token).await
    }

    pub async fn push_chats_now(&self) -> Result<(), String> {
        if !self.auth.required() {
            return Ok(());
        }
        let Some(token) = self.auth.token() else {
            return Ok(());
        };
        self.push_chats(&token).await
    }

    /// One-time hand-over from the whole-document sync to rows. A chat this
    /// store already holds but the account has no revision for (created before
    /// the change, or here since) is compared with the account by its manifest
    /// hash: equal means there is nothing to send or fetch for it (only meta
    /// that differs is uploaded); different means the account has to merge it,
    /// so the whole local chat is queued against base rev 0.
    async fn reconcile(&self, token: &str) -> Result<(), String> {
        if lock(&self.state).reconciled {
            return Ok(());
        }
        let unsynced = self.store.unsynced_chats()?;
        if !unsynced.is_empty() {
            let mut server: HashMap<String, (i64, i64, Option<String>, ChatMeta)> = HashMap::new();
            let mut cursor = 0i64;
            let mut pages = 0;
            loop {
                let response = self
                    .get(
                        token,
                        &format!("/api/sync/v2/changes?since={cursor}&limit=100"),
                    )
                    .await?;
                for change in response["changes"].as_array().cloned().unwrap_or_default() {
                    let seq = change["seq"].as_i64().unwrap_or(cursor);
                    cursor = cursor.max(seq);
                    if change["kind"] != "chat" || change["deleted"].as_bool() == Some(true) {
                        continue;
                    }
                    let id = change["id"].as_str().unwrap_or_default().to_string();
                    let Ok(meta) = serde_json::from_value::<ChatMeta>(change["meta"].clone()) else {
                        continue;
                    };
                    let rev = change["rev"].as_i64().unwrap_or(0);
                    let order_rev = change["orderRev"].as_i64().unwrap_or(0);
                    let manifest = change["manifest"].as_str().map(str::to_string);
                    server.insert(id, (rev, order_rev, manifest, meta));
                }
                pages += 1;
                if response["hasMore"].as_bool() != Some(true) || pages > 500 {
                    break;
                }
            }
            for (id, meta, manifest) in unsynced {
                match server.get(&id) {
                    Some((rev, order_rev, server_manifest, server_meta)) => {
                        let same = manifest.is_some() && manifest == *server_manifest;
                        if same {
                            let meta_dirty = crate::chatdb::canonical_meta(&meta)
                                != crate::chatdb::canonical_meta(server_meta);
                            self.store
                                .adopt_synced(&id, *rev, *order_rev, &meta, meta_dirty)?;
                        } else {
                            self.store.mark_chat_dirty(&id)?;
                        }
                    }
                    None => self.store.mark_chat_dirty(&id)?,
                }
            }
        }
        lock(&self.state).reconciled = true;
        self.save_state()?;
        Ok(())
    }

    /// Upload the pictures a pushed batch of rows names, and record the digest
    /// on any attachment saved before digests were kept.
    async fn prepare_media(&self, token: &str, payload: &mut crate::chatdb::PushPayload) {
        for (rid, body) in payload.rows.iter_mut() {
            let Ok(mut message) = serde_json::from_str::<Message>(body) else {
                continue;
            };
            let mut learned = false;
            for attachment in &mut message.attachments {
                let missing = attachment
                    .sha256
                    .as_deref()
                    .map(str::is_empty)
                    .unwrap_or(true);
                if !missing {
                    continue;
                }
                if let Ok(path) = self.store.image_file(&payload.id, &attachment.id) {
                    if let Ok(bytes) = fs::read(&path) {
                        attachment.sha256 = Some(sha256_hex(&bytes));
                        learned = true;
                    }
                }
            }
            if learned {
                *body = crate::chatdb::canonical_message(&message);
                let digests: Vec<(String, String)> = message
                    .attachments
                    .iter()
                    .filter_map(|a| a.sha256.clone().map(|d| (a.id.clone(), d)))
                    .collect();
                let _ = self.store.update_message(&payload.id, rid, |stored| {
                    for attachment in &mut stored.attachments {
                        let missing = attachment.sha256.as_deref().map(str::is_empty).unwrap_or(true);
                        if !missing {
                            continue;
                        }
                        if let Some((_, digest)) = digests.iter().find(|(id, _)| id == &attachment.id) {
                            attachment.sha256 = Some(digest.clone());
                        }
                    }
                });
            }
            for attachment in &message.attachments {
                let Some(digest) = attachment.sha256.clone().filter(|d| !d.is_empty()) else {
                    continue;
                };
                if lock(&self.media_seen).contains(digest.as_str()) {
                    continue;
                }
                let Ok(path) = self.store.image_file(&payload.id, &attachment.id) else {
                    continue;
                };
                let Ok(bytes) = fs::read(&path) else {
                    continue;
                };
                let response = self
                    .client
                    .put(self.url(&format!("/api/sync/media/{digest}")))
                    .bearer_auth(token)
                    .header(reqwest::header::CONTENT_TYPE, attachment.mime.clone())
                    .body(bytes)
                    .send()
                    .await;
                match response {
                    Ok(response) if response.status().is_success() => {
                        self.remember_media(digest.as_str())
                    }
                    Ok(response) => {
                        eprintln!("hook: picture upload failed ({})", response.status())
                    }
                    Err(error) => eprintln!("hook: picture upload failed: {error}"),
                }
            }
        }
    }

    /// One chat's entry in a POST /api/sync/v2/chats body.
    fn push_entry(payload: &crate::chatdb::PushPayload) -> Value {
        if payload.tombstone {
            return json!({ "id": payload.id, "deleted": true, "updatedAt": payload.updated_at });
        }
        let mut entry = json!({
            "id": payload.id,
            "meta": payload.meta,
            "baseRev": payload.base_rev,
            "baseOrderRev": payload.base_order_rev,
        });
        if let Some(order) = &payload.order {
            entry["order"] = json!(order);
        }
        if !payload.rows.is_empty() {
            let rows: Vec<Value> = payload
                .rows
                .iter()
                .filter_map(|(_, body)| serde_json::from_str::<Value>(body).ok())
                .collect();
            entry["rows"] = json!(rows);
        }
        if !payload.removed.is_empty() {
            entry["removed"] = json!(payload.removed);
        }
        if payload.restored {
            entry["restored"] = json!(true);
        }
        entry
    }

    /// Upload the chats that changed here: only the rows, the meta and the
    /// order that changed, never the whole conversation.
    async fn push_chats(&self, token: &str) -> Result<(), String> {
        let ids = self.store.dirty_ids();
        if ids.is_empty() {
            return Ok(());
        }
        // Build every payload first. A chat whose reply is streaming right here
        // (without a lease) has nothing to send yet: it waits for its turn.
        let mut prepared: Vec<crate::chatdb::PushPayload> = Vec::new();
        for id in &ids {
            if let Some(mut payload) = self.store.push_payload(id)? {
                if !payload.tombstone && !payload.restored {
                    self.prepare_media(token, &mut payload).await;
                }
                prepared.push(payload);
            }
        }
        if prepared.is_empty() {
            return Ok(());
        }
        let mut index = 0;
        while index < prepared.len() {
            let mut end = index;
            let mut bytes = 0usize;
            while end < prepared.len() && end - index < MAX_BATCH {
                let size = Self::push_entry(&prepared[end]).to_string().len();
                if end > index && bytes + size > MAX_BATCH_BYTES {
                    break;
                }
                bytes += size;
                end += 1;
            }
            let batch = &prepared[index..end];
            index = end;
            let entries: Vec<Value> = batch.iter().map(Self::push_entry).collect();
            let response = self
                .post(token, "/api/sync/v2/chats", json!({ "chats": entries }))
                .await?;
            let mut touched: Vec<String> = Vec::new();
            if let Some(results) = response["results"].as_array() {
                for result in results {
                    let Some(id) = result["id"].as_str() else {
                        continue;
                    };
                    let Some(sent) = batch.iter().find(|p| p.id == id) else {
                        continue;
                    };
                    if self.apply_push_result(token, sent, result).await? {
                        touched.push(id.to_string());
                    }
                }
            }
            if !touched.is_empty() {
                (self.emit)(
                    "hook://sync",
                    json!({ "chats": true, "ids": touched, "at": now_ms() }),
                );
            }
        }
        Ok(())
    }

    /// Apply the account's answer for one pushed chat. True when something
    /// changed that a window drawing the list should hear about.
    async fn apply_push_result(
        &self,
        token: &str,
        sent: &crate::chatdb::PushPayload,
        result: &Value,
    ) -> Result<bool, String> {
        let id = sent.id.as_str();
        if result["deleted"].as_bool() == Some(true) {
            if sent.tombstone {
                // The account has the tombstone; the chat stays in this
                // machine's trash for its week.
                self.store.clear_sent(sent)?;
            } else {
                // Deleted on another device while this one still had it.
                self.store.remove_synced(id);
            }
            return Ok(true);
        }
        // What the account accepted is no longer dirty — unless it changed here
        // while the request was in flight (a reply being written, a rename).
        self.store.clear_sent(sent)?;
        if result["deltaMore"].as_bool() == Some(true) {
            // The answer carried more than one response holds: pull the delta
            // from the base this push was built on.
            self.pull_delta_from(token, id, sent.base_rev, sent.base_order_rev)
                .await?;
            return Ok(true);
        }
        let rev = result["rev"].as_i64().unwrap_or(sent.base_rev);
        let order_rev = result["orderRev"].as_i64().unwrap_or(sent.base_order_rev);
        let meta: Option<ChatMeta> = result
            .get("meta")
            .filter(|m| !m.is_null())
            .and_then(|m| serde_json::from_value(m.clone()).ok());
        let order: Option<Vec<String>> = result
            .get("order")
            .filter(|o| !o.is_null())
            .and_then(|o| serde_json::from_value(o.clone()).ok());
        let rows: Vec<Message> = result
            .get("upserts")
            .and_then(|r| serde_json::from_value(r.clone()).ok())
            .unwrap_or_default();
        let removed: Vec<String> = result
            .get("removed")
            .and_then(|r| serde_json::from_value(r.clone()).ok())
            .unwrap_or_default();
        let _ = self.download_media_rows(token, id, &rows).await;
        let outcome = self.store.apply_delta(
            id,
            rev,
            order_rev,
            order.as_deref(),
            &rows,
            &removed,
            meta.as_ref(),
        )?;
        if let Some(meta) = &meta {
            let _ = self.store.set_meta_from_server(id, meta)?;
        }
        let _ = outcome;
        Ok(true)
    }

    fn remember_media(&self, digest: &str) {
        {
            let mut seen = lock(&self.media_seen);
            if !seen.insert(digest.to_string()) {
                return;
            }
        }
        let mut state = lock(&self.state);
        state.media.push(digest.to_string());
        if state.media.len() > MEDIA_MEMORY {
            let drain = state.media.len() - MEDIA_MEMORY;
            state.media.drain(..drain);
        }
        drop(state);
        let _ = self.save_state();
    }

    async fn push_projects(&self, token: &str) -> Result<(), String> {
        let root = self.settings.projects_dir();
        let projects = self.projects.list(&root)?;
        // A folder that went away is a project deleted here. The account has to
        // hear about it: its row would otherwise survive and the next pull would
        // create the folder again — a project nobody can delete.
        let dropped = self.projects.take_dropped();
        if !dropped.is_empty() {
            {
                let mut state = lock(&self.state);
                for project in dropped {
                    if !state.pending_project_deletes.contains(&project.id) {
                        state.pending_project_deletes.push(project.id.clone());
                    }
                    state.project_versions.remove(&project.id);
                    state.prepared.retain(|id| id != &project.id);
                }
            }
            self.save_state()?;
        }
        if let Err(error) = self.push_project_deletes(token).await {
            eprintln!("hook: project deletions: {error}");
        }
        let mut sends: Vec<(String, String)> = Vec::new();
        let mut unsyncable: Vec<(String, String)> = Vec::new();
        {
            let state = lock(&self.state);
            for project in &projects {
                let fingerprint = format!("{}|{}", project.name, project.description);
                if state.project_versions.get(&project.id) == Some(&fingerprint) {
                    continue;
                }
                // The account refuses a name it cannot take, and a 400 for the
                // whole batch would take every other project down with it. A
                // folder name longer than 64 characters (one was renamed into
                // existence by the old collision bug) stays local.
                if let Err(reason) = crate::projects::validate_name(&project.name) {
                    eprintln!(
                        "hook: project {} stays on this machine: {reason}",
                        project.id
                    );
                    unsyncable.push((project.id.clone(), fingerprint));
                    continue;
                }
                sends.push((project.id.clone(), fingerprint));
            }
        }
        if !unsyncable.is_empty() {
            let mut state = lock(&self.state);
            for (id, fingerprint) in unsyncable {
                state.project_versions.insert(id, fingerprint);
            }
            drop(state);
            self.save_state()?;
        }
        if sends.is_empty() {
            return Ok(());
        }

        // The account takes ten at a time, the same cap as chats. Sending the
        // whole list in one request was rejected outright, so a workspace with
        // more than ten changed projects never synced at all — and because no
        // fingerprint was recorded, it retried the same failing request forever.
        let mut failure: Option<String> = None;
        for batch in sends.chunks(MAX_BATCH) {
            let body = json!({
                "projects": batch.iter().map(|(id, _)| {
                    let project = projects.iter().find(|p| &p.id == id);
                    json!({
                        "id": id,
                        "name": project.map(|p| p.name.as_str()).unwrap_or_default(),
                        "description": project.map(|p| p.description.as_str()).unwrap_or_default(),
                        "createdAt": project.map(|p| p.created_at).unwrap_or(0),
                        "updatedAt": project.map(|p| p.updated_at).unwrap_or(0),
                    })
                }).collect::<Vec<_>>()
            });
            match self.post(token, "/api/sync/projects", body).await {
                Ok(response) => {
                    if let Some(results) = response["results"].as_array() {
                        for result in results {
                            let Some(id) = result["id"].as_str() else {
                                continue;
                            };
                            if result["ok"].as_bool() == Some(false) {
                                let error = result["error"].as_str().unwrap_or("unknown");
                                let conflict = result["conflictId"].as_str().unwrap_or_default();
                                // The account already has this name, so this
                                // folder is that project seen with another id
                                // (two installs of the same machine, usually).
                                // Adopt the account's id instead of keeping a
                                // copy that can never sync.
                                if error == "duplicate_name"
                                    && !conflict.is_empty()
                                    && self.projects.adopt_id(id, conflict).unwrap_or(false)
                                {
                                    eprintln!(
                                        "hook: project {id} is the account's {conflict}; using that id"
                                    );
                                    continue;
                                }
                                eprintln!("hook: project {id} was not accepted: {error}");
                            }
                            // Either way, stop retrying the same fingerprint every cycle.
                            if let Some((_, fingerprint)) =
                                batch.iter().find(|(entry, _)| entry == id)
                            {
                                lock(&self.state)
                                    .project_versions
                                    .insert(id.to_string(), fingerprint.clone());
                            }
                        }
                    }
                }
                Err(error) => {
                    failure = Some(error);
                    break;
                }
            }
        }
        // Batches that landed must not be sent again next cycle.
        self.save_state()?;
        match failure {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }

    /// Queue a tombstone for a project removed through `delete_project`. The
    /// note is already gone; this is what stops the account, and every other
    /// computer, from putting it back.
    pub fn project_deleted(&self, id: &str) {
        if !project_id_ok(id) {
            return;
        }
        {
            let mut state = lock(&self.state);
            if !state.pending_project_deletes.iter().any(|entry| entry == id) {
                state.pending_project_deletes.push(id.to_string());
            }
            state.project_versions.remove(id);
            state.prepared.retain(|entry| entry != id);
        }
        let _ = self.save_state();
    }

    /// Put back a project that came out of this machine's trash.
    ///
    /// The tombstone is cancelled while it is still queued, and the fingerprint
    /// is dropped so the next cycle sends the project again: a row the account
    /// already tombstoned comes back with the same id and the same repository,
    /// which is what lets a restore rebuild the folder from git. Re-preparing
    /// the repository is how the empty folder gets its commits pulled into it.
    pub fn project_restored(&self, id: &str) {
        if !project_id_ok(id) {
            return;
        }
        {
            let mut state = lock(&self.state);
            state.pending_project_deletes.retain(|entry| entry != id);
            state.project_versions.remove(id);
            state.prepared.retain(|entry| entry != id);
        }
        let _ = self.save_state();
    }

    /// Tell the account which projects this device removed. Ten per request,
    /// like every other push, and an id is forgotten once the account agrees.
    async fn push_project_deletes(&self, token: &str) -> Result<(), String> {
        let pending = {
            let mut state = lock(&self.state);
            // An id the account cannot parse would 400 the whole batch and wedge
            // every later cycle, so an unparseable one is dropped here.
            state.pending_project_deletes.retain(|id| project_id_ok(id));
            state.pending_project_deletes.clone()
        };
        if pending.is_empty() {
            return Ok(());
        }
        let now = now_ms();
        for batch in pending.chunks(MAX_BATCH) {
            let body = json!({
                "projects": batch.iter().map(|id| json!({
                    "id": id,
                    "deleted": true,
                    "updatedAt": now,
                })).collect::<Vec<_>>()
            });
            let response = self.post(token, "/api/sync/projects", body).await?;
            let mut landed: Vec<String> = Vec::new();
            if let Some(results) = response["results"].as_array() {
                for result in results {
                    if result["ok"].as_bool() != Some(true) {
                        continue;
                    }
                    if let Some(id) = result["id"].as_str() {
                        landed.push(id.to_string());
                    }
                }
            }
            if !landed.is_empty() {
                lock(&self.state)
                    .pending_project_deletes
                    .retain(|id| !landed.contains(id));
                self.save_state()?;
            }
        }
        Ok(())
    }

    /// Entries changed on this machine. One small batch is enough: memory is a
    /// few hundred short strings, not a conversation.
    async fn push_memory(&self, token: &str) -> Result<(), String> {
        let dirty = self.memory.dirty_entries();
        if dirty.is_empty() {
            return Ok(());
        }
        for batch in dirty.chunks(MAX_BATCH) {
            let response = self
                .post(token, "/api/sync/memory", json!({ "entries": batch }))
                .await?;
            let mut accepted: Vec<String> = Vec::new();
            if let Some(entries) = response["entries"].as_array() {
                for entry in entries {
                    if let Some(id) = entry["id"].as_str() {
                        accepted.push(id.to_string());
                    }
                }
            }
            if accepted.is_empty() {
                accepted = batch.iter().map(|entry| entry.id.clone()).collect();
            }
            self.memory.clear_dirty(&accepted);
        }
        Ok(())
    }

    // ── the personal model endpoint ─────────────────────────────────────

    /// Push the endpoints this device changed, then adopt the account's list.
    ///
    /// An endpoint is a credential, so it does not ride with the chats: its own
    /// routes store it encrypted and hand the key back only to a device that is
    /// adopting it. Both directions are last write wins on the stamp the user's
    /// action recorded, per endpoint, so editing one here never has to know what
    /// another device did to the rest of the list.
    ///
    /// Keys belong to the account that typed them. If a different account signs
    /// in on this machine, the endpoints keep working here — they always have —
    /// but they are neither uploaded to that account nor overwritten by it.
    pub async fn refresh_providers(&self) -> Result<(), String> {
        if !self.auth.required() || !policy_for(&self.auth).1 {
            return Ok(());
        }
        let Some(token) = self.auth.token() else {
            return Ok(());
        };
        self.sync_provider(&token).await
    }

    async fn sync_provider(&self, token: &str) -> Result<(), String> {
        let _guard = self.provider_sync.lock().await;
        // The session or the account's switch can change while waiting for the lock.
        if self.auth.token().as_deref() != Some(token) || !policy_for(&self.auth).1 {
            return Ok(());
        }
        let Some(subject) = self.auth.subject() else {
            return Ok(());
        };
        if self
            .settings
            .provider_account()
            .is_some_and(|owner| owner != subject)
        {
            return Ok(());
        }
        // Keys typed before the owner was recorded belong to the first account
        // that syncs them, so an existing endpoint still reaches the other
        // devices.
        if let Err(error) = self.settings.claim_provider(&subject) {
            eprintln!("hook: could not take ownership of the endpoints: {error}");
        }
        self.push_provider(token).await?;
        self.pull_provider(token, &subject).await
    }

    async fn push_provider(&self, token: &str) -> Result<(), String> {
        for provider in self.settings.unsynced_providers() {
            let stamp = provider.updated_at;
            let body = json!({
                "id": provider.slug(),
                "updatedAt": stamp,
                "provider": {
                    "name": provider.name,
                    "baseUrl": provider.base_url,
                    "apiKey": provider.api_key,
                    "model": provider.model,
                    "models": provider.models,
                },
            });
            match self.put(token, "/api/provider", body).await {
                Ok(_) => self
                    .settings
                    .mark_provider_synced(&provider.slug(), stamp)?,
                Err(error) => {
                    // An older account service, or the account turned sync off.
                    // This must not turn into a sync error every fifteen
                    // seconds, and the next endpoint is still worth trying.
                    eprintln!("hook: could not share a personal endpoint: {error}");
                    break;
                }
            }
        }
        for tombstone in self.settings.unsynced_provider_deletes() {
            let body = json!({
                "id": tombstone.id,
                "updatedAt": tombstone.deleted_at,
                "provider": null,
            });
            match self.put(token, "/api/provider", body).await {
                Ok(_) => self.settings.mark_provider_delete_synced(&tombstone.id)?,
                Err(error) => {
                    eprintln!("hook: could not share a deleted endpoint: {error}");
                    break;
                }
            }
        }
        Ok(())
    }

    async fn pull_provider(&self, token: &str, subject: &str) -> Result<(), String> {
        let response = self.get(token, "/api/provider").await?;
        let Some(remote) = response["providers"].as_array() else {
            return Ok(());
        };
        let local = self.settings.providers();
        // What the account has that this device does not, or has newer. The
        // key has its own route, so a metadata response never carries one.
        let mut wanted: Vec<String> = Vec::new();
        for entry in remote {
            if entry["deleted"].as_bool().unwrap_or(false) {
                continue;
            }
            let Some(id) = entry["id"].as_str() else {
                continue;
            };
            let at = entry["updatedAt"].as_i64().unwrap_or(0);
            let known = local
                .iter()
                .find(|provider| provider.slug().eq_ignore_ascii_case(id));
            let newer = match known {
                Some(known) => at > known.updated_at,
                None => true,
            };
            if newer && entry["hasKey"].as_bool().unwrap_or(false) {
                wanted.push(id.to_string());
            }
        }
        let mut live: Vec<crate::settings::CustomProvider> = Vec::new();
        if !wanted.is_empty() {
            let secret = self.get(token, "/api/provider/secret").await?;
            for entry in secret["providers"].as_array().cloned().unwrap_or_default() {
                let Some(id) = entry["id"].as_str() else {
                    continue;
                };
                if !wanted.iter().any(|wanted| wanted.eq_ignore_ascii_case(id)) {
                    continue;
                }
                let Some(provider) = provider_from(&entry) else {
                    continue;
                };
                // A row with no usable key is not an endpoint; adopting it would
                // leave this device with half a provider and no way to talk to
                // it. The next save on the other device fixes it.
                if !crate::settings::CustomProvider::is_complete(&provider) {
                    continue;
                }
                live.push(provider);
            }
        }
        // A tombstone is how this device learns an endpoint it still has is gone.
        let mut removed: Vec<(String, i64)> = Vec::new();
        for entry in remote {
            if !entry["deleted"].as_bool().unwrap_or(false) {
                continue;
            }
            if let Some(id) = entry["id"].as_str() {
                removed.push((id.to_string(), entry["updatedAt"].as_i64().unwrap_or(0)));
            }
        }
        if live.is_empty() && removed.is_empty() {
            return Ok(());
        }
        if !self.settings.adopt_providers(live, removed, subject) {
            return Ok(());
        }
        if let Some(signal) = self.settings_changed.get() {
            signal();
        }
        (self.emit)(
            "hook://sync",
            json!({
                "chats": false,
                "projects": false,
                "memory": false,
                "settings": true,
                "at": now_ms(),
            }),
        );
        Ok(())
    }

    // ── pull ────────────────────────────────────────────────────────────

    /// Pull the account's meta feed since the cursor; then refresh every chat
    /// that is open here — its delta, or its first window when the local
    /// store only had its name.
    async fn pull(&self, token: &str) -> Result<(), String> {
        let mut cursor = lock(&self.state).cursor;
        let mut chats_changed = false;
        let mut projects_changed = false;
        let mut memory_changed = false;
        let mut touched: Vec<String> = Vec::new();
        let open: HashSet<String> = lock(&self.open_chats).clone();
        let mut refresh: Vec<String> = Vec::new();
        let mut pages = 0;
        loop {
            let response = self
                .get(
                    token,
                    &format!("/api/sync/v2/changes?since={cursor}&limit=100"),
                )
                .await?;
            let changes = response["changes"].as_array().cloned().unwrap_or_default();
            let mut last = cursor;
            for change in changes {
                let kind = change["kind"].as_str().unwrap_or_default();
                let seq = change["seq"].as_i64().unwrap_or(last);
                match kind {
                    "chat" => {
                        let id = change["id"].as_str().unwrap_or_default().to_string();
                        if change["deleted"].as_bool() == Some(true) {
                            self.store.remove_synced(&id);
                            chats_changed = true;
                            touched.push(id.clone());
                        } else if let Ok(meta) =
                            serde_json::from_value::<ChatMeta>(change["meta"].clone())
                        {
                            match self.store.apply_feed_meta(&id, &meta) {
                                Ok((_, changed)) => {
                                    if changed {
                                        chats_changed = true;
                                        touched.push(id.clone());
                                    }
                                }
                                Err(error) => {
                                    eprintln!("hook: could not apply a chat's meta: {error}")
                                }
                            }
                            if open.contains(&id) && !refresh.contains(&id) {
                                refresh.push(id.clone());
                            }
                        }
                    }
                    "project" => {
                        let id = change["id"].as_str().unwrap_or_default().to_string();
                        if change["deleted"].as_bool() == Some(true) {
                            // Deleted on another computer: the row is gone for
                            // good, so a note whose folder no longer exists goes
                            // with it. A folder that is still here is this
                            // machine's copy of the project, and its next push
                            // puts it back rather than deleting someone's work
                            // by proxy.
                            if self.projects.forget_missing(&id) {
                                projects_changed = true;
                            }
                            lock(&self.state).project_versions.remove(&id);
                        } else if lock(&self.state)
                            .pending_project_deletes
                            .iter()
                            .any(|entry| entry == &id)
                        {
                            // Our own tombstone has not landed yet. Binding the
                            // row now would recreate the folder we just removed.
                        } else {
                            let name = change["name"].as_str().unwrap_or_default();
                            let description =
                                change["description"].as_str().unwrap_or_default();
                            let created_at = change["createdAt"].as_i64().unwrap_or(0);
                            let updated_at = change["updatedAt"].as_i64().unwrap_or(0);
                            match self.projects.bind(
                                &self.settings.projects_dir(),
                                &id,
                                name,
                                description,
                                created_at,
                                updated_at,
                            ) {
                                Ok(project) => {
                                    // It came from the account; pushing it straight
                                    // back would only bump the cursor for everyone.
                                    lock(&self.state).project_versions.insert(
                                        project.id,
                                        format!("{}|{}", project.name, project.description),
                                    );
                                    projects_changed = true;
                                }
                                Err(error) => {
                                    eprintln!("hook: could not bind a synced project: {error}")
                                }
                            }
                        }
                    }
                    "memory" => match serde_json::from_value::<Entry>(change["entry"].clone()) {
                        Ok(entry) => {
                            self.memory.apply_remote(vec![entry]);
                            memory_changed = true;
                        }
                        Err(error) => {
                            eprintln!("hook: skipping an unreadable synced memory: {error}")
                        }
                    },
                    _ => {}
                }
                last = seq;
            }
            cursor = last;
            lock(&self.state).cursor = cursor;
            self.save_state()?;
            pages += 1;
            if response["hasMore"].as_bool() != Some(true) || pages > 50 {
                break;
            }
        }
        // A chat whose window is open here follows the account at once: its
        // delta, or the tail window when its rows were never fetched.
        for id in &refresh {
            if let Err(error) = self.refresh_chat(token, id).await {
                eprintln!("hook: could not refresh the open chat: {error}");
            }
        }
        if chats_changed || projects_changed || memory_changed {
            (self.emit)(
                "hook://sync",
                json!({
                    "chats": chats_changed,
                    "ids": touched,
                    "projects": projects_changed,
                    "memory": memory_changed,
                    "at": now_ms(),
                }),
            );
        }
        Ok(())
    }

    /// Chats a window asked for (open_chat woke the engine). Drained at the
    /// top of a cycle so opening one is answered before the rest of the cycle.
    async fn refresh_wanted(&self, token: &str) {
        let pending: Vec<String> = {
            let mut set = lock(&self.refresh);
            set.drain().collect()
        };
        let open: HashSet<String> = lock(&self.open_chats).clone();
        for id in pending {
            // The window that asked may already be on another chat.
            if !open.is_empty() && !open.contains(&id) {
                continue;
            }
            if let Err(error) = self.refresh_chat(token, &id).await {
                eprintln!("hook: could not refresh a chat: {error}");
            }
        }
    }

    /// Bring one chat's local copy up to the account: the tail window when the
    /// local store only has the chat's name, otherwise the delta since its rev.
    /// Emits hook://chat-rows when anything changed.
    pub async fn refresh_chat(&self, token: &str, id: &str) -> Result<(), String> {
        let Some(head) = self.store.head(id)? else {
            return Ok(());
        };
        if head.meta.is_local_only() || head.trashed {
            return Ok(());
        }
        if !head.ordered {
            return self.fetch_window_head(token, id).await;
        }
        self.pull_delta_from(token, id, head.rev, head.order_rev).await
    }

    /// Fetch a chat's tail window and adopt its order.
    async fn fetch_window_head(&self, token: &str, id: &str) -> Result<(), String> {
        let (status, value) = self
            .get_status(token, &format!("/api/sync/v2/chats/{id}/window?limit={TAIL}"))
            .await?;
        if status == 404 {
            // The account has no such chat (yet): a chat created here and not
            // pushed yet is fine; one that was deleted elsewhere is dropped.
            let local = self.store.head(id)?.map(|h| h.rev).unwrap_or(0);
            if local > 0 {
                self.store.remove_synced(id);
                (self.emit)(
                    "hook://sync",
                    json!({ "chats": true, "ids": [id], "at": now_ms() }),
                );
            }
            return Ok(());
        }
        if !(200..300).contains(&status) {
            return Err(sync_error(&value, status));
        }
        self.apply_window_value(token, id, &value).await?;
        Ok(())
    }

    async fn apply_window_value(
        &self,
        token: &str,
        id: &str,
        value: &Value,
    ) -> Result<crate::chatdb::ApplyOutcome, String> {
        let rev = value["rev"].as_i64().unwrap_or(0);
        let order_rev = value["orderRev"].as_i64().unwrap_or(0);
        let order: Vec<String> = value
            .get("order")
            .and_then(|o| serde_json::from_value(o.clone()).ok())
            .unwrap_or_default();
        let rows: Vec<Message> = value
            .get("rows")
            .and_then(|r| serde_json::from_value(r.clone()).ok())
            .unwrap_or_default();
        let meta: Option<ChatMeta> = value
            .get("meta")
            .filter(|m| !m.is_null())
            .and_then(|m| serde_json::from_value(m.clone()).ok());
        let _ = self.download_media_rows(token, id, &rows).await;
        let outcome = self
            .store
            .apply_window(id, meta.as_ref(), rev, order_rev, &order, &rows)?;
        Ok(outcome)
    }

    /// Pull a chat's rows changed since 'since' and apply them.
    async fn pull_delta_from(
        &self,
        token: &str,
        id: &str,
        since: i64,
        orev: i64,
    ) -> Result<(), String> {
        let mut rev = since;
        let mut order_rev = orev;
        let mut guard = 0;
        loop {
            let (status, value) = self
                .get_status(
                    token,
                    &format!("/api/sync/v2/chats/{id}/messages?since={rev}&orev={order_rev}&limit=500"),
                )
                .await?;
            if status == 404 {
                let local = self.store.head(id)?.map(|h| h.rev).unwrap_or(0);
                if local > 0 {
                    self.store.remove_synced(id);
                    (self.emit)(
                        "hook://sync",
                        json!({ "chats": true, "ids": [id], "at": now_ms() }),
                    );
                }
                return Ok(());
            }
            if !(200..300).contains(&status) {
                return Err(sync_error(&value, status));
            }
            let next_rev = value["rev"].as_i64().unwrap_or(rev);
            let next_orev = value["orderRev"].as_i64().unwrap_or(order_rev);
            let local_rev = self.store.head(id)?.map(|h| h.rev).unwrap_or(0);
            if next_rev < local_rev {
                // An answer older than what this store already applied (a push
                // landed meanwhile). Nothing to do.
                return Ok(());
            }
            let order: Option<Vec<String>> = value
                .get("order")
                .filter(|o| !o.is_null())
                .and_then(|o| serde_json::from_value(o.clone()).ok());
            let rows: Vec<Message> = value
                .get("upserts")
                .and_then(|r| serde_json::from_value(r.clone()).ok())
                .unwrap_or_default();
            let removed: Vec<String> = value
                .get("removed")
                .and_then(|r| serde_json::from_value(r.clone()).ok())
                .unwrap_or_default();
            let meta: Option<ChatMeta> = value
                .get("meta")
                .filter(|m| !m.is_null())
                .and_then(|m| serde_json::from_value(m.clone()).ok());
            let _ = self.download_media_rows(token, id, &rows).await;
            let _outcome = self.store.apply_delta(
                id,
                next_rev,
                next_orev,
                order.as_deref(),
                &rows,
                &removed,
                meta.as_ref(),
            )?;
            let more = value["hasMore"].as_bool() == Some(true) && next_rev > rev;
            if more {
                rev = next_rev;
                order_rev = next_orev;
                guard += 1;
                if guard > 200 {
                    break;
                }
                continue;
            }
            break;
        }
        Ok(())
    }

    /// Refresh one chat from the account now: the window when the local store
    /// only has its name, otherwise the delta since its rev. Used before a turn
    /// a controller asked this machine to run (turn.start), where the chat is
    /// not open in any window here.
    pub async fn refresh_chat_now(&self, id: &str) -> Result<(), String> {
        if !self.auth.required() {
            return Ok(());
        }
        let Some(token) = self.auth.token() else {
            return Ok(());
        };
        self.refresh_chat(&token, id).await
    }

    /// The history page before one message, from the account (the caller has
    /// already checked the local store does not hold it).
    pub async fn page_before(
        &self,
        id: &str,
        before_id: &str,
        limit: usize,
    ) -> Result<ChatPage, String> {
        if let Some(page) = self.store.page_before(id, before_id, limit)? {
            if page.complete {
                return Ok(page);
            }
        }
        let token = self
            .auth
            .token()
            .ok_or_else(|| "Sign in to read older messages.".to_string())?;
        let (status, value) = self
            .get_status(
                &token,
                &format!("/api/sync/v2/chats/{id}/window?before={before_id}&limit={limit}"),
            )
            .await?;
        if status == 409 {
            return Err("stale_window".into());
        }
        if !(200..300).contains(&status) {
            return Err(sync_error(&value, status));
        }
        let rows: Vec<Message> = value
            .get("rows")
            .and_then(|r| serde_json::from_value(r.clone()).ok())
            .unwrap_or_default();
        let has_more_before = value["hasMoreBefore"].as_bool().unwrap_or(false);
        let _ = self.download_media_rows(&token, id, &rows).await;
        let _ = self.store.apply_page(id, &rows)?;
        Ok(ChatPage {
            messages: rows,
            has_more_before,
            complete: true,
        })
    }

    /// Make sure the whole chat is on this machine before a turn reads it: the
    /// engine replays the conversation from the store. Fetches the missing
    /// pages from the account (the tail when the order is not known, then the
    /// pages before it) until every ordered message has its row here.
    pub async fn ensure_complete(&self, id: &str) -> Result<(), String> {
        if self.store.is_complete(id) {
            return Ok(());
        }
        let Some(head) = self.store.head(id)? else {
            return Err("Chat not found".into());
        };
        if head.meta.is_local_only() {
            return Ok(());
        }
        let token = self.auth.token().ok_or_else(|| {
            "This conversation is still loading and you are not signed in.".to_string()
        })?;
        if !head.ordered {
            self.fetch_window_head(&token, id).await?;
        }
        let mut guard = 0;
        loop {
            if self.store.is_complete(id) {
                return Ok(());
            }
            let Some(anchor) = self.store.fill_anchor(id)? else {
                if self.store.is_complete(id) {
                    return Ok(());
                }
                return Err("This conversation could not be loaded completely.".into());
            };
            let (status, value) = self
                .get_status(
                    &token,
                    &format!("/api/sync/v2/chats/{id}/window?before={anchor}&limit=200"),
                )
                .await?;
            if !(200..300).contains(&status) {
                return Err(sync_error(&value, status));
            }
            let rows: Vec<Message> = value
                .get("rows")
                .and_then(|r| serde_json::from_value(r.clone()).ok())
                .unwrap_or_default();
            if rows.is_empty() {
                return Err("This conversation could not be loaded completely.".into());
            }
            let _ = self.download_media_rows(&token, id, &rows).await;
            let _ = self.store.apply_page(id, &rows)?;
            guard += 1;
            if guard > 500 {
                return Err("This conversation is too long to load right now.".into());
            }
        }
    }

    /// Download the pictures the rows name. Returns false when a picture
    /// failed for a reason worth retrying later.
    async fn download_media_rows(&self, token: &str, chat_id: &str, rows: &[Message]) -> bool {
        let mut retry = false;
        for message in rows {
            for attachment in &message.attachments {
                let Some(digest) = attachment
                    .sha256
                    .as_deref()
                    .filter(|digest| !digest.is_empty())
                else {
                    continue;
                };
                if self.store.image_exists(chat_id, &attachment.id) {
                    continue;
                }
                let response = self
                    .client
                    .get(self.url(&format!("/api/sync/media/{digest}")))
                    .bearer_auth(token)
                    .send()
                    .await;
                match response {
                    Ok(response) if response.status().is_success() => {
                        match response.bytes().await {
                            Ok(bytes) => {
                                if let Err(error) =
                                    self.store.write_remote_image(chat_id, attachment, &bytes)
                                {
                                    eprintln!("hook: could not store a synced picture: {error}");
                                }
                            }
                            Err(error) => {
                                eprintln!("hook: picture download failed: {error}");
                                retry = true;
                            }
                        }
                    }
                    Ok(response) if response.status() == reqwest::StatusCode::NOT_FOUND => {}
                    Ok(response) => {
                        eprintln!("hook: picture download failed ({})", response.status());
                        retry = true;
                    }
                    Err(error) => {
                        eprintln!("hook: picture download failed: {error}");
                        retry = true;
                    }
                }
            }
        }
        !retry
    }

    /// A window opened on this chat: its delta follows the account while it is
    /// on screen.
    pub fn note_open(&self, chat_id: &str) {
        lock(&self.open_chats).insert(chat_id.to_string());
    }

    pub fn note_closed(&self, chat_id: &str) {
        lock(&self.open_chats).remove(chat_id);
    }

    /// A window asked for this chat's newest state (open_chat). The next cycle
    /// refreshes it first.
    pub fn wake_chat(&self, chat_id: &str) {
        lock(&self.refresh).insert(chat_id.to_string());
        self.notify.notify_one();
    }


    // ── project repositories ────────────────────────────────────────────
    async fn prepare_projects(&self) {
        // The account hosts no project repositories (see `git::ACCOUNT_SYNC`):
        // there is nothing to clone, pull or keep in step.
        if !crate::git::ACCOUNT_SYNC {
            return;
        }
        let Some(git) = &self.git else {
            return;
        };
        let config = self.data_dir.join("agent-home").join("gitconfig");
        if !config.is_file() {
            return;
        }
        let Ok(projects) = self.projects.list(&self.settings.projects_dir()) else {
            return;
        };
        let mut prepared_here = 0;
        for project in projects {
            if lock(&self.state)
                .prepared
                .iter()
                .any(|id| id == &project.id)
            {
                continue;
            }
            let path = PathBuf::from(&project.path);
            if !path.is_dir() {
                continue;
            }
            if let Err(error) = git::prepare_project(
                git,
                &config,
                &path,
                self.auth.base_url(),
                &project.id,
            ) {
                eprintln!("hook: could not prepare {}: {error}", project.name);
                continue;
            }
            // A project that only exists on the account (started on another
            // computer) arrives by pulling; an existing local project gets one
            // initial snapshot so the other computers can pull it.
            if !git::has_commits(git, &config, &path) {
                if let Err(error) = git::pull_into_empty(git, &config, &path).await {
                    eprintln!("hook: could not fetch {}: {error}", project.name);
                    continue;
                }
            }
            if !git::has_commits(git, &config, &path) {
                if let Err(error) = git::initial_snapshot(git, &config, &path) {
                    eprintln!("hook: could not snapshot {}: {error}", project.name);
                    continue;
                }
            }
            // Save whatever the account does not have yet. This retries a
            // snapshot whose first push failed and is a no-op when a pull just
            // brought the project down.
            if git::has_commits(git, &config, &path) {
                if let Err(error) = git::push(git, &config, &path).await {
                    eprintln!("hook: could not save {}: {error}", project.name);
                    continue;
                }
            }
            lock(&self.state).prepared.push(project.id.clone());
            self.save_state().ok();
            prepared_here += 1;
            if prepared_here >= MAX_PREPARED_PER_CYCLE {
                break;
            }
        }
    }
}

/// Whether a sync failure is the weather rather than a bug: no connection at
/// all, or a gateway status (502, 503, 504) while the server restarts for a
/// deploy. `parse` reports the bare status code when the response carried no
/// JSON error of its own, which is what a gateway's own page looks like.
/// The sentence for an answer that is not a success.
fn sync_error(value: &Value, status: u16) -> String {
    let message = value
        .get("error")
        .and_then(|error| error.get("message"))
        .and_then(|message| message.as_str())
        .unwrap_or_default();
    if message.is_empty() {
        format!("Hook sync: {status}")
    } else {
        format!("Hook sync: {message}")
    }
}

/// The payload of a hook://chat-rows event: the persisted rows that changed
/// for a chat (a delta the window applies by message id).
pub(crate) fn chat_rows_json(
    chat_id: &str,
    rows: &[Message],
    removed: &[String],
    order: Option<&[String]>,
    meta: Option<&ChatMeta>,
) -> Value {
    let mut payload = json!({ "chatId": chat_id, "rows": rows, "removed": removed });
    if let Some(order) = order {
        payload["order"] = json!(order);
    }
    if let Some(meta) = meta {
        payload["meta"] = json!(meta);
    }
    payload
}

fn transient_sync_failure(error: &str) -> bool {
    error.starts_with("Could not reach")
        || matches!(error, "Hook sync: 502" | "Hook sync: 503" | "Hook sync: 504")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::StoredSession;
    use crate::store::{Chat, Message};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn offline_and_gateway_failures_are_the_weather_not_a_sentry_report() {
        assert!(transient_sync_failure("Could not reach Hook: connection refused"));
        assert!(transient_sync_failure("Hook sync: 502"));
        assert!(transient_sync_failure("Hook sync: 503"));
        assert!(transient_sync_failure("Hook sync: 504"));
        // A server answering with its own error is a real failure to report.
        assert!(!transient_sync_failure("Hook sync: failed"));
        assert!(!transient_sync_failure("Hook sync: 500"));
        assert!(!transient_sync_failure("Hook sync: 409"));
    }

    fn header_end(bytes: &[u8]) -> Option<usize> {
        bytes.windows(4).position(|window| window == b"\r\n\r\n")
    }

    async fn read_request(
        socket: &mut tokio::net::TcpStream,
    ) -> Option<(String, String, Value)> {
        let mut buffer = Vec::new();
        let mut chunk = [0u8; 8192];
        loop {
            let read = socket.read(&mut chunk).await.ok()?;
            if read == 0 {
                break;
            }
            buffer.extend_from_slice(&chunk[..read]);
            if let Some(end) = header_end(&buffer) {
                let head = String::from_utf8_lossy(&buffer[..end]).to_string();
                let length = head
                    .lines()
                    .find_map(|line| {
                        let lower = line.to_ascii_lowercase();
                        lower
                            .strip_prefix("content-length:")
                            .and_then(|value| value.trim().parse::<usize>().ok())
                    })
                    .unwrap_or(0);
                if buffer.len() >= end + 4 + length {
                    break;
                }
            }
        }
        let end = header_end(&buffer)?;
        let head = String::from_utf8_lossy(&buffer[..end]).to_string();
        let mut lines = head.lines();
        let request_line = lines.next()?;
        let mut parts = request_line.split_whitespace();
        let method = parts.next()?.to_string();
        let path = parts.next()?.to_string();
        let body = String::from_utf8_lossy(&buffer[end + 4..]).to_string();
        Some((
            method,
            path,
            serde_json::from_str(&body).unwrap_or(Value::Null),
        ))
    }

    /// A tiny HTTP/1.1 JSON server: enough for one sync cycle.
    async fn mock_server(
        handler: impl Fn(&str, &str, &Value) -> Value + Send + Sync + 'static,
    ) -> (String, Arc<Mutex<Vec<(String, String, Value)>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let seen: Arc<Mutex<Vec<(String, String, Value)>>> =
            Arc::new(Mutex::new(Vec::new()));
        let requests = seen.clone();
        let handler = Arc::new(handler);
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let requests = requests.clone();
                let handler = handler.clone();
                tokio::spawn(async move {
                    if let Some((method, path, body)) = read_request(&mut socket).await {
                        requests
                            .lock()
                            .unwrap()
                            .push((method.clone(), path.clone(), body.clone()));
                        let payload = handler(&method, &path, &body);
                        let text = payload.to_string();
                        let response = format!(
                            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                            text.len(),
                            text
                        );
                        let _ = socket.write_all(response.as_bytes()).await;
                    }
                });
            }
        });
        (format!("http://{address}"), seen)
    }

    struct Fixture {
        base: PathBuf,
        auth: Arc<AuthStore>,
        store: Arc<Store>,
        projects: Arc<ProjectsStore>,
        settings: Arc<SettingsStore>,
    }

    fn fixture(base_url: &str) -> Fixture {
        // One product's data directory and the shared folder a real install gets
        // from `lib::shared_dir()`, both under this test's own root.
        let root = std::env::temp_dir().join(format!("hook-sync-{}", uuid::Uuid::new_v4()));
        let base = root.join("app.hook.chat");
        fs::create_dir_all(&base).unwrap();
        let auth = Arc::new(AuthStore::new(
            &base,
            Some(root.join("app.hook")),
            base_url,
            true,
            "",
        ));
        auth.save_session(&StoredSession {
            token: "hk_test_sync_token_0123456789abcdef".into(),
            email: "member@example.test".into(),
            name: Some("Member".into()),
            subject: "subject-sync".into(),
            signed_in_at: 0,
            git_token: None,
            plan: None,
            cloud_sync: None,
            advanced_mode: None,
            compact_auto: None,
            compact_at: None,
            compact_self: None,
        })
        .unwrap();
        let store = Arc::new(Store::new(base.clone()).unwrap());
        let projects = Arc::new(ProjectsStore::new(&base));
        let settings = Arc::new(SettingsStore::new(&base));
        settings
            .set_projects_dir(&base.join("projects").to_string_lossy())
            .unwrap();
        Fixture {
            base,
            auth,
            store,
            projects,
            settings,
        }
    }

    /// A tiny account service that speaks the row protocol: the same endpoints
    /// and the same merge rules as server/sync.mjs (v2) — enough for a real
    /// cycle. A test mutates it directly to play "the other computer".
    #[derive(Default, Clone)]
    struct FakeChat {
        meta: Value,
        rev: i64,
        order_rev: i64,
        order: Vec<String>,
        rows: HashMap<String, (Value, i64)>,
        removed: HashMap<String, i64>,
        seq: i64,
        deleted: bool,
    }

    #[derive(Default)]
    struct FakeAccount {
        chats: HashMap<String, FakeChat>,
        seq: i64,
    }

    impl FakeAccount {
        fn manifest(chat: &FakeChat) -> String {
            let mut parts = String::new();
            for id in &chat.order {
                if let Some((value, _)) = chat.rows.get(id) {
                    let body = serde_json::to_string(value).unwrap_or_default();
                    parts.push_str(id);
                    parts.push(':');
                    parts.push_str(&crate::store::sha256_hex(body.as_bytes()));
                    parts.push('\n');
                }
            }
            crate::store::sha256_hex(parts.as_bytes())
        }

        /// Another computer adds or changes one row of a chat.
        fn other_device_row(&mut self, id: &str, row: Value, updated_at: i64) {
            let chat = self.chats.entry(id.to_string()).or_default();
            let mid = row["id"].as_str().unwrap_or_default().to_string();
            let next = chat.rev + 1;
            if !chat.order.contains(&mid) {
                chat.order.push(mid.clone());
                chat.order_rev += 1;
            }
            chat.rows.insert(mid, (row, next));
            chat.rev = next;
            let count = Self::visible(chat).len();
            if let Some(meta) = chat.meta.as_object_mut() {
                meta.insert("updatedAt".into(), json!(updated_at));
                meta.insert("messageCount".into(), json!(count));
            }
            self.seq += 1;
            chat.seq = self.seq;
        }

        fn visible(chat: &FakeChat) -> Vec<&Value> {
            chat.order
                .iter()
                .filter_map(|id| chat.rows.get(id).map(|(row, _)| row))
                .filter(|row| row["hidden"] != true && row["role"] != "tool")
                .collect()
        }

        fn feed(&self, since: i64) -> Value {
            let mut changes: Vec<Value> = Vec::new();
            for (id, chat) in &self.chats {
                if chat.seq <= since {
                    continue;
                }
                if chat.deleted {
                    changes.push(json!({
                        "kind": "chat", "id": id, "seq": chat.seq, "deleted": true,
                        "updatedAt": chat.meta["updatedAt"],
                    }));
                } else {
                    changes.push(json!({
                        "kind": "chat", "id": id, "seq": chat.seq, "deleted": false,
                        "updatedAt": chat.meta["updatedAt"], "rev": chat.rev,
                        "orderRev": chat.order_rev, "manifest": Self::manifest(chat),
                        "meta": chat.meta,
                    }));
                }
            }
            changes.sort_by_key(|change| change["seq"].as_i64().unwrap_or(0));
            let cursor = changes
                .last()
                .map(|change| change["seq"].as_i64().unwrap_or(since))
                .unwrap_or(since);
            json!({ "cursor": cursor, "hasMore": false, "changes": changes })
        }

        fn delta(&self, id: &str, since: i64, orev: i64) -> Value {
            let Some(chat) = self.chats.get(id).filter(|chat| !chat.deleted) else {
                return json!({ "error": { "code": "not_found", "message": "not found" } });
            };
            let upserts: Vec<Value> = chat
                .order
                .iter()
                .filter_map(|mid| {
                    let (value, rev) = chat.rows.get(mid)?;
                    (*rev > since).then(|| value.clone())
                })
                .collect();
            let mut removed: Vec<String> = chat
                .removed
                .iter()
                .filter(|(_, rev)| **rev > since)
                .map(|(id, _)| id.clone())
                .collect();
            removed.sort();
            let mut out = json!({
                "rev": chat.rev, "orderRev": chat.order_rev, "hasMore": false,
                "upserts": upserts, "removed": removed, "meta": chat.meta,
            });
            if orev == 0 || chat.order_rev > orev {
                out["order"] = json!(chat.order);
            }
            out
        }

        fn window(&self, id: &str, before: Option<&str>, limit: usize) -> Value {
            let Some(chat) = self.chats.get(id).filter(|chat| !chat.deleted) else {
                return json!({ "error": { "code": "not_found", "message": "not found" } });
            };
            let end = match before {
                None => chat.order.len(),
                Some(anchor) => match chat.order.iter().position(|mid| mid == anchor) {
                    Some(at) => at,
                    None => return json!({ "error": { "code": "stale_window", "message": "stale" } }),
                },
            };
            let start = end.saturating_sub(limit);
            let rows: Vec<Value> = chat.order[start..end]
                .iter()
                .filter_map(|mid| chat.rows.get(mid).map(|(row, _)| row.clone()))
                .collect();
            json!({
                "rev": chat.rev, "orderRev": chat.order_rev, "meta": chat.meta,
                "order": chat.order, "rows": rows, "hasMoreBefore": start > 0,
            })
        }

        fn push(&mut self, body: &Value) -> Value {
            let mut results = Vec::new();
            for entry in body["chats"].as_array().cloned().unwrap_or_default() {
                let id = entry["id"].as_str().unwrap_or_default().to_string();
                if entry["deleted"].as_bool() == Some(true) {
                    let chat = self.chats.entry(id.clone()).or_default();
                    chat.deleted = true;
                    self.seq += 1;
                    chat.seq = self.seq;
                    results.push(json!({
                        "id": id, "seq": chat.seq, "deleted": true,
                        "rev": chat.rev, "orderRev": chat.order_rev,
                    }));
                    continue;
                }
                let chat = self.chats.entry(id.clone()).or_default();
                if chat.deleted && entry["restored"] != true {
                    results.push(json!({ "id": id, "seq": chat.seq, "deleted": true, "rev": chat.rev }));
                    continue;
                }
                let restored = chat.deleted;
                let base_rev = entry["baseRev"].as_i64().unwrap_or(0);
                let base_order_rev = entry["baseOrderRev"].as_i64().unwrap_or(0);
                let mut changed = false;
                if restored {
                    chat.deleted = false;
                    chat.rows.clear();
                    chat.removed.clear();
                    chat.order.clear();
                    changed = true;
                }
                let next_rev = chat.rev + 1;
                let mut touched: HashMap<String, (Value, i64)> = HashMap::new();
                let mut sent_same: HashSet<String> = HashSet::new();
                let mut new_ids: Vec<String> = Vec::new();
                for row in entry["rows"].as_array().cloned().unwrap_or_default() {
                    let mid = row["id"].as_str().unwrap_or_default().to_string();
                    let stored = chat.rows.get(&mid).map(|(value, _)| value.clone());
                    let keep_stored = stored.as_ref().is_some_and(|stored| {
                        stored["status"] == "complete"
                            && matches!(
                                row["status"].as_str(),
                                Some("streaming" | "aborted" | "interrupted")
                            )
                    });
                    if keep_stored {
                        continue;
                    }
                    if stored.as_ref() == Some(&row) {
                        sent_same.insert(mid);
                        continue;
                    }
                    if stored.is_none() {
                        new_ids.push(mid.clone());
                    }
                    touched.insert(mid, (row, next_rev));
                    changed = true;
                }
                let mut removed_now: Vec<String> = Vec::new();
                for rid in entry["removed"].as_array().cloned().unwrap_or_default() {
                    let rid = rid.as_str().unwrap_or_default().to_string();
                    if chat.rows.remove(&rid).is_some() {
                        removed_now.push(rid);
                        changed = true;
                    }
                }
                if !removed_now.is_empty() {
                    chat.order.retain(|mid| !removed_now.contains(mid));
                    for rid in &removed_now {
                        chat.removed.insert(rid.clone(), next_rev);
                    }
                }
                let order_before = chat.order.clone();
                let sent_order: Option<Vec<String>> = entry.get("order").and_then(|order| order.as_array()).map(|order| {
                    order
                        .iter()
                        .filter_map(|mid| mid.as_str().map(str::to_string))
                        .collect()
                });
                if let Some(order) = sent_order {
                    let incoming_at = entry["meta"]["updatedAt"].as_i64().unwrap_or(0);
                    let stored_at = chat.meta["updatedAt"].as_i64().unwrap_or(0);
                    let incoming_owns = chat.rev == 0 || restored || incoming_at > stored_at;
                    chat.order = if incoming_owns {
                        merge_order(&order, &order_before)
                    } else {
                        merge_order(&order_before, &order)
                    };
                }
                for mid in &new_ids {
                    if !chat.order.contains(mid) {
                        chat.order.push(mid.clone());
                    }
                }
                for (mid, pair) in touched {
                    chat.rows.insert(mid, pair);
                }
                chat.order.retain(|mid| chat.rows.contains_key(mid));
                if chat.order != order_before {
                    changed = true;
                }
                if let Some(meta) = entry.get("meta").filter(|meta| !meta.is_null()) {
                    let stored_at = chat.meta["updatedAt"].as_i64().unwrap_or(0);
                    let incoming_at = meta["updatedAt"].as_i64().unwrap_or(0);
                    if chat.meta.is_null() || restored || incoming_at >= stored_at {
                        chat.meta = meta.clone();
                        changed = true;
                    }
                }
                if chat.meta.is_null() {
                    chat.meta = entry["meta"].clone();
                }
                let (count, preview) = {
                    let visible = Self::visible(chat);
                    let last = visible
                        .iter()
                        .rev()
                        .find(|row| !row["content"].as_str().unwrap_or("").trim().is_empty());
                    let preview: String = last
                        .map(|row| row["content"].as_str().unwrap_or("").replace('\n', " "))
                        .unwrap_or_default()
                        .chars()
                        .take(160)
                        .collect();
                    (visible.len(), preview)
                };
                chat.meta["messageCount"] = json!(count);
                chat.meta["preview"] = json!(preview);
                if !changed {
                    results.push(json!({
                        "id": id, "seq": chat.seq, "deleted": false, "unchanged": true,
                        "rev": chat.rev, "orderRev": chat.order_rev, "meta": chat.meta,
                    }));
                    continue;
                }
                self.seq += 1;
                chat.seq = self.seq;
                chat.rev = next_rev;
                if chat.order != order_before {
                    chat.order_rev += 1;
                }
                let mut result = json!({
                    "id": id, "seq": chat.seq, "deleted": false, "rev": chat.rev,
                    "orderRev": chat.order_rev, "meta": chat.meta,
                });
                if base_order_rev == 0 || chat.order_rev > base_order_rev {
                    result["order"] = json!(chat.order);
                }
                if base_rev > 0 || entry.get("order").is_some() {
                    let upserts: Vec<Value> = chat
                        .order
                        .iter()
                        .filter_map(|mid| {
                            if sent_same.contains(mid) {
                                return None;
                            }
                            let (value, rev) = chat.rows.get(mid)?;
                            (*rev > base_rev).then(|| value.clone())
                        })
                        .collect();
                    let removed: Vec<String> = chat
                        .removed
                        .iter()
                        .filter(|(rid, rev)| **rev > base_rev && !removed_now.contains(rid))
                        .map(|(rid, _)| rid.clone())
                        .collect();
                    result["upserts"] = json!(upserts);
                    result["removed"] = json!(removed);
                }
                results.push(result);
            }
            json!({ "cursor": self.seq, "results": results })
        }
    }

    /// The server's mergeOrder rule: the owner's order is the base; ids only
    /// the other side has are spliced after the last shared id before them.
    fn merge_order(winner: &[String], loser: &[String]) -> Vec<String> {
        let winner_ids: HashSet<&str> = winner.iter().map(String::as_str).collect();
        let mut groups: HashMap<String, Vec<String>> = HashMap::new();
        let mut anchor = String::new();
        for id in loser {
            if winner_ids.contains(id.as_str()) {
                anchor = id.clone();
                continue;
            }
            groups.entry(anchor.clone()).or_default().push(id.clone());
        }
        let mut ordered: Vec<String> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        for id in groups.get("").cloned().unwrap_or_default() {
            if seen.insert(id.clone()) {
                ordered.push(id);
            }
        }
        for id in winner {
            if seen.insert(id.clone()) {
                ordered.push(id.clone());
            }
            for extra in groups.get(id).cloned().unwrap_or_default() {
                if seen.insert(extra.clone()) {
                    ordered.push(extra);
                }
            }
        }
        ordered
    }

    fn fake_handle(account: &Arc<Mutex<FakeAccount>>, method: &str, path: &str, body: &Value) -> Value {
        let (route, query) = path.split_once('?').unwrap_or((path, ""));
        let param = |name: &str| -> Option<String> {
            query.split('&').find_map(|pair| {
                let (key, value) = pair.split_once('=')?;
                (key == name).then(|| value.to_string())
            })
        };
        if method == "POST" && route == "/api/sync/v2/chats" {
            return account.lock().unwrap().push(body);
        }
        if method == "GET" && route == "/api/sync/v2/changes" {
            let since = param("since").and_then(|v| v.parse().ok()).unwrap_or(0);
            return account.lock().unwrap().feed(since);
        }
        if method == "GET" && route.starts_with("/api/sync/v2/chats/") {
            let rest = &route["/api/sync/v2/chats/".len()..];
            if let Some(id) = rest.strip_suffix("/messages") {
                let since = param("since").and_then(|v| v.parse().ok()).unwrap_or(0);
                let orev = param("orev").and_then(|v| v.parse().ok()).unwrap_or(0);
                return account.lock().unwrap().delta(id, since, orev);
            }
            if let Some(id) = rest.strip_suffix("/window") {
                let limit = param("limit").and_then(|v| v.parse().ok()).unwrap_or(30);
                let before = param("before");
                return account.lock().unwrap().window(id, before.as_deref(), limit);
            }
        }
        // Account routes this fake does not model (provider, projects, ...):
        // an empty answer, the way an older service would.
        json!({})
    }

    /// A mock server backed by the fake account. on_push runs when a push
    /// arrives, before the merge — the place a test plays a turn writing to the
    /// store while the request is in flight.
    async fn fake_http(
        account: Arc<Mutex<FakeAccount>>,
        on_push: Option<Arc<dyn Fn(&str) + Send + Sync>>,
    ) -> (String, Arc<Mutex<Vec<(String, String, Value)>>>) {
        mock_server(move |method, path, body| {
            if method == "POST" && path.split('?').next() == Some("/api/sync/v2/chats") {
                if let Some(hook) = &on_push {
                    for entry in body["chats"].as_array().cloned().unwrap_or_default() {
                        if let Some(id) = entry["id"].as_str() {
                            hook(id);
                        }
                    }
                }
            }
            fake_handle(&account, method, path, body)
        })
        .await
    }

    fn engine(fixture: &Fixture, emit: Emitter) -> SyncEngine {
        {
            let emit = emit.clone();
            fixture
                .store
                .on_change(Arc::new(move |event, payload| emit(event, payload)));
        }
        SyncEngine::new(
            emit,
            &fixture.base,
            fixture.auth.clone(),
            fixture.store.clone(),
            fixture.projects.clone(),
            fixture.settings.clone(),
            Arc::new(MemoryStore::new(
                &fixture.base,
                fixture.base.parent().map(|parent| parent.join("app.hook")),
                Default::default(),
            )),
            None,
        )
    }

    #[test]
    fn the_switch_is_what_decides_whether_sync_runs() {
        let fixture = fixture("http://127.0.0.1:1");
        // An account file from before the switch existed is not a refusal.
        assert_eq!(policy_for(&fixture.auth), (true, true, None));

        // The plan is a label, never a door: an account that carried `free`
        // syncs exactly like one that carried `pro`.
        let mut session = fixture.auth.session().expect("a session");
        session.plan = Some("free".into());
        fixture.auth.save_session(&session).unwrap();
        assert_eq!(policy_for(&fixture.auth), (true, true, None));

        session.plan = Some("pro".into());
        session.cloud_sync = Some(false);
        fixture.auth.save_session(&session).unwrap();
        assert_eq!(policy_for(&fixture.auth), (true, false, Some("off")));

        session.cloud_sync = Some(true);
        fixture.auth.save_session(&session).unwrap();
        assert_eq!(policy_for(&fixture.auth), (true, true, None));
    }

    #[tokio::test]
    async fn a_local_chat_is_pushed_and_the_merged_version_is_applied() {
        let account = Arc::new(Mutex::new(FakeAccount::default()));
        let (url, seen) = fake_http(account.clone(), None).await;

        let fixture = fixture(&url);
        let mut chat = Chat::new();
        chat.meta.title = "Local work".into();
        chat.messages.push(Message::new("user", "start here", "complete"));
        fixture.store.save(&mut chat).unwrap();
        let id = chat.meta.id.clone();

        let engine = engine(&fixture, Arc::new(|_, _| {}));
        engine.cycle().await.expect("one cycle");

        // Only what changed goes up: the meta, the order and the one new row —
        // not a whole document.
        let posted = seen
            .lock()
            .unwrap()
            .iter()
            .find(|(method, path, _)| method == "POST" && path == "/api/sync/v2/chats")
            .cloned();
        let (_, _, body) = posted.expect("the local chat reaches the account");
        let entry = &body["chats"][0];
        assert_eq!(entry["id"], json!(id));
        assert!(entry["meta"].is_object());
        assert_eq!(entry["rows"].as_array().map(|rows| rows.len()), Some(1));
        assert!(entry.get("baseRev").is_some());
        assert_eq!(engine.status().pending, 0);
        assert_eq!(fixture.store.head(&id).unwrap().unwrap().rev, 1);
        assert!(fixture.base.join("sync.json").is_file());

        // The other computer answers while this one is idle: one new row and a
        // newer meta.
        {
            let mut account = account.lock().unwrap();
            let updated = account.chats[&id].meta["updatedAt"].as_i64().unwrap_or(0) + 1000;
            account.other_device_row(
                &id,
                json!({
                    "id": "m-remote",
                    "role": "assistant",
                    "content": "from the other computer",
                    "createdAt": 2000,
                    "status": "complete"
                }),
                updated,
            );
        }
        // Closed here: the list learns the new meta, the rows are not fetched.
        engine.cycle().await.expect("second cycle");
        let head = fixture.store.head(&id).unwrap().unwrap();
        assert_eq!(head.meta.message_count, 2);
        assert_eq!(
            fixture.store.load(&id).unwrap().messages.len(),
            1,
            "a chat that is not open takes no rows from the feed"
        );
        assert_eq!(engine.status().pending, 0);

        // Opened: the delta brings only the row that was added.
        engine.note_open(&id);
        engine.wake_chat(&id);
        engine.cycle().await.expect("third cycle");
        let merged = fixture.store.load(&id).unwrap();
        assert_eq!(merged.messages.len(), 2);
        assert_eq!(merged.messages[1].content, "from the other computer");
        fs::remove_dir_all(fixture.base.parent().unwrap()).ok();
    }
    #[tokio::test]
    async fn more_than_ten_changed_projects_are_pushed_in_batches() {
        let (url, seen) = mock_server(|method, path, body| {
            match (method, path.split('?').next()) {
                ("POST", Some("/api/sync/projects")) => {
                    let projects = body["projects"].as_array().cloned().unwrap_or_default();
                    serde_json::json!({
                        "results": projects
                            .iter()
                            .map(|project| serde_json::json!({
                                "id": project["id"].clone(),
                                "ok": true
                            }))
                            .collect::<Vec<_>>()
                    })
                }
                ("POST", Some("/api/sync/v2/chats")) => {
                    serde_json::json!({ "results": [], "cursor": 0 })
                }
                ("GET", Some("/api/sync/v2/changes")) => {
                    serde_json::json!({ "cursor": 0, "hasMore": false, "changes": [] })
                }
                _ => serde_json::json!({ "error": { "message": "unexpected request" } }),
            }
        })
        .await;

        let fixture = fixture(&url);
        let root = fixture.settings.projects_dir();
        for index in 0..12 {
            fixture
                .projects
                .create(&root, &format!("site-{index}"), "a site")
                .unwrap();
        }

        let engine = engine(&fixture, Arc::new(|_, _| {}));
        engine.cycle().await.expect("one cycle");

        let posts: Vec<Value> = seen
            .lock()
            .unwrap()
            .iter()
            .filter(|(method, path, _)| method == "POST" && path == "/api/sync/projects")
            .map(|(_, _, body)| body.clone())
            .collect();
        assert!(
            posts.len() >= 2,
            "12 projects need more than one request, sent {}",
            posts.len()
        );
        for post in &posts {
            let count = post["projects"].as_array().map(|all| all.len()).unwrap_or(0);
            assert!(
                (1..=10).contains(&count),
                "the account takes 1..=10 projects per request, got {count}"
            );
        }
        let total: usize = posts
            .iter()
            .map(|post| post["projects"].as_array().map(|all| all.len()).unwrap_or(0))
            .sum();
        assert_eq!(total, 12, "every project must reach the account");

        // The fingerprints from every batch are recorded, so a quiet cycle
        // sends nothing at all.
        seen.lock().unwrap().clear();
        engine.cycle().await.expect("second cycle");
        let again = seen
            .lock()
            .unwrap()
            .iter()
            .filter(|(method, path, _)| method == "POST" && path == "/api/sync/projects")
            .count();
        assert_eq!(again, 0, "an unchanged workspace must not re-send projects");

        fs::remove_dir_all(fixture.base.parent().unwrap()).ok();
    }

    #[tokio::test]
    async fn a_chat_from_another_computer_is_pulled_and_announced() {
        let account = Arc::new(Mutex::new(FakeAccount::default()));
        {
            let mut account = account.lock().unwrap();
            account.chats.insert("chat-remote".into(), FakeChat::default());
            account.other_device_row(
                "chat-remote",
                json!({
                    "id": "m1", "role": "user", "content": "hello",
                    "createdAt": 1000, "status": "complete"
                }),
                2000,
            );
            account.chats.get_mut("chat-remote").unwrap().meta = json!({
                "id": "chat-remote", "title": "From the laptop", "createdAt": 1000,
                "updatedAt": 2000, "pinned": false, "pinnedAt": null,
                "messageCount": 1, "preview": "hello"
            });
        }
        let (url, _seen) = fake_http(account.clone(), None).await;

        let fixture = fixture(&url);
        let events: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let captured = events.clone();
        let engine = engine(
            &fixture,
            Arc::new(move |event, _| captured.lock().unwrap().push(event.to_string())),
        );
        engine.cycle().await.expect("one cycle");

        // The list knows the chat by its name; its rows are not here yet.
        let list = fixture.store.list().unwrap();
        let row = list
            .iter()
            .find(|meta| meta.id == "chat-remote")
            .expect("the chat is listed");
        assert_eq!(row.title, "From the laptop");
        assert_eq!(row.message_count, 1);
        assert!(fixture.store.load("chat-remote").unwrap().messages.is_empty());
        assert_eq!(engine.status().cursor, 1);
        assert!(events.lock().unwrap().iter().any(|event| event == "hook://sync"));

        // Opening it fetches the tail window and announces the rows.
        engine.note_open("chat-remote");
        engine.wake_chat("chat-remote");
        engine.cycle().await.expect("second cycle");
        let chat = fixture.store.load("chat-remote").unwrap();
        assert_eq!(chat.messages.len(), 1);
        assert_eq!(chat.messages[0].content, "hello");
        assert!(events.lock().unwrap().iter().any(|event| event == "hook://chat-rows"));
        fs::remove_dir_all(fixture.base.parent().unwrap()).ok();
    }
    #[tokio::test]
    async fn a_duplicate_name_adopts_the_accounts_project_id() {
        // The account already has "banana-store" under another id (the other
        // product, or another install, pushed it first). The local copy must
        // adopt that id rather than keep failing as a duplicate forever.
        let (url, seen) = mock_server(|method, path, body| {
            match (method, path.split('?').next()) {
                ("POST", Some("/api/sync/projects")) => {
                    let projects = body["projects"].as_array().cloned().unwrap_or_default();
                    let results: Vec<serde_json::Value> = projects
                        .iter()
                        .map(|project| {
                            if project["id"] == "pj_local_copy" {
                                serde_json::json!({
                                    "id": "pj_local_copy",
                                    "ok": false,
                                    "error": "duplicate_name",
                                    "conflictId": "pj_account_copy"
                                })
                            } else {
                                serde_json::json!({ "id": project["id"].clone(), "ok": true })
                            }
                        })
                        .collect();
                    serde_json::json!({ "results": results })
                }
                ("POST", Some("/api/sync/v2/chats")) => {
                    serde_json::json!({ "results": [], "cursor": 0 })
                }
                ("GET", Some("/api/sync/v2/changes")) => {
                    serde_json::json!({ "cursor": 0, "hasMore": false, "changes": [] })
                }
                _ => serde_json::json!({ "error": { "message": "unexpected request" } }),
            }
        })
        .await;

        let fixture = fixture(&url);
        let root = fixture.settings.projects_dir();
        fs::create_dir_all(root.join("banana-store")).unwrap();
        let note = fixture.base.join("projects.json");
        fs::write(
            &note,
            serde_json::json!({
                "projects": [{
                    "id": "pj_local_copy",
                    "name": "banana-store",
                    "path": root.join("banana-store").to_string_lossy(),
                    "description": "",
                    "createdAt": 1,
                    "updatedAt": 1
                }]
            })
            .to_string(),
        )
        .unwrap();

        let engine = SyncEngine::new(
            Arc::new(|_, _| {}),
            &fixture.base,
            fixture.auth.clone(),
            fixture.store.clone(),
            Arc::new(ProjectsStore::new(&fixture.base)),
            fixture.settings.clone(),
            Arc::new(MemoryStore::new(
                &fixture.base,
                fixture.base.parent().map(|parent| parent.join("app.hook")),
                Default::default(),
            )),
            None,
        );
        engine.cycle().await.expect("one cycle");
        engine.cycle().await.expect("a second cycle");

        let posts: Vec<Value> = seen
            .lock()
            .unwrap()
            .iter()
            .filter(|(method, path, _)| method == "POST" && path == "/api/sync/projects")
            .map(|(_, _, body)| body.clone())
            .collect();
        let ids: Vec<String> = posts
            .iter()
            .flat_map(|post| post["projects"].as_array().cloned().unwrap_or_default())
            .filter_map(|project| project["id"].as_str().map(str::to_string))
            .collect();
        assert_eq!(ids.first().map(String::as_str), Some("pj_local_copy"));
        assert!(
            ids.iter().any(|id| id == "pj_account_copy"),
            "the second cycle must push the account's id: {ids:?}"
        );
        fs::remove_dir_all(fixture.base.parent().unwrap()).ok();
    }

    #[tokio::test]
    async fn a_removed_project_folder_is_tombstoned_once() {
        // The folder going away is a deletion, and the account has to hear it.
        // Its row would otherwise survive, and the next pull would create the
        // folder again: a project nobody can get rid of.
        let (url, seen) = mock_server(|method, path, body| {
            match (method, path.split('?').next()) {
                ("POST", Some("/api/sync/projects")) => {
                    let projects = body["projects"].as_array().cloned().unwrap_or_default();
                    serde_json::json!({
                        "results": projects
                            .iter()
                            .map(|project| serde_json::json!({
                                "id": project["id"].clone(),
                                "ok": true,
                                "deleted": true
                            }))
                            .collect::<Vec<_>>()
                    })
                }
                ("POST", Some("/api/sync/v2/chats")) => {
                    serde_json::json!({ "results": [], "cursor": 0 })
                }
                ("GET", Some("/api/sync/v2/changes")) => {
                    serde_json::json!({ "cursor": 0, "hasMore": false, "changes": [] })
                }
                _ => serde_json::json!({ "error": { "message": "unexpected request" } }),
            }
        })
        .await;

        let fixture = fixture(&url);
        let root = fixture.settings.projects_dir();
        let project = fixture.projects.create(&root, "doomed", "").unwrap();
        fs::write(root.join("doomed").join("index.html"), "<h1>hi</h1>").unwrap();

        let engine = engine(&fixture, Arc::new(|_, _| {}));
        // Removing the folder outside Hook is one way; `delete_project` moves it
        // to the trash and queues the same tombstone. Either way the account
        // hears about it exactly once.
        fixture.projects.delete(&project.id).unwrap();
        engine.project_deleted(&project.id);
        engine.cycle().await.expect("one cycle");

        let posts: Vec<Value> = seen
            .lock()
            .unwrap()
            .iter()
            .filter(|(method, path, _)| method == "POST" && path == "/api/sync/projects")
            .map(|(_, _, body)| body.clone())
            .collect();
        assert_eq!(posts.len(), 1, "one tombstone, not a project push");
        assert_eq!(posts[0]["projects"][0]["id"], project.id);
        assert_eq!(posts[0]["projects"][0]["deleted"], true);
        assert!(fixture.projects.list(&root).unwrap().is_empty());

        // The account took it, so a quiet cycle sends nothing more.
        seen.lock().unwrap().clear();
        engine.cycle().await.expect("second cycle");
        assert!(
            seen.lock()
                .unwrap()
                .iter()
                .all(|(_, path, _)| path != "/api/sync/projects"),
            "a deletion is sent once"
        );
        fs::remove_dir_all(fixture.base.parent().unwrap()).ok();
    }

    #[tokio::test]
    async fn a_project_restored_from_the_trash_is_pushed_back() {
        // The tombstone goes out only if a cycle ran in between. A restore
        // cancels it while it is queued; if the account already deleted the row,
        // the project is sent again instead, which resurrects the same id and
        // repository rather than making a second project.
        let (url, seen) = mock_server(|method, path, body| {
            match (method, path.split('?').next()) {
                ("POST", Some("/api/sync/projects")) => {
                    let projects = body["projects"].as_array().cloned().unwrap_or_default();
                    serde_json::json!({
                        "results": projects
                            .iter()
                            .map(|project| serde_json::json!({
                                "id": project["id"].clone(),
                                "ok": true,
                                "deleted": project["deleted"].as_bool().unwrap_or(false),
                            }))
                            .collect::<Vec<_>>()
                    })
                }
                ("POST", Some("/api/sync/v2/chats")) => serde_json::json!({ "results": [], "cursor": 0 }),
                ("GET", Some("/api/sync/v2/changes")) => {
                    serde_json::json!({ "cursor": 0, "hasMore": false, "changes": [] })
                }
                _ => serde_json::json!({ "error": { "message": "unexpected request" } }),
            }
        })
        .await;

        let fixture = fixture(&url);
        let root = fixture.settings.projects_dir();
        let project = fixture.projects.create(&root, "keep-me", "the notes").unwrap();
        fs::write(root.join("keep-me").join("index.html"), "<h1>hi</h1>").unwrap();
        let engine = engine(&fixture, Arc::new(|_, _| {}));

        fixture.projects.delete(&project.id).unwrap();
        engine.project_deleted(&project.id);
        assert!(
            !lock(&engine.state).pending_project_deletes.is_empty(),
            "a delete is queued"
        );
        fixture.projects.restore(&root, "keep-me").unwrap();
        engine.project_restored(&project.id);
        assert!(
            lock(&engine.state).pending_project_deletes.is_empty(),
            "the restore cancels it"
        );
        assert!(root.join("keep-me").join("index.html").exists());

        engine.cycle().await.expect("one cycle");
        let posts: Vec<Value> = seen
            .lock()
            .unwrap()
            .iter()
            .filter(|(method, path, _)| method == "POST" && path == "/api/sync/projects")
            .map(|(_, _, body)| body.clone())
            .collect();
        assert_eq!(posts.len(), 1, "the project goes back, once");
        assert_eq!(posts[0]["projects"][0]["id"], project.id);
        assert_ne!(
            posts[0]["projects"][0]["deleted"],
            true,
            "a restore sends the project, not its tombstone"
        );
        assert_eq!(posts[0]["projects"][0]["name"], "keep-me");

        // And the restored project is still the one on this machine.
        assert_eq!(fixture.projects.list(&root).unwrap()[0].id, project.id);
        seen.lock().unwrap().clear();
        engine.cycle().await.expect("second cycle");
        assert!(
            seen.lock()
                .unwrap()
                .iter()
                .all(|(_, path, _)| path != "/api/sync/projects"),
            "a restore is sent once"
        );
        fs::remove_dir_all(fixture.base.parent().unwrap()).ok();
    }

    #[tokio::test]
    async fn a_project_being_deleted_is_not_recreated_by_a_pull() {
        // The account has not taken the tombstone yet and still lists the
        // project. Binding the row now would recreate the folder just removed.
        let (url, _seen) = mock_server(|method, path, _body| {
            match (method, path.split('?').next()) {
                // Nothing lands: the deletion stays queued for the next cycle.
                ("POST", Some("/api/sync/projects")) => serde_json::json!({ "results": [] }),
                ("POST", Some("/api/sync/v2/chats")) => {
                    serde_json::json!({ "results": [], "cursor": 0 })
                }
                ("GET", Some("/api/sync/v2/changes")) => serde_json::json!({
                    "cursor": 3,
                    "hasMore": false,
                    "changes": [{
                        "kind": "project",
                        "id": "pj_doomed",
                        "seq": 3,
                        "deleted": false,
                        "updatedAt": 3,
                        "name": "doomed",
                        "description": "",
                        "createdAt": 1
                    }]
                }),
                _ => serde_json::json!({ "error": { "message": "unexpected request" } }),
            }
        })
        .await;

        let fixture = fixture(&url);
        let engine = engine(&fixture, Arc::new(|_, _| {}));
        engine.project_deleted("pj_doomed");
        engine.cycle().await.expect("one cycle");

        let root = fixture.settings.projects_dir();
        assert!(
            !root.join("doomed").exists(),
            "a queued deletion must win over the account's row"
        );
        assert!(fixture.projects.list(&root).unwrap().is_empty());
        fs::remove_dir_all(fixture.base.parent().unwrap()).ok();
    }

    #[tokio::test]
    async fn a_project_the_account_cannot_take_does_not_block_the_others() {
        let (url, seen) = mock_server(|method, path, body| {
            match (method, path.split('?').next()) {
                ("POST", Some("/api/sync/projects")) => {
                    let projects = body["projects"].as_array().cloned().unwrap_or_default();
                    serde_json::json!({
                        "results": projects
                            .iter()
                            .map(|project| serde_json::json!({
                                "id": project["id"].clone(),
                                "ok": true
                            }))
                            .collect::<Vec<_>>()
                    })
                }
                ("POST", Some("/api/sync/v2/chats")) => serde_json::json!({ "results": [], "cursor": 0 }),
                ("GET", Some("/api/sync/v2/changes")) => {
                    serde_json::json!({ "cursor": 0, "hasMore": false, "changes": [] })
                }
                _ => serde_json::json!({ "error": { "message": "unexpected request" } }),
            }
        })
        .await;

        let fixture = fixture(&url);
        let root = fixture.settings.projects_dir();
        fixture.projects.create(&root, "good-one", "").unwrap();
        // The kind of name the old rename bug produced. Its folder is on disk
        // and listed, but the account would reject it.
        let monster = "b".repeat(70);
        fs::create_dir_all(root.join(&monster)).unwrap();
        fs::write(root.join(&monster).join("notes.txt"), "x").unwrap();

        let engine = engine(&fixture, Arc::new(|_, _| {}));
        engine.cycle().await.expect("one cycle");

        let names: Vec<String> = seen
            .lock()
            .unwrap()
            .iter()
            .filter(|(method, path, _)| method == "POST" && path == "/api/sync/projects")
            .flat_map(|(_, _, body)| body["projects"].as_array().cloned().unwrap_or_default())
            .filter_map(|project| project["name"].as_str().map(str::to_string))
            .collect();
        assert!(names.iter().any(|name| name == "good-one"), "{names:?}");
        assert!(!names.iter().any(|name| name.len() > 64), "{names:?}");
        fs::remove_dir_all(fixture.base.parent().unwrap()).ok();
    }

    #[tokio::test]
    async fn a_merged_chat_does_not_land_on_top_of_a_reply_being_written() {
        // The push reads the chat; the turn writes its streaming placeholder
        // while the request is in flight. The account's answer (which predates
        // the placeholder) must not put the reply away, and a chat whose reply
        // is streaming is not uploaded again until the turn settles.
        let store_cell: Arc<Mutex<Option<Arc<Store>>>> = Arc::new(Mutex::new(None));
        let cell = store_cell.clone();
        let hook: Arc<dyn Fn(&str) + Send + Sync> = Arc::new(move |id| {
            if let Some(store) = cell.lock().unwrap().clone() {
                let mut local = store.load(id).unwrap();
                local
                    .messages
                    .push(Message::new("assistant", "", "streaming"));
                store.save(&mut local).unwrap();
            }
        });
        let account = Arc::new(Mutex::new(FakeAccount::default()));
        let (url, seen) = fake_http(account.clone(), Some(hook)).await;

        let fixture = fixture(&url);
        *store_cell.lock().unwrap() = Some(fixture.store.clone());
        let mut chat = Chat::new();
        chat.messages.push(Message::new("user", "start here", "complete"));
        fixture.store.save(&mut chat).unwrap();
        let id = chat.meta.id.clone();

        let engine = engine(&fixture, Arc::new(|_, _| {}));
        engine.cycle().await.expect("one cycle");

        let local = fixture.store.load(&id).unwrap();
        assert_eq!(
            local.messages.last().map(|message| message.status.as_str()),
            Some("streaming"),
            "the reply being written must survive a sync cycle"
        );
        assert_eq!(local.messages.len(), 2);

        // While the reply streams, the chat waits: the next cycle uploads
        // nothing although the chat is still queued.
        assert_eq!(fixture.store.dirty_ids(), vec![id.clone()]);
        seen.lock().unwrap().clear();
        engine.cycle().await.expect("second cycle");
        let posted = seen
            .lock()
            .unwrap()
            .iter()
            .filter(|(method, path, _)| method == "POST" && path == "/api/sync/v2/chats")
            .count();
        assert_eq!(posted, 0, "a streaming reply is never uploaded");

        // The turn settles: the next cycle carries the placeholder's final
        // state alone.
        fixture
            .store
            .update_message(&id, &local.messages[1].id, |message| {
                message.content = "the answer".into();
                message.status = "complete".into();
            })
            .unwrap();
        seen.lock().unwrap().clear();
        engine.cycle().await.expect("third cycle");
        let pushed: Vec<Value> = seen
            .lock()
            .unwrap()
            .iter()
            .filter(|(method, path, _)| method == "POST" && path == "/api/sync/v2/chats")
            .map(|(_, _, body)| body.clone())
            .collect();
        let rows_sent: usize = pushed
            .iter()
            .map(|body| body["chats"][0]["rows"].as_array().map(|rows| rows.len()).unwrap_or(0))
            .sum();
        assert!(rows_sent >= 1);
        assert_eq!(fixture.store.head(&id).unwrap().unwrap().rev, account.lock().unwrap().chats[&id].rev);
        fs::remove_dir_all(fixture.base.parent().unwrap()).ok();
    }
    #[tokio::test]
    async fn a_finished_reply_survives_the_copy_that_was_uploaded_before_it() {
        // The push is built from the chat with only its question; the turn
        // finishes while the request is in flight. The account's answer (which
        // predates the reply) must not delete the answer, and the answer stays
        // queued so the next cycle carries it to the account.
        let store_cell: Arc<Mutex<Option<Arc<Store>>>> = Arc::new(Mutex::new(None));
        let cell = store_cell.clone();
        let hook: Arc<dyn Fn(&str) + Send + Sync> = Arc::new(move |id| {
            if let Some(store) = cell.lock().unwrap().clone() {
                let mut local = store.load(id).unwrap();
                if !local.messages.iter().any(|message| message.role == "assistant") {
                    let mut reply = Message::new("assistant", "the answer", "complete");
                    reply.created_at = local.meta.updated_at + 1;
                    local.messages.push(reply);
                    local.meta.updated_at += 1;
                    store.save(&mut local).unwrap();
                }
            }
        });
        let account = Arc::new(Mutex::new(FakeAccount::default()));
        let (url, seen) = fake_http(account.clone(), Some(hook)).await;

        let fixture = fixture(&url);
        *store_cell.lock().unwrap() = Some(fixture.store.clone());
        let mut chat = Chat::new();
        chat.messages.push(Message::new("user", "start here", "complete"));
        fixture.store.save(&mut chat).unwrap();
        let id = chat.meta.id.clone();

        let engine = engine(&fixture, Arc::new(|_, _| {}));
        engine.cycle().await.expect("one cycle");

        let local = fixture.store.load(&id).unwrap();
        assert_eq!(
            local.messages.last().map(|message| message.content.as_str()),
            Some("the answer"),
            "a copy taken before the reply must not delete it"
        );

        // The reply is still queued, and the next cycle carries it — only that
        // row, not the whole conversation.
        seen.lock().unwrap().clear();
        engine.cycle().await.expect("a second cycle");
        let pushed: Vec<Value> = seen
            .lock()
            .unwrap()
            .iter()
            .filter(|(method, path, _)| method == "POST" && path == "/api/sync/v2/chats")
            .map(|(_, _, body)| body.clone())
            .collect();
        assert!(
            pushed.iter().any(|body| body["chats"][0]["rows"]
                .as_array()
                .map(|rows| rows.iter().any(|row| row["content"] == "the answer"))
                .unwrap_or(false)),
            "the reply reaches the account on the next cycle"
        );
        let account_copy = account.lock().unwrap().chats[&id].clone();
        assert_eq!(account_copy.rows.len(), 2);
        assert_eq!(fixture.store.head(&id).unwrap().unwrap().rev, account_copy.rev);
        assert_eq!(engine.status().pending, 0);
        fs::remove_dir_all(fixture.base.parent().unwrap()).ok();
    }
    #[tokio::test]
    async fn a_personal_endpoint_is_shared_once() {
        let (url, seen) = mock_server(|method, path, body| {
            match (method, path.split('?').next()) {
                ("PUT", Some("/api/provider")) => serde_json::json!({
                    "provider": {
                        "id": body["id"].clone(),
                        "baseUrl": body["provider"]["baseUrl"].clone(),
                        "model": body["provider"]["model"].clone(),
                        "hasKey": true,
                        "updatedAt": body["updatedAt"].clone()
                    },
                    "updatedAt": body["updatedAt"].clone()
                }),
                ("GET", Some("/api/provider")) => {
                    // Nothing on the account yet: this device is the first.
                    serde_json::json!({ "providers": [], "updatedAt": 0 })
                }
                ("GET", Some("/api/sync/v2/changes")) => {
                    serde_json::json!({ "cursor": 0, "hasMore": false, "changes": [] })
                }
                _ => serde_json::json!({ "error": { "message": "unexpected request" } }),
            }
        })
        .await;

        let fixture = fixture(&url);
        fixture
            .settings
            .set_custom_provider("https://api.example.test/v1", "sk-local", "gpt-4o", Some("subject-sync"))
            .unwrap();
        let stamp = fixture.settings.providers()[0].updated_at;
        let engine = engine(&fixture, Arc::new(|_, _| {}));
        engine.cycle().await.expect("one cycle");

        let pushed: Vec<_> = seen
            .lock()
            .unwrap()
            .iter()
            .filter(|(method, path, _)| method == "PUT" && path == "/api/provider")
            .map(|(_, _, body)| body.clone())
            .collect();
        assert_eq!(pushed.len(), 1, "the endpoint is sent once");
        assert_eq!(pushed[0]["id"], serde_json::json!("custom"));
        assert_eq!(pushed[0]["updatedAt"], serde_json::json!(stamp));
        assert_eq!(pushed[0]["provider"]["apiKey"], "sk-local");
        // The account's answer is recorded, so the list is not owed again.
        assert_eq!(fixture.settings.unsynced_providers().len(), 0);

        // A second cycle has nothing new to say.
        engine.cycle().await.expect("a second cycle");
        let pushes = seen
            .lock()
            .unwrap()
            .iter()
            .filter(|(method, path, _)| method == "PUT" && path == "/api/provider")
            .count();
        assert_eq!(pushes, 1, "an unchanged endpoint is not re-sent");
        fs::remove_dir_all(fixture.base.parent().unwrap()).ok();
    }

    #[tokio::test]
    async fn every_endpoint_goes_up_and_one_deletion_reaches_the_account() {
        let (url, seen) = mock_server(|method, path, body| {
            match (method, path.split('?').next()) {
                ("PUT", Some("/api/provider")) => serde_json::json!({
                    "provider": {
                        "id": body["id"].clone(),
                        "deleted": body["provider"].is_null(),
                        "updatedAt": body["updatedAt"].clone()
                    },
                    "updatedAt": body["updatedAt"].clone()
                }),
                ("GET", Some("/api/provider")) => {
                    serde_json::json!({ "providers": [], "updatedAt": 0 })
                }
                ("GET", Some("/api/sync/v2/changes")) => {
                    serde_json::json!({ "cursor": 0, "hasMore": false, "changes": [] })
                }
                _ => serde_json::json!({ "error": { "message": "unexpected request" } }),
            }
        })
        .await;

        let fixture = fixture(&url);
        for (name, base_url, model) in [
            ("Groq", "https://api.groq.test/v1", "llama-3.3-70b"),
            ("Example", "https://api.example.test/v1", "gpt-4o"),
        ] {
            fixture
                .settings
                .set_provider(None, name, base_url, "sk-local", model, Vec::new(), Some("subject-sync"))
                .unwrap();
        }
        let ids: Vec<String> = fixture
            .settings
            .providers()
            .iter()
            .map(|provider| provider.slug())
            .collect();
        assert_eq!(ids.len(), 2, "both endpoints are here");

        let engine = engine(&fixture, Arc::new(|_, _| {}));
        engine.cycle().await.expect("one cycle");
        let pushed: Vec<_> = seen
            .lock()
            .unwrap()
            .iter()
            .filter(|(method, path, _)| method == "PUT" && path == "/api/provider")
            .map(|(_, _, body)| body.clone())
            .collect();
        assert_eq!(pushed.len(), 2, "each endpoint is its own row");
        for id in &ids {
            assert!(
                pushed
                    .iter()
                    .any(|body| body["id"] == serde_json::json!(id)
                        && body["provider"]["apiKey"] == "sk-local"),
                "{id} reaches the account with its key"
            );
        }

        // Deleting one leaves a tombstone, and the other endpoint stays put.
        fixture.settings.remove_provider(&ids[0], Some("subject-sync")).unwrap();
        engine.cycle().await.expect("a second cycle");
        let seen = seen.lock().unwrap();
        let cleared: Vec<_> = seen
            .iter()
            .filter(|(method, path, body)| {
                method == "PUT" && path == "/api/provider" && body["provider"].is_null()
            })
            .map(|(_, _, body)| body.clone())
            .collect();
        assert_eq!(cleared.len(), 1, "one deletion is sent, once");
        assert_eq!(cleared[0]["id"], serde_json::json!(ids[0]));
        drop(seen);
        assert_eq!(fixture.settings.unsynced_provider_deletes().len(), 0);
        fs::remove_dir_all(fixture.base.parent().unwrap()).ok();
    }

    #[tokio::test]
    async fn welcome_provider_refresh_skips_disabled_sync_and_reports_network_failures() {
        let fixture = fixture("http://127.0.0.1:1");
        let engine = engine(&fixture, Arc::new(|_, _| {}));
        let mut session = fixture.auth.session().unwrap();
        session.cloud_sync = Some(false);
        fixture.auth.save_session(&session).unwrap();
        engine.refresh_providers().await.expect("sync off makes no request");

        session.cloud_sync = Some(true);
        fixture.auth.save_session(&session).unwrap();
        assert!(engine.refresh_providers().await.is_err(), "a failed lookup must not mean an empty account");

        fixture.auth.clear_session();
        engine.refresh_providers().await.expect("a signed-out window makes no request");
        fs::remove_dir_all(fixture.base.parent().unwrap()).ok();
    }

    #[tokio::test]
    async fn an_endpoint_from_another_device_is_adopted_and_announced() {
        let (url, seen) = mock_server(|method, path, _body| {
            match (method, path.split('?').next()) {
                ("GET", Some("/api/provider")) => serde_json::json!({
                    "providers": [
                        {
                            "id": "custom",
                            "baseUrl": "https://api.example.test/v1",
                            "model": "gpt-4o",
                            "hasKey": true,
                            "updatedAt": 5000
                        }
                    ],
                    "updatedAt": 5000
                }),
                ("GET", Some("/api/provider/secret")) => serde_json::json!({
                    "providers": [
                        {
                            "id": "custom",
                            "baseUrl": "https://api.example.test/v1",
                            "model": "gpt-4o",
                            "apiKey": "sk-from-the-laptop",
                            "updatedAt": 5000
                        }
                    ],
                    "updatedAt": 5000
                }),
                ("GET", Some("/api/sync/v2/changes")) => {
                    serde_json::json!({ "cursor": 0, "hasMore": false, "changes": [] })
                }
                _ => serde_json::json!({ "error": { "message": "unexpected request" } }),
            }
        })
        .await;

        let fixture = fixture(&url);
        let events: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let captured = events.clone();
        let poked = Arc::new(Mutex::new(0u32));
        let poked_calls = poked.clone();
        let engine = engine(
            &fixture,
            Arc::new(move |event, payload| {
                assert!(
                    payload["settings"].as_bool() != Some(true)
                        || event == "hook://sync",
                    "a settings change is announced on hook://sync"
                );
                captured.lock().unwrap().push(event.to_string());
            }),
        );
        engine.on_settings_changed(Arc::new(move || {
            *poked_calls.lock().unwrap() += 1;
        }));
        engine.refresh_providers().await.expect("welcome screen provider refresh");

        let adopted = fixture.settings.custom_provider().expect("a provider");
        assert_eq!(adopted.api_key, "sk-from-the-laptop");
        assert_eq!(adopted.model, "gpt-4o");
        assert_eq!(adopted.slug(), "custom");
        assert_eq!(adopted.updated_at, 5000, "the account's stamp is recorded");
        assert_eq!(*poked.lock().unwrap(), 1, "the model card is asked again");
        assert!(events.lock().unwrap().iter().any(|event| event == "hook://sync"));

        // It is not echoed back, and the secret is fetched once.
        engine.cycle().await.expect("a second cycle");
        let seen = seen.lock().unwrap();
        assert!(
            !seen
                .iter()
                .any(|(method, path, _)| method == "PUT" && path == "/api/provider"),
            "an adopted endpoint is not pushed straight back"
        );
        assert_eq!(
            seen.iter()
                .filter(|(_, path, _)| path == "/api/provider/secret")
                .count(),
            1
        );
        drop(seen);
        fs::remove_dir_all(fixture.base.parent().unwrap()).ok();
    }

    #[tokio::test]
    async fn a_clear_from_another_device_removes_the_endpoint_here() {
        let (url, _seen) = mock_server(|method, path, _body| {
            match (method, path.split('?').next()) {
                ("GET", Some("/api/provider")) => serde_json::json!({
                    "providers": [{ "id": "custom", "deleted": true, "updatedAt": 9000 }],
                    "updatedAt": 9000
                }),
                ("GET", Some("/api/sync/v2/changes")) => {
                    serde_json::json!({ "cursor": 0, "hasMore": false, "changes": [] })
                }
                _ => serde_json::json!({ "error": { "message": "unexpected request" } }),
            }
        })
        .await;

        let fixture = fixture(&url);
        fixture
            .settings
            .adopt_provider(
                Some(crate::settings::CustomProvider {
                    id: String::new(),
                    name: String::new(),
                    models: Vec::new(),
                    updated_at: 0,
                    synced_at: 0,
                    base_url: "https://api.example.test/v1".into(),
                    api_key: "sk-local".into(),
                    model: "gpt-4o".into(),
                }),
                100,
                "subject-sync",
            );
        assert!(fixture.settings.custom_provider().is_some());

        let engine = engine(&fixture, Arc::new(|_, _| {}));
        engine.cycle().await.expect("one cycle");

        assert_eq!(fixture.settings.custom_provider(), None);
        assert_eq!(fixture.settings.provider_changed_at(), 9000);
        // The clear is now the newest fact, so nothing is owed back to the
        // account either.
        assert!(fixture.settings.unsynced_providers().is_empty());
        assert!(fixture.settings.unsynced_provider_deletes().is_empty());
        fs::remove_dir_all(fixture.base.parent().unwrap()).ok();
    }

    #[tokio::test]
    async fn an_endpoint_typed_under_another_account_stays_on_this_machine() {
        let (url, seen) = mock_server(|method, path, _body| {
            match (method, path.split('?').next()) {
                ("GET", Some("/api/provider")) => serde_json::json!({
                    "provider": {
                        "baseUrl": "https://theirs.example.test/v1",
                        "model": "theirs",
                        "hasKey": true,
                        "updatedAt": 5000
                    },
                    "updatedAt": 5000
                }),
                ("GET", Some("/api/provider/secret")) => serde_json::json!({
                    "provider": {
                        "baseUrl": "https://theirs.example.test/v1",
                        "model": "theirs",
                        "apiKey": "sk-theirs",
                        "updatedAt": 5000
                    },
                    "updatedAt": 5000
                }),
                ("GET", Some("/api/sync/v2/changes")) => {
                    serde_json::json!({ "cursor": 0, "hasMore": false, "changes": [] })
                }
                _ => serde_json::json!({ "error": { "message": "unexpected request" } }),
            }
        })
        .await;

        let fixture = fixture(&url);
        // A key typed while another account was signed in on this machine.
        fixture.settings.adopt_provider(
            Some(crate::settings::CustomProvider {
                id: String::new(),
                name: String::new(),
                models: Vec::new(),
                    updated_at: 0,
                    synced_at: 0,
                base_url: "https://mine.example.test/v1".into(),
                api_key: "sk-mine".into(),
                model: "mine".into(),
            }),
            100,
            "someone-else",
        );

        let engine = engine(&fixture, Arc::new(|_, _| {}));
        engine.cycle().await.expect("one cycle");

        {
            let seen = seen.lock().unwrap();
            assert!(
                !seen.iter().any(|(_, path, _)| path.starts_with("/api/provider")),
                "another account's key is neither uploaded nor adopted"
            );
        }
        let local = fixture.settings.custom_provider().expect("still on disk");
        assert_eq!(local.api_key, "sk-mine");
        assert_eq!(
            fixture.settings.provider_account().as_deref(),
            Some("someone-else")
        );
        fs::remove_dir_all(fixture.base.parent().unwrap()).ok();
    }

    #[tokio::test]
    async fn the_reconcile_adopts_a_chat_the_account_already_holds() {
        let account = Arc::new(Mutex::new(FakeAccount::default()));
        let (url, seen) = fake_http(account.clone(), None).await;
        let fixture = fixture(&url);
        let mut chat = Chat::new();
        chat.meta.title = "Already synced".into();
        chat.messages.push(Message::new("user", "hello there", "complete"));
        fixture.store.save(&mut chat).unwrap();
        let id = chat.meta.id.clone();
        {
            let mut account = account.lock().unwrap();
            let mut fake = FakeChat::default();
            for message in &chat.messages {
                fake.rows
                    .insert(message.id.clone(), (serde_json::to_value(message).unwrap(), 1));
            }
            fake.order = chat.messages.iter().map(|message| message.id.clone()).collect();
            fake.meta = serde_json::to_value(&chat.meta).unwrap();
            fake.rev = 1;
            fake.order_rev = 1;
            fake.seq = 4;
            account.chats.insert(id.clone(), fake);
            account.seq = 4;
        }
        seen.lock().unwrap().clear();

        let engine = engine(&fixture, Arc::new(|_, _| {}));
        engine.cycle().await.expect("cycle");

        let posts = seen
            .lock()
            .unwrap()
            .iter()
            .filter(|(method, path, _)| method == "POST" && path == "/api/sync/v2/chats")
            .count();
        assert_eq!(posts, 0, "a chat the account already holds is not uploaded again");
        let head = fixture.store.head(&id).unwrap().unwrap();
        assert_eq!(head.rev, 1, "the local copy is based on the account's revision");
        assert!(fixture.store.dirty_ids().is_empty());
        assert_eq!(engine.status().cursor, 4);
        fs::remove_dir_all(fixture.base.parent().unwrap()).ok();
    }

    #[tokio::test]
    async fn a_chat_that_differs_from_the_account_is_merged_whole_once() {
        let account = Arc::new(Mutex::new(FakeAccount::default()));
        let (url, seen) = fake_http(account.clone(), None).await;
        let fixture = fixture(&url);
        let mut chat = Chat::new();
        chat.messages.push(Message::new("user", "start here", "complete"));
        fixture.store.save(&mut chat).unwrap();
        let id = chat.meta.id.clone();
        {
            let mut account = account.lock().unwrap();
            let mut fake = FakeChat::default();
            // The same question this device holds, plus a reply from the laptop.
            let own = chat.messages[0].clone();
            fake.rows
                .insert(own.id.clone(), (serde_json::to_value(&own).unwrap(), 1));
            fake.rows.insert(
                "m-remote".into(),
                (
                    json!({
                        "id": "m-remote", "role": "assistant", "content": "from the laptop",
                        "createdAt": 2000, "status": "complete"
                    }),
                    1,
                ),
            );
            fake.order = vec![own.id.clone(), "m-remote".into()];
            fake.meta = serde_json::to_value(&chat.meta).unwrap();
            fake.meta["messageCount"] = json!(2);
            fake.meta["preview"] = json!("from the laptop");
            fake.rev = 2;
            fake.order_rev = 2;
            fake.seq = 4;
            account.chats.insert(id.clone(), fake);
            account.seq = 4;
        }
        seen.lock().unwrap().clear();

        let engine = engine(&fixture, Arc::new(|_, _| {}));
        engine.cycle().await.expect("cycle");

        let pushed: Vec<Value> = seen
            .lock()
            .unwrap()
            .iter()
            .filter(|(method, path, _)| method == "POST" && path == "/api/sync/v2/chats")
            .map(|(_, _, body)| body.clone())
            .collect();
        assert_eq!(pushed.len(), 1, "the differing chat is uploaded once");
        let entry = &pushed[0]["chats"][0];
        assert_eq!(entry["baseRev"], json!(0), "merged against the account from scratch");
        assert_eq!(entry["order"].as_array().map(|order| order.len()), Some(1));

        let merged = fixture.store.load(&id).unwrap();
        assert_eq!(merged.messages.len(), 2, "the answer carried the row this device lacked");
        assert_eq!(merged.messages[1].content, "from the laptop");
        let account_copy = account.lock().unwrap().chats[&id].clone();
        assert_eq!(fixture.store.head(&id).unwrap().unwrap().rev, account_copy.rev);
        assert!(fixture.store.dirty_ids().is_empty());
        fs::remove_dir_all(fixture.base.parent().unwrap()).ok();
    }

    /// A long chat on the account: 80 rows, one rev.
    fn long_chat(account: &Arc<Mutex<FakeAccount>>, id: &str, count: usize) {
        let mut account = account.lock().unwrap();
        let mut fake = FakeChat::default();
        fake.meta = json!({
            "id": id, "title": "Long", "createdAt": 1000, "updatedAt": 2000,
            "pinned": false, "pinnedAt": null, "messageCount": count, "preview": "",
        });
        for index in 0..count {
            let mid = format!("m{index}");
            fake.rows.insert(
                mid.clone(),
                (
                    json!({
                        "id": mid, "role": "user", "content": format!("message {index}"),
                        "createdAt": 1000 + index as i64, "status": "complete"
                    }),
                    1,
                ),
            );
            fake.order.push(mid);
        }
        fake.rev = 1;
        fake.order_rev = 1;
        account.seq += 1;
        fake.seq = account.seq;
        account.chats.insert(id.to_string(), fake);
    }

    #[tokio::test]
    async fn a_chat_is_completed_from_the_account_before_a_turn_reads_it() {
        let account = Arc::new(Mutex::new(FakeAccount::default()));
        long_chat(&account, "chat-long", 80);
        let (url, _seen) = fake_http(account.clone(), None).await;
        let fixture = fixture(&url);
        let engine = engine(&fixture, Arc::new(|_, _| {}));
        engine.cycle().await.expect("cycle");
        assert!(!fixture.store.is_complete("chat-long"));
        assert!(fixture.store.load("chat-long").unwrap().messages.is_empty());

        engine.ensure_complete("chat-long").await.expect("loads the chat");
        assert!(fixture.store.is_complete("chat-long"));
        let chat = fixture.store.load("chat-long").unwrap();
        assert_eq!(chat.messages.len(), 80);
        assert_eq!(chat.messages[0].content, "message 0");
        assert_eq!(chat.messages[79].content, "message 79");
        fs::remove_dir_all(fixture.base.parent().unwrap()).ok();
    }

    #[tokio::test]
    async fn an_older_page_comes_from_the_account_when_it_is_not_local() {
        let account = Arc::new(Mutex::new(FakeAccount::default()));
        long_chat(&account, "chat-pages", 70);
        let (url, _seen) = fake_http(account.clone(), None).await;
        let fixture = fixture(&url);
        let engine = engine(&fixture, Arc::new(|_, _| {}));
        engine.cycle().await.expect("cycle");
        engine.note_open("chat-pages");
        engine.wake_chat("chat-pages");
        engine.cycle().await.expect("open");
        let view = fixture.store.tail("chat-pages", 30).unwrap();
        assert_eq!(view.messages.len(), 30);
        assert_eq!(view.messages[0].content, "message 40");
        assert!(view.has_more_before);

        // The page before the window is not here yet: it comes from the account.
        let local = fixture.store.page_before("chat-pages", &view.messages[0].id, 40).unwrap().unwrap();
        assert!(!local.complete);
        let page = engine.page_before("chat-pages", &view.messages[0].id, 40).await.unwrap();
        assert_eq!(page.messages.len(), 40);
        assert_eq!(page.messages[0].content, "message 0");
        assert_eq!(page.messages[39].content, "message 39");
        assert!(!page.has_more_before);
        assert!(fixture.store.page_before("chat-pages", &view.messages[0].id, 40).unwrap().unwrap().complete);

        // Once local, the rest is answered without the account.
        engine.note_closed("chat-pages");
        let rest = engine.page_before("chat-pages", &view.messages[0].id, 40).await.unwrap();
        assert_eq!(rest.messages.len(), 40);
        assert!(!rest.has_more_before);
        fs::remove_dir_all(fixture.base.parent().unwrap()).ok();
    }



    #[tokio::test]
    async fn a_deleted_chat_is_tombstoned_and_its_trash_copy_stays_restorable() {
        let account = Arc::new(Mutex::new(FakeAccount::default()));
        let (url, _seen) = fake_http(account.clone(), None).await;
        let fixture = fixture(&url);
        let mut chat = Chat::new();
        chat.messages.push(Message::new("user", "keep me", "complete"));
        fixture.store.save(&mut chat).unwrap();
        let id = chat.meta.id.clone();
        let engine = engine(&fixture, Arc::new(|_, _| {}));
        engine.cycle().await.expect("push");
        assert_eq!(engine.status().pending, 0);

        // Deleting here: the row is kept in the trash and a tombstone is queued.
        fixture.store.delete(&id).unwrap();
        assert!(fixture.store.load(&id).is_err(), "a trashed chat leaves the list");
        assert_eq!(fixture.store.dirty_ids(), vec![id.clone()]);
        engine.cycle().await.expect("tombstone");
        assert!(account.lock().unwrap().chats[&id].deleted);
        assert_eq!(fixture.store.dirty_ids(), Vec::<String>::new());

        // The account's own tombstone arriving in the feed must not empty the
        // trash: the chat is still restorable for its week.
        engine.cycle().await.expect("feed");
        assert!(fixture.store.list().unwrap().iter().all(|meta| meta.id != id));

        let marker = Message::new("user", "keep me", "complete");
        let _ = marker;
        let meta = fixture.store.restore(&id).unwrap();
        assert_eq!(meta.id, id);
        engine.cycle().await.expect("restore push");
        assert!(!account.lock().unwrap().chats[&id].deleted, "the account revived the chat");
        let restored = fixture.store.load(&id).unwrap();
        assert_eq!(restored.messages.len(), 1);
        assert_eq!(restored.messages[0].content, "keep me");
        let account_copy = account.lock().unwrap().chats[&id].clone();
        assert_eq!(fixture.store.head(&id).unwrap().unwrap().rev, account_copy.rev);
        assert_eq!(account_copy.rows.len(), 1);
        assert_eq!(engine.status().pending, 0);
        fs::remove_dir_all(fixture.base.parent().unwrap()).ok();
    }
}
