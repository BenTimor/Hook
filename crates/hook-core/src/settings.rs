use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};

use crate::store::now_ms;

/// A model endpoint the user brought themselves.
///
/// It lives in this *product's* `settings.json`, not in the shared account file:
/// two products can point at two different providers. A paid account with cloud
/// sync on also keeps one encrypted copy on the account
/// (`server/provider.mjs`), so a key typed on one computer reaches the user's
/// phone and Workspace. With sync off — or on the free plan, which never syncs —
/// it never leaves this computer. The account copy is encrypted at rest and the
/// key is only ever read back by a device that is adopting it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CustomProvider {
    /// A stable name for this endpoint inside the picker (`groq`, `groq-2`).
    /// Absent on an endpoint written before a product could have several: the
    /// first one is `custom`, and a chat that names it keeps working.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub id: String,
    /// What the picker shows. Empty means the endpoint's host name.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub name: String,
    /// Base URL, e.g. `https://api.openai.com/v1`. `/chat/completions` is
    /// appended unless the user pasted the full endpoint.
    pub base_url: String,
    /// The user's own key. Stored on this computer only.
    pub api_key: String,
    /// The model id sent with every request.
    pub model: String,
    /// The model list this endpoint answered last time, so the picker opens
    /// with choices instead of a request every time. Never authoritative:
    /// `/models` is asked again when the user refreshes it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models: Vec<String>,
    /// When this device last saved this endpoint, in Unix ms — the merge stamp
    /// the account uses, one per endpoint, so changing one here never needs to
    /// know what another device did to the rest of the list. Zero means "written
    /// before this existed" and is dated from the file when it is loaded.
    #[serde(default)]
    pub updated_at: i64,
    /// The stamp the account acknowledged. `updated_at > synced_at` is a change
    /// this device still has to push.
    #[serde(default)]
    pub synced_at: i64,
}

/// An endpoint this device deleted, waiting to tell the account. The account
/// keeps its own tombstone, so the deletion reaches a device that still has a
/// copy; this is the local half of that, dropped once the account has it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderTombstone {
    pub id: String,
    pub deleted_at: i64,
    #[serde(default)]
    pub synced_at: i64,
}

impl CustomProvider {
    pub fn is_complete(&self) -> bool {
        !self.base_url.trim().is_empty()
            && !self.api_key.trim().is_empty()
            && !self.model.trim().is_empty()
    }

    /// `provider/model`, the form a ref and the picker use.
    pub fn ref_for(&self, model: &str) -> String {
        format!("{}/{}", self.slug(), model.trim())
    }

    /// The id, or one derived from the endpoint for an entry written before
    /// ids existed.
    pub fn slug(&self) -> String {
        let id = self.id.trim();
        if !id.is_empty() {
            return id.to_string();
        }
        let host = reqwest::Url::parse(self.base_url.trim())
            .ok()
            .and_then(|url| url.host_str().map(str::to_string))
            .unwrap_or_default();
        let slug = slugify(&host);
        if slug.is_empty() {
            "custom".to_string()
        } else {
            slug
        }
    }

    /// The name to show: what the user called it, else the host.
    pub fn label(&self) -> String {
        let name = self.name.trim();
        if !name.is_empty() {
            return name.to_string();
        }
        reqwest::Url::parse(self.base_url.trim())
            .ok()
            .and_then(|url| url.host_str().map(str::to_string))
            .unwrap_or_else(|| "Custom".to_string())
    }
}

/// Letters, digits and single dashes: an id travels in a model ref and in a
/// chat's JSON, so it has to survive both.
pub fn slugify(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    out.trim_matches('-').chars().take(32).collect()
}

/// A per-install analytics id as `server/events.mjs` accepts it: 16–64
/// letters, digits, underscores or dashes.
fn valid_analytics_id(id: &str) -> bool {
    (16..=64).contains(&id.len())
        && id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
}

/// Trim and check a base URL. `http` is accepted for a provider on this
/// machine; anything else is refused rather than silently ignored.
pub fn validate_base_url(raw: &str) -> Result<String, String> {
    let value = raw.trim().trim_end_matches('/');
    if value.is_empty() {
        return Err("Enter the endpoint, for example https://api.openai.com/v1".into());
    }
    if value.len() > 300 {
        return Err("That endpoint is too long.".into());
    }
    let url = reqwest::Url::parse(value)
        .map_err(|_| "That endpoint is not a URL. It should start with https://".to_string())?;
    if !matches!(url.scheme(), "https" | "http") {
        return Err("The endpoint must be an http:// or https:// URL.".into());
    }
    if url.host_str().unwrap_or("").is_empty() {
        return Err("The endpoint has no host name.".into());
    }
    if url.username() != "" || url.password().is_some() {
        return Err("Put the key in the API key field, not in the URL.".into());
    }
    if value.chars().any(|c| c.is_control()) {
        return Err("The endpoint contains an invalid character.".into());
    }
    Ok(value.to_string())
}

/// Runtime preferences that are *not* part of the compiled-in harness config:
/// where the user's projects live, whether the chat may use memory, and whether
/// the advanced view (thinking, tool calls, agent transcripts) is on.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    /// Absolute path to the folder that holds every project. A stale
    /// `pi_command` in an existing settings.json is ignored on load.
    #[serde(default)]
    pub projects_dir: Option<String>,
    /// The directory a conversation's scripts run in, on this computer. Keyed by
    /// chat id because another conversation can be working somewhere else. It is
    /// device-local on purpose: a path here means nothing on another machine.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub chat_cwds: BTreeMap<String, String>,
    /// The user's own switch. `None` means "on", which is the default and also
    /// what every settings.json written before memory existed says.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory: Option<bool>,
    /// Show the model's thinking and tool calls, and the coding agents' own
    /// transcripts. Off unless the user asks for it: it is a debugging view,
    /// not the normal conversation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub advanced_mode: Option<bool>,
    /// Fold long conversations automatically. `None` means on, which is what a
    /// `settings.json` written before the switch existed says. It is the
    /// signed-out fallback for the account's own answer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compact_auto: Option<bool>,
    /// Share of the context window, as a whole percentage, when the person chose
    /// one instead of the build's `[compact] at`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compact_at_percent: Option<u8>,
    /// Let the agent fold its own context with `context.compact`. `None` means on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compact_self: Option<bool>,
    /// This product's colour palette: `light` or `dark`. It belongs to this
    /// computer, not the account, because a bright window in one room and a
    /// dark one in another are both reasonable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub theme: Option<String>,
    /// Share anonymous usage analytics with Hook. `None` means on, which is
    /// what a `settings.json` written before the switch existed says. It is
    /// device-local and applies to account and no-account use alike; turning
    /// it off stops before any request is built.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub analytics_enabled: Option<bool>,
    /// A random id generated on first anonymous analytics and stored only in
    /// this product's settings. It lets repeated use count as one install
    /// without naming the computer, the account or anything the person typed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub analytics_id: Option<String>,
    /// This computer runs Hook on its own: no account and no sync. The only
    /// request it can make is the anonymous analytics event, which the
    /// Settings › Data & Sync switch can stop. It is the answer someone gave
    /// at the login screen by choosing "Continue without an account", and it
    /// is this product's own answer rather than account state — there is no
    /// account.
    ///
    /// Signing in clears it, so signing out shows the login screen again
    /// instead of quietly dropping the user into local use.
    #[serde(default)]
    pub local_only: bool,
    /// A provider this product talks to instead of Hook's own, once the user
    /// has entered one. Shared with the account only when it may sync; see
    /// `CustomProvider`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_provider: Option<CustomProvider>,
    /// When the provider above was last set or cleared here, in Unix ms. It is
    /// the merge stamp the account uses (last write wins) and it survives a
    /// clear, so "use Hook's models again" travels to the other devices instead
    /// of being undone by a stale copy. Zero means "written before this existed"
    /// and is dated from the file when it is loaded.
    #[serde(default)]
    pub custom_provider_changed_at: i64,
    /// The model this computer answers with, as `provider/model`: a ref from
    /// Hook's catalogue, or `<provider-id>/<model>` for one of the user's own
    /// endpoints. Absent means "whatever this build and the account serve",
    /// which is what every chat had before there was a picker.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// The thinking level new conversations start with, written by advanced
    /// mode's control beside the model. Absent means the model's own default.
    /// The simple view never reads it: switching advanced mode off returns the
    /// request to what the build and the provider choose, without losing the
    /// choice for the next time it is switched on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
    /// Every model endpoint this product knows, newest first. The account keeps
    /// an encrypted copy of the first one (`custom_provider` below is its
    /// mirror), which is what lets a phone chat without a key being typed
    /// there. The rest are this computer's.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub providers: Vec<CustomProvider>,
    /// Endpoints deleted here that the account has not been told about yet.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deleted_providers: Vec<ProviderTombstone>,
    /// The account this endpoint was typed or adopted under. A key belongs to a
    /// person, not to a machine: when a different account signs in here the
    /// endpoint keeps working (as it always has) but is never uploaded to that
    /// account's cloud copy. `None` on a build with no account service, and on a
    /// file written before this field existed — that one is claimed by the first
    /// account to sync it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_provider_account: Option<String>,
    /// Folders a controller starred in this machine's folder picker, as absolute
    /// paths on *this* computer. They are the shortcuts the relay's
    /// `folders.browse` lists before Home and Projects, so a controller that
    /// starts chats in the same three folders does not walk to them every time.
    /// Not account data: a path exists here or nowhere, so it lives in this
    /// product's settings rather than in the account.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pinned_folders: Vec<String>,
}

/// How many starred folders one machine keeps. A longer list is a folder tree,
/// not a shortcut, and every `folders.browse` root answer would carry it.
pub const MAX_PINNED_FOLDERS: usize = 12;

/// Whether two stored paths name the same folder. Windows paths are case
/// insensitive, and a controller may send the path back with other casing.
pub fn same_path(a: &str, b: &str) -> bool {
    #[cfg(windows)]
    {
        a.eq_ignore_ascii_case(b)
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}

/// How many model providers one product keeps. A longer list is a directory of
/// gateways, not the two or three a person actually pays for.
pub const MAX_PROVIDERS: usize = 20;

/// The first endpoint is the one the account keeps an encrypted copy of, so it
/// has to be the same entry the rest of the app reads as "the user's provider".
fn mirror_primary(data: &mut Settings) {
    data.custom_provider = data.providers.first().cloned();
    // The stamp is what lets this device's opinion beat a stale copy on
    // another one, and it survives a clear on purpose.
    data.custom_provider_changed_at = now_ms();
}

/// An id nobody else in the list has: `groq`, then `groq-2`, `groq-3`.
fn unique_id(list: &[CustomProvider], slug: &str, base_url: &str) -> String {
    let base = if slug.is_empty() {
        let host = reqwest::Url::parse(base_url)
            .ok()
            .and_then(|url| url.host_str().map(slugify))
            .unwrap_or_default();
        if host.is_empty() {
            "custom".to_string()
        } else {
            host
        }
    } else {
        slug.to_string()
    };
    if !list.iter().any(|entry| entry.slug().eq_ignore_ascii_case(&base)) {
        return base;
    }
    for n in 2..=MAX_PROVIDERS + 1 {
        let candidate = format!("{base}-{n}");
        if !list
            .iter()
            .any(|entry| entry.slug().eq_ignore_ascii_case(&candidate))
        {
            return candidate;
        }
    }
    format!("{base}-{}", uuid::Uuid::new_v4().simple())
}

pub struct SettingsStore {
    path: PathBuf,
    data: Mutex<Settings>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn home_dir() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn default_projects_dir() -> PathBuf {
    home_dir().join("Documents").join("Hook")
}

impl SettingsStore {
    pub fn new(app_data_dir: &Path) -> Self {
        let path = app_data_dir.join("settings.json");
        let mut data = fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<Settings>(&raw).ok())
            .unwrap_or_default();
        // A provider saved before the account carried a stamp is dated from the
        // file, not from now: it joins the merge at the moment it was actually
        // written, so a newer endpoint from another device still wins.
        if data.providers.iter().any(|entry| entry.updated_at == 0) {
            let stamp = fs::metadata(&path)
                .and_then(|meta| meta.modified())
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|since| since.as_millis() as i64)
                .filter(|stamp| *stamp > 0)
                .unwrap_or_else(now_ms);
            for entry in &mut data.providers {
                if entry.id.trim().is_empty() {
                    // What the account's migration calls the one endpoint this
                    // file could have: the old client adopted it as `custom`, so
                    // a chat that names it keeps working.
                    entry.id = "custom".to_string();
                }
                if entry.updated_at == 0 {
                    entry.updated_at = stamp;
                }
            }
        }
        if data.custom_provider.is_some() && data.custom_provider_changed_at == 0 {
            data.custom_provider_changed_at = fs::metadata(&path)
                .and_then(|meta| meta.modified())
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|since| since.as_millis() as i64)
                .filter(|stamp| *stamp > 0)
                .unwrap_or_else(now_ms);
        }
        let store = Self {
            path,
            data: Mutex::new(data),
        };
        // Make sure the projects root exists so the first request never fails.
        let _ = fs::create_dir_all(store.projects_dir());
        store
    }

    fn save_locked(&self, data: &Settings) -> Result<(), String> {
        let raw = serde_json::to_string_pretty(data).map_err(|e| e.to_string())?;
        let tmp = self.path.with_extension("json.tmp");
        fs::write(&tmp, raw).map_err(|e| format!("Could not save settings: {e}"))?;
        // A personal model key lives in this file. On a Unix install another
        // local user must not be able to read it. On Windows `%APPDATA%` is
        // already per-user.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
        }
        fs::rename(&tmp, &self.path).map_err(|e| format!("Could not save settings: {e}"))
    }

    /// Canonical projects root. Falls back to `~/Documents/Hook` when unset.
    pub fn projects_dir(&self) -> PathBuf {
        let configured = lock(&self.data).projects_dir.clone();
        let candidate = configured
            .map(PathBuf::from)
            .unwrap_or_else(default_projects_dir);
        resolve_dir(&candidate).unwrap_or(candidate)
    }

    pub fn set_projects_dir(&self, raw: &str) -> Result<PathBuf, String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err("Choose a folder for your projects.".into());
        }
        let path = PathBuf::from(trimmed);
        fs::create_dir_all(&path).map_err(|e| format!("Could not create {trimmed}: {e}"))?;
        let canonical = crate::store::strip_verbatim(
            path.canonicalize()
                .map_err(|e| format!("Could not open {trimmed}: {e}"))?,
        );
        if !canonical.is_dir() {
            return Err(format!("{trimmed} is not a folder."));
        }
        let mut data = lock(&self.data);
        data.projects_dir = Some(canonical.to_string_lossy().to_string());
        self.save_locked(&data)?;
        Ok(canonical)
    }

    /// Where this conversation's scripts run on this computer. A path that no
    /// longer exists falls back to the projects folder rather than failing a
    /// turn on a drive that was unplugged.
    pub fn chat_cwd(&self, chat_id: &str) -> Option<PathBuf> {
        let raw = lock(&self.data).chat_cwds.get(chat_id).cloned()?;
        let path = PathBuf::from(raw);
        if path.is_dir() {
            Some(path)
        } else {
            None
        }
    }

    pub fn default_cwd(&self, chat_id: &str) -> PathBuf {
        self.chat_cwd(chat_id).unwrap_or_else(|| self.projects_dir())
    }

    pub fn set_chat_cwd(&self, chat_id: &str, raw: &str) -> Result<PathBuf, String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err("Choose a folder.".into());
        }
        let path = PathBuf::from(trimmed);
        let canonical = crate::store::strip_verbatim(
            path.canonicalize()
                .map_err(|e| format!("Could not open {trimmed}: {e}"))?,
        );
        if !canonical.is_dir() {
            return Err(format!("{trimmed} is not a folder."));
        }
        let mut data = lock(&self.data);
        data.chat_cwds
            .insert(chat_id.to_string(), canonical.to_string_lossy().to_string());
        self.save_locked(&data)?;
        Ok(canonical)
    }

    /// The folders this machine offers as shortcuts in the relay's picker, in
    /// the order they were starred.
    pub fn pinned_folders(&self) -> Vec<String> {
        lock(&self.data).pinned_folders.clone()
    }

    /// Star or unstar one of this machine's folders. `path` is the host's own
    /// canonical string (see `commands::remote_pin_folder`), so it is stored as
    /// it arrived; a path that is no longer a folder is still stored, because a
    /// drive that is unplugged today is the same folder tomorrow. Returns the
    /// list after the change.
    pub fn set_pinned_folder(&self, path: &str, pinned: bool) -> Result<Vec<String>, String> {
        let path = path.trim();
        if path.is_empty() {
            return Err("Choose a folder first.".into());
        }
        let mut data = lock(&self.data);
        let existing = data
            .pinned_folders
            .iter()
            .position(|entry| same_path(entry, path));
        let mut changed = false;
        if pinned {
            if existing.is_none() {
                if data.pinned_folders.len() >= MAX_PINNED_FOLDERS {
                    return Err(format!(
                        "A machine keeps {MAX_PINNED_FOLDERS} pinned folders. Unpin one first."
                    ));
                }
                data.pinned_folders.push(path.to_string());
                changed = true;
            }
        } else if let Some(index) = existing {
            data.pinned_folders.remove(index);
            changed = true;
        }
        let list = data.pinned_folders.clone();
        if changed {
            self.save_locked(&data)?;
        }
        Ok(list)
    }

    /// Whether the chat agent may use long-term memory. On unless the user
    /// turned it off; a settings.json written before memory existed has no key
    /// and must not read as "off".
    pub fn memory_enabled(&self) -> bool {
        lock(&self.data).memory.unwrap_or(true)
    }

    pub fn set_memory_enabled(&self, enabled: bool) -> Result<(), String> {
        let mut data = lock(&self.data);
        data.memory = Some(enabled);
        self.save_locked(&data)
    }

    /// This computer works on its own, with no account. See `Settings::local_only`.
    pub fn local_only(&self) -> bool {
        lock(&self.data).local_only
    }

    pub fn set_local_only(&self, enabled: bool) -> Result<(), String> {
        let mut data = lock(&self.data);
        if data.local_only == enabled {
            return Ok(());
        }
        data.local_only = enabled;
        self.save_locked(&data)
    }

    /// Whether the conversation shows thinking, tool calls and coding-agent
    /// transcripts. Off unless the user turned it on.
    pub fn advanced_mode(&self) -> bool {
        lock(&self.data).advanced_mode.unwrap_or(false)
    }

    pub fn set_advanced_mode(&self, enabled: bool) -> Result<(), String> {
        let mut data = lock(&self.data);
        data.advanced_mode = Some(enabled);
        self.save_locked(&data)
    }

    /// This product's own answer about compaction, which answers whenever the
    /// account has none. `None` in a field is "no opinion": the build decides.
    pub fn compact_preferences(&self) -> crate::compact::Preference {
        let data = lock(&self.data);
        crate::compact::Preference {
            auto: data.compact_auto,
            at_percent: data.compact_at_percent,
            self_compact: data.compact_self,
        }
    }

    /// Cache the answer this device uses. Written by the settings command and by
    /// the account check, which is what keeps a signed-out window showing the
    /// switches the account last reported.
    pub fn set_compact_preferences(
        &self,
        preference: crate::compact::Preference,
    ) -> Result<(), String> {
        let mut data = lock(&self.data);
        data.compact_auto = preference.auto;
        data.compact_at_percent = preference.at_percent;
        data.compact_self = preference.self_compact;
        self.save_locked(&data)
    }

    /// This product's palette. A file written before the setting existed is
    /// light, which is what every window looked like until now.
    pub fn theme(&self) -> String {
        match lock(&self.data).theme.as_deref() {
            Some("dark") => "dark".to_string(),
            _ => "light".to_string(),
        }
    }

    pub fn set_theme(&self, theme: &str) -> Result<(), String> {
        let theme = match theme {
            "light" | "dark" => theme,
            _ => return Err("The theme must be light or dark.".into()),
        };
        let mut data = lock(&self.data);
        if data.theme.as_deref() == Some(theme) {
            return Ok(());
        }
        data.theme = Some(theme.to_string());
        self.save_locked(&data)
    }

    /// Whether this product may send anonymous usage analytics. On by default.
    pub fn analytics_enabled(&self) -> bool {
        lock(&self.data).analytics_enabled.unwrap_or(true)
    }

    pub fn set_analytics_enabled(&self, enabled: bool) -> Result<(), String> {
        let mut data = lock(&self.data);
        if data.analytics_enabled == Some(enabled) {
            return Ok(());
        }
        data.analytics_enabled = Some(enabled);
        self.save_locked(&data)
    }

    /// The random per-install id anonymous analytics counts by. Generated on
    /// first use and stored in this product's settings, never shared with the
    /// account or any other product. A corrupted value is replaced.
    pub fn analytics_id(&self) -> String {
        let mut data = lock(&self.data);
        if let Some(existing) = data
            .analytics_id
            .as_deref()
            .map(str::trim)
            .filter(|id| valid_analytics_id(id))
        {
            return existing.to_string();
        }
        let id = uuid::Uuid::new_v4().simple().to_string();
        data.analytics_id = Some(id.clone());
        if let Err(error) = self.save_locked(&data) {
            eprintln!("hook: could not save the analytics id: {error}");
        }
        id
    }

    /// Every endpoint this product knows, ready for the picker.
    ///
    /// An endpoint written before a product could have several is the list:
    /// nothing is migrated on disk until the user edits one, because a chat may
    /// already name it.
    pub fn providers(&self) -> Vec<CustomProvider> {
        let data = lock(&self.data);
        let mut list: Vec<CustomProvider> = data.providers.clone();
        if list.is_empty() {
            if let Some(legacy) = data.custom_provider.clone() {
                list.push(legacy);
            }
        }
        list.retain(CustomProvider::is_complete);
        list
    }

    /// One endpoint by its picker id (`groq`, `groq-2`).
    pub fn provider(&self, id: &str) -> Option<CustomProvider> {
        let wanted = id.trim();
        self.providers()
            .into_iter()
            .find(|provider| provider.slug().eq_ignore_ascii_case(wanted))
    }

    /// The user's own model endpoint, when they have set a complete one.
    /// The first of `providers`, which is the one the account keeps a copy of.
    pub fn custom_provider(&self) -> Option<CustomProvider> {
        self.providers().into_iter().next()
    }

    /// Add an endpoint, or change one that is already here.
    ///
    /// `id` is the entry being edited (`None` adds). An empty `api_key` keeps
    /// the stored key, so the window can show an endpoint without reading the
    /// secret back out — and a saved key is never returned over IPC.
    pub fn set_provider(
        &self,
        id: Option<&str>,
        name: &str,
        base_url: &str,
        api_key: &str,
        model: &str,
        models: Vec<String>,
        account: Option<&str>,
    ) -> Result<CustomProvider, String> {
        let base_url = validate_base_url(base_url)?;
        let model = model.trim();
        if model.is_empty() {
            return Err("Choose or type a model name.".into());
        }
        if model.len() > 200 || model.chars().any(|c| c.is_control() || c.is_whitespace()) {
            return Err("That model name contains an invalid character.".into());
        }
        let mut data = lock(&self.data);
        let mut list = data.providers.clone();
        if list.is_empty() {
            if let Some(legacy) = data.custom_provider.clone() {
                list.push(legacy);
            }
        }
        let editing = id
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|value| value.to_string());
        let index = editing.as_ref().and_then(|wanted| {
            list.iter()
                .position(|entry| entry.slug().eq_ignore_ascii_case(wanted))
        });
        if index.is_none() && editing.is_some() {
            return Err("That model provider is no longer here.".into());
        }
        if index.is_none() && list.len() >= MAX_PROVIDERS {
            return Err(format!(
                "Hook keeps at most {} model providers. Remove one to add another.",
                MAX_PROVIDERS
            ));
        }
        let key = api_key.trim();
        let key = if key.is_empty() {
            match index.and_then(|index| list.get(index)) {
                Some(existing) if !existing.api_key.is_empty() => existing.api_key.clone(),
                _ => return Err("Enter the API key for this endpoint.".into()),
            }
        } else {
            if key.len() > 4_000 || key.chars().any(|c| c.is_control() || c.is_whitespace()) {
                return Err("That API key contains an invalid character.".into());
            }
            key.to_string()
        };
        // The id comes from the name the first time, and never changes after
        // that: chats name a provider by it.
        let slug = match index {
            Some(index) => list[index].slug(),
            None => unique_id(&list, &slugify(name), &base_url),
        };
        let provider = CustomProvider {
            id: slug,
            name: name.trim().to_string(),
            base_url,
            api_key: key,
            model: model.to_string(),
            models,
            // One stamp per endpoint, so the account merges this one without
            // touching the others. `synced_at` stays behind until it has been
            // pushed, which is what marks it as owed.
            updated_at: now_ms(),
            synced_at: 0,
        };
        match index {
            Some(index) => list[index] = provider.clone(),
            None => list.insert(0, provider.clone()),
        }
        data.providers = list;
        mirror_primary(&mut data);
        data.custom_provider_account = account.map(str::to_string);
        self.save_locked(&data)?;
        Ok(provider)
    }

    pub fn remove_provider(&self, id: &str, account: Option<&str>) -> Result<(), String> {
        let wanted = id.trim();
        let mut data = lock(&self.data);
        let mut list = data.providers.clone();
        if list.is_empty() {
            if let Some(legacy) = data.custom_provider.clone() {
                list.push(legacy);
            }
        }
        let before = list.len();
        let removed = list
            .iter()
            .find(|entry| entry.slug().eq_ignore_ascii_case(wanted))
            .cloned();
        list.retain(|entry| !entry.slug().eq_ignore_ascii_case(wanted));
        if list.len() == before && data.custom_provider.is_none() {
            return Ok(());
        }
        // An endpoint the account has seen becomes a tombstone, so a device
        // that still has it learns that it is gone. One it never saw needs none.
        if let Some(removed) = removed.filter(|entry| entry.synced_at > 0) {
            let id = removed.slug();
            data.deleted_providers
                .retain(|tombstone| !tombstone.id.eq_ignore_ascii_case(&id));
            data.deleted_providers.push(ProviderTombstone {
                id,
                deleted_at: now_ms(),
                synced_at: 0,
            });
        }
        data.providers = list;
        // The account copy follows: the first endpoint is the one the phone
        // can use, and a removal there is a deliberate clear.
        mirror_primary(&mut data);
        data.custom_provider_account = account.map(str::to_string);
        self.save_locked(&data)
    }

    /// The model this computer answers with, as `provider/model`.
    pub fn model(&self) -> Option<String> {
        lock(&self.data)
            .model
            .clone()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
    }

    pub fn set_model(&self, model: Option<&str>) -> Result<Option<String>, String> {
        let value = model
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        if let Some(ref value) = value {
            if value.len() > 200 || value.chars().any(|c| c.is_control() || c.is_whitespace()) {
                return Err("That model name is not valid.".into());
            }
            if !value.contains('/') {
                return Err("A model is named `provider/model`.".into());
            }
        }
        let mut data = lock(&self.data);
        data.model = value.clone();
        self.save_locked(&data)?;
        Ok(value)
    }

    /// The thinking level new conversations start with. `None` is the model's
    /// own default.
    pub fn thinking(&self) -> Option<String> {
        lock(&self.data)
            .thinking
            .clone()
            .map(|value| value.trim().to_ascii_lowercase())
            .filter(|value| !value.is_empty())
    }

    pub fn set_thinking(&self, thinking: Option<&str>) -> Result<Option<String>, String> {
        let value = thinking
            .map(|value| value.trim().to_ascii_lowercase())
            .filter(|value| !value.is_empty());
        if let Some(ref value) = value {
            if value.len() > 32
                || !value
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
            {
                return Err("A thinking level is one word, such as `high`.".into());
            }
        }
        let mut data = lock(&self.data);
        data.thinking = value.clone();
        self.save_locked(&data)?;
        Ok(value)
    }

    /// Save the user's own endpoint. An empty `api_key` keeps the stored key,
    /// so the window can show the URL and model without ever reading the secret
    /// back out. `account` is the signed-in subject, which is what keeps a key
    /// from crossing to another account that later signs in here.
    pub fn set_custom_provider(
        &self,
        base_url: &str,
        api_key: &str,
        model: &str,
        account: Option<&str>,
    ) -> Result<CustomProvider, String> {
        let base_url = validate_base_url(base_url)?;
        let model = model.trim();
        if model.is_empty() {
            return Err("Choose or type a model name.".into());
        }
        if model.len() > 200 || model.chars().any(|c| c.is_control() || c.is_whitespace()) {
            return Err("That model name contains an invalid character.".into());
        }
        let mut data = lock(&self.data);
        let key = api_key.trim();
        let key = if key.is_empty() {
            match data.custom_provider.as_ref() {
                Some(existing) if !existing.api_key.is_empty() => existing.api_key.clone(),
                _ => return Err("Enter the API key for this endpoint.".into()),
            }
        } else {
            if key.len() > 4_000 || key.chars().any(|c| c.is_control() || c.is_whitespace()) {
                return Err("That API key contains an invalid character.".into());
            }
            key.to_string()
        };
        // One door for both: the single-endpoint command a build before the
        // picker calls, and the list the picker edits. The first entry is the
        // one the account keeps.
        let provider = CustomProvider {
            id: data
                .providers
                .first()
                .map(CustomProvider::slug)
                .unwrap_or_else(|| "custom".to_string()),
            name: String::new(),
            base_url,
            api_key: key,
            model: model.to_string(),
            models: Vec::new(),
            // A save is a change with its own stamp, so the account merges this
            // endpoint without touching the others.
            updated_at: now_ms(),
            synced_at: 0,
        };
        if let Some(first) = data.providers.first_mut() {
            provider.models.clone_into(&mut first.models);
            *first = provider.clone();
        } else {
            data.providers.insert(0, provider.clone());
        }
        data.custom_provider = Some(provider.clone());
        data.custom_provider_changed_at = now_ms();
        data.custom_provider_account = account.map(str::to_string);
        self.save_locked(&data)?;
        Ok(provider)
    }

    pub fn clear_custom_provider(&self, account: Option<&str>) -> Result<(), String> {
        let mut data = lock(&self.data);
        if data.custom_provider.is_none() && data.providers.is_empty() {
            return Ok(());
        }
        let now = now_ms();
        for entry in data.providers.clone() {
            if entry.synced_at <= 0 {
                continue;
            }
            let id = entry.slug();
            data.deleted_providers
                .retain(|tombstone| !tombstone.id.eq_ignore_ascii_case(&id));
            data.deleted_providers.push(ProviderTombstone {
                id,
                deleted_at: now,
                synced_at: 0,
            });
        }
        data.custom_provider = None;
        data.providers.clear();
        // The stamp stays: it is what lets the clear beat a stale copy on
        // another device, and it is the last word on this account's endpoint.
        data.custom_provider_changed_at = now_ms();
        data.custom_provider_account = account.map(str::to_string);
        self.save_locked(&data)
    }

    /// The endpoints this device changed and the account has not acknowledged.
    pub fn unsynced_providers(&self) -> Vec<CustomProvider> {
        self.providers()
            .into_iter()
            .filter(|entry| entry.updated_at > entry.synced_at)
            .collect()
    }

    /// The account took this endpoint at `stamp`; it is owed nothing now.
    pub fn mark_provider_synced(&self, id: &str, stamp: i64) -> Result<(), String> {
        let mut data = lock(&self.data);
        let Some(entry) = data
            .providers
            .iter_mut()
            .find(|entry| entry.slug().eq_ignore_ascii_case(id))
        else {
            return Ok(());
        };
        entry.synced_at = entry.synced_at.max(stamp);
        self.save_locked(&data)
    }

    /// Deletions waiting for the account, oldest first.
    pub fn unsynced_provider_deletes(&self) -> Vec<ProviderTombstone> {
        let data = lock(&self.data);
        let mut list: Vec<ProviderTombstone> = data
            .deleted_providers
            .iter()
            .filter(|tombstone| tombstone.synced_at <= 0)
            .cloned()
            .collect();
        list.sort_by_key(|tombstone| tombstone.deleted_at);
        list
    }

    /// The account has the tombstone, so it can stop being retried.
    pub fn mark_provider_delete_synced(&self, id: &str) -> Result<(), String> {
        let mut data = lock(&self.data);
        data.deleted_providers
            .retain(|tombstone| !tombstone.id.eq_ignore_ascii_case(id));
        self.save_locked(&data)
    }

    /// Apply what the account has: endpoints to adopt and ids it says are gone.
    ///
    /// The merge is per endpoint and last write wins, so a local change the
    /// account has not seen yet is never overwritten by an older copy of the
    /// same endpoint. Returns whether anything changed, which is what decides
    /// whether the window is told to redraw.
    pub fn adopt_providers(
        &self,
        live: Vec<CustomProvider>,
        removed: Vec<(String, i64)>,
        account: &str,
    ) -> bool {
        let mut data = lock(&self.data);
        let mut list = data.providers.clone();
        if list.is_empty() {
            if let Some(legacy) = data.custom_provider.clone() {
                list.push(legacy);
            }
        }
        let mut changed = false;
        let mut newest = 0i64;
        for provider in live {
            newest = newest.max(provider.updated_at);
            let id = provider.slug();
            match list
                .iter()
                .position(|entry| entry.slug().eq_ignore_ascii_case(&id))
            {
                Some(index) => {
                    // This device has an edit the account has not taken yet, and
                    // it is newer: it wins, and the push makes it the truth.
                    if list[index].updated_at > list[index].synced_at
                        && list[index].updated_at > provider.updated_at
                    {
                        continue;
                    }
                    let mut adopted = provider;
                    adopted.synced_at = adopted.updated_at;
                    if list[index] == adopted {
                        continue;
                    }
                    list[index] = adopted;
                    changed = true;
                }
                None => {
                    if list.len() >= MAX_PROVIDERS {
                        continue;
                    }
                    let mut adopted = provider;
                    adopted.synced_at = adopted.updated_at;
                    list.push(adopted);
                    changed = true;
                }
            }
        }
        for (id, at) in removed {
            newest = newest.max(at);
            if let Some(index) = list
                .iter()
                .position(|entry| entry.slug().eq_ignore_ascii_case(&id))
            {
                // A change made here after the deletion stays, and is pushed;
                // that is how an endpoint deleted by accident comes back.
                if list[index].updated_at <= at {
                    list.remove(index);
                    changed = true;
                }
            }
            data.deleted_providers.retain(|tombstone| {
                !tombstone.id.eq_ignore_ascii_case(&id) || tombstone.deleted_at > at
            });
        }
        if changed {
            data.providers = list;
            data.custom_provider = data.providers.first().cloned();
            // The single-endpoint stamp stays truthful for anything that still
            // asks about it (an older build, the settings screen's wording).
            data.custom_provider_changed_at = data.custom_provider_changed_at.max(newest);
            data.custom_provider_account = Some(account.to_string());
            if let Err(error) = self.save_locked(&data) {
                eprintln!("hook: could not store the account's endpoints: {error}");
                return false;
            }
        }
        changed
    }

    /// The merge stamp of the endpoint, for the account sync. Zero means this
    /// device has never set or cleared one.
    pub fn provider_changed_at(&self) -> i64 {
        lock(&self.data).custom_provider_changed_at
    }

    /// The account this endpoint belongs to; see `custom_provider_account`.
    pub fn provider_account(&self) -> Option<String> {
        lock(&self.data).custom_provider_account.clone()
    }

    /// An endpoint written before the owner was recorded: the first account to
    /// sync this device takes it, so a key someone already typed still reaches
    /// their phone instead of waiting to be typed twice.
    pub fn claim_provider(&self, account: &str) -> Result<bool, String> {
        let mut data = lock(&self.data);
        if data.custom_provider.is_none() || data.custom_provider_account.is_some() {
            return Ok(false);
        }
        data.custom_provider_account = Some(account.to_string());
        self.save_locked(&data)?;
        Ok(true)
    }

    /// Apply the account's endpoint. An older stamp never wins, so a push that
    /// has not been acknowledged yet cannot be overwritten by a pull that ran
    /// before it, and the device that adopted a change does not echo it back.
    /// Returns whether anything was applied.
    pub fn adopt_provider(
        &self,
        provider: Option<CustomProvider>,
        changed_at: i64,
        account: &str,
    ) -> bool {
        if changed_at <= 0 {
            return false;
        }
        let mut data = lock(&self.data);
        if changed_at <= data.custom_provider_changed_at {
            return false;
        }
        data.custom_provider_changed_at = changed_at;
        // The account holds one endpoint, and it is the first of the list: a
        // copy from another device replaces that one and leaves the endpoints
        // that only exist here where they are.
        match provider {
            Some(mut provider) => {
                // It came from the account at that stamp, so it is in step: an
                // entry with no stamp would otherwise look like a change this
                // device still owes.
                if provider.id.trim().is_empty() {
                    provider.id = "custom".to_string();
                }
                provider.updated_at = changed_at;
                provider.synced_at = changed_at;
                if data.providers.is_empty() {
                    data.providers.push(provider.clone());
                } else {
                    data.providers[0] = provider.clone();
                }
                data.custom_provider = Some(provider);
            }
            None => {
                if !data.providers.is_empty() {
                    data.providers.remove(0);
                }
                data.custom_provider = None;
            }
        }
        data.custom_provider_account = Some(account.to_string());
        if let Err(error) = self.save_locked(&data) {
            // The account still has the truth, so the next cycle retries rather
            // than the whole sync failing over a settings file.
            eprintln!("hook: could not store a synced endpoint: {error}");
        }
        true
    }
}

fn resolve_dir(path: &Path) -> Option<PathBuf> {
    path.canonicalize()
        .ok()
        .filter(|p| p.is_dir())
        .map(crate::store::strip_verbatim)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_is_on_until_it_is_turned_off() {
        let tmp = std::env::temp_dir().join(format!("hook-settings-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let store = SettingsStore::new(&tmp);
        assert!(store.memory_enabled(), "a fresh install remembers things");
        store.set_memory_enabled(false).unwrap();
        assert!(!store.memory_enabled());
        let reopened = SettingsStore::new(&tmp);
        assert!(!reopened.memory_enabled());
    }

    #[test]
    fn pinned_folders_are_this_machines_shortcuts() {
        let tmp = std::env::temp_dir().join(format!("hook-settings-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let store = SettingsStore::new(&tmp);
        assert!(store.pinned_folders().is_empty());
        let list = store.set_pinned_folder("C:\\work\\hook", true).unwrap();
        assert_eq!(list, vec!["C:\\work\\hook"]);
        // Starring it again is not a second entry.
        let again = store.set_pinned_folder("C:\\work\\hook", true).unwrap();
        assert_eq!(again.len(), 1);
        // The list is a shortcut, not a tree: the cap is refused, not trimmed.
        for index in 0..MAX_PINNED_FOLDERS {
            let _ = store.set_pinned_folder(&format!("C:\\work\\{index}"), true);
        }
        assert_eq!(store.pinned_folders().len(), MAX_PINNED_FOLDERS);
        assert!(store.set_pinned_folder("C:\\work\\one-too-many", true).is_err());
        // Unpinning is by path, and survives a restart.
        store.set_pinned_folder("C:\\work\\hook", false).unwrap();
        let reopened = SettingsStore::new(&tmp);
        assert_eq!(reopened.pinned_folders().len(), MAX_PINNED_FOLDERS - 1);
        assert!(!reopened.pinned_folders().iter().any(|p| p == "C:\\work\\hook"));
        // A settings.json written before pins existed reads as none.
        fs::write(tmp.join("settings.json"), r#"{ "memory": true }"#).unwrap();
        assert!(SettingsStore::new(&tmp).pinned_folders().is_empty());
    }

    #[test]
    fn advanced_mode_is_off_until_it_is_turned_on() {
        let tmp = std::env::temp_dir().join(format!("hook-settings-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let store = SettingsStore::new(&tmp);
        assert!(!store.advanced_mode(), "a fresh install keeps the simple view");
        // A file written before the switch existed has no key and must not
        // read as "on".
        fs::write(tmp.join("settings.json"), r#"{ "projectsDir": null }"#).unwrap();
        assert!(!SettingsStore::new(&tmp).advanced_mode());
        store.set_advanced_mode(true).unwrap();
        assert!(store.advanced_mode());
        assert!(SettingsStore::new(&tmp).advanced_mode());
        store.set_advanced_mode(false).unwrap();
        assert!(!SettingsStore::new(&tmp).advanced_mode());
    }

    #[test]
    fn theme_is_light_until_it_is_changed_and_refuses_a_third_palette() {
        let tmp = std::env::temp_dir().join(format!("hook-settings-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let store = SettingsStore::new(&tmp);
        assert_eq!(store.theme(), "light");
        // A file written before the palette existed is light, not black.
        fs::write(tmp.join("settings.json"), r#"{ "projectsDir": null }"#).unwrap();
        assert_eq!(SettingsStore::new(&tmp).theme(), "light");
        store.set_theme("dark").unwrap();
        assert_eq!(store.theme(), "dark");
        assert_eq!(SettingsStore::new(&tmp).theme(), "dark");
        assert!(store.set_theme("sepia").is_err());
        store.set_theme("light").unwrap();
        assert_eq!(SettingsStore::new(&tmp).theme(), "light");
    }

    #[test]
    fn usage_analytics_is_on_until_turned_off_and_keeps_one_anonymous_id() {
        let tmp = std::env::temp_dir().join(format!("hook-settings-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let store = SettingsStore::new(&tmp);
        assert!(store.analytics_enabled(), "analytics is on by default");
        // A file written before the switch existed is on, not off.
        fs::write(tmp.join("settings.json"), r#"{ "projectsDir": null }"#).unwrap();
        assert!(SettingsStore::new(&tmp).analytics_enabled());
        store.set_analytics_enabled(false).unwrap();
        assert!(!store.analytics_enabled());
        assert!(!SettingsStore::new(&tmp).analytics_enabled());
        store.set_analytics_enabled(true).unwrap();
        assert!(SettingsStore::new(&tmp).analytics_enabled());

        let id = store.analytics_id();
        assert!(valid_analytics_id(&id), "a generated id is accepted by the server");
        assert_eq!(SettingsStore::new(&tmp).analytics_id(), id, "one install keeps its id");
        fs::write(tmp.join("settings.json"), r#"{ "analyticsId": "bad" }"#).unwrap();
        let replaced = SettingsStore::new(&tmp).analytics_id();
        assert!(valid_analytics_id(&replaced));
        assert_ne!(replaced, "bad");
    }

    #[test]
    fn a_custom_provider_survives_a_restart_and_never_needs_its_key_again() {
        let tmp = std::env::temp_dir().join(format!("hook-settings-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let store = SettingsStore::new(&tmp);
        assert_eq!(store.custom_provider(), None);
        let saved = store
            .set_custom_provider(" https://api.example.test/v1/ ", "sk-local", "gpt-4o-mini", Some("subject-a"))
            .unwrap();
        assert_eq!(saved.base_url, "https://api.example.test/v1");
        assert_eq!(saved.model, "gpt-4o-mini");

        let reopened = SettingsStore::new(&tmp);
        assert_eq!(reopened.custom_provider(), Some(saved));

        // Saving the same endpoint again without the key keeps the stored one,
        // which is what a window that never reads the secret back needs.
        let updated = reopened
            .set_custom_provider("https://api.example.test/v1", "", "gpt-4o", Some("subject-a"))
            .unwrap();
        assert_eq!(updated.api_key, "sk-local");
        assert_eq!(updated.model, "gpt-4o");

        reopened.clear_custom_provider(Some("subject-a")).unwrap();
        assert_eq!(SettingsStore::new(&tmp).custom_provider(), None);
    }

    #[test]
    fn editing_a_provider_preserves_its_identity_and_its_own_key() {
        let tmp = std::env::temp_dir().join(format!("hook-settings-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let store = SettingsStore::new(&tmp);
        let first = store.set_provider(
            None, "First", "https://first.example.test/v1", "first-key",
            "model-a", vec!["model-a".into()], None,
        ).unwrap();
        let second = store.set_provider(
            None, "Second", "https://second.example.test/v1", "second-key",
            "model-b", vec!["model-b".into()], None,
        ).unwrap();
        // The edited row is not the primary provider. A blank key must retain
        // that row's secret, and a rename must not break existing chat refs.
        let edited = store.set_provider(
            Some(&first.slug()), "Renamed", "https://new.example.test/v1", "",
            "model-c", vec!["model-c".into(), "model-d".into()], None,
        ).unwrap();
        assert_eq!(edited.slug(), first.slug());
        assert_eq!(edited.api_key, "first-key");
        assert_eq!(store.provider(&second.slug()).unwrap(), second);
        assert_eq!(store.providers().len(), 2);
        let replaced = store.set_provider(
            Some(&first.slug()), "Renamed", &edited.base_url, "replacement-key",
            &edited.model, edited.models.clone(), None,
        ).unwrap();
        let reopened = SettingsStore::new(&tmp);
        assert_eq!(reopened.provider(&first.slug()).unwrap(), replaced);
        assert_eq!(replaced.api_key, "replacement-key");
        fs::remove_dir_all(tmp).unwrap();
    }

    #[test]
    fn the_provider_carries_a_stamp_so_a_clear_can_travel() {
        let tmp = std::env::temp_dir().join(format!("hook-settings-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let store = SettingsStore::new(&tmp);
        assert_eq!(store.provider_changed_at(), 0, "nothing to sync yet");
        store
            .set_custom_provider("https://api.example.test/v1", "sk-local", "gpt-4o", Some("subject-a"))
            .unwrap();
        let stamp = store.provider_changed_at();
        assert!(stamp > 0, "saving one stamps it for the account merge");

        // An older copy from another device never overwrites this one, and
        // adopting does not need the key to be re-typed.
        let older = CustomProvider {
            id: String::new(),
            name: String::new(),
            models: Vec::new(),
            updated_at: 0,
            synced_at: 0,
            base_url: "https://old.example.test/v1".into(),
            api_key: "sk-old".into(),
            model: "old".into(),
        };
        assert!(!store.adopt_provider(Some(older.clone()), stamp - 1, "subject-a"));
        assert_eq!(store.custom_provider().unwrap().model, "gpt-4o");
        assert!(store.adopt_provider(Some(older), stamp + 1, "subject-a"));
        assert_eq!(store.custom_provider().unwrap().model, "old");

        // A clear is a newer change too, and it survives a restart: it is what
        // stops a device that had not seen it from resurrecting the endpoint.
        let cleared = stamp + 2;
        assert!(store.adopt_provider(None, cleared, "subject-a"));
        assert_eq!(store.custom_provider(), None);
        let reopened = SettingsStore::new(&tmp);
        assert_eq!(reopened.provider_changed_at(), cleared);
        assert_eq!(reopened.custom_provider(), None);
    }

    #[test]
    fn a_provider_saved_before_the_stamp_existed_is_dated_from_its_file() {
        let tmp = std::env::temp_dir().join(format!("hook-settings-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        fs::write(
            tmp.join("settings.json"),
            r#"{ "customProvider": { "baseUrl": "https://old.example.test/v1", "apiKey": "k", "model": "m" } }"#,
        )
        .unwrap();
        let store = SettingsStore::new(&tmp);
        assert!(
            store.provider_changed_at() > 0,
            "it must join the merge instead of being lost or winning forever"
        );
        assert_eq!(store.custom_provider().unwrap().base_url, "https://old.example.test/v1");
        // It has no owner yet, so the first account to sync claims it once.
        assert_eq!(store.provider_account(), None);
        assert!(store.claim_provider("subject-a").unwrap());
        assert_eq!(store.provider_account().as_deref(), Some("subject-a"));
        // A different account on this machine does not inherit it.
        assert!(!store.claim_provider("subject-b").unwrap());
    }

    #[test]
    fn a_provider_belongs_to_the_account_that_typed_it() {
        let tmp = std::env::temp_dir().join(format!("hook-settings-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let store = SettingsStore::new(&tmp);
        store
            .set_custom_provider("https://api.example.test/v1", "sk-local", "gpt-4o", Some("subject-a"))
            .unwrap();
        assert_eq!(store.provider_account().as_deref(), Some("subject-a"));
        assert!(!store.claim_provider("subject-b").unwrap());
        assert_eq!(store.provider_account().as_deref(), Some("subject-a"));
        // Adopting from an account makes it that account's.
        assert!(store.adopt_provider(None, store.provider_changed_at() + 1, "subject-b"));
        assert_eq!(store.provider_account().as_deref(), Some("subject-b"));
    }

    #[test]
    fn a_custom_provider_refuses_a_url_it_cannot_talk_to() {
        let tmp = std::env::temp_dir().join(format!("hook-settings-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let store = SettingsStore::new(&tmp);
        assert!(store.set_custom_provider("", "k", "m", None).is_err());
        assert!(store.set_custom_provider("file:///tmp/x", "k", "m", None).is_err());
        assert!(store.set_custom_provider("https://user:pw@host/v1", "k", "m", None).is_err());
        assert!(store.set_custom_provider("https://host/v1", "", "m", None).is_err());
        assert!(store.set_custom_provider("https://host/v1", "k", " ", None).is_err());
        assert!(store.set_custom_provider("https://host/v1", "k", "two words", None).is_err());
        assert_eq!(store.custom_provider(), None);
    }

    #[test]
    fn default_dir_is_under_documents() {
        let dir = default_projects_dir();
        assert!(dir.ends_with("Documents/Hook") || dir.ends_with("Documents\\Hook"));
    }

    #[test]
    fn rejects_empty_projects_dir() {
        let tmp = std::env::temp_dir().join(format!("hook-settings-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let store = SettingsStore::new(&tmp);
        assert!(store.set_projects_dir("   ").is_err());
    }

    #[test]
    fn persists_projects_dir() {
        let tmp = std::env::temp_dir().join(format!("hook-settings-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let target = tmp.join("projects");
        let store = SettingsStore::new(&tmp);
        let saved = store.set_projects_dir(&target.to_string_lossy()).unwrap();
        assert_eq!(store.projects_dir(), saved);

        let reopened = SettingsStore::new(&tmp);
        assert_eq!(reopened.projects_dir(), saved);
    }
}