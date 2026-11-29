//! The Hook Workspace desktop shell.
//!
//! It links the same `hook-core` as the chat app: the account, the synced
//! chats, the coding agents and the assistant turn are the same code. The
//! difference is the window (its own `tauri.conf.json`), the UI, and the fact
//! that this product has no preview panel — `Capabilities::workspace()` tells
//! the chat agent so.

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    hook_core::builder(
        hook_core::Product::Workspace,
        hook_core::Capabilities::workspace(),
        env!("CARGO_PKG_VERSION"),
    )
    .build(tauri::generate_context!())
    .expect("error while building Hook Workspace")
    .run(|app, event| {
        // The macOS Dock icon brings a hidden window back. The window is not
        // hidden to a tray here - closing it quits - but the system still sends
        // the reopen event, and a window that exists but is not visible would
        // otherwise stay that way.
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen {
            has_visible_windows,
            ..
        } = &event
        {
            if !has_visible_windows {
                use tauri::Manager;
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
        }

        if matches!(
            event,
            tauri::RunEvent::Exit | tauri::RunEvent::ExitRequested { .. }
        ) {
            hook_core::on_exit(app);
        }
    });
}
