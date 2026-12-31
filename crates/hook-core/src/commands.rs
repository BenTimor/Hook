use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, State};

use crate::auth::{AuthView, LoginOutcome, RefreshOutcome};
use crate::config;
use crate::events::EmitExt;
use crate::preferences::{self, SettingsView, settings_view};
use crate::preview::PreviewView;
use crate::session::{account_get, owned_elsewhere, owned_elsewhere_meta, StopOutcome};
use crate::state::AppState;
use crate::store::{
    now_ms, Chat, ChatMeta, ChatPage, ChatView, IncomingImage, Message, MessagePath, PathKind,
    SearchHit,
};

/// How many messages opening a chat brings: the newest page, with the rest
/// read backwards by chat_before as the reader scrolls up.
const OPEN_TAIL: usize = 30;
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

/// The product's window says what the user is looking at (Hook Workspace's
/// project, board, open document, selected text). It is kept as the window's
/// context and captured onto each turn the window sends or starts. Only a
/// window sets this; a message from Hook Browser's dock brings its own context
/// and never touches this slot, so it cannot leak into a desktop turn.
#[tauri::command]
pub fn set_chat_context(state: State<'_, Arc<AppState>>, context: String) {
    state.set_chat_context(&context);
}

/// Captures the window's persistent context onto the next turn of one chat.
/// Used by the window's own actions that start a turn without a new message
/// (Regenerate, Edit, Continue, Run here): that turn stands in for the window's
/// view exactly as a send does. A desktop window never sets a context, so this
/// records none, clearing anything that might have been waiting for the chat.
fn capture_window_context(state: &AppState, chat_id: &str) {
    let context = state.chat_context();
    state.set_turn_context(chat_id, context.as_deref());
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
    state.sync.note_open(&chat_id);
}

#[tauri::command]
pub fn unsubscribe_chat(state: State<'_, Arc<AppState>>, chat_id: String) {
    state.relay.unsubscribe(&chat_id);
    state.sync.note_closed(&chat_id);
}

/// Open a conversation: its meta and the newest page of its rows. A chat only
/// the account's list has named so far is loaded from the account first, so
/// the selection shows its conversation rather than an empty thread. Newer
/// rows follow as hook://chat-rows events; older history is read backwards
/// with chat_before.
#[tauri::command]
pub async fn open_chat(
    state: State<'_, Arc<AppState>>,
    chat_id: String,
) -> Result<ChatView, String> {
    let mut view = state.store.tail(&chat_id, OPEN_TAIL)?;
    state.sync.note_open(&chat_id);
    if view.messages.is_empty() && !view.ordered && !view.meta.is_local_only() {
        // The list named this chat but this machine has never loaded it: fetch
        // its newest page now, so selecting it shows the conversation instead
        // of an empty thread that fills in later.
        if let Err(error) = state.sync.refresh_chat_now(&chat_id).await {
            eprintln!("hook: could not load a chat's first page: {error}");
        }
        if let Ok(fresh) = state.store.tail(&chat_id, OPEN_TAIL) {
            view = fresh;
        }
    } else {
        state.sync.wake_chat(&chat_id);
    }
    Ok(view)
}

/// A page of older history before one message. The local store answers when it
/// holds the whole chat; otherwise the account's window endpoint does, and the
/// rows are kept here.
#[tauri::command]
pub async fn chat_before(
    state: State<'_, Arc<AppState>>,
    chat_id: String,
    before_id: String,
    limit: Option<u32>,
) -> Result<ChatPage, String> {
    let limit = limit.unwrap_or(40).clamp(1, 200) as usize;
    if let Some(page) = state.store.page_before(&chat_id, &before_id, limit)? {
        if page.complete {
            return Ok(page);
        }
    }
    state.sync.page_before(&chat_id, &before_id, limit).await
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

#[tauri::command]
pub fn memory_list(state: State<'_, Arc<AppState>>) -> serde_json::Value {
    preferences::memory_view(state.inner())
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
    preferences::memory_save(state.inner(), &text, kind.as_deref(), pinned)
}
#[tauri::command]
pub fn memory_update(
    state: State<'_, Arc<AppState>>,
    id: String,
    text: Option<String>,
    pinned: Option<bool>,
) -> Result<serde_json::Value, String> {
    preferences::memory_update(state.inner(), &id, text.as_deref(), pinned)
}
#[tauri::command]
pub fn memory_delete(
    state: State<'_, Arc<AppState>>,
    id: String,
) -> Result<serde_json::Value, String> {
    preferences::memory_delete(state.inner(), &id)
}
#[tauri::command]
pub fn memory_clear(state: State<'_, Arc<AppState>>) -> Result<serde_json::Value, String> {
    preferences::memory_clear(state.inner())
}
/// The user's switch. It is stored here, not in the compiled-in config: turning
/// memory off must not need a rebuild.
#[tauri::command]
pub fn memory_set_enabled(
    state: State<'_, Arc<AppState>>,
    enabled: bool,
) -> Result<serde_json::Value, String> {
    preferences::memory_set_enabled(state.inner(), enabled)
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
            // A phone app is not a web page: a pinch must not scale the whole
            // interface. The viewport meta says the same, and the gesture
            // recognizer is what WKWebView actually obeys — a page that zooms
            // on a field leaves the app zoomed after the keyboard closes.
            if let Some(pinch) = scroll.pinchGestureRecognizer() {
                pinch.setEnabled(false);
            }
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
/// computer, no sync and no relay. The only request it makes is the anonymous
/// analytics event, unless turned off in Settings › Data & Sync. Passing
/// `false` is the way back to the login screen, which is where both choices
/// are made.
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
        crate::analytics::track(&state, "local_chosen");
        // This launch now has an identity to report its `app_opened` as.
        crate::analytics::app_opened(&state);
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
    crate::analytics::track(&state, "sign_in_started");
    let (generation, _device_code, _interval) = match state.auth.begin().await {
        Ok(started) => started,
        Err(error) => {
            let detail = if error.starts_with("Could not reach") {
                "network"
            } else {
                "failed"
            };
            crate::analytics::track_detail(&state, "sign_in_failed", Some(detail));
            return Err(error);
        }
    };
    let mut view = state.auth.view();
    if let Some(url) = view.verification_url.clone() {
        // A simulation approves its own local device code and must not open the
        // real desktop browser: `HOOK_SIM_NO_OPEN` keeps the pending screen and
        // skips the launch (see simulations/lib/desktop.mjs).
        if std::env::var_os("HOOK_SIM_NO_OPEN").is_none() {
            if let Err(error) = open_url_inner(&app, &url) {
                // Keep the code pending: the window shows it and offers the link
                // again, so a browser that refused to open is not a dead end.
                eprintln!("hook: could not open the sign-in page: {error}");
                view.message = Some(
                    "Could not open your browser. Use the link shown here to continue.".into(),
                );
            }
        }
    }
    crate::auth::emit(&state.events, &view);

    let poll_state = state.clone();
    crate::rt::spawn(async move {
        match poll_state.auth.wait_for_approval(generation).await {
            LoginOutcome::Approved => {
                let was_local = poll_state.auth.local();
                // Show the app as soon as the token is stored; the model-card
                // probe can finish in the background.
                leave_local_only(&poll_state);
                crate::auth::emit(&poll_state.events, &poll_state.auth.view());
                poll_state.sync.wake();
                poll_state.relay.wake();
                crate::analytics::track(&poll_state, "sign_in_finished");
                if was_local {
                    crate::analytics::track(&poll_state, "local_signed_in");
                }
                // A launch that began on the login screen reports its one
                // `app_opened` now if boot could not send it.
                crate::analytics::app_opened(&poll_state);
                crate::provider::refresh_capabilities(&poll_state).await;
            }
            LoginOutcome::Cancelled => {
                crate::analytics::track_detail(&poll_state, "sign_in_failed", Some("cancelled"));
                crate::auth::emit(&poll_state.events, &poll_state.auth.view());
            }
            LoginOutcome::Failed(message) => {
                poll_state.auth.cancel();
                let detail = crate::analytics::sign_in_failure_detail(&message);
                crate::analytics::track_detail(&poll_state, "sign_in_failed", Some(detail));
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
    let was_local = state.auth.local();
    let view = match state.auth.login_with_google(&id_token).await {
        Ok(view) => view,
        Err(error) => {
            let detail = if error.starts_with("Could not reach") {
                "network"
            } else {
                "refused"
            };
            crate::analytics::track_detail(&state, "sign_in_failed", Some(detail));
            return Err(error);
        }
    };
    leave_local_only(&state);
    crate::auth::emit(&state.events, &view);
    // A finished sign-in is when the account's conversations start arriving.
    state.sync.wake();
    state.relay.wake();
    crate::analytics::track(&state, "sign_in_finished");
    if was_local {
        crate::analytics::track(&state, "local_signed_in");
    }
    // The launch's one `app_opened`, if it began on the login screen.
    crate::analytics::app_opened(&state);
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
    Ok(preferences::sign_out(state.inner()).await)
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
    state.turn_context.clear();
    state.continues.clear();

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

#[tauri::command(async)]
pub fn list_chats(state: State<'_, Arc<AppState>>) -> Result<Vec<ChatMeta>, String> {
    state.store.list()
}

/// The whole conversation in one answer. Windows open chats with open_chat
/// (the newest page) and read the rest with chat_before; this stays for a
/// caller that genuinely wants every row at once (export, a whole-store read).
#[tauri::command(async)]
pub fn get_chat(state: State<'_, Arc<AppState>>, chat_id: String) -> Result<Chat, String> {
    state.store.load(&chat_id)
}

/// How much of its context window a conversation is using right now, for the
/// meter under the thread: the tokens the next request would carry
/// (`compact::estimate`, the same number compaction uses) and the window
/// they are measured against (the model card's, or the build's fallback).
///
/// `thresholdPercent` is where Hook folds older turns when automatic compaction
/// is on — the mark on the meter — and `auto` says whether that fold will
/// happen at all.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatContextView {
    pub used_tokens: u64,
    pub window_tokens: u64,
    pub threshold_percent: u8,
    pub auto: bool,
}

#[tauri::command(async)]
pub fn chat_context(
    state: State<'_, Arc<AppState>>,
    chat_id: String,
) -> Result<ChatContextView, String> {
    let chat = state.store.load(&chat_id)?;
    let rules = state.compact_rules(&chat_id);
    Ok(ChatContextView {
        used_tokens: crate::compact::estimate(&chat),
        window_tokens: rules.window,
        threshold_percent: rules.threshold_percent(),
        auto: rules.enabled,
    })
}

#[tauri::command]
pub async fn rename_chat(
    state: State<'_, Arc<AppState>>,
    chat_id: String,
    title: String,
) -> Result<ChatMeta, String> {
    let head = state
        .store
        .head(&chat_id)?
        .filter(|head| !head.trashed)
        .ok_or_else(|| "Chat not found".to_string())?;
    if let Some(name) = owned_elsewhere_meta(state.inner(), &head.meta) {
        return Err(format!(
            "This sub-agent runs on {name}. Rename it on that machine."
        ));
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
    let head = state
        .store
        .head(&chat_id)?
        .filter(|head| !head.trashed)
        .ok_or_else(|| "Chat not found".to_string())?;
    if let Some(name) = owned_elsewhere_meta(state.inner(), &head.meta) {
        return Err(format!(
            "This sub-agent runs on {name}. Delete it on that machine."
        ));
    }
    crate::session::delete_local_chat(state.inner(), &chat_id)
}

#[tauri::command]
pub fn restore_chat(state: State<'_, Arc<AppState>>, chat_id: String) -> Result<ChatMeta, String> {
    let meta = state.store.restore(&chat_id)?;
    state.sync.wake();
    Ok(meta)
}

#[tauri::command]
pub fn search_chats(state: State<'_, Arc<AppState>>, query: String) -> Result<Vec<SearchHit>, String> {
    state.store.search(&query)
}

/// The native picker behind the composer's attach menu: point Hook at a file
/// or a folder for the message being written.
///
/// One command for both kinds, because the composer asks one question — what am
/// I pointing the agent at — and a folder is a path a file is not. Only the
/// path travels with the message; the file stays where it is, because the agent
/// reaches it through its own tools.
///
/// The folder half is desktop-only: `rfd` has no Android backend, so
/// `pick_folders` does not exist on a phone. No phone product asks for it — a
/// phone has no folder an agent could reach — but this file compiles into every
/// product, so the branch has to exist and say so rather than fail to build.
#[tauri::command]
pub async fn pick_paths(
    app: AppHandle,
    kind: Option<String>,
) -> Result<Vec<MessagePath>, String> {
    use tauri_plugin_dialog::DialogExt;

    let folder = matches!(kind.as_deref(), Some("folder"));
    let (tx, rx) = tokio::sync::oneshot::channel();
    let dialog = app.dialog().file().set_title(if folder {
        "Point Hook at a folder"
    } else {
        "Point Hook at a file"
    });
    if folder {
        #[cfg(any(target_os = "android", target_os = "ios"))]
        {
            return Err("A phone cannot point Hook at a folder.".to_string());
        }
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        dialog.pick_folders(move |chosen| {
            let _ = tx.send(chosen);
        });
    } else {
        dialog.pick_files(move |chosen| {
            let _ = tx.send(chosen);
        });
    }

    let chosen = rx.await.map_err(|e| e.to_string())?.unwrap_or_default();
    let kind = if folder { PathKind::Folder } else { PathKind::File };
    Ok(chosen
        .into_iter()
        .filter_map(|entry| entry.into_path().ok())
        .map(|path| MessagePath {
            path: path.to_string_lossy().to_string(),
            kind,
        })
        .collect())
}

#[tauri::command]
pub async fn send_message(
    state: State<'_, Arc<AppState>>,
    chat_id: Option<String>,
    text: String,
    images: Option<Vec<IncomingImage>>,
    paths: Option<Vec<MessagePath>>,
    message_id: Option<String>,
) -> Result<String, String> {
    let app_state = state.inner().clone();
    let text = text.trim().to_string();
    let images = images.unwrap_or_default();
    let paths = paths.unwrap_or_default();
    if text.is_empty() && images.is_empty() && paths.is_empty() {
        return Err("Message is empty".into());
    }

    // The chat's meta is enough to send: a message into a conversation whose
    // history is still loading is accepted at once, its row is written and
    // shown, and the turn itself waits for the rows it needs
    // (SyncEngine::ensure_complete at the top of a turn).
    let existing = match &chat_id {
        Some(id) => Some(
            state
                .store
                .head(id)?
                .filter(|head| !head.trashed)
                .ok_or_else(|| "Chat not found".to_string())?
                .meta,
        ),
        None => None,
    };
    if let Some(meta) = &existing {
        if let Some(name) = owned_elsewhere_meta(state.inner(), meta) {
            return Err(format!(
                "This sub-agent runs on {name}. Open its conversation there to continue it."
            ));
        }
    }

    // A command is not a message: the backend runs it and the window sees the
    // same events a turn would produce. /unknown is still plain text, so a
    // user who starts a sentence with a slash reaches the model as before.
    // These paths act on the whole conversation, so they load it.
    if let Some(call) = crate::slash::parse(&text) {
        if !images.is_empty() {
            return Err("A command cannot carry a picture. Send the picture with a message.".into());
        }
        if !paths.is_empty() {
            return Err(
                "A command cannot carry a file or folder. Send it with a message.".into(),
            );
        }
        let chat = match &chat_id {
            Some(id) => state.store.load(id)?,
            None => Chat::new(),
        };
        crate::slash::run(&app_state, &chat, call).await?;
        return Ok(chat.meta.id);
    }

    // Extension commands use the same composer slash surface, but live in the
    // sandboxed extension runtime and are only offered in advanced mode.
    if state.advanced_mode() {
        if let Some(call) = crate::slash::parse_extension(&text, &state.extensions.commands()) {
            if !images.is_empty() {
                return Err("A command cannot carry a picture. Send the picture with a message.".into());
            }
            if !paths.is_empty() {
                return Err("A command cannot carry a file or folder. Send it with a message.".into());
            }
            let meta = match &existing {
                Some(meta) => meta.clone(),
                None => {
                    let mut chat = Chat::new();
                    state.store.create(&mut chat)?;
                    chat.meta
                }
            };
            let result = state
                .extensions
                .run_command(&call.extension, &call.name, &call.args, &meta.id)?;
            let reply = match result {
                serde_json::Value::String(text) => text,
                serde_json::Value::Null => String::new(),
                other => other
                    .get("message")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| other.to_string()),
            };
            if !reply.trim().is_empty() {
                let mut message = Message::new("assistant", &reply, "complete");
                message.origin = Some(crate::devices::origin(state.inner()));
                state.store.append_message(&meta.id, &message)?;
                crate::turn::emit_done(state.inner(), &meta.id);
            }
            return Ok(meta.id);
        }
    }

    let mut message = Message::new("user", &text, "complete");
    // The window generates the row's id, so the message it draws the moment the
    // person presses send is the very row the backend stores and the turn
    // answers — no placeholder to swap out later.
    if let Some(id) = message_id
        .as_deref()
        .map(str::trim)
        .filter(|id| crate::store::is_safe_id(id))
    {
        message.id = id.to_string();
    }
    message.origin = Some(crate::devices::origin(state.inner()));
    let scoped = existing
        .as_ref()
        .map(|meta| meta.id.clone())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    message.attachments = state
        .store
        .save_incoming(&scoped, &images)?
        .into_iter()
        .map(|(attachment, _)| attachment)
        .collect();
    message.paths = paths;

    // A message typed while the agent is working steers the turn that is
    // running: it interrupts the step in flight (a model stream is cut, a
    // running script moves to the background) and the turn answers it next.
    // The steer writes the row itself, mid-turn; a turn that is busy but has
    // no inbox yet — it is still loading the conversation — keeps the row as
    // the next thing to answer.
    if let Some(meta) = &existing {
        if state.turns.is_busy(&meta.id)
            && crate::engine_turn::steer(state.inner(), &meta.id, message.clone())?
        {
            crate::turn::emit_done(state.inner(), &meta.id);
            return Ok(meta.id.clone());
        }
    }

    // What this window is showing rides on this message's turn, and only this
    // one. The desktop chat window sets no context, so it sends none — whatever
    // the last browser dock message was looking at is not this window's view.
    let context = state.chat_context();
    crate::session::send_to_chat(
        state.inner(),
        existing.as_ref().map(|meta| meta.id.as_str()),
        message,
        context.as_deref(),
    )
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
pub async fn regenerate(state: State<'_, Arc<AppState>>, chat_id: String) -> Result<(), String> {
    // Regenerate rewrites the end of the conversation: it acts on the whole
    // chat, so a chat whose history is still loading fetches it first.
    state.sync.ensure_complete(&chat_id).await?;
    let chat = state.store.load(&chat_id)?;
    if let Some(name) = owned_elsewhere(state.inner(), &chat) {
        return Err(format!(
            "This sub-agent runs on {name}. Regenerate on that machine."
        ));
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

    capture_window_context(state.inner(), &chat_id);
    turn::kick(state.inner().clone(), chat_id);
    Ok(())
}

/// Run (or carry on) a conversation's turn on another of the account's
/// machines. The chat is pushed to the account first so the host has a copy,
/// then the host is asked to start it; its live events come back over the
/// relay, which is why the caller subscribes to the chat.
#[tauri::command]
pub async fn start_turn_on(
    state: State<'_, Arc<AppState>>,
    device_id: String,
    chat_id: String,
) -> Result<(), String> {
    let _ = state.store.load(&chat_id)?;
    if device_id.trim().is_empty() || device_id == crate::devices::local_id(state.inner()) {
        capture_window_context(state.inner(), &chat_id);
        turn::kick(state.inner().clone(), chat_id);
        return Ok(());
    }
    // Give the account the last checkpoint this machine has before the other
    // host is asked to read the chat.
    if let Err(error) = state.sync.push_chats_now().await {
        crate::turn::trace(&format!("could not push before a hand-off: {error}"));
    }
    let from = crate::devices::local_id(state.inner());
    state
        .relay
        .rpc(
            &device_id,
            "turn.start",
            serde_json::json!({ "chatId": chat_id, "from": from }),
            Duration::from_secs(20),
        )
        .await
        .map(|_| ())
        .map_err(|failure| failure.message)
}

/// Continue an interrupted reply from the last round it finished: the rounds
/// that ran are already in the chat, so this adds the hidden frame telling the
/// model where it stopped and starts the turn again.
#[tauri::command]
pub fn continue_turn(state: State<'_, Arc<AppState>>, chat_id: String) -> Result<(), String> {
    let chat = state.store.load(&chat_id)?;
    if let Some(name) = owned_elsewhere(state.inner(), &chat) {
        return Err(format!(
            "This sub-agent runs on {name}. Continue it on that machine."
        ));
    }
    let context = state.chat_context();
    turn::continue_chat(state.inner(), &chat_id, context.as_deref())
}

#[tauri::command]
pub async fn edit_message(
    state: State<'_, Arc<AppState>>,
    chat_id: String,
    message_id: String,
    text: String,
) -> Result<(), String> {
    let text = text.trim().to_string();
    // Editing drops everything after the message: it acts on the whole chat.
    state.sync.ensure_complete(&chat_id).await?;
    let chat = state.store.load(&chat_id)?;
    // A message that is only a picture or a folder is still a message: editing
    // the words off it must not be refused, and must not lose what it points at.
    let attached = chat
        .messages
        .iter()
        .find(|m| m.id == message_id)
        .is_some_and(|m| !m.paths.is_empty() || !m.attachments.is_empty());
    if text.is_empty() && !attached {
        return Err("Message is empty".into());
    }
    if let Some(name) = owned_elsewhere(state.inner(), &chat) {
        return Err(format!(
            "This sub-agent runs on {name}. Edit its conversation on that machine."
        ));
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
        let kept = stored.messages[index].clone();
        stored.messages.truncate(index);
        let mut user = Message::new("user", &text, "complete");
        user.id = message_id.clone();
        user.origin = Some(crate::devices::origin(state.inner()));
        user.paths = kept.paths;
        user.attachments = kept.attachments;
        stored.messages.push(user);
        stored.meta.updated_at = now_ms();
    })?;
    if let Some(message) = failure {
        return Err(message);
    }
    state.sync.wake();

    capture_window_context(state.inner(), &chat_id);
    turn::kick(state.inner().clone(), chat_id);
    Ok(())
}

/// Stop the turn of a chat wherever its engine runs, and answer what the stop
/// got: `{ stopped, owner? }` (see `session::StopOutcome`). The stop is local
/// and immediate when this process is the one running it — the token is pulled
/// before anything is read, so the model stream ends and a running script moves
/// to the background at once. With no local stream the chat's lease decides:
/// another process holding it (another of the account's machines, or the
/// browser's host on this one) is sent `turn.stop` and its answer is awaited;
/// nothing running anywhere answers `stopped: false` so the window can clear
/// its spinner instead of spinning forever.
#[tauri::command]
pub async fn stop_stream(
    state: State<'_, Arc<AppState>>,
    chat_id: String,
) -> Result<StopOutcome, String> {
    let app = state.inner().clone();
    if crate::session::stop_chat_turn(&app, &chat_id) {
        return Ok(StopOutcome {
            stopped: true,
            owner: None,
        });
    }
    let chat = app.store.load(&chat_id)?;
    if let Some(device) = chat
        .meta
        .device_id
        .as_deref()
        .filter(|id| !id.is_empty() && *id != crate::devices::local_id(&app))
    {
        if chat.meta.agent.is_some() {
            let target = device.to_string();
            let id = chat_id.clone();
            crate::rt::spawn(async move {
                let _ = crate::session::remote_rpc(
                    &app,
                    &target,
                    "agent.stop",
                    serde_json::json!({ "id": id }),
                    Duration::from_secs(20),
                )
                .await;
            });
            // The child runs on that machine and the call is off this one, so
            // this answer cannot know when its stream ends. Report it stopped,
            // as before: the window keeps its spinner until the turn itself
            // settles, the only signal that can say it ended.
            return Ok(StopOutcome {
                stopped: true,
                owner: None,
            });
        }
    }
    crate::session::stop_turn(&app, &chat_id).await
}

/// The process that holds a chat's turn: the lease's device and, when the
/// lease names one, its process instance.
#[derive(Clone, Debug, PartialEq, Eq)]
struct TurnOwner {
    device: String,
    /// A lease from an older client has none and is reached by its device id
    /// alone.
    instance: Option<String>,
}

fn lease_owner(lease: &crate::lease::Lease) -> TurnOwner {
    TurnOwner {
        device: lease.owner_device.clone(),
        instance: lease
            .owner_instance
            .as_deref()
            .map(str::trim)
            .filter(|instance| !instance.is_empty())
            .map(str::to_string),
    }
}

/// Where `list_jobs` answers from.
#[derive(Clone, Debug, PartialEq, Eq)]
enum JobsListSource {
    /// This process's own board is the truth: it has jobs of its own for the
    /// chat, is running the chat's turn, or holds the chat's lease itself.
    Local,
    /// A live lease is held by another process: ask it over the relay.
    Owner(TurnOwner),
    /// No live lease anywhere: leave the list the window learned from the
    /// `jobs` stream events alone.
    Unchanged,
}

/// The rule for `list_jobs`, without any I/O:
/// - this process has jobs of its own for the chat, or is running the chat's
///   turn -> `Local`;
/// - a live lease held here -> `Local` (the owner of the turn, board empty or
///   not, is the truth);
/// - a live lease held by another process -> `Owner`;
/// - no live lease -> `Unchanged`, so the window keeps the list it learned
///   from the `jobs` stream events instead of overwriting it with this
///   process's empty board.
fn list_source(
    local_non_empty: bool,
    busy: bool,
    lease: Option<&crate::lease::Lease>,
    owned_here: bool,
) -> JobsListSource {
    if local_non_empty || busy {
        return JobsListSource::Local;
    }
    match lease {
        Some(lease) if lease.live && owned_here => JobsListSource::Local,
        Some(lease) if lease.live => JobsListSource::Owner(lease_owner(lease)),
        _ => JobsListSource::Unchanged,
    }
}

/// The lease half of `stop_job` and `stop_all_jobs`: after this process's own
/// board had nothing to stop, is there a live lease held by another process
/// whose board should be asked? A lease owned here (or not live, or absent) has
/// nobody to ask.
fn owner_to_ask(lease: Option<&crate::lease::Lease>, owned_here: bool) -> Option<TurnOwner> {
    match lease {
        Some(lease) if lease.live && !owned_here => Some(lease_owner(lease)),
        _ => None,
    }
}

/// One RPC to the process that holds a chat's turn. The lease names the owner
/// process by its instance when it has one (Hook's window and Hook Browser's
/// host share one computer's device id): the relay then delivers the call to
/// that exact process. A lease from an older client, with no instance, falls
/// back to the device-addressed call.
async fn owner_rpc(
    state: &Arc<AppState>,
    owner: &TurnOwner,
    method: &str,
    params: serde_json::Value,
    timeout: Duration,
) -> Result<serde_json::Value, String> {
    match owner.instance.as_deref() {
        Some(instance) => state
            .relay
            .rpc_to(&owner.device, instance, method, params, timeout)
            .await
            .map_err(|failure| failure.message),
        None => crate::session::remote_rpc(state, &owner.device, method, params, timeout).await,
    }
}

/// The owner's `jobs.list` answer as the window's rows. A malformed answer is
/// an error sentence, not a silent empty list that would wipe the panel.
fn jobs_from_answer(answer: &serde_json::Value) -> Result<Vec<crate::jobs::JobView>, String> {
    let Some(jobs) = answer.get("jobs") else {
        return Err("The process running this chat answered the job list without any jobs.".into());
    };
    serde_json::from_value::<Vec<crate::jobs::JobView>>(jobs.clone()).map_err(|error| {
        format!(
            "The process running this chat answered the job list in a form this window could not read: {error}"
        )
    })
}

fn stopped_from_answer(answer: &serde_json::Value) -> bool {
    answer
        .get("stopped")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false)
}

fn stopped_count_from_answer(answer: &serde_json::Value) -> usize {
    answer
        .get("stopped")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0) as usize
}

/// The background jobs of a chat as the panel draws them: oldest first, with
/// what each one is and whether it is still running.
///
/// `None` means nobody here can say: no job lives in this process and no live
/// lease names another owner, so the window keeps the list it learned from the
/// `jobs` stream events instead of overwriting it with this process's empty
/// board. When the chat's turn runs in another process (Hook Browser's host
/// while Hook's window watches the chat), that process — the lease owner — is
/// asked over the relay.
#[tauri::command]
pub async fn list_jobs(
    state: State<'_, Arc<AppState>>,
    chat_id: String,
) -> Result<Option<Vec<crate::jobs::JobView>>, String> {
    list_jobs_for(state.inner(), &chat_id).await
}

async fn list_jobs_for(
    state: &Arc<AppState>,
    chat_id: &str,
) -> Result<Option<Vec<crate::jobs::JobView>>, String> {
    let local = state.jobs.views(chat_id);
    let busy = state.turns.is_busy(chat_id);
    let lease = if local.is_empty() && !busy {
        crate::lease::current(state, chat_id).await
    } else {
        None
    };
    let owned_here = lease
        .as_ref()
        .map(|lease| lease.owned_here(state))
        .unwrap_or(false);
    match list_source(!local.is_empty(), busy, lease.as_ref(), owned_here) {
        JobsListSource::Local => Ok(Some(local)),
        JobsListSource::Owner(owner) => {
            let answer = owner_rpc(
                state,
                &owner,
                "jobs.list",
                serde_json::json!({ "chatId": chat_id }),
                Duration::from_secs(10),
            )
            .await?;
            Ok(Some(jobs_from_answer(&answer)?))
        }
        JobsListSource::Unchanged => Ok(None),
    }
}

/// Stop one background job (the panel's Stop on a row). True when the job was
/// there to be told; its status becomes stopped when the script ends.
///
/// The job may belong to the process that owns the chat's turn rather than to
/// this one: with a chat id and a live lease held elsewhere, the owner is asked
/// over the relay. `chat_id` is optional so an older window's `{ jobId }` call
/// still stops a local job.
#[tauri::command]
pub async fn stop_job(
    state: State<'_, Arc<AppState>>,
    job_id: String,
    chat_id: Option<String>,
) -> Result<bool, String> {
    stop_job_for(state.inner(), &job_id, chat_id.as_deref()).await
}

async fn stop_job_for(
    state: &Arc<AppState>,
    job_id: &str,
    chat_id: Option<&str>,
) -> Result<bool, String> {
    if crate::jobs::stop(state, chat_id, job_id) {
        return Ok(true);
    }
    let Some(chat_id) = chat_id.map(str::trim).filter(|chat| !chat.is_empty()) else {
        return Ok(false);
    };
    let Some(lease) = crate::lease::current(state, chat_id).await else {
        return Ok(false);
    };
    let owned_here = lease.owned_here(state);
    let Some(owner) = owner_to_ask(Some(&lease), owned_here) else {
        return Ok(false);
    };
    let answer = owner_rpc(
        state,
        &owner,
        "jobs.stop",
        serde_json::json!({ "chatId": chat_id, "jobId": job_id }),
        Duration::from_secs(10),
    )
    .await?;
    Ok(stopped_from_answer(&answer))
}

/// Stop every running background job of a conversation (the panel's Stop all).
/// Returns how many were still running. When the chat's turn runs in another
/// process, the owner is asked over the relay.
#[tauri::command]
pub async fn stop_all_jobs(
    state: State<'_, Arc<AppState>>,
    chat_id: String,
) -> Result<usize, String> {
    stop_all_jobs_for(state.inner(), &chat_id).await
}

async fn stop_all_jobs_for(state: &Arc<AppState>, chat_id: &str) -> Result<usize, String> {
    let local = crate::jobs::stop_all(state, chat_id);
    if local > 0 {
        return Ok(local);
    }
    let Some(lease) = crate::lease::current(state, chat_id).await else {
        return Ok(0);
    };
    let owned_here = lease.owned_here(state);
    let Some(owner) = owner_to_ask(Some(&lease), owned_here) else {
        return Ok(0);
    };
    let answer = owner_rpc(
        state,
        &owner,
        "jobs.stopAll",
        serde_json::json!({ "chatId": chat_id }),
        Duration::from_secs(10),
    )
    .await?;
    Ok(stopped_count_from_answer(&answer))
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
    if let Some(device) = chat
        .meta
        .device_id
        .as_deref()
        .filter(|id| !id.is_empty() && *id != crate::devices::local_id(state.inner()))
    {
        crate::session::remote_rpc(
            state.inner(),
            device,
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
    if let Some(device) = chat
        .meta
        .device_id
        .as_deref()
        .filter(|id| !id.is_empty() && *id != crate::devices::local_id(state.inner()))
    {
        crate::session::remote_rpc(
            state.inner(),
            device,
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
        return Err(format!("{} cannot run agents.", device.name));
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


#[tauri::command]
pub fn get_settings(state: State<'_, Arc<AppState>>) -> Result<SettingsView, String> {
    Ok(settings_view(&state))
}

/// Wait for account providers before deciding whether first-run setup needs a key.
/// Credentials stay in the backend; the renderer receives the ordinary settings view.
#[tauri::command]
pub async fn onboarding_settings(state: State<'_, Arc<AppState>>) -> Result<SettingsView, String> {
    tokio::time::timeout(std::time::Duration::from_secs(20), state.sync.refresh_providers())
        .await
        .map_err(|_| "Loading your providers took too long. Try again, or connect a provider yourself.".to_string())??;
    Ok(settings_view(&state))
}

/// The commands the composer may offer. Empty unless advanced mode is on, so a
/// simple-mode window never shows a menu it cannot use; `send_message` refuses
/// them independently.
#[tauri::command]
pub fn slash_commands(state: State<'_, Arc<AppState>>) -> Vec<crate::slash::CommandView> {
    let mut commands = crate::slash::list(state.advanced_mode());
    if state.advanced_mode() {
        commands.extend(state.extensions.commands().into_iter().map(|(_, command)| crate::slash::CommandView {
            name: command.name,
            summary: command.description,
            usage: command.usage,
            scope: "any".to_string(),
        }));
    }
    commands
}

#[tauri::command]
pub fn install_extension(
    state: State<'_, Arc<AppState>>,
    path: String,
) -> Result<SettingsView, String> {
    state.extensions.install(&path)?;
    Ok(settings_view(&state))
}

#[tauri::command]
pub fn set_extension_enabled(
    state: State<'_, Arc<AppState>>,
    id: String,
    enabled: bool,
) -> Result<SettingsView, String> {
    state.extensions.set_enabled(&id, enabled)?;
    Ok(settings_view(&state))
}

#[tauri::command]
pub fn remove_extension(
    state: State<'_, Arc<AppState>>,
    id: String,
) -> Result<SettingsView, String> {
    state.extensions.remove(&id)?;
    Ok(settings_view(&state))
}

#[tauri::command]
pub fn set_extension_setting(
    state: State<'_, Arc<AppState>>,
    id: String,
    key: String,
    value: serde_json::Value,
) -> Result<SettingsView, String> {
    state.extensions.set_setting(&id, &key, value)?;
    Ok(settings_view(&state))
}

#[tauri::command]
pub async fn pick_extension_source(
    app: AppHandle,
    kind: Option<String>,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let archive = matches!(kind.as_deref(), Some("archive"));
    let (tx, rx) = tokio::sync::oneshot::channel();
    let dialog = app.dialog().file().set_title(if archive {
        "Choose a Hook extension .zip"
    } else {
        "Choose a Hook extension folder"
    });
    if archive {
        dialog.add_filter("Hook extension", &["zip"]).pick_files(move |chosen| {
            let _ = tx.send(chosen);
        });
    } else {
        #[cfg(any(target_os = "android", target_os = "ios"))]
        {
            let _ = dialog;
            return Err("A phone cannot pick an extension folder.".to_string());
        }
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        dialog.pick_folders(move |chosen| {
            let _ = tx.send(chosen);
        });
    }
    let chosen = rx.await.map_err(|e| e.to_string())?.unwrap_or_default();
    Ok(chosen.into_iter().next().map(|path| path.to_string()))
}

/// Pick a ChatGPT or Claude export file for Settings › Data & Sync.
#[tauri::command]
pub async fn pick_import_file(
    app: AppHandle,
    vendor: Option<String>,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let title = match vendor.as_deref() {
        Some("claude") => "Choose the Claude export you downloaded",
        _ => "Choose the export you downloaded",
    };
    app.dialog()
        .file()
        .set_title(title)
        .add_filter("Conversation export", &["zip", "json"])
        .pick_files(move |chosen| {
            let _ = tx.send(chosen);
        });
    let chosen = rx.await.map_err(|e| e.to_string())?.unwrap_or_default();
    Ok(chosen
        .into_iter()
        .next()
        .map(|path| path.to_string()))
}

/// Pick a folder for this product's projects from a native settings page.
///
/// A phone has no project folder, and the mobile dialog plugin has no folder
/// picker to call: the command is compiled for every product, so it answers
/// the same refusal on a phone that the extension folder picker does.
#[tauri::command]
pub async fn pick_folder(
    app: AppHandle,
    title: Option<String>,
) -> Result<Option<String>, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, title);
        return Err("A phone has no project folder to choose.".to_string());
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        use tauri_plugin_dialog::DialogExt;
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.dialog()
            .file()
            .set_title(title.as_deref().unwrap_or("Choose a folder for your projects"))
            .pick_folders(move |chosen| {
                let _ = tx.send(chosen);
            });
        let chosen = rx.await.map_err(|e| e.to_string())?.unwrap_or_default();
        Ok(chosen
            .into_iter()
            .next()
            .map(|path| path.to_string()))
    }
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
    preferences::set_advanced_mode(state.inner(), enabled).await?;
    Ok(settings_view(&state))
}
/// This product's palette. It is device-local, not account state: a dark
/// window on one computer does not turn the phone dark.
#[tauri::command]
pub fn set_theme(state: State<'_, Arc<AppState>>, theme: String) -> Result<SettingsView, String> {
    preferences::set_theme(state.inner(), &theme)?;
    Ok(settings_view(&state))
}

/// Share anonymous usage analytics with Hook, or stop sending them from this
/// product. Device-local and available with or without an account.
#[tauri::command]
pub fn set_analytics_enabled(
    state: State<'_, Arc<AppState>>,
    enabled: bool,
) -> Result<SettingsView, String> {
    preferences::set_analytics_enabled(state.inner(), enabled)?;
    Ok(settings_view(&state))
}

/// One fixed analytics event chosen by the window: onboarding, provider setup,
/// or a phone's Google sheet closed before the exchange. The kind and
/// optional detail are checked against the closed lists; an unknown one is
/// dropped without an error.
#[tauri::command]
pub fn track_event(
    state: State<'_, Arc<AppState>>,
    kind: String,
    detail: Option<String>,
) {
    crate::analytics::track_detail(state.inner(), &kind, detail.as_deref());
}
/// How long conversations are folded: automatically or not, at what share of the
/// window, and whether the agent may fold its own context.
///
/// All three are one preference and travel together, because they only make
/// sense as a set: a threshold with auto-compaction off is a number nothing
/// reads. They are account state, so the phone folds a conversation the way the
/// computer did; `settings.json` is the fallback for a signed-out window and the
/// cache the account check keeps in step.
#[tauri::command]
pub async fn set_compaction(
    state: State<'_, Arc<AppState>>,
    auto: bool,
    at_percent: u8,
    self_compact: bool,
) -> Result<SettingsView, String> {
    preferences::set_compaction(state.inner(), auto, at_percent, self_compact).await?;
    Ok(settings_view(&state))
}
/// Save the user's own model endpoint for this product.
///
/// The key is stored in this product's `settings.json` and sent only to the
/// endpoint it names. A paid account with cloud sync on also gets one encrypted
/// copy on the account, so the phone and Workspace can use it without the key
/// being typed again; with sync off it never leaves this computer. A free
/// account that sets one may run the agent there and is not metered by Hook.
#[tauri::command]
pub fn set_custom_provider(
    state: State<'_, Arc<AppState>>,
    base_url: String,
    api_key: Option<String>,
    model: String,
) -> Result<SettingsView, String> {
    preferences::set_custom_provider(state.inner(), &base_url, api_key.as_deref(), &model)?;
    Ok(settings_view(&state))
}
#[tauri::command]
pub fn clear_custom_provider(state: State<'_, Arc<AppState>>) -> Result<SettingsView, String> {
    preferences::clear_custom_provider(state.inner())?;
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
    preferences::custom_models(
        state.inner(),
        base_url.as_deref(),
        api_key.as_deref(),
        provider_id.as_deref(),
    )
    .await
}
/// Other tools on this computer whose provider keys can be imported with a click.
#[tauri::command]
pub async fn provider_imports() -> Vec<crate::provider_import::ProviderImport> {
    crate::provider_import::scan().await
}

/// Begin "Connect with OpenRouter". The window opens `url`; a loopback flow is
/// polled and a headless one is finished with `provider_openrouter_complete`.
#[tauri::command]
pub async fn provider_openrouter_start(
    headless: Option<bool>,
) -> Result<crate::provider_oauth::OpenRouterStart, String> {
    crate::provider_oauth::start(headless.unwrap_or(false)).await
}

/// Where a loopback OpenRouter sign-in stands: pending, done with a key, or failed.
#[tauri::command]
pub fn provider_openrouter_poll(flow_id: String) -> crate::provider_oauth::OpenRouterPoll {
    crate::provider_oauth::poll(&flow_id)
}

/// Exchange the code OpenRouter showed (headless flow) for an API key.
#[tauri::command]
pub async fn provider_openrouter_complete(flow_id: String, code: String) -> Result<String, String> {
    crate::provider_oauth::complete(&flow_id, &code).await
}

#[tauri::command]
pub fn provider_openrouter_cancel(flow_id: String) {
    crate::provider_oauth::cancel(&flow_id);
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
    crate::session::save_chat_model(state.inner(), &chat_id, model)
}

/// The thinking level this conversation asks for, or `None` for the model's own
/// default.
///
/// `chat_id` is `None` while a new chat is still being written: the choice then
/// becomes this computer's default, which is what the new chat starts from. The
/// same pick therefore means "this conversation" and "the next one" — the model
/// control's one habit, on a level rather than a name. `None` clears the choice.
#[tauri::command]
pub fn set_chat_thinking(
    state: State<'_, Arc<AppState>>,
    chat_id: Option<String>,
    thinking: Option<String>,
) -> Result<Option<crate::store::ChatMeta>, String> {
    let chosen = thinking
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty());
    if let Some(ref value) = chosen {
        if value.len() > 32
            || !value
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
        {
            return Err("A thinking level is one word, such as `high`.".into());
        }
    }
    let updated = match chat_id.as_deref() {
        Some(chat_id) => {
            let loaded = state.store.load(chat_id)?;
            if let Some(name) = owned_elsewhere(state.inner(), &loaded) {
                return Err(format!(
                    "This sub-agent runs on {name}. Change its thinking on that machine."
                ));
            }
            Some(
                state
                    .store
                    .update(chat_id, |chat| {
                        chat.meta.thinking = chosen.clone();
                    })?
                    .meta,
            )
        }
        None => None,
    };
    state.settings.set_thinking(chosen.as_deref())?;
    crate::analytics::track(state.inner(), "thinking_chosen");
    Ok(updated)
}

/// The thinking levels the chat's model publishes, or `None` when its card says
/// nothing about them.
///
/// Never fails on purpose: a signed-out window or an endpoint without `/models`
/// leaves the picker with the standard names, and a level the provider refuses is
/// no worse than a list the app invented. The model asked about is the one the
/// next request would name — the conversation's own, else this computer's.
#[tauri::command]
pub async fn thinking_levels(
    state: State<'_, Arc<AppState>>,
    chat_id: Option<String>,
) -> Result<Option<Vec<String>>, String> {
    let chosen = match chat_id.as_deref() {
        Some(id) => state.model_for(id),
        None => state.settings.model(),
    };
    let providers = state.settings.providers();
    let target = match crate::provider::ProviderTarget::resolve_for(
        &state.cfg,
        &providers,
        state.auth.token(),
        chosen.as_deref(),
    ) {
        Ok(target) => target,
        Err(_) => return Ok(None),
    };
    Ok(crate::provider::thinking_levels(&target.cfg, &target.token, target.byok).await)
}

/// The model every new chat and every sub-agent starts with.
#[tauri::command]
pub fn set_model(
    state: State<'_, Arc<AppState>>,
    model: Option<String>,
) -> Result<SettingsView, String> {
    state.settings.set_model(model.as_deref())?;
    crate::analytics::track(state.inner(), "model_chosen");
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
    preferences::credits_balance(state.inner()).await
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
    preferences::save_provider(
        state.inner(),
        id.as_deref(),
        &name,
        &base_url,
        api_key.as_deref(),
        &model,
        models.unwrap_or_default(),
    )?;
    Ok(settings_view(&state))
}
/// Forget one of the user's own endpoints. Chats that named it fall back to
/// the default rather than failing every turn.
#[tauri::command]
pub fn delete_provider(
    state: State<'_, Arc<AppState>>,
    id: String,
) -> Result<SettingsView, String> {
    preferences::delete_provider(state.inner(), &id)?;
    Ok(settings_view(&state))
}
/// Ask one of the user's endpoints which models it offers.
#[tauri::command]
pub async fn provider_models(
    state: State<'_, Arc<AppState>>,
    id: String,
) -> Result<Vec<String>, String> {
    preferences::provider_models(state.inner(), &id).await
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
    preferences::set_cloud_sync(state.inner(), enabled).await?;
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
    use super::{
        copy_image, drop_last_reply, jobs_from_answer, list_jobs_for, list_source, owner_to_ask,
        stop_all_jobs_for, stop_job_for, stopped_count_from_answer, stopped_from_answer,
        JobsListSource, TurnOwner,
    };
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

    fn lease_of(device: &str, instance: Option<&str>, live: bool) -> crate::lease::Lease {
        crate::lease::Lease {
            chat_id: "chat-a".into(),
            owner_device: device.into(),
            owner_instance: instance.map(str::to_string),
            epoch: 1,
            expires_at: 0,
            live,
        }
    }

    #[test]
    fn a_job_list_answers_locally_when_this_process_has_or_runs_the_chat() {
        // Local jobs or a running turn win without asking the relay.
        assert_eq!(list_source(true, false, None, false), JobsListSource::Local);
        assert_eq!(list_source(false, true, None, false), JobsListSource::Local);
        // A live lease owned here is this process: its board is the truth even
        // when empty.
        let mine = lease_of("this-device", Some("instance-a"), true);
        assert_eq!(
            list_source(false, false, Some(&mine), true),
            JobsListSource::Local
        );
        // A live lease held elsewhere is asked over the relay, instance and all.
        let other = lease_of("device-other", Some("instance-b"), true);
        assert_eq!(
            list_source(false, false, Some(&other), false),
            JobsListSource::Owner(TurnOwner {
                device: "device-other".into(),
                instance: Some("instance-b".into()),
            })
        );
        // Another process of this same computer: same device id, other instance.
        let sibling = lease_of("this-device", Some("instance-b"), true);
        assert_eq!(
            list_source(false, false, Some(&sibling), false),
            JobsListSource::Owner(TurnOwner {
                device: "this-device".into(),
                instance: Some("instance-b".into()),
            })
        );
        // An older lease without an instance asks the device; a blank one too.
        let legacy = lease_of("device-other", None, true);
        assert_eq!(
            list_source(false, false, Some(&legacy), false),
            JobsListSource::Owner(TurnOwner {
                device: "device-other".into(),
                instance: None,
            })
        );
        let blank = lease_of("device-other", Some("  "), true);
        assert_eq!(
            list_source(false, false, Some(&blank), false),
            JobsListSource::Owner(TurnOwner {
                device: "device-other".into(),
                instance: None,
            })
        );
        // No live lease: leave the window's mirrored list alone.
        let dead = lease_of("device-other", Some("instance-b"), false);
        assert_eq!(
            list_source(false, false, Some(&dead), false),
            JobsListSource::Unchanged
        );
        assert_eq!(list_source(false, false, None, false), JobsListSource::Unchanged);
    }

    #[test]
    fn a_job_stop_asks_the_owner_only_for_a_live_lease_held_elsewhere() {
        let other = lease_of("device-other", Some("instance-b"), true);
        assert_eq!(
            owner_to_ask(Some(&other), false),
            Some(TurnOwner {
                device: "device-other".into(),
                instance: Some("instance-b".into()),
            })
        );
        let mine = lease_of("this-device", Some("instance-a"), true);
        assert_eq!(
            owner_to_ask(Some(&mine), true),
            None,
            "owned here: nothing to ask"
        );
        let dead = lease_of("device-other", None, false);
        assert_eq!(owner_to_ask(Some(&dead), false), None, "not live");
        assert_eq!(owner_to_ask(None, false), None);
    }

    fn answer(jobs: serde_json::Value) -> serde_json::Value {
        serde_json::json!({ "chatId": "chat-a", "jobs": jobs })
    }

    #[test]
    fn the_owners_job_list_answer_parses_back_into_job_views() {
        let state = crate::state::test_state("jobs-parse");
        let (id, _stop) = crate::jobs::add_test_job(&state, "chat-a", "Checking", true);
        let rows = serde_json::to_value(state.jobs.views("chat-a")).unwrap();
        let parsed = jobs_from_answer(&answer(rows)).expect("a valid answer parses");
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].id, id);
        assert_eq!(parsed[0].chat_id, "chat-a");
        assert_eq!(parsed[0].status, "running");
        assert_eq!(parsed[0].title, "Checking");

        // A malformed answer is an error sentence, never an empty list.
        let missing = jobs_from_answer(&serde_json::json!({ "chatId": "chat-a" })).unwrap_err();
        assert!(missing.contains("job list"), "{missing}");
        let wrong = jobs_from_answer(&answer(serde_json::json!("not jobs"))).unwrap_err();
        assert!(wrong.contains("could not read"), "{wrong}");
        let wrong_row = jobs_from_answer(&answer(serde_json::json!([{ "id": 1 }]))).unwrap_err();
        assert!(wrong_row.contains("could not read"), "{wrong_row}");
    }

    #[test]
    fn the_owners_stop_answers_read_their_fields() {
        assert!(stopped_from_answer(&serde_json::json!({ "stopped": true })));
        assert!(!stopped_from_answer(&serde_json::json!({ "stopped": false })));
        assert!(!stopped_from_answer(&serde_json::json!({})));
        assert_eq!(
            stopped_count_from_answer(&serde_json::json!({ "stopped": 3 })),
            3
        );
        assert_eq!(stopped_count_from_answer(&serde_json::json!({})), 0);
        assert_eq!(
            stopped_count_from_answer(&serde_json::json!({ "stopped": true })),
            0
        );
    }

    #[tokio::test]
    async fn the_job_commands_answer_locally_without_a_relay() {
        let state = crate::state::test_state("jobs-commands");
        let (id, stop) = crate::jobs::add_test_job(&state, "chat-a", "One", true);
        let (_done_id, done) = crate::jobs::add_test_job(&state, "chat-a", "Done", false);

        // Local jobs are listed from this process's own board.
        let listed = list_jobs_for(&state, "chat-a")
            .await
            .unwrap()
            .expect("a local list");
        assert_eq!(listed.len(), 2);
        assert!(
            listed.iter().any(|view| view.id == id),
            "the local job is in the list"
        );

        // A running turn makes this process the owner: its board answers even
        // with no jobs of its own.
        assert!(state.turns.begin("chat-busy"));
        let busy = list_jobs_for(&state, "chat-busy")
            .await
            .unwrap()
            .expect("the owner answers even with an empty board");
        assert!(busy.is_empty());

        // With nothing local, not busy, and no live lease (test_state has no
        // relay), nobody can say: the window keeps the mirrored list.
        assert!(list_jobs_for(&state, "chat-idle").await.unwrap().is_none());

        // Stopping one job is local; another chat's id does not stop it; an
        // unknown job is false; an old window without a chat id still stops it.
        assert!(!stop_job_for(&state, &id, Some("chat-b")).await.unwrap());
        assert!(!stop.is_cancelled());
        assert!(stop_job_for(&state, &id, Some("chat-a")).await.unwrap());
        assert!(stop.is_cancelled());
        assert!(!stop_job_for(&state, "job_nope", Some("chat-a")).await.unwrap());
        assert!(!stop_job_for(&state, "job_nope", None).await.unwrap());
        let (id2, stop2) = crate::jobs::add_test_job(&state, "chat-c", "Two", true);
        assert!(stop_job_for(&state, &id2, None).await.unwrap());
        assert!(stop2.is_cancelled());

        // Stop all counts only the chat's running jobs; an idle chat with none
        // answers zero and leaves the finished job alone.
        let (_id3, stop3) = crate::jobs::add_test_job(&state, "chat-d", "Three", true);
        assert_eq!(stop_all_jobs_for(&state, "chat-d").await.unwrap(), 1);
        assert!(stop3.is_cancelled());
        assert!(!done.is_cancelled());
        assert_eq!(stop_all_jobs_for(&state, "chat-none").await.unwrap(), 0);
    }
}

#[tauri::command]
pub fn open_path(path: String) -> Result<(), String> {
    tauri_plugin_opener::reveal_item_in_dir(&path).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn agents_overview(state: State<'_, Arc<AppState>>) -> crate::subagents::Overview {
    crate::subagents::overview(state.inner())
}

/// One sub-agent's thinking, narration and tool calls, for the advanced
/// inspector. Read-only: the child's own conversation is the place to steer it.
#[tauri::command]
pub fn agent_transcript(
    state: State<'_, Arc<AppState>>,
    agent_id: String,
) -> Result<crate::subagents::AgentTranscript, String> {
    crate::subagents::transcript(state.inner(), &agent_id)
}

/// The Stop button on the task board: stop every live sub-agent of this
/// conversation and hand back the fresh overview so the UI does not have to
/// wait for the next event.
#[tauri::command]
pub fn stop_chat_agents(
    state: State<'_, Arc<AppState>>,
    chat_id: String,
) -> Result<crate::subagents::Overview, String> {
    crate::subagents::stop_for_parent(state.inner(), &chat_id);
    Ok(crate::subagents::overview(state.inner()))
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
