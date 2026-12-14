use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, State};

use crate::auth::{AuthView, LoginOutcome, RefreshOutcome};
use crate::config;
use crate::events::EmitExt;
use crate::preview::PreviewView;
use crate::projects::Project;
use crate::state::{lock, AppState};
use crate::store::{now_ms, Chat, ChatMeta, IncomingImage, Message, SearchHit};
use crate::turn;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub version: String,
    /// "chat", "workspace" or "mobile" — which product this backend is serving.
    pub product: &'static str,
}

/// A pass-through to the workspace API for the Workspace window.
///
/// The renderer never holds a token, so every workspace call from the app is
/// this one command. It can only reach `/api/ws`, and the server still decides
/// what the signed-in account may do; the path check here is about keeping the
/// IPC surface small, not about authorization.
#[tauri::command]
pub async fn ws_request(
    state: State<'_, Arc<AppState>>,
    method: String,
    path: String,
    body: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let allowed = path.starts_with('/')
        && !path.contains("..")
        && path.len() <= 512
        && path
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "/_-:?=&.%".contains(c));
    if !allowed {
        return Err("Invalid workspace path.".into());
    }
    let method = match method.to_ascii_uppercase().as_str() {
        "GET" => reqwest::Method::GET,
        "POST" => reqwest::Method::POST,
        "PATCH" => reqwest::Method::PATCH,
        "DELETE" => reqwest::Method::DELETE,
        other => return Err(format!("Unsupported method: {other}")),
    };
    let (status, body) = state.workspace.raw(method, &path, body).await?;
    Ok(serde_json::json!({ "status": status, "body": body }))
}

/// The product's window says what the user is looking at (project, board,
/// open document, selected text). The next chat request carries it as context.
#[tauri::command]
pub fn set_chat_context(state: State<'_, Arc<AppState>>, context: String) {
    state.set_chat_context(&context);
}

#[tauri::command]
pub fn sync_status(state: State<'_, Arc<AppState>>) -> crate::sync::SyncView {
    state.sync.status()
}

/// The account's machines, as last reported by the relay. The list is empty
/// until the first connection; `state` says whether that connection is
/// connecting, online, refused (free plan or sync off) or offline.
#[tauri::command]
pub fn devices_list(state: State<'_, Arc<AppState>>) -> crate::relay::RelayView {
    state.relay.view()
}

/// Watch the live stream of one conversation. The relay remembers the
/// subscription across a reconnect; a chat that is not open on this device is
/// not subscribed, so its frames are simply not sent here.
#[tauri::command]
pub fn subscribe_chat(state: State<'_, Arc<AppState>>, chat_id: String) {
    state.relay.subscribe(&chat_id);
}

#[tauri::command]
pub fn unsubscribe_chat(state: State<'_, Arc<AppState>>, chat_id: String) {
    state.relay.unsubscribe(&chat_id);
}

#[tauri::command]
pub async fn device_rename(
    state: State<'_, Arc<AppState>>,
    device_id: String,
    name: String,
) -> Result<crate::devices::DeviceView, String> {
    let auth = state.auth.clone();
    crate::devices::rename(&auth, &device_id, &name).await
}

#[tauri::command]
pub async fn device_set_remote(
    state: State<'_, Arc<AppState>>,
    device_id: String,
    allowed: bool,
) -> Result<crate::devices::DeviceView, String> {
    let auth = state.auth.clone();
    crate::devices::set_remote(&auth, &device_id, allowed).await
}

#[tauri::command]
pub async fn device_remove(
    state: State<'_, Arc<AppState>>,
    device_id: String,
) -> Result<(), String> {
    let auth = state.auth.clone();
    crate::devices::remove(&auth, &device_id).await
}

/// Stop one run on another machine. The chat itself may have agents on several
/// computers; the Stop button asks each of them, because no single process owns
/// them all.
#[tauri::command]
pub async fn stop_remote_agent(
    state: State<'_, Arc<AppState>>,
    device_id: String,
    agent_id: String,
) -> Result<(), String> {
    state
        .relay
        .rpc(
            &device_id,
            "agent.stop",
            serde_json::json!({ "agentId": agent_id }),
            std::time::Duration::from_secs(20),
        )
        .await
        .map(|_| ())
        .map_err(|error| error.message)
}

// ── memory ──────────────────────────────────────────────────────────

/// Everything the Settings window shows, plus the live switches. `enabled` is
/// the build flag and the user's own toggle together, because the UI only cares
/// whether memory is working.
fn memory_view(state: &AppState) -> serde_json::Value {
    let mut view = state.memory.view();
    view["enabled"] = serde_json::json!(state.cfg.memory.enabled && state.settings.memory_enabled());
    view["available"] = serde_json::json!(state.cfg.memory.enabled);
    view
}

#[tauri::command]
pub fn memory_list(state: State<'_, Arc<AppState>>) -> serde_json::Value {
    memory_view(&state)
}

/// A memory the user typed themselves. The agent's own writes go through the
/// turn's `remember` tool; this is the Settings window doing the same thing.
#[tauri::command]
pub fn memory_save(
    state: State<'_, Arc<AppState>>,
    text: String,
    kind: Option<String>,
    pinned: Option<bool>,
) -> Result<serde_json::Value, String> {
    state
        .memory
        .add(&text, kind.as_deref(), pinned, None)?;
    state.sync.wake();
    Ok(memory_view(&state))
}

#[tauri::command]
pub fn memory_update(
    state: State<'_, Arc<AppState>>,
    id: String,
    text: Option<String>,
    pinned: Option<bool>,
) -> Result<serde_json::Value, String> {
    state.memory.update(&id, text.as_deref(), pinned)?;
    state.sync.wake();
    Ok(memory_view(&state))
}

#[tauri::command]
pub fn memory_delete(
    state: State<'_, Arc<AppState>>,
    id: String,
) -> Result<serde_json::Value, String> {
    state.memory.delete(&id)?;
    state.sync.wake();
    Ok(memory_view(&state))
}

#[tauri::command]
pub fn memory_clear(state: State<'_, Arc<AppState>>) -> Result<serde_json::Value, String> {
    state.memory.clear()?;
    state.sync.wake();
    Ok(memory_view(&state))
}

/// The user's switch. It is stored here, not in the compiled-in config: turning
/// memory off must not need a rebuild.
#[tauri::command]
pub fn memory_set_enabled(
    state: State<'_, Arc<AppState>>,
    enabled: bool,
) -> Result<serde_json::Value, String> {
    state.settings.set_memory_enabled(enabled)?;
    Ok(memory_view(&state))
}

/// Run a sync cycle now instead of waiting for the next tick.
#[tauri::command]
pub fn sync_now(state: State<'_, Arc<AppState>>) {
    state.sync.wake();
}

/// Read a ChatGPT or Claude export and report what importing it would do.
/// Nothing is written: the UI shows the counts and asks first.
#[tauri::command]
pub async fn import_scan(
    state: State<'_, Arc<AppState>>,
    path: String,
) -> Result<crate::import::ImportPreview, String> {
    let store = state.store.clone();
    let imports = state.imports.clone();
    // Parsing a few hundred megabytes of JSON must not block the window.
    crate::rt::spawn_blocking(move || {
        imports.scan(&store, std::path::Path::new(&path))
    })
    .await
    .map_err(|e| format!("The export could not be read: {e}"))?
}

/// Write the conversations a scan counted. Progress arrives on `hook://import`.
#[tauri::command]
pub async fn import_apply(
    state: State<'_, Arc<AppState>>,
    path: String,
) -> Result<crate::import::ImportSummary, String> {
    let store = state.store.clone();
    let imports = state.imports.clone();
    let events = state.events.clone();
    let outcome = crate::rt::spawn_blocking(move || {
        let emit = |progress: crate::import::ImportProgress| {
            events.emit("hook://import", progress);
        };
        imports.apply(&store, std::path::Path::new(&path), &emit)
    })
    .await
    .map_err(|e| format!("The import did not finish: {e}"))?;

    // Imported chats are marked for upload by the store; this saves them the
    // wait for the next cycle.
    state.sync.wake();
    outcome
}

#[tauri::command]
pub fn app_info(state: State<'_, Arc<AppState>>) -> Result<AppInfo, String> {
    // Validate the embedded config up front so a broken build fails loudly here
    // instead of on the first message.
    config::get()?;
    Ok(AppInfo {
        version: crate::version::current(),
        product: state.product.slug(),
    })
}

/// Match the phone's native chrome, keyboard and backing views to its palette.
/// Light content is used on the sign-in hero and on dark app screens. The RGB
/// canvas comes from the UI's shared token, rather than a second native palette.
/// A no-op on platforms without the iOS window; old callers may omit the color.
#[allow(deprecated)]
#[tauri::command]
pub fn set_status_bar_style(
    app: AppHandle,
    style: String,
    background: Option<[u8; 3]>,
) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        let light = style == "light";
        app.run_on_main_thread(move || {
            use objc2::MainThreadMarker;
            use objc2_ui_kit::{UIApplication, UIUserInterfaceStyle};

            let Some(marker) = MainThreadMarker::new() else {
                return;
            };
            let Some(window) = UIApplication::sharedApplication(marker).keyWindow() else {
                return;
            };
            let style = if light {
                UIUserInterfaceStyle::Dark
            } else {
                UIUserInterfaceStyle::Light
            };
            // `default` follows the trait collection: a dark window asks for
            // light status-bar content without repainting the web page itself.
            // The window's trait, not only the controller's, is what the status
            // bar reads here.
            window.setOverrideUserInterfaceStyle(style);
            let color = background.map(ios_background_color);
            if let Some(color) = color.as_deref() {
                window.setBackgroundColor(Some(color));
            }
            if let Some(root) = window.rootViewController() {
                root.setOverrideUserInterfaceStyle(style);
                if let (Some(view), Some(color)) = (root.view(), color.as_deref()) {
                    view.setBackgroundColor(Some(color));
                }
                root.setNeedsStatusBarAppearanceUpdate();
            }
        })
        .map_err(|error| format!("Could not update the status bar: {error}"))?;
        set_webview_appearance(&app, light, background);
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (app, style, background);
    }
    Ok(())
}

/// A tap from the Taptic Engine, for a long press with no menu yet.
///
/// iOS has no web haptics API, so the phone's drawer asks the window instead.
/// A no-op on every product that has no such engine; the phone is the only one
/// that calls it.
#[tauri::command]
pub fn haptic_feedback(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        app.run_on_main_thread(|| {
            use objc2::MainThreadMarker;
            use objc2_ui_kit::UIImpactFeedbackGenerator;

            let Some(marker) = MainThreadMarker::new() else {
                return;
            };
            // `new` is the medium impact, which is what a context menu uses.
            UIImpactFeedbackGenerator::new(marker).impactOccurred();
        })
        .map_err(|error| format!("Could not play haptic feedback: {error}"))?;
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = app;
    }
    Ok(())
}

#[cfg(target_os = "ios")]
fn ios_background_color(rgb: [u8; 3]) -> objc2::rc::Retained<objc2_ui_kit::UIColor> {
    objc2_ui_kit::UIColor::colorWithRed_green_blue_alpha(
        f64::from(rgb[0]) / 255.0,
        f64::from(rgb[1]) / 255.0,
        f64::from(rgb[2]) / 255.0,
        1.0,
    )
}

/// WKWebView and its scroll view also paint outside HTML, especially while the
/// keyboard moves. Their backgrounds and iOS 26 edge effects must agree too.
#[cfg(target_os = "ios")]
fn set_webview_appearance(app: &AppHandle, light_content: bool, background: Option<[u8; 3]>) {
    use objc2::runtime::{AnyObject, NSObjectProtocol};
    use objc2_ui_kit::{UIScrollView, UIUserInterfaceStyle, UIView};
    use tauri::Manager;

    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let _ = window.with_webview(move |webview| {
        let webview = webview.inner() as *mut AnyObject;
        if webview.is_null() {
            return;
        }
        let webview = unsafe { &*webview };
        let color = background.map(ios_background_color);
        if let Some(view) = webview.downcast_ref::<UIView>() {
            view.setOverrideUserInterfaceStyle(if light_content {
                UIUserInterfaceStyle::Dark
            } else {
                UIUserInterfaceStyle::Light
            });
            if let Some(color) = color.as_deref() {
                view.setOpaque(false);
                view.setBackgroundColor(Some(color));
                if view.respondsToSelector(objc2::sel!(setUnderPageBackgroundColor:)) {
                    let _: () = unsafe { objc2::msg_send![webview, setUnderPageBackgroundColor: color] };
                }
            }
        }
        let scroll: *mut AnyObject = unsafe { objc2::msg_send![webview, scrollView] };
        if scroll.is_null() {
            return;
        }
        let scroll = unsafe { &*scroll };
        if let Some(scroll) = scroll.downcast_ref::<UIScrollView>() {
            if let Some(color) = color.as_deref() {
                scroll.setBackgroundColor(Some(color));
            }
            if scroll.respondsToSelector(objc2::sel!(topEdgeEffect)) {
                scroll.topEdgeEffect().setHidden(light_content);
            }
            if scroll.respondsToSelector(objc2::sel!(bottomEdgeEffect)) {
                scroll.bottomEdgeEffect().setHidden(light_content);
            }
        }
    });
}



/// Drop everything that belonged to the signed-in account: live coding
/// agents, in-flight chat streams and the preview server. Used when the token
/// is revoked server-side or the user signs out.

/// Ask the model card what it can see. Called at launch, after sign-in and on
/// window reload. A provider without `/models` simply reports nothing.

#[tauri::command]
pub fn auth_status(state: State<'_, Arc<AppState>>) -> AuthView {
    state.auth.view()
}

/// This computer's own answer at the login screen: use Hook without an account.
///
/// It is a setting, not a session: nothing about an account is created, and the
/// window that opens from it behaves exactly like a signed-in one whose account
/// service is asleep — chats, memory, projects and coding agents on this
/// computer, no sync, no relay, no call to hookcode.io. Passing `false` is the
/// way back to the login screen, which is where both choices are made.
#[tauri::command]
pub fn auth_use_locally(
    state: State<'_, Arc<AppState>>,
    local: bool,
) -> Result<AuthView, String> {
    let state = state.inner().clone();
    state.settings.set_local_only(local)?;
    state.auth.set_local(local);
    if local {
        // Abandon a half-finished sign-in: the user just said they do not want
        // one, and a poll loop that lands afterwards would sign them in anyway.
        state.auth.cancel();
    }
    let view = state.auth.view();
    crate::auth::emit(&state.events, &view);
    Ok(view)
}

/// Signing in or out ends this computer's local-only answer: a signed-out
/// window shows the login screen, which is where the two choices are made, and
/// an account always beats a setting that said "no account".
fn leave_local_only(state: &AppState) {
    let _ = state.settings.set_local_only(false);
    state.auth.set_local(false);
}

/// Start the browser half of device sign-in. Returns the pending view (with the
/// short code and URL) immediately; the poll loop reports the result over
/// `hook://auth`.
#[tauri::command]
pub async fn auth_login(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<AuthView, String> {
    let state = state.inner().clone();
    let (generation, _device_code, _interval) = state.auth.begin().await?;
    let mut view = state.auth.view();
    if let Some(url) = view.verification_url.clone() {
        if let Err(error) = open_url_inner(&app, &url) {
            // Keep the code pending: the window shows it and offers the link
            // again, so a browser that refused to open is not a dead end.
            eprintln!("hook: could not open the sign-in page: {error}");
            view.message = Some(
                "Could not open your browser. Use the link shown here to continue.".into(),
            );
        }
    }
    crate::auth::emit(&state.events, &view);

    let poll_state = state.clone();
    crate::rt::spawn(async move {
        match poll_state.auth.wait_for_approval(generation).await {
            LoginOutcome::Approved => {
                // Show the app as soon as the token is stored; the model-card
                // probe can finish in the background.
                leave_local_only(&poll_state);
                crate::auth::emit(&poll_state.events, &poll_state.auth.view());
                poll_state.sync.wake();
                poll_state.relay.wake();
                crate::provider::refresh_capabilities(&poll_state).await;
            }
            LoginOutcome::Cancelled => {
                crate::auth::emit(&poll_state.events, &poll_state.auth.view());
            }
            LoginOutcome::Failed(message) => {
                poll_state.auth.cancel();
                let mut view = poll_state.auth.view();
                view.message = Some(message);
                crate::auth::emit(&poll_state.events, &view);
            }
        }
    });

    Ok(view)
}

/// Starts the device flow for the browser's sign-in card.
///
/// The same flow as `auth_login`, with one difference: the browser is the thing
/// on screen, so nothing is opened here. The page shows the code and the caller
/// polls `auth/status`; the poll still runs in this process, because `auth.rs` is
/// what writes the shared account file, and the browser only reads it.

#[tauri::command]
pub fn auth_cancel_login(state: State<'_, Arc<AppState>>) -> AuthView {
    state.auth.cancel();
    let view = state.auth.view();
    crate::auth::emit(&state.events, &view);
    view
}

/// The Google client id a native sign-in must name, when this build has an
/// account service and that service has Google credentials.
#[tauri::command]
pub async fn auth_google_config(
    state: State<'_, Arc<AppState>>,
) -> Result<Option<String>, String> {
    state.auth.google_client_id().await
}

/// Sign in with the ID token the phone's own account sheet returned.
///
/// The desktop never calls this: it has no account picker, and its device flow
/// is the path a browser-only machine needs. A phone does, and the server checks
/// the token the same way it checks the browser's.
#[tauri::command]
pub async fn auth_google(
    state: State<'_, Arc<AppState>>,
    id_token: String,
) -> Result<AuthView, String> {
    let state = state.inner().clone();
    let view = state.auth.login_with_google(&id_token).await?;
    leave_local_only(&state);
    crate::auth::emit(&state.events, &view);
    // A finished sign-in is when the account's conversations start arriving.
    state.sync.wake();
    state.relay.wake();
    let ready = state.clone();
    crate::rt::spawn(async move {
        crate::provider::refresh_capabilities(&ready).await;
    });
    Ok(view)
}

/// Check the cached token against hookcode.io. A revoked or unapproved account
/// is signed out here, before its next message fails.
#[tauri::command]
pub async fn auth_refresh(
    state: State<'_, Arc<AppState>>,
) -> Result<AuthView, String> {
    let state = state.inner().clone();
    match state.auth.refresh().await {
        RefreshOutcome::Valid => {
            crate::provider::refresh_capabilities(&state).await;
            state.sync.wake();
            state.relay.wake();
            Ok(state.auth.view())
        }
        RefreshOutcome::Revoked(message) => {
            crate::state::revoke_local(&state);
            let mut view = state.auth.view();
            view.message = Some(message);
            crate::auth::emit(&state.events, &view);
            Ok(view)
        }
        RefreshOutcome::Unreachable(message) => {
            // A network blip must not log the user out; the cached session still
            // works when the service is reachable again.
            eprintln!("hook: could not verify the account: {message}");
            Ok(state.auth.view())
        }
    }
}

#[tauri::command]
pub async fn auth_logout(
    state: State<'_, Arc<AppState>>,
) -> Result<AuthView, String> {
    let state = state.inner().clone();
    state.auth.logout().await;
    leave_local_only(&state);
    crate::state::revoke_local(&state);
    let view = state.auth.view();
    crate::auth::emit(&state.events, &view);
    Ok(view)
}

/// Delete the signed-in account and every local trace of it.
///
/// The server call is the gate: if it fails, the person stays signed in with
/// their data so they can retry. Once it succeeds the account is gone, so the
/// local copy is best-effort — a file that cannot be removed is reported rather
/// than leaving the window signed in to an account that no longer exists.
#[tauri::command]
pub async fn auth_delete_account(
    state: State<'_, Arc<AppState>>,
) -> Result<AuthView, String> {
    let state = state.inner().clone();
    let subject = state.auth.subject();
    state.auth.delete_account().await?;
    leave_local_only(&state);
    crate::state::revoke_local(&state);
    state.set_chat_context("");

    let mut cleanup = Vec::new();
    if let Err(error) = state.store.clear_all() {
        cleanup.push(error);
    }
    if let Err(error) = state.memory.wipe() {
        cleanup.push(error);
    }
    if let Some(subject) = subject.as_deref() {
        if let Err(error) = state.settings.clear_custom_provider(Some(subject)) {
            cleanup.push(error);
        }
    }
    if let Err(error) = state.settings.set_model(None) {
        cleanup.push(error);
    }
    if let Err(error) = state.projects.clear_notes() {
        cleanup.push(error);
    }

    let mut view = state.auth.view();
    if !cleanup.is_empty() {
        view.message = Some(format!(
            "Your account was deleted, but some local data could not be removed: {}",
            cleanup.join("; ")
        ));
    }
    crate::auth::emit(&state.events, &view);
    Ok(view)
}

#[tauri::command]
pub fn open_url(app: AppHandle, url: String) -> Result<(), String> {
    open_url_inner(&app, &url)
}

fn open_url_inner(app: &AppHandle, url: &str) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let parsed = reqwest::Url::parse(url).map_err(|_| "That link is not valid.".to_string())?;
    if !matches!(parsed.scheme(), "https" | "http") {
        return Err("Only web links can be opened.".into());
    }
    app.opener()
        .open_url(url.to_string(), None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn list_chats(state: State<'_, Arc<AppState>>) -> Result<Vec<ChatMeta>, String> {
    state.store.list()
}

#[tauri::command]
pub fn get_chat(state: State<'_, Arc<AppState>>, chat_id: String) -> Result<Chat, String> {
    state.store.load(&chat_id)
}

#[tauri::command]
pub async fn rename_chat(
    state: State<'_, Arc<AppState>>,
    chat_id: String,
    title: String,
) -> Result<ChatMeta, String> {
    let chat = state.store.load(&chat_id)?;
    if chat.meta.remote {
        let device = chat
            .meta
            .device_id
            .clone()
            .ok_or("This conversation does not know which machine owns it.")?;
        let result = crate::session::remote_rpc(
            state.inner(),
            &device,
            "coding.rename",
            serde_json::json!({ "chatId": chat_id, "title": title }),
            Duration::from_secs(20),
        )
        .await?;
        let remote: ChatMeta = serde_json::from_value(result)
            .map_err(|error| format!("The machine sent an unreadable title: {error}"))?;
        let local = state.store.update(&chat_id, |local| {
            local.meta.title = remote.title;
            local.meta.updated_at = remote.updated_at;
        })?;
        return Ok(local.meta);
    }
    let meta = state.store.rename(&chat_id, &title)?;
    state.sync.wake();
    Ok(meta)
}

#[tauri::command]
pub fn set_pinned(
    state: State<'_, Arc<AppState>>,
    chat_id: String,
    pinned: bool,
) -> Result<ChatMeta, String> {
    let meta = state.store.set_pinned(&chat_id, pinned)?;
    state.sync.wake();
    Ok(meta)
}

#[tauri::command]
pub async fn delete_chat(state: State<'_, Arc<AppState>>, chat_id: String) -> Result<(), String> {
    if let Ok(chat) = state.store.load(&chat_id) {
        if chat.meta.remote {
            return delete_remote_chat(state.inner(), &chat.meta).await;
        }
    }
    crate::session::delete_local_chat(state.inner(), &chat_id)
}

/// Remove a conversation this machine owns. Both the local command and the
/// relay's `coding.delete` end here: a host deletes the same way whichever
/// device asked.

/// Delete a cached conversation on the machine that owns it.
///
/// Its folder, engine and session only exist there, so the original is removed
/// by its host; deleting this copy alone would be undone by the next stub sync.
/// The relay only reaches a machine that is running, which is why this works
/// while the host is online and says so, by name, when it is not.
async fn delete_remote_chat(state: &Arc<AppState>, meta: &ChatMeta) -> Result<(), String> {
    let device = meta
        .device_id
        .clone()
        .ok_or("This conversation does not know which machine owns it.")?;
    remote_ready(state)?;
    require_host(state, &device)?;
    match state
        .relay
        .rpc(
            &device,
            "coding.delete",
            serde_json::json!({ "chatId": meta.id }),
            Duration::from_secs(20),
        )
        .await
    {
        Ok(_) => {}
        // The host says it has no such conversation: it is already gone there,
        // so the copy here is the only thing left to remove.
        Err(failure) if failure.code == "unknown_chat" => {}
        Err(failure) => return Err(failure.message),
    }
    state.preview.stop_chat(&meta.id);
    // Nothing to keep in the trash: the owner's transcript is gone, so a
    // restored copy would be a cache of a conversation that no longer exists.
    state.store.remove_synced(&meta.id);
    state.sync.wake();
    Ok(())
}

#[tauri::command]
pub fn restore_chat(state: State<'_, Arc<AppState>>, chat_id: String) -> Result<ChatMeta, String> {
    let meta = state.store.restore(&chat_id)?;
    if meta.is_owned_coding(&state.agents.device_id()) {
        state.sync.revive_stub(&chat_id);
    }
    state.sync.wake();
    Ok(meta)
}

#[tauri::command]
pub fn search_chats(state: State<'_, Arc<AppState>>, query: String) -> Result<Vec<SearchHit>, String> {
    state.store.search(&query)
}

#[tauri::command]
pub async fn send_message(
    state: State<'_, Arc<AppState>>,
    chat_id: Option<String>,
    text: String,
    images: Option<Vec<IncomingImage>>,
) -> Result<String, String> {
    let app_state = state.inner().clone();
    let text = text.trim().to_string();
    let images = images.unwrap_or_default();
    if text.is_empty() && images.is_empty() {
        return Err("Message is empty".into());
    }

    let mut chat = match chat_id {
        Some(id) => state.store.load(&id)?,
        None => Chat::new(),
    };

    // A command is not a message: the backend runs it and the window sees the
    // same events a turn would produce. `/unknown` is still plain text, so a
    // user who starts a sentence with a slash reaches the model as before.
    if let Some(call) = crate::slash::parse(&text) {
        if !images.is_empty() {
            return Err("A command cannot carry a picture. Send the picture with a message.".into());
        }
        crate::slash::run(&app_state, &chat, call).await?;
        return Ok(chat.meta.id);
    }

    // A coding-agent chat is a conversation with `pi`, not a model turn. The
    // same composer and the same command drive both, so the window never has
    // to know which kind of conversation it is looking at.
    if crate::coding::is_coding(&chat) {
        if text.is_empty() && images.is_empty() {
            return Err("The coding agent needs a message.".into());
        }
        // A cached copy's owner is the one that owns the engine: ask it to
        // append the message and let its records come back over the relay. A
        // picture cannot take that trip - the relay carries the message, not
        // megabytes of image - so this side says no rather than losing it.
        if chat.meta.remote {
            if !images.is_empty() {
                return Err(
                    "Pictures stay on the computer that runs this agent. Send them from there."
                        .into(),
                );
            }
            let device = chat
                .meta
                .device_id
                .clone()
                .ok_or("This conversation does not know which machine owns it.")?;
            let message_id = uuid::Uuid::new_v4().to_string();
            crate::session::remote_rpc(
                &app_state,
                &device,
                "coding.send",
                serde_json::json!({
                    "chatId": chat.meta.id,
                    "text": text,
                    "messageId": message_id,
                }),
                Duration::from_secs(30),
            )
            .await?;
            return Ok(chat.meta.id);
        }
        crate::coding::send(&app_state, &chat.meta.id, &text, &images)?;
        app_state.sync.wake();
        return Ok(chat.meta.id);
    }

    if state.turns.is_busy(&chat.meta.id) {
        return Err("A reply is already streaming in this chat.".into());
    }

    chat.meta.updated_at = now_ms();
    let mut message = Message::new("user", &text, "complete");
    message.attachments = state
        .store
        .save_incoming(&chat.meta.id, &images)?
        .into_iter()
        .map(|(attachment, _)| attachment)
        .collect();
    crate::session::commit_and_start(state.inner(), &mut chat, message)
}

/// Append `message` to `chat`, save it, and start the turn. The window and the
/// browser channel both end here, so a message from either looks the same in the
/// store and in the sync queue.

/// A message typed in Hook Browser's dock: text only, an ordinary chat, and the
/// same code path the window uses.

/// Cancel a chat's stream, without the coding/remote branches `stop_stream`
/// The sentence a coding chat needs, if any, is the proxy's own: an account
/// with neither a provider nor credits is refused when the model is called.

/// Remove the last reply from a chat, together with the tool traffic that
/// belonged to it. Returns false when there is nothing to remove.
///
/// The test for tool traffic is `tool_calls`, not `hidden`: a model can put
/// text in front of its calls ("Let me check that."), and such a message would
/// otherwise stay behind without the results it asked for — a history the
/// endpoint rejects on the next turn.
fn drop_last_reply(chat: &mut crate::store::Chat) -> bool {
    let Some(last) = chat.messages.iter().rposition(|m| m.role == "assistant") else {
        return false;
    };
    chat.messages.truncate(last);
    while chat
        .messages
        .last()
        .map(|m| m.role == "tool" || m.tool_calls.is_some())
        .unwrap_or(false)
    {
        chat.messages.pop();
    }
    true
}

#[tauri::command]
pub fn regenerate(state: State<'_, Arc<AppState>>, chat_id: String) -> Result<(), String> {
    let chat = state.store.load(&chat_id)?;
    if crate::coding::is_coding(&chat) {
        return Err("A coding agent's replies come from the folder, not from Hook. Ask it again instead.".into());
    }
    if state.turns.is_busy(&chat_id) {
        return Err("A reply is already streaming in this chat.".into());
    }
    // The drop and the save are one step: the chat is loaded again here, so a
    // rename or a pin written in between survives.
    let mut failure = None;
    state.store.update(&chat_id, |stored| {
        if !drop_last_reply(stored) || !stored.messages.iter().any(|m| m.role == "user") {
            failure = Some("Nothing to regenerate yet.".to_string());
            return;
        }
        stored.meta.updated_at = now_ms();
    })?;
    if let Some(message) = failure {
        return Err(message);
    }
    state.sync.wake();

    turn::kick(state.inner().clone(), chat_id);
    Ok(())
}

#[tauri::command]
pub fn edit_message(
    state: State<'_, Arc<AppState>>,
    chat_id: String,
    message_id: String,
    text: String,
) -> Result<(), String> {
    let text = text.trim().to_string();
    if text.is_empty() {
        return Err("Message is empty".into());
    }
    let chat = state.store.load(&chat_id)?;
    if crate::coding::is_coding(&chat) {
        return Err("A coding agent's messages cannot be edited; send a new one instead.".into());
    }
    if state.turns.is_busy(&chat_id) {
        return Err("A reply is already streaming in this chat.".into());
    }
    let mut failure = None;
    state.store.update(&chat_id, |stored| {
        let Some(index) = stored.messages.iter().position(|m| m.id == message_id) else {
            failure = Some("Message not found".to_string());
            return;
        };
        if stored.messages[index].role != "user" {
            failure = Some("Only user messages can be edited".to_string());
            return;
        }
        stored.messages.truncate(index);
        let mut user = Message::new("user", &text, "complete");
        user.id = message_id.clone();
        stored.messages.push(user);
        stored.meta.updated_at = now_ms();
    })?;
    if let Some(message) = failure {
        return Err(message);
    }
    state.sync.wake();

    turn::kick(state.inner().clone(), chat_id);
    Ok(())
}

#[tauri::command]
pub async fn stop_stream(state: State<'_, Arc<AppState>>, chat_id: String) -> Result<(), String> {
    let Ok(chat) = state.store.load(&chat_id) else {
        return Ok(());
    };
    if crate::coding::is_coding(&chat) {
        if chat.meta.remote {
            // Close this window's copy first: the spinner must stop even when
            // the machine that owns the engine is unreachable. The host gets
            // the stop over the relay.
            crate::coding::close(state.inner(), &chat_id, "aborted");
            if let Some(device) = chat.meta.device_id.clone() {
                let _ = crate::session::remote_rpc(
                    state.inner(),
                    &device,
                    "coding.stop",
                    serde_json::json!({ "chatId": chat_id }),
                    Duration::from_secs(15),
                )
                .await;
            }
        } else {
            crate::coding::stop(state.inner(), &chat_id);
        }
        return Ok(());
    }
    let token = lock(&state.streams).get(&chat_id).cloned();
    if let Some(token) = token {
        token.cancel();
    }
    Ok(())
}

/// Start a conversation with a coding agent in a folder the user picked.
/// Advanced mode is the door: the window offers it, the backend enforces it.
#[tauri::command]
pub fn create_coding_chat(
    state: State<'_, Arc<AppState>>,
    folder: String,
) -> Result<ChatMeta, String> {
    let meta = crate::coding::create(state.inner(), &folder)?;
    Ok(meta)
}

/// Point an existing coding chat at a different folder (a moved project, or a
/// conversation that arrived with a path this computer does not have).
#[tauri::command]
pub fn set_coding_chat_folder(
    state: State<'_, Arc<AppState>>,
    chat_id: String,
    folder: String,
) -> Result<ChatMeta, String> {
    let chat = state.store.load(&chat_id)?;
    if chat.meta.remote {
        let machine = chat
            .meta
            .device_name
            .clone()
            .or(chat.meta.device_id.clone())
            .unwrap_or_else(|| "the machine that owns it".into());
        return Err(format!(
            "The folder belongs to {machine}. Start a different chat there instead."
        ));
    }
    let meta = crate::coding::set_folder(state.inner(), &chat_id, &folder)?;
    Ok(meta)
}

/// Walk a host's folders so a controller can start a direct chat outside the
/// projects list. One level per call; the answer is names and paths, never a
/// file's contents. `path: None` lists the places to start from.
#[tauri::command]
pub async fn remote_folders(
    state: State<'_, Arc<AppState>>,
    device_id: String,
    path: Option<String>,
) -> Result<serde_json::Value, String> {
    remote_ready(state.inner())?;
    require_host(state.inner(), &device_id)?;
    crate::session::remote_rpc(
        state.inner(),
        &device_id,
        "folders.browse",
        serde_json::json!({ "path": path }),
        Duration::from_secs(20),
    )
    .await
}

/// Star or unstar a folder on another machine. The star is stored on that
/// machine, so the shortcut is there for every device that browses it — the
/// same list the phone and Workspace see. The answer is the whole pinned list.
#[tauri::command]
pub async fn remote_pin_folder(
    state: State<'_, Arc<AppState>>,
    device_id: String,
    path: String,
    pinned: bool,
) -> Result<Vec<String>, String> {
    remote_ready(state.inner())?;
    require_host(state.inner(), &device_id)?;
    let result = crate::session::remote_rpc(
        state.inner(),
        &device_id,
        "folders.pin",
        serde_json::json!({ "path": path, "pinned": pinned }),
        Duration::from_secs(20),
    )
    .await?;
    Ok(result["pinned"]
        .as_array()
        .map(|list| {
            list.iter()
                .filter_map(|entry| entry.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default())
}

/// Answer a question a directly-driven coding agent is blocked on.
#[tauri::command]
pub async fn answer_coding_agent(
    state: State<'_, Arc<AppState>>,
    chat_id: String,
    answer: String,
) -> Result<(), String> {
    let chat = state.store.load(&chat_id)?;
    if chat.meta.remote {
        let device = chat
            .meta
            .device_id
            .clone()
            .ok_or("This conversation does not know which machine owns it.")?;
        crate::session::remote_rpc(
            state.inner(),
            &device,
            "coding.answer",
            serde_json::json!({ "chatId": chat_id, "answer": answer }),
            Duration::from_secs(20),
        )
        .await?;
        return Ok(());
    }
    crate::coding::answer(state.inner(), &chat_id, &answer)
}

/// Answer a question the agent asked. The answer releases the parked turn, so
/// the conversation carries on by itself — there is no message to send as well.
#[tauri::command]
pub async fn answer_question(
    state: State<'_, Arc<AppState>>,
    chat_id: String,
    message_id: String,
    answers: crate::question::IncomingAnswers,
) -> Result<(), String> {
    let chat = state.store.load(&chat_id)?;
    if chat.meta.remote {
        // The card belongs to a conversation another machine owns, and so does
        // the turn parked on it.
        let device = chat
            .meta
            .device_id
            .clone()
            .ok_or("This conversation does not know which machine owns it.")?;
        crate::session::remote_rpc(
            state.inner(),
            &device,
            "question.answer",
            serde_json::json!({
                "chatId": chat_id,
                "messageId": message_id,
                "answers": answers,
            }),
            Duration::from_secs(20),
        )
        .await?;
        return Ok(());
    }
    crate::question::answer(state.inner(), &chat_id, &message_id, answers).map(|_| ())
}

/// Skip a question: the agent is told nobody answered, and carries on with what
/// it has instead of being left waiting forever.
#[tauri::command]
pub async fn decline_question(
    state: State<'_, Arc<AppState>>,
    chat_id: String,
    message_id: String,
) -> Result<(), String> {
    let chat = state.store.load(&chat_id)?;
    if chat.meta.remote {
        let device = chat
            .meta
            .device_id
            .clone()
            .ok_or("This conversation does not know which machine owns it.")?;
        crate::session::remote_rpc(
            state.inner(),
            &device,
            "question.decline",
            serde_json::json!({ "chatId": chat_id, "messageId": message_id }),
            Duration::from_secs(20),
        )
        .await?;
        return Ok(());
    }
    crate::question::decline(state.inner(), &chat_id, &message_id).map(|_| ())
}

/// Remote control is a paid feature and needs the account-wide sync switch.
/// The server enforces the same rule on the relay and the preview routes; this
/// is the sentence a window can show without a round trip.
fn remote_ready(state: &AppState) -> Result<(), String> {
    if !state.auth.required() || state.auth.token().is_none() {
        return Err("Sign in to use another machine.".into());
    }
    if state.auth.cloud_sync() == Some(false) {
        return Err("Turn on cloud sync to use another machine.".into());
    }
    Ok(())
}

/// Check that a device is a host that is accepting work right now. The relay
/// checks again on the server; this only saves a round trip and gives a clearer
/// sentence.
fn require_host(state: &AppState, device_id: &str) -> Result<String, String> {
    if device_id.trim().is_empty() {
        return Err("Choose a machine.".into());
    }
    let view = state.relay.view();
    let device = view
        .devices
        .iter()
        .find(|device| device.id == device_id)
        .ok_or("That machine is not in this account.")?;
    if !device.can_host {
        return Err(format!("{} cannot run coding agents.", device.name));
    }
    if !device.remote_allowed {
        return Err(format!(
            "{} is not accepting remote work. Turn it on in Settings on that machine.",
            device.name
        ));
    }
    if !device.host_online {
        return Err(format!("{} is not online.", device.name));
    }
    Ok(device.name.clone())
}


/// The projects a host can open a coding chat in. Only account projects: a
/// controller never supplies an arbitrary path on another machine.
#[tauri::command]
pub async fn remote_projects(
    state: State<'_, Arc<AppState>>,
    device_id: String,
) -> Result<Vec<serde_json::Value>, String> {
    remote_ready(state.inner())?;
    require_host(state.inner(), &device_id)?;
    let result = crate::session::remote_rpc(
        state.inner(),
        &device_id,
        "projects.list",
        serde_json::json!({}),
        Duration::from_secs(20),
    )
    .await?;
    Ok(result["projects"].as_array().cloned().unwrap_or_default())
}

/// Create a project folder on a host. The controller only supplies a name and
/// a description; the host resolves its own projects folder.
#[tauri::command]
pub async fn remote_create_project(
    state: State<'_, Arc<AppState>>,
    device_id: String,
    name: String,
    description: Option<String>,
) -> Result<serde_json::Value, String> {
    remote_ready(state.inner())?;
    require_host(state.inner(), &device_id)?;
    crate::session::remote_rpc(
        state.inner(),
        &device_id,
        "projects.create",
        serde_json::json!({
            "name": name,
            "description": description.unwrap_or_default(),
        }),
        Duration::from_secs(30),
    )
    .await
}

/// Create a direct coding chat on another machine. The host keeps the folder,
/// the engine and the session; this device only stores a cache that is flagged
/// as remote, so sync can never upload its messages. The target is one of the
/// host's projects, or a folder it walked to with `remote_folders`.
#[tauri::command]
pub async fn create_remote_coding_chat(
    state: State<'_, Arc<AppState>>,
    device_id: String,
    project: Option<String>,
    folder: Option<String>,
) -> Result<ChatMeta, String> {
    remote_ready(state.inner())?;
    if device_id == state.relay.device_id() {
        return Err("Use Coding agent… to start a chat on this computer.".into());
    }
    let name = require_host(state.inner(), &device_id)?;
    let folder = folder
        .map(|folder| folder.trim().to_string())
        .filter(|folder| !folder.is_empty());
    let project = project.unwrap_or_default().trim().to_string();
    let target = match folder {
        Some(folder) => serde_json::json!({ "folder": folder }),
        None if !project.is_empty() => serde_json::json!({ "project": project }),
        None => return Err("Name a project or choose a folder on that machine.".into()),
    };
    let result = crate::session::remote_rpc(
        state.inner(),
        &device_id,
        "coding.create",
        target,
        Duration::from_secs(30),
    )
    .await?;
    let mut meta: ChatMeta = serde_json::from_value(result)
        .map_err(|error| format!("The machine sent an unreadable chat: {error}"))?;
    meta.remote = true;
    meta.device_id = Some(device_id);
    meta.device_name = Some(meta.device_name.clone().unwrap_or(name));
    // The host's folder and session are its own; a cache shows neither.
    meta.project_path = None;
    meta.session_id = None;
    meta.stub_state = Some("idle".into());
    let mut chat = Chat {
        meta: meta.clone(),
        messages: Vec::new(),
    };
    state.store.save_remote(&mut chat)?;
    state.relay.subscribe(&meta.id);
    Ok(meta)
}

/// Fetch the transcript of a remote chat from its owner. The cache on disk is
/// the fallback when the machine is offline; a returned chat replaces it.
#[tauri::command]
pub async fn fetch_remote_chat(
    state: State<'_, Arc<AppState>>,
    chat_id: String,
) -> Result<Chat, String> {
    let local = state.store.load(&chat_id)?;
    if !local.meta.remote {
        return Ok(local);
    }
    let device = local
        .meta
        .device_id
        .clone()
        .ok_or("This conversation does not know which machine owns it.")?;
    let result = crate::session::remote_rpc(
        state.inner(),
        &device,
        "coding.fetch",
        serde_json::json!({ "chatId": chat_id }),
        Duration::from_secs(30),
    )
    .await?;
    let mut remote: Chat = serde_json::from_value(
        result
            .get("chat")
            .cloned()
            .ok_or("The machine did not send the conversation.")?,
    )
    .map_err(|error| format!("The machine sent an unreadable conversation: {error}"))?;
    if remote.meta.id != chat_id {
        return Err("The machine sent a different conversation.".into());
    }
    remote.meta.remote = true;
    remote.meta.device_id = Some(device);
    remote.meta.device_name = Some(
        local
            .meta
            .device_name
            .clone()
            .or(remote.meta.device_name.clone())
            .unwrap_or_else(|| "another machine".into()),
    );
    remote.meta.project_path = None;
    remote.meta.session_id = None;
    remote.meta.pinned = local.meta.pinned;
    remote.meta.pinned_at = local.meta.pinned_at;
    remote.meta.stub_state = Some(
        if remote
            .messages
            .iter()
            .any(|message| message.status == "streaming")
        {
            "running"
        } else {
            "idle"
        }
        .to_string(),
    );
    state.store.save_remote(&mut remote)?;
    state.relay.subscribe(&chat_id);
    Ok(remote)
}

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
    pub projects: Vec<Project>,
    /// Projects removed in the last seven days, with the day each copy goes for
    /// good. The Settings sheet lists them under the projects with a Restore.
    pub trashed: Vec<crate::projects::TrashedProject>,
    /// The conversation shows thinking and tool calls, and the sidebar shows
    /// every coding-agent transcript. See `SettingsStore::advanced_mode`.
    pub advanced_mode: bool,
    /// This product's colour palette: `light` or `dark`.
    pub theme: String,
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
}



fn settings_view(state: &AppState) -> SettingsView {
    let projects_dir = state.settings.projects_dir();
    let projects = state.projects.list(&projects_dir).unwrap_or_default();
    SettingsView {
        projects_dir: projects_dir.to_string_lossy().to_string(),
        projects,
        trashed: state.projects.trashed(),
        advanced_mode: state.advanced_mode(),
        theme: state.settings.theme(),
        plan: state.auth.plan(),
        cloud_sync: state.auth.cloud_sync().unwrap_or(true),
        local_only: state.settings.local_only(),
        custom_provider: state.settings.custom_provider().map(provider_view),
        providers: state.settings.providers().into_iter().map(provider_view).collect(),
        model: state.settings.model(),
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

#[tauri::command]
pub fn get_settings(state: State<'_, Arc<AppState>>) -> Result<SettingsView, String> {
    Ok(settings_view(&state))
}

/// The commands the composer may offer. Empty unless advanced mode is on, so a
/// simple-mode window never shows a menu it cannot use; `send_message` refuses
/// them independently.
#[tauri::command]
pub fn slash_commands(state: State<'_, Arc<AppState>>) -> Vec<crate::slash::CommandView> {
    crate::slash::list(state.advanced_mode())
}

#[tauri::command]
pub async fn set_projects_dir(
    state: State<'_, Arc<AppState>>,
    path: String,
) -> Result<SettingsView, String> {
    state.settings.set_projects_dir(&path)?;
    Ok(settings_view(&state))
}

/// Remove a project from this computer and from the account.
///
/// The folder moves into this product's trash, where it stays for seven days
/// ([`crate::projects::TRASH_DAYS`]) — nothing of the user's is destroyed on the
/// spot, and `restore_project` puts it back. The account's row is removed through
/// the tombstone the sync engine sends, so the next pull cannot put it back; a
/// restore re-sends the project, and the row and its repository come back with
/// the same id.
#[tauri::command]
pub fn delete_project(
    state: State<'_, Arc<AppState>>,
    id: String,
) -> Result<SettingsView, String> {
    let project = state.projects.delete(&id)?;
    state.sync.project_deleted(&project.id);
    state.sync.wake();
    state.events.emit(
        "hook://sync",
        serde_json::json!({
            "chats": false,
            "projects": true,
            "memory": false,
            "at": now_ms(),
        }),
    );
    Ok(settings_view(&state))
}

/// Bring a project back out of the trash, with the files it had.
///
/// The sync engine cancels the tombstone if it has not gone out and re-sends the
/// project otherwise, so the account's row returns with the same id. When the
/// copy is already gone the folder comes back empty and the repository's commits
/// are pulled into it on the next cycle.
#[tauri::command]
pub fn restore_project(
    state: State<'_, Arc<AppState>>,
    id: String,
) -> Result<SettingsView, String> {
    let restored = state.projects.restore(&state.settings.projects_dir(), &id)?;
    state.sync.project_restored(&restored.project.id);
    state.sync.wake();
    state.events.emit(
        "hook://sync",
        serde_json::json!({
            "chats": false,
            "projects": true,
            "memory": false,
            "at": now_ms(),
        }),
    );
    Ok(settings_view(&state))
}

/// Turn the debugging view on or off.
///
/// It is account state, not product state: the setting lives on the account so
/// the phone and Hook Workspace show the same view as this computer. The local
/// `settings.json` is kept in step as the fallback for a signed-out window. The
/// UI re-renders from the returned settings, so the switch and the conversation
/// can never disagree.
#[tauri::command]
pub async fn set_advanced_mode(
    state: State<'_, Arc<AppState>>,
    enabled: bool,
) -> Result<SettingsView, String> {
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
    Ok(settings_view(&state))
}

/// This product's palette. It is device-local, not account state: a dark
/// window on one computer does not turn the phone dark.
#[tauri::command]
pub fn set_theme(state: State<'_, Arc<AppState>>, theme: String) -> Result<SettingsView, String> {
    state.settings.set_theme(&theme)?;
    Ok(settings_view(&state))
}

/// Save the user's own model endpoint for this product.
///
/// The key is stored in this product's `settings.json` and sent only to the
/// endpoint it names. A paid account with cloud sync on also gets one encrypted
/// copy on the account, so the phone and Workspace can use it without the key
/// being typed again; with sync off it never leaves this computer. A free
/// account that sets one may use coding agents and is not metered by Hook.
#[tauri::command]
pub fn set_custom_provider(
    state: State<'_, Arc<AppState>>,
    base_url: String,
    api_key: Option<String>,
    model: String,
) -> Result<SettingsView, String> {
    let account = state.auth.subject();
    state.settings.set_custom_provider(
        &base_url,
        api_key.as_deref().unwrap_or(""),
        &model,
        account.as_deref(),
    )?;
    // Share it now rather than on the next cycle: the user just pressed Save.
    state.sync.wake();
    let shared = state.inner().clone();
    crate::rt::spawn(async move {
        crate::provider::refresh_capabilities(&shared).await;
    });
    crate::analytics::track(state.inner(), "byok_saved");
    Ok(settings_view(&state))
}

#[tauri::command]
pub fn clear_custom_provider(state: State<'_, Arc<AppState>>) -> Result<SettingsView, String> {
    let account = state.auth.subject();
    state.settings.clear_custom_provider(account.as_deref())?;
    // The clear has to reach the other devices too.
    state.sync.wake();
    let shared = state.inner().clone();
    crate::rt::spawn(async move {
        crate::provider::refresh_capabilities(&shared).await;
    });
    crate::analytics::track(state.inner(), "byok_removed");
    Ok(settings_view(&state))
}

/// Ask a personal endpoint which models it offers. Errors are shown beside the
/// field; the window always accepts a typed model name as well.
#[tauri::command]
pub async fn custom_models(
    state: State<'_, Arc<AppState>>,
    base_url: Option<String>,
    api_key: Option<String>,
    provider_id: Option<String>,
) -> Result<Vec<String>, String> {
    // Preview an edit with its draft endpoint/key, keeping the saved key on
    // the backend when the window leaves it blank. Do not persist the draft.
    let saved = match provider_id.as_deref() {
        Some(id) => Some(
            state.settings.provider(id).ok_or("That model provider is no longer here.")?,
        ),
        None => state.settings.custom_provider(),
    };
    let endpoint = match base_url
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(value) => crate::settings::validate_base_url(value)?,
        None => saved
            .as_ref()
            .map(|provider| provider.base_url.clone())
            .ok_or("Enter the endpoint first.")?,
    };
    let key = api_key
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .or_else(|| saved.map(|provider| provider.api_key))
        .ok_or("Enter the API key first.")?;
    let models = crate::provider::fetch_models(&endpoint, &key).await?;
    crate::analytics::track(state.inner(), "byok_models_loaded");
    Ok(models)
}

/// The model this conversation answers with.
///
/// `None` means "this computer's choice" (`set_model`), which is what a chat
/// left alone follows. It is stored on the chat while a turn streams, so a
/// model picked mid-answer applies to the next turn, not the one in flight.
#[tauri::command]
pub fn set_chat_model(
    state: State<'_, Arc<AppState>>,
    chat_id: String,
    model: Option<String>,
) -> Result<crate::store::ChatMeta, String> {
    let chosen = model
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    if let Some(ref value) = chosen {
        if value.len() > 200 || !value.contains('/') {
            return Err("A model is named `provider/model`.".into());
        }
    }
    let chat = state.store.update(&chat_id, |chat| {
        chat.meta.model = chosen.clone();
    })?;
    // The next chat, and every coding agent, starts from the same choice: the
    // picker is one control, not a per-conversation puzzle.
    state.settings.set_model(chosen.as_deref())?;
    crate::analytics::track(state.inner(), "model_chosen");
    Ok(chat.meta)
}

/// The model every new chat and every coding agent starts with.
#[tauri::command]
pub fn set_model(
    state: State<'_, Arc<AppState>>,
    model: Option<String>,
) -> Result<SettingsView, String> {
    state.settings.set_model(model.as_deref())?;
    Ok(settings_view(&state))
}

/// The models Hook's service sells, with their prices: the picker's first
/// group. A signed-out window has none — Hook serves no model without an
/// account.
#[tauri::command]
pub async fn model_catalogue(
    state: State<'_, Arc<AppState>>,
) -> Result<serde_json::Value, String> {
    if state.auth.token().is_none() {
        return Ok(serde_json::json!({ "currency": "USD", "default": null, "providers": [] }));
    }
    account_get(&state, "/api/providers").await
}

/// What the account can spend on Hook's own models, in USD.
#[tauri::command]
pub async fn credits_balance(
    state: State<'_, Arc<AppState>>,
) -> Result<serde_json::Value, String> {
    if state.auth.token().is_none() {
        return Ok(serde_json::json!({
            "currency": "USD",
            "balance": 0,
            "balanceMicros": 0,
            "enforced": false,
        }));
    }
    account_get(&state, "/api/credits").await
}

/// GET one account route with this product's token.
///
/// The four routes above are reads of account data with no side effect, which
/// is why they are here rather than in the sync engine.
async fn account_get(state: &AppState, path: &str) -> Result<serde_json::Value, String> {
    let token = state.auth.token().ok_or("Sign in to Hook first.")?;
    let base = state.auth.base_url().trim_end_matches('/').to_string();
    let response = state
        .auth
        .http()
        .get(format!("{base}{path}"))
        .bearer_auth(token)
        .header("x-hook-device", state.auth.device_id())
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await
        .map_err(|error| format!("Could not reach Hook: {error}"))?;
    let status = response.status();
    let body: serde_json::Value = response.json().await.unwrap_or_else(|_| serde_json::json!({}));
    if !status.is_success() {
        let message = body
            .pointer("/error/message")
            .and_then(|value| value.as_str())
            .unwrap_or("Hook's service did not answer.");
        return Err(message.to_string());
    }
    Ok(body)
}

/// Add one of the user's own model endpoints, or change one that is here.
///
/// An empty `api_key` keeps the stored key, so the form can show an endpoint
/// without the window ever holding the secret.
#[tauri::command]
pub fn save_provider(
    state: State<'_, Arc<AppState>>,
    id: Option<String>,
    name: String,
    base_url: String,
    api_key: Option<String>,
    model: String,
    models: Option<Vec<String>>,
) -> Result<SettingsView, String> {
    let account = state.auth.subject();
    state.settings.set_provider(
        id.as_deref(),
        &name,
        &base_url,
        api_key.as_deref().unwrap_or(""),
        &model,
        models.unwrap_or_default(),
        account.as_deref(),
    )?;
    // The first endpoint is the account's copy, so it has to be shared now
    // rather than on the next cycle: the user just pressed Save.
    state.sync.wake();
    let shared = state.inner().clone();
    crate::rt::spawn(async move {
        crate::provider::refresh_capabilities(&shared).await;
    });
    crate::analytics::track(state.inner(), "byok_saved");
    Ok(settings_view(&state))
}

/// Forget one of the user's own endpoints. Chats that named it fall back to
/// the default rather than failing every turn.
#[tauri::command]
pub fn delete_provider(
    state: State<'_, Arc<AppState>>,
    id: String,
) -> Result<SettingsView, String> {
    let account = state.auth.subject();
    state.settings.remove_provider(&id, account.as_deref())?;
    state.sync.wake();
    let shared = state.inner().clone();
    crate::rt::spawn(async move {
        crate::provider::refresh_capabilities(&shared).await;
    });
    crate::analytics::track(state.inner(), "byok_removed");
    Ok(settings_view(&state))
}

/// Ask one of the user's endpoints which models it offers.
#[tauri::command]
pub async fn provider_models(
    state: State<'_, Arc<AppState>>,
    id: String,
) -> Result<Vec<String>, String> {
    let provider = state
        .settings
        .provider(&id)
        .ok_or("That model provider is no longer here.")?;
    let models = crate::provider::fetch_models(&provider.base_url, &provider.api_key).await?;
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
    crate::analytics::track(state.inner(), "byok_models_loaded");
    Ok(models)
}

/// Turn this account's cloud sync on or off, for every Hook product.
///
/// The switch lives on the account, not in this product's settings, so turning
/// it off here also stops Workspace and the phone. A free account is refused by
/// the server; the window does not offer the switch to one.
#[tauri::command]
pub async fn set_cloud_sync(
    state: State<'_, Arc<AppState>>,
    enabled: bool,
) -> Result<SettingsView, String> {
    let view = state.auth.set_cloud_sync(enabled).await?;
    crate::auth::emit(&state.events, &view);
    state.sync.wake();
    if enabled {
        state.relay.wake();
    } else {
        state.relay.disconnect();
    }
    crate::analytics::track(
        &state,
        if enabled { "sync_enabled" } else { "sync_disabled" },
    );
    Ok(settings_view(&state))
}

#[tauri::command]
pub fn read_image(
    state: State<'_, Arc<AppState>>,
    chat_id: String,
    attachment_id: String,
) -> Result<String, String> {
    state.store.read_image(&chat_id, &attachment_id)
}

/// A picture by id, as a data URL: the one thing a window needs to draw one.
///
/// This machine first, then the account's documents. A picture in a document is
/// stored by the Workspace service in the document's project, so a reader on a
/// computer that never saw the original still draws it — and the copy is kept
/// here afterwards, which is what lets the editor and an export work offline.
#[tauri::command]
pub async fn picture_data_url(
    state: State<'_, Arc<AppState>>,
    picture_id: String,
) -> Result<String, String> {
    if let Ok(url) = state.store.pictures().data_url(&picture_id) {
        return Ok(url);
    }
    let (bytes, mime) = state.workspace.fetch_picture(&picture_id).await?;
    let stored = state.store.pictures().put(&bytes, Some(&mime))?;
    Ok(format!(
        "data:{};base64,{}",
        stored.mime,
        crate::store::base64_encode(&bytes)
    ))
}

/// Put a picture the window holds into a document's project, and answer the id
/// the Markdown should carry.
///
/// The window never uploads on its own: the bytes are kept here too, so the
/// picture is on this computer for the editor, the preview and an export, even
/// though what everyone else reads comes from the account.
#[tauri::command]
pub async fn picture_upload(
    state: State<'_, Arc<AppState>>,
    project_id: String,
    data_url: String,
) -> Result<crate::pictures::Picture, String> {
    let declared = data_url
        .split_once(':')
        .and_then(|(_, rest)| rest.split_once(';'))
        .map(|(mime, _)| mime.to_string());
    let bytes = crate::store::base64_decode(&data_url)?;
    let picture = state.store.pictures().put(&bytes, declared.as_deref())?;
    state
        .workspace
        .upload_picture(&project_id, &bytes, &picture.mime)
        .await?;
    Ok(picture)
}

/// Write a picture in the shared store where the user points — a folder or a
/// full file name. Answers the path written, which is not always the one asked
/// for: nothing is ever overwritten.
#[tauri::command]
pub async fn picture_save(
    state: State<'_, Arc<AppState>>,
    picture_id: String,
    target: String,
) -> Result<String, String> {
    let (picture, bytes) = crate::pictures::load(&state, None, &picture_id).await?;
    let image = crate::imagegen::Generated {
        bytes,
        mime: picture.mime.clone(),
        width: picture.width,
        height: picture.height,
    };
    let target = std::path::PathBuf::from(target);
    let name = target
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or(&picture.id)
        .to_string();
    crate::imagegen::save_copy(&target, &image, &name, 0).map(|path| path.display().to_string())
}

/// Hand a stored picture to whatever the OS opens images with. The copy in
/// `%TEMP%` keeps the viewer working even if the chat is deleted afterwards, and
/// gives it a sensible file name.
#[tauri::command]
pub async fn open_image(
    app: tauri::AppHandle,
    state: State<'_, Arc<AppState>>,
    chat_id: String,
    attachment_id: String,
) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;

    let source = state.store.image_file(&chat_id, &attachment_id)?;
    let dir = std::env::temp_dir().join("hook-images");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let name = source
        .file_name()
        .map(|n| n.to_owned())
        .ok_or_else(|| "Image not found".to_string())?;
    let target = dir.join(&name);
    std::fs::copy(&source, &target).map_err(|e| e.to_string())?;
    app.opener()
        .open_path(target.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| e.to_string())
}

/// "Save as…": native save dialog, defaulting to the picture's own name and
/// format. Returns false when the dialog was dismissed.
#[tauri::command]
pub async fn save_image_as(
    app: tauri::AppHandle,
    state: State<'_, Arc<AppState>>,
    chat_id: String,
    attachment_id: String,
    suggested_name: String,
) -> Result<bool, String> {
    use tauri_plugin_dialog::DialogExt;

    let source = state.store.image_file(&chat_id, &attachment_id)?;
    let extension = source
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_else(|| "png".into());

    let fallback = format!("hook-image.{extension}");
    let name = {
        let trimmed = suggested_name.trim();
        if trimmed.is_empty() {
            fallback
        } else {
            let stem = trimmed.replace(['/', '\\', ':', '*', '?', '"', '<', '>', '|'], "-");
            if stem.to_lowercase().ends_with(&format!(".{extension}")) {
                stem
            } else {
                format!("{stem}.{extension}")
            }
        }
    };

    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_file_name(&name)
        .add_filter(extension.to_uppercase(), &[extension.as_str()])
        .save_file(move |chosen| {
            let _ = tx.send(chosen);
        });

    let Some(chosen) = rx.await.map_err(|e| e.to_string())? else {
        return Ok(false);
    };
    let target = chosen.into_path().map_err(|e| e.to_string())?;
    copy_image(&source, &target)?;
    Ok(true)
}

fn copy_image(source: &std::path::Path, target: &std::path::Path) -> Result<(), String> {
    std::fs::copy(source, target)
        .map(|_| ())
        .map_err(|e| format!("Couldn't save the picture: {e}"))
}

/// "Save": a copy in `Pictures/Hook`, with no dialog.
///
/// A picture attached to a chat already lives on this computer, in a folder the
/// user never browses; this puts a copy where they will find it. It never
/// overwrites: a second save of the same picture becomes `-2`. Returns the path,
/// so the window can tell the reader where it went.
#[tauri::command]
pub fn save_image(
    state: State<'_, Arc<AppState>>,
    chat_id: String,
    attachment_id: String,
) -> Result<String, String> {
    let source = state.store.image_file(&chat_id, &attachment_id)?;
    let bytes = std::fs::read(&source)
        .map_err(|e| format!("{0}: {e}", source.display()))?;
    let extension = source
        .extension()
        .and_then(|extension| extension.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_else(|| "png".to_string());
    let name = source
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or("hook-image")
        .to_string();
    let image = crate::imagegen::Generated {
        bytes,
        mime: format!("image/{}", if extension == "jpg" { "jpeg" } else { &extension }),
        width: 0,
        height: 0,
    };
    let folder = crate::imagegen::default_folder();
    let path =
        crate::imagegen::save_copy(&folder.join(format!("{name}.{extension}")), &image, &name, 0)?;
    Ok(path.display().to_string())
}

/// "Export as PDF": a native save dialog, then the window draws the page it is
/// showing into that file (`pdf.rs`).
///
/// `page_height` is the window's measurement of the printed copy in inches,
/// margins included: the writer draws one page that tall. `None` leaves the
/// writer's own sheets, which is what a caller with nothing to measure sends.
///
/// `direct` is the platform's answer, not the person's: when it is false there
/// is no silent writer here, and the window prints through the system dialog
/// instead of asking for a path nothing could fill.
#[tauri::command]
pub async fn export_pdf(
    app: AppHandle,
    webview: tauri::Webview,
    suggested_name: String,
    page_width: Option<f64>,
    page_height: Option<f64>,
) -> Result<crate::pdf::PdfExport, String> {
    use tauri_plugin_dialog::DialogExt;

    let dismissed = crate::pdf::PdfExport {
        path: None,
        direct: crate::pdf::DIRECT,
    };
    if !crate::pdf::DIRECT {
        return Ok(dismissed);
    }

    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_file_name(&crate::pdf::file_name(&suggested_name))
        .add_filter("PDF", &["pdf"])
        .save_file(move |chosen| {
            let _ = tx.send(chosen);
        });

    let Some(chosen) = rx.await.map_err(|e| e.to_string())? else {
        return Ok(dismissed);
    };
    let target = chosen.into_path().map_err(|e| e.to_string())?;
    crate::pdf::write(webview, target.clone(), page_width, page_height).await?;
    Ok(crate::pdf::PdfExport {
        path: Some(target.to_string_lossy().to_string()),
        direct: true,
    })
}

/// Write one run of sheets into a temporary PDF and answer its bytes.
///
/// A document whose pages alternate orientation cannot be one WebView2 print:
/// the writer takes one page size. The window asks for a run at a time, merges
/// the parts in the renderer, and saves the result with [`save_pdf_bytes`].
#[tauri::command]
pub async fn export_pdf_bytes(
    webview: tauri::Webview,
    page_width: Option<f64>,
    page_height: Option<f64>,
) -> Result<String, String> {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine as _;

    if !crate::pdf::DIRECT {
        return Err("This platform cannot write a PDF without the print dialog.".into());
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or(0);
    let target = std::env::temp_dir().join(format!("hook-pdf-{}-{stamp}.pdf", std::process::id()));
    crate::pdf::write(webview, target.clone(), page_width, page_height).await?;
    let bytes = std::fs::read(&target).map_err(|error| format!("Couldn't read the PDF: {error}"))?;
    let _ = std::fs::remove_file(&target);
    Ok(STANDARD.encode(bytes))
}

/// Save a PDF the renderer assembled from several orientation runs.
#[tauri::command]
pub async fn save_pdf_bytes(
    app: AppHandle,
    suggested_name: String,
    data: String,
) -> Result<crate::pdf::PdfExport, String> {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine as _;
    use tauri_plugin_dialog::DialogExt;

    let bytes = STANDARD
        .decode(data)
        .map_err(|error| format!("Couldn't read the assembled PDF: {error}"))?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_file_name(&crate::pdf::file_name(&suggested_name))
        .add_filter("PDF", &["pdf"])
        .save_file(move |chosen| {
            let _ = tx.send(chosen);
        });
    let Some(chosen) = rx.await.map_err(|error| error.to_string())? else {
        return Ok(crate::pdf::PdfExport {
            path: None,
            direct: true,
        });
    };
    let target = chosen.into_path().map_err(|error| error.to_string())?;
    std::fs::write(&target, bytes).map_err(|error| format!("Couldn't write the PDF: {error}"))?;
    Ok(crate::pdf::PdfExport {
        path: Some(target.to_string_lossy().to_string()),
        direct: true,
    })
}

#[cfg(test)]
mod tests {
    use super::{copy_image, drop_last_reply};
    use crate::store::{Chat, Message, ToolCallRecord};

    #[test]
    fn saving_copies_the_picture_byte_for_byte() {
        let dir = std::env::temp_dir().join(format!("hook-save-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let source = dir.join("source.png");
        std::fs::write(&source, b"not really a png").unwrap();
        let target = dir.join("chosen by the user.png");

        copy_image(&source, &target).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"not really a png");
        assert!(copy_image(&dir.join("missing.png"), &target).is_err());

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn regenerating_removes_a_tool_turn_even_when_it_spoke_first() {
        let mut assistant = Message::new("assistant", "Let me check.", "complete");
        assistant.tool_calls = Some(vec![ToolCallRecord {
            id: "call_1".into(),
            name: "workspace_tasks".into(),
            arguments: "{}".into(),
        }]);
        let mut tool = Message::new("tool", "{\"tasks\":[]}", "complete");
        tool.tool_call_id = Some("call_1".into());

        let mut chat = Chat::new();
        chat.messages = vec![
            Message::new("user", "what tasks do i have?", "complete"),
            assistant,
            tool,
            Message::new("assistant", "Five, all to do.", "complete"),
        ];

        assert!(drop_last_reply(&mut chat));
        assert_eq!(chat.messages.len(), 1);
        assert_eq!(chat.messages[0].role, "user");
    }

    #[test]
    fn regenerating_stops_at_the_user_message() {
        let mut chat = Chat::new();
        assert!(!drop_last_reply(&mut chat));
        chat.messages = vec![
            Message::new("user", "hi", "complete"),
            Message::new("assistant", "hello", "complete"),
        ];
        assert!(drop_last_reply(&mut chat));
        assert_eq!(chat.messages.len(), 1);
        assert_eq!(chat.messages[0].role, "user");
    }
}

#[tauri::command]
pub fn open_path(path: String) -> Result<(), String> {
    tauri_plugin_opener::reveal_item_in_dir(&path).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn agents_overview(state: State<'_, Arc<AppState>>) -> crate::agent::Overview {
    state.agents.overview()
}

/// One coding agent's thinking, narration and tool calls, for the advanced
/// inspector. Read-only: steering still goes through the chat agent.
#[tauri::command]
pub fn agent_transcript(
    state: State<'_, Arc<AppState>>,
    agent_id: String,
) -> Result<crate::agent::AgentTranscript, String> {
    state.agents.transcript(&agent_id)
}

/// The Stop button in the task board: stop every live coding agent in this
/// chat, kill their process trees, and hand back the fresh overview so the UI
/// does not have to wait for the next event.
#[tauri::command]
pub fn stop_chat_agents(
    state: State<'_, Arc<AppState>>,
    chat_id: String,
) -> Result<crate::agent::Overview, String> {
    state.agents.stop_chat(&chat_id);
    // A coding-agent chat draws that run as its conversation, so it has to
    // learn that the process is gone; the abort handshake may never answer.
    if state
        .store
        .load(&chat_id)
        .map(|chat| crate::coding::is_coding(&chat))
        .unwrap_or(false)
    {
        crate::coding::close(state.inner(), &chat_id, "aborted");
    }
    Ok(state.agents.overview())
}

/// The preview the panel should show when the webview boots (or reloads).
#[tauri::command]
pub fn preview_state(state: State<'_, Arc<AppState>>) -> Option<PreviewView> {
    state.preview.snapshot()
}

/// Compare this build with the published release index. Public endpoint: a
/// signed-out window still learns that it is too old to sign in.
#[tauri::command]
pub async fn check_update(state: State<'_, Arc<AppState>>) -> Result<crate::update::UpdateInfo, String> {
    // The release index lives on hookcode.io, so a computer running Hook
    // without an account does not ask for it.
    crate::update::check(&state.cfg, state.product, state.settings.local_only()).await
}

/// Send an in-app report of inappropriate AI output (Store policy 11.16).
#[tauri::command]
pub async fn report_message(
    state: State<'_, Arc<AppState>>,
    mut payload: crate::reports::ReportRequest,
) -> Result<(), String> {
    let token = state
        .auth
        .token()
        .ok_or("Sign in to report a message.")?;
    payload.app_version = crate::update::current_version();
    crate::reports::submit(&state.cfg, &token, &payload).await
}

/// Report something a person wrote, seen in a preview.
///
/// A task's comments and a document are user-generated content, so both stores
/// ask for a flag that does not depend on a model having said anything. It goes
/// to the same review queue as an AI report, with the target instead of a
/// message id.
#[tauri::command]
pub async fn report_content(
    state: State<'_, Arc<AppState>>,
    mut payload: crate::reports::ContentReportRequest,
) -> Result<(), String> {
    let token = state
        .auth
        .token()
        .ok_or("Sign in to report this content.")?;
    payload.app_version = crate::update::current_version();
    crate::reports::submit(&state.cfg, &token, &payload).await
}

/// Open the Microsoft Store's update surface for a packaged (MSIX) build and
/// quit: the Store cannot replace a package that is still running.
#[tauri::command]
pub fn open_store_update(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<(), String> {
    crate::update::open_store_for_update(&app, &state.cfg, state.product)
}

/// Download the newest installer, verify it, launch it and exit Hook. The
/// installer replaces this build and starts it again.
#[tauri::command]
pub async fn install_update(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<(), String> {
    crate::update::install(&app, &state.cfg, state.product, state.auth.token()).await
}

