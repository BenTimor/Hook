//! The few facts product decisions need that the model proxy cannot see.
//!
//! `usage_events` on the server records every request that comes through
//! hookcode.io. A user who brings their own endpoint never appears there, and
//! neither does the free limit refusing a turn or the cloud-sync switch being
//! flipped. Those are reported as one of a small, fixed set of kinds — never a
//! message, a path, an endpoint or a key.
//!
//! A computer that never signs in ("Continue without an account") uses the
//! same kinds through `/api/events/anonymous`: no account, no plan, only the
//! product, version, mode and a random per-install id. Nothing about the
//! conversation travels. Analytics is on by default and the Settings › Data &
//! Sync switch stops it before any request is built.
//!
//! Reporting is best effort and silent: a dropped event must never interrupt a
//! conversation, and a local preview build must not call hookcode.io at all.

use std::sync::atomic::{AtomicBool, Ordering};

use crate::state::AppState;

/// The kinds `server/events.mjs` accepts. Kept here as well so a typo in a call
/// site is caught by `hook-core`'s own tests rather than silently stored.
pub const KINDS: [&str; 10] = [
    "app_opened",
    "local_chosen",
    "byok_saved",
    "byok_removed",
    "byok_turn",
    "byok_models_loaded",
    "model_chosen",
    "thinking_chosen",
    "sync_enabled",
    "sync_disabled",
];

/// Report one fixed event, signed in or local-only. Returns whether it was
/// handed off to be sent: false when there was nobody to report it as (the
/// signed-out login screen), or analytics is off, or this is a preview build.
pub fn track(state: &AppState, kind: &str) -> bool {
    if !KINDS.contains(&kind) {
        // Reporting must never panic, even in a debug build: synchronous IPC
        // commands cannot unwind through the window's native callback. Tests
        // below catch missing registrations without taking a user's chat down.
        return false;
    }
    if !state.settings.analytics_enabled() {
        return false;
    }
    // A build with no account service is a local preview: it never calls
    // hookcode.io. A production build has one even when this computer chooses
    // not to sign in.
    if !state.auth.required() {
        return false;
    }

    let base = state.cfg.auth.base_url.trim_end_matches('/').to_string();
    let product = state.product.slug();
    let version = crate::version::current().to_string();
    let kind = kind.to_string();

    let request = if let Some(token) = state.auth.token() {
        // Signed in: the account endpoint, carrying the session and the plan.
        AnalyticsRequest {
            url: format!("{base}/api/events"),
            token: Some(token),
            body: serde_json::json!({ "kind": kind, "product": product }),
        }
    } else if state.auth.local() {
        // Local-only: the same fixed event with no account, no plan and only a
        // random per-install id. The id lives in this product's settings.json.
        let anonymous_id = state.settings.analytics_id();
        AnalyticsRequest {
            url: format!("{base}/api/events/anonymous"),
            token: None,
            body: serde_json::json!({
                "kind": kind,
                "product": product,
                "mode": "local",
                "anonymousId": anonymous_id,
            }),
        }
    } else {
        // The signed-out login screen or a half-finished sign-in: nothing.
        // `app_opened` is reported by `app_opened` below once a sign-in or a
        // local choice gives the launch an identity.
        return false;
    };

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
        let mut send = client
            .post(&request.url)
            .header("x-hook-app-version", version)
            .json(&request.body);
        if let Some(token) = request.token {
            send = send.bearer_auth(token);
        }
        let _ = send.send().await;
    });
    true
}

/// Report this process's launch once, whenever it first has an identity to
/// report it under: the account after a sign-in that began on the login screen,
/// or this install when the window chooses to run locally. A call that had
/// nobody to report as (a launch that is still on the login screen) leaves the
/// launch owing its event, so the next call can send it. `app_opened` is one
/// event per launch, never one per sign-in.
pub fn app_opened(state: &AppState) {
    report_launch(&state.app_opened_reported, || track(state, "app_opened"));
}

/// Whether this call is the one that owes the launch event, and records it once
/// the report went out. Split out so the one-per-launch rule is testable
/// without an account service.
fn report_launch(flag: &AtomicBool, report: impl FnOnce() -> bool) -> bool {
    if flag.load(Ordering::Relaxed) {
        return false;
    }
    let sent = report();
    if sent {
        flag.store(true, Ordering::Relaxed);
    }
    sent
}

struct AnalyticsRequest {
    url: String,
    token: Option<String>,
    body: serde_json::Value,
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
    fn a_launch_reports_app_opened_once_it_has_someone_to_report_it_as() {
        let flag = AtomicBool::new(false);
        // A launch that begins on the login screen has no identity: nothing is
        // sent, and the launch still owes its `app_opened`.
        assert!(!report_launch(&flag, || false));
        assert!(!flag.load(Ordering::Relaxed));
        // Signing in (or choosing to run locally) gives it one.
        assert!(report_launch(&flag, || true));
        // The rest of the launch — a local choice after signing in, a sign-out
        // and back in — does not report the same launch again.
        assert!(!report_launch(&flag, || {
            panic!("a launch that already reported asked to report again");
        }));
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
