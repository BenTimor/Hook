//! Preferences and account operations shared by every surface.
//!
//! The desktop Settings sheet reaches these through Tauri's IPC
//! (`commands.rs`); Hook Browser's Settings page reaches the same operations
//! through its loopback channel (`channel.rs`). Both must change the same
//! `settings.json`, the same account preference and the same provider list, so
//! the bodies live here — free of Tauri, because `hook-host` links this crate
//! with `default-features = false` and `commands.rs` does not exist there.

use std::sync::Arc;

use serde::Serialize;

use crate::state::AppState;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomProviderView {
    /// The id a chat names this endpoint by (`groq`).
    pub id: String,
    /// What the picker shows: the name the user gave it, else the host.
    pub name: String,
    /// Base URL or full endpoint, as the user typed it.
    pub base_url: String,
    pub model: String,
    /// A key is stored for this product. The key itself never crosses the IPC
    /// boundary, so a window cannot leak it into a log or a screenshot.
    pub has_key: bool,
    /// The model list the endpoint answered last time.
    pub models: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsView {
    pub projects_dir: String,
    pub projects: Vec<crate::projects::Project>,
    /// Projects removed in the last seven days, with the day each copy goes for
    /// good. The Settings sheet lists them under the projects with a Restore.
    pub trashed: Vec<crate::projects::TrashedProject>,
    /// The conversation shows thinking and tool calls, and the sidebar shows
    /// every coding-agent transcript. See `SettingsStore::advanced_mode`.
    pub advanced_mode: bool,
    /// Fold long conversations automatically, the share of the window that
    /// triggers it (a whole percentage), and whether the agent may fold its own
    /// context. Account state, like `advanced_mode`; `settings.json` answers when
    /// the account has none.
    pub compact_auto: bool,
    pub compact_at_percent: u8,
    pub compact_self: bool,
    /// This product's colour palette: `light` or `dark`.
    pub theme: String,
    /// Share anonymous usage analytics with Hook (on by default, device-local).
    pub analytics_enabled: bool,
    /// `free`, `plus` or `pro`; `None` on a local preview build.
    pub plan: Option<String>,
    /// The account-level cloud-sync switch. Free accounts never sync whatever
    /// this says, and the server refuses the call for them.
    pub cloud_sync: bool,
    /// This computer was set up without an account (see `Settings::local_only`).
    /// The Settings sheet says so and offers sign-in, instead of pretending a
    /// signed-out window is a broken signed-in one.
    pub local_only: bool,
    /// The model endpoint this product uses instead of Hook's own, if any.
    /// The first of `providers`.
    pub custom_provider: Option<CustomProviderView>,
    /// Every model endpoint this product knows, for the picker.
    pub providers: Vec<CustomProviderView>,
    /// The model this computer answers with, as `provider/model`, or `None`
    /// for the default.
    pub model: Option<String>,
    /// The thinking level new conversations start with, when advanced mode's
    /// control has been used. `None` is the model's own default.
    pub thinking: Option<String>,
    /// Installed extensions, their permissions, tools and settings.
    pub extensions: Vec<crate::extensions::ExtensionView>,
}

pub(crate) fn settings_view(state: &AppState) -> SettingsView {
    let projects_dir = state.settings.projects_dir();
    let projects = state.projects.list(&projects_dir).unwrap_or_default();
    let compact = state.compact_preferences();
    // `at` is the share the build would use when nobody chose one, so a slider
    // that has never been touched shows the number the turn actually obeys.
    let rules = crate::compact::Rules::resolve(&state.cfg, compact, None);
    SettingsView {
        projects_dir: projects_dir.to_string_lossy().to_string(),
        projects,
        trashed: state.projects.trashed(),
        advanced_mode: state.advanced_mode(),
        compact_auto: rules.enabled,
        compact_at_percent: (rules.at * 100.0).round().clamp(1.0, 100.0) as u8,
        compact_self: rules.self_compact,
        theme: state.settings.theme(),
        analytics_enabled: state.settings.analytics_enabled(),
        plan: state.auth.plan(),
        cloud_sync: state.auth.cloud_sync().unwrap_or(true),
        local_only: state.settings.local_only(),
        custom_provider: state.settings.custom_provider().map(provider_view),
        providers: state.settings.providers().into_iter().map(provider_view).collect(),
        model: state.settings.model(),
        thinking: state.settings.thinking(),
        extensions: state.extensions.list(),
    }
}

fn provider_view(provider: crate::settings::CustomProvider) -> CustomProviderView {
    CustomProviderView {
        id: provider.slug(),
        name: provider.label(),
        base_url: provider.base_url,
        model: provider.model,
        has_key: !provider.api_key.is_empty(),
        models: provider.models,
    }
}

/// The JSON the browser's Settings page reads: `SettingsView` with the same
/// camelCase field names, as one flat object.
pub(crate) fn settings_json(state: &AppState) -> serde_json::Value {
    let view = settings_view(state);
    serde_json::json!({
        "projectsDir": view.projects_dir,
        "projects": view.projects,
        "trashed": view.trashed,
        "advancedMode": view.advanced_mode,
        "compactAuto": view.compact_auto,
        "compactAtPercent": view.compact_at_percent,
        "compactSelf": view.compact_self,
        "theme": view.theme,
        "analyticsEnabled": view.analytics_enabled,
        "plan": view.plan,
        "cloudSync": view.cloud_sync,
        "localOnly": view.local_only,
        "providers": view.providers,
        "model": view.model,
        "thinking": view.thinking,
    })
}

/// Turn the debugging view on or off.
///
/// It is account state, not product state: the setting lives on the account so
/// the phone and Hook Workspace show the same view as this computer. The local
/// `settings.json` is kept in step as the fallback for a signed-out window.
pub(crate) async fn set_advanced_mode(state: &Arc<AppState>, enabled: bool) -> Result<(), String> {
    if state.auth.required() && state.auth.token().is_some() {
        state.auth.set_advanced_mode(enabled).await?;
        // Only a cache: a disk that refuses the write must not fail a switch the
        // account already accepted.
        if let Err(error) = state.settings.set_advanced_mode(enabled) {
            eprintln!("hook: could not cache advanced mode: {error}");
        }
    } else {
        state.settings.set_advanced_mode(enabled)?;
    }
    Ok(())
}

/// This product's palette. It is device-local, not account state: a dark
/// window on one computer does not turn the phone dark.
pub(crate) fn set_theme(state: &AppState, theme: &str) -> Result<(), String> {
    state.settings.set_theme(theme)
}

/// Share anonymous usage analytics with Hook, or stop sending them from this
/// product. Device-local: one computer's choice does not change another's.
pub(crate) fn set_analytics_enabled(state: &AppState, enabled: bool) -> Result<(), String> {
    state.settings.set_analytics_enabled(enabled)
}

/// How long conversations are folded: automatically or not, at what share of the
/// window, and whether the agent may fold its own context.
///
/// All three are one preference and travel together, because they only make
/// sense as a set: a threshold with auto-compaction off is a number nothing
/// reads. They are account state, so the phone folds a conversation the way the
/// computer did; `settings.json` is the fallback for a signed-out window and the
/// cache the account check keeps in step.
pub(crate) async fn set_compaction(
    state: &Arc<AppState>,
    auto: bool,
    at_percent: u8,
    self_compact: bool,
) -> Result<(), String> {
    if !(crate::compact::MIN_AT_PERCENT..=crate::compact::MAX_AT_PERCENT).contains(&at_percent) {
        return Err(format!(
            "The compaction threshold is a whole percentage between {} and {}.",
            crate::compact::MIN_AT_PERCENT,
            crate::compact::MAX_AT_PERCENT
        ));
    }
    let preference = crate::compact::Preference {
        auto: Some(auto),
        at_percent: Some(at_percent),
        self_compact: Some(self_compact),
    };
    if state.auth.required() && state.auth.token().is_some() {
        state.auth.set_compact_preferences(preference).await?;
        // Only a cache: a disk that refuses the write must not fail a switch the
        // account already accepted.
        if let Err(error) = state.settings.set_compact_preferences(preference) {
            eprintln!("hook: could not cache the compaction settings: {error}");
        }
    } else {
        state.settings.set_compact_preferences(preference)?;
    }
    Ok(())
}

/// Save the user's own model endpoint for this product.
///
/// The key is stored in this product's `settings.json` and sent only to the
/// endpoint it names. A paid account with cloud sync on also gets one encrypted
/// copy on the account, so the phone and Workspace can use it without the key
/// being typed again; with sync off it never leaves this computer.
pub(crate) fn set_custom_provider(
    state: &Arc<AppState>,
    base_url: &str,
    api_key: Option<&str>,
    model: &str,
) -> Result<(), String> {
    let account = state.auth.subject();
    state.settings.set_custom_provider(
        base_url,
        api_key.unwrap_or(""),
        model,
        account.as_deref(),
    )?;
    // Share it now rather than on the next cycle: the user just pressed Save.
    state.sync.wake();
    let shared = state.clone();
    crate::rt::spawn(async move {
        crate::provider::refresh_capabilities(&shared).await;
    });
    crate::analytics::track(state, "byok_saved");
    Ok(())
}

pub(crate) fn clear_custom_provider(state: &Arc<AppState>) -> Result<(), String> {
    let account = state.auth.subject();
    state.settings.clear_custom_provider(account.as_deref())?;
    // The clear has to reach the other devices too.
    state.sync.wake();
    let shared = state.clone();
    crate::rt::spawn(async move {
        crate::provider::refresh_capabilities(&shared).await;
    });
    crate::analytics::track(state, "byok_removed");
    Ok(())
}

/// The closed detail a model-list failure reports: the endpoint could not be
/// reached, refused the key, answered with another status, or gave no usable
/// list. Never the URL, key or response body.
fn model_list_failure_detail(message: &str) -> &'static str {
    if message.starts_with("Could not reach") || message.starts_with("Could not prepare") {
        "unreachable"
    } else if message.contains("answered 401") || message.contains("answered 403") {
        "auth"
    } else if message.contains("answered ") {
        "http"
    } else {
        "bad_response"
    }
}

/// Ask a personal endpoint which models it offers. Errors are shown beside the
/// field; the window always accepts a typed model name as well.
pub(crate) async fn custom_models(
    state: &Arc<AppState>,
    base_url: Option<&str>,
    api_key: Option<&str>,
    provider_id: Option<&str>,
) -> Result<Vec<String>, String> {
    // Preview an edit with its draft endpoint/key, keeping the saved key on
    // the backend when the window leaves it blank. Do not persist the draft.
    let saved = match provider_id {
        Some(id) => Some(
            state.settings.provider(id).ok_or("That model provider is no longer here.")?,
        ),
        None => state.settings.custom_provider(),
    };
    let endpoint = match base_url
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(value) => crate::settings::validate_base_url(value).inspect_err(|_| {
            crate::analytics::track_detail(state, "byok_connect_failed", Some("invalid_configuration"));
        })?,
        None => saved
            .as_ref()
            .map(|provider| provider.base_url.clone())
            .ok_or("Enter the endpoint first.")?,
    };
    let key = api_key
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .or_else(|| saved.map(|provider| provider.api_key))
        .ok_or("Enter the API key first.")?;
    let models = match crate::provider::fetch_models(&endpoint, &key).await {
        Ok(models) => models,
        Err(error) => {
            let detail = model_list_failure_detail(&error);
            crate::analytics::track_detail(state, "byok_connect_failed", Some(detail));
            return Err(error);
        }
    };
    if models.is_empty() {
        crate::analytics::track_detail(state, "byok_connect_failed", Some("bad_response"));
    } else {
        crate::analytics::track(state, "byok_models_loaded");
    }
    Ok(models)
}

/// Add one of the user's own model endpoints, or change one that is here.
///
/// An empty `api_key` keeps the stored key, so the form can show an endpoint
/// without the window ever holding the secret.
pub(crate) fn save_provider(
    state: &Arc<AppState>,
    id: Option<&str>,
    name: &str,
    base_url: &str,
    api_key: Option<&str>,
    model: &str,
    models: Vec<String>,
) -> Result<(), String> {
    let account = state.auth.subject();
    state.settings.set_provider(
        id,
        name,
        base_url,
        api_key.unwrap_or(""),
        model,
        models,
        account.as_deref(),
    )?;
    // The first endpoint is the account's copy, so it has to be shared now
    // rather than on the next cycle: the user just pressed Save.
    state.sync.wake();
    let shared = state.clone();
    crate::rt::spawn(async move {
        crate::provider::refresh_capabilities(&shared).await;
    });
    crate::analytics::track(state, "byok_saved");
    Ok(())
}

/// Forget one of the user's own endpoints. Chats that named it fall back to
/// the default rather than failing every turn.
pub(crate) fn delete_provider(state: &Arc<AppState>, id: &str) -> Result<(), String> {
    let account = state.auth.subject();
    state.settings.remove_provider(id, account.as_deref())?;
    state.sync.wake();
    let shared = state.clone();
    crate::rt::spawn(async move {
        crate::provider::refresh_capabilities(&shared).await;
    });
    crate::analytics::track(state, "byok_removed");
    Ok(())
}

/// Ask one of the user's endpoints which models it offers.
pub(crate) async fn provider_models(state: &Arc<AppState>, id: &str) -> Result<Vec<String>, String> {
    let provider = state
        .settings
        .provider(id)
        .ok_or("That model provider is no longer here.")?;
    let models = match crate::provider::fetch_models(&provider.base_url, &provider.api_key).await {
        Ok(models) => models,
        Err(error) => {
            let detail = model_list_failure_detail(&error);
            crate::analytics::track_detail(state, "byok_connect_failed", Some(detail));
            return Err(error);
        }
    };
    // Remember the list so the picker opens with choices, and so the form shows
    // them without asking again.
    state.settings.set_provider(
        Some(&provider.slug()),
        &provider.name,
        &provider.base_url,
        "",
        &provider.model,
        models.clone(),
        state.auth.subject().as_deref(),
    )?;
    crate::analytics::track(state, "byok_models_loaded");
    Ok(models)
}

/// What the account can spend on Hook's own models, in USD.
pub(crate) async fn credits_balance(state: &Arc<AppState>) -> Result<serde_json::Value, String> {
    if state.auth.token().is_none() {
        return Ok(serde_json::json!({
            "currency": "USD",
            "balance": 0,
            "balanceMicros": 0,
            "enforced": false,
        }));
    }
    crate::session::account_get(state, "/api/credits").await
}

/// Turn this account's cloud sync on or off, for every Hook product.
///
/// The switch lives on the account, not in this product's settings, so turning
/// it off here also stops Workspace and the phone. A free account is refused by
/// the server; the window does not offer the switch to one.
pub(crate) async fn set_cloud_sync(
    state: &Arc<AppState>,
    enabled: bool,
) -> Result<crate::auth::AuthView, String> {
    let view = state.auth.set_cloud_sync(enabled).await?;
    crate::auth::emit(&state.events, &view);
    state.sync.wake();
    if enabled {
        state.relay.wake();
    } else {
        state.relay.disconnect();
    }
    crate::analytics::track(state, if enabled { "sync_enabled" } else { "sync_disabled" });
    Ok(view)
}

// ── memory ──────────────────────────────────────────────────────────

/// Everything the Settings window shows, plus the live switches. `enabled` is
/// the build flag and the user's own toggle together, because the UI only cares
/// whether memory is working.
pub(crate) fn memory_view(state: &AppState) -> serde_json::Value {
    let mut view = state.memory.view();
    view["enabled"] = serde_json::json!(state.cfg.memory.enabled && state.settings.memory_enabled());
    view["available"] = serde_json::json!(state.cfg.memory.enabled);
    view
}

/// A memory the user typed themselves. The agent's own writes go through the
/// turn's `remember` tool; this is the Settings window doing the same thing.
pub(crate) fn memory_save(
    state: &AppState,
    text: &str,
    kind: Option<&str>,
    pinned: Option<bool>,
) -> Result<serde_json::Value, String> {
    state.memory.add(text, kind, pinned, None)?;
    state.sync.wake();
    Ok(memory_view(state))
}

pub(crate) fn memory_update(
    state: &AppState,
    id: &str,
    text: Option<&str>,
    pinned: Option<bool>,
) -> Result<serde_json::Value, String> {
    state.memory.update(id, text, pinned)?;
    state.sync.wake();
    Ok(memory_view(state))
}

pub(crate) fn memory_delete(state: &AppState, id: &str) -> Result<serde_json::Value, String> {
    state.memory.delete(id)?;
    state.sync.wake();
    Ok(memory_view(state))
}

pub(crate) fn memory_clear(state: &AppState) -> Result<serde_json::Value, String> {
    state.memory.clear()?;
    state.sync.wake();
    Ok(memory_view(state))
}

/// The user's switch. It is stored here, not in the compiled-in config: turning
/// memory off must not need a rebuild.
pub(crate) fn memory_set_enabled(
    state: &AppState,
    enabled: bool,
) -> Result<serde_json::Value, String> {
    state.settings.set_memory_enabled(enabled)?;
    Ok(memory_view(state))
}

// ── account ─────────────────────────────────────────────────────────

/// Sign out of this account on this machine: the session, the shared account
/// file and everything that was only remembered while signed in.
pub(crate) async fn sign_out(state: &Arc<AppState>) -> crate::auth::AuthView {
    state.auth.logout().await;
    // Back to the anonymous install id, the identity a signed-out launch reports
    // error events under.
    crate::observability::set_user(Some(state.settings.analytics_id()));
    // Signing out ends this computer's local-only answer: a signed-out window
    // shows the login screen, which is where the two choices are made.
    let _ = state.settings.set_local_only(false);
    state.auth.set_local(false);
    crate::state::revoke_local(state);
    let view = state.auth.view();
    crate::auth::emit(&state.events, &view);
    view
}

/// One attachment's bytes as a data URL, if the attachment belongs to a
/// conversation this host serves.
pub(crate) fn read_image(
    state: &AppState,
    chat_id: &str,
    attachment_id: &str,
) -> Result<Option<String>, String> {
    let chat = state.store.load(chat_id)?;
    if chat.meta.kind.as_deref() == Some("coding") {
        return Ok(None);
    }
    let known = chat
        .messages
        .iter()
        .flat_map(|message| message.attachments.iter())
        .any(|attachment| attachment.id == attachment_id);
    if !known {
        return Ok(None);
    }
    state.store.read_image(chat_id, attachment_id).map(Some)
}
