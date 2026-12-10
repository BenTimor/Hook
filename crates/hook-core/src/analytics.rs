//! The few facts product decisions need that the model proxy cannot see.
//!
//! `usage_events` on the server records every request that comes through
//! hookcode.io. A user who brings their own endpoint never appears there, and
//! neither does the free limit refusing a turn or the cloud-sync switch being
//! flipped. Those are reported as one of a small, fixed set of kinds — never a
//! message, a path, an endpoint or a key.
//!
//! Reporting is best effort and silent: a dropped event must never interrupt a
//! conversation, and a local preview build must not call hookcode.io at all.

use crate::state::AppState;

/// The kinds `server/events.mjs` accepts. Kept here as well so a typo in a call
/// site is caught by `hook-core`'s own tests rather than silently stored.
pub const KINDS: [&str; 9] = [
    "byok_saved",
    "byok_removed",
    "byok_turn",
    "byok_models_loaded",
    "model_chosen",
    "quota_blocked",
    "coding_blocked_free",
    "sync_enabled",
    "sync_disabled",
];

pub fn track(state: &AppState, kind: &str) {
    if !KINDS.contains(&kind) {
        // Reporting must never panic, even in a debug build: synchronous IPC
        // commands cannot unwind through the window's native callback. Tests
        // below catch missing registrations without taking a user's chat down.
        return;
    }
    if !state.auth.required() {
        return;
    }
    let Some(token) = state.auth.token() else {
        return;
    };
    let base = state.cfg.auth.base_url.trim_end_matches('/').to_string();
    let product = state.product.slug();
    let version = crate::version::current().to_string();
    let kind = kind.to_string();
    // `rt::spawn` on purpose: this is called from synchronous commands (a sent
    // message), where a bare `tokio::spawn` has no reactor and panics the
    // window. `Handle::spawn` does not need one.
    crate::rt::spawn(async move {
        let Ok(client) = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(5))
            .timeout(std::time::Duration::from_secs(8))
            .build()
        else {
            return;
        };
        let _ = client
            .post(format!("{base}/api/events"))
            .bearer_auth(token)
            .header("x-hook-app-version", version)
            .json(&serde_json::json!({ "kind": kind, "product": product }))
            .send()
            .await;
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_kind_is_one_the_server_accepts() {
        let server = include_str!("../../../server/events.mjs");
        let registry = server
            .split_once("const KINDS = new Set([")
            .expect("the server's event registry")
            .1
            .split_once("]);")
            .unwrap()
            .0;
        let quoted = regex::Regex::new(r#"(?m)^\s*"([a-z_]+)",?\s*$"#).unwrap();
        let server_kinds: std::collections::BTreeSet<_> = quoted
            .captures_iter(registry)
            .map(|capture| capture[1].to_string())
            .collect();
        assert_eq!(
            KINDS.into_iter()
                .map(str::to_string)
                .collect::<std::collections::BTreeSet<_>>(),
            server_kinds,
        );
    }

    #[test]
    fn every_reported_kind_is_registered() {
        // Inspect call sites too: comparing the two registries alone missed
        // `set_chat_model` reporting model_chosen while both lists omitted it.
        let calls = regex::Regex::new(r"(?s)analytics::track\((.*?)\);").unwrap();
        let quoted = regex::Regex::new(r#""([a-z_]+)""#).unwrap();
        let source_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut checked = 0;
        for entry in std::fs::read_dir(source_dir).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("rs") {
                continue;
            }
            let source = std::fs::read_to_string(&path).unwrap();
            for call in calls.captures_iter(&source) {
                for kind in quoted.captures_iter(&call[1]) {
                    assert!(
                        KINDS.contains(&&kind[1]),
                        "unregistered event {} in {}",
                        &kind[1],
                        path.display(),
                    );
                    checked += 1;
                }
            }
        }
        assert!(checked > 0, "analytics call sites must be checked");
    }
}
