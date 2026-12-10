//! The phone's native shell: Android keyboard insets and direct photo sources.
//! Only the phone registers it. `pick_images` returns bounded, oriented images
//! for a draft, never uploads them or requests access to the whole library.

use tauri::{plugin::TauriPlugin, Runtime};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_mobile_shell);

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("mobile-shell")
        .setup(|_app, _api| {
            // Nothing on the Android side scans for `@TauriPlugin`; the class
            // has to be named here or the Kotlin is never instantiated.
            #[cfg(target_os = "android")]
            _api.register_android_plugin("app.hook.mobileshell", "MobileShellPlugin")
                .map_err(|error| -> Box<dyn std::error::Error> {
                    format!("Could not register the mobile shell: {error:?}").into()
                })?;
            #[cfg(target_os = "ios")]
            _api.register_ios_plugin(init_plugin_mobile_shell)?;
            Ok(())
        })
        .build()
}
