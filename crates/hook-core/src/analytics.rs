//! The few facts product decisions need that the model proxy cannot see.
//!
//! `usage_events` on the server records every request that comes through
//! hookcode.io. A user who brings their own endpoint never appears there, and
//! neither does the free limit refusing a turn or the cloud-sync switch being
//! flipped. Those are reported as one of a small, fixed set of kinds — never a
//! message, a path, an endpoint or a key.
//!
//! A computer that never signs in ("Continue without an account"), a window
//! that has not signed in yet, and a signed-out browser guest use the same
//! kinds through `/api/events/anonymous`: no account, no plan, only the
//! product, version, mode (`local` or `guest`) and a random per-install id.
//! Nothing about the conversation travels. Analytics is on by default and the
//! Settings › Data & Sync switch stops it before any request is built.
//!
//! Some kinds carry a `detail` from a closed list in `DETAILS` — a failure
//! reason, an onboarding step, a turn's route. It is an enum, never free text.
//!
//! Reporting is best effort and silent: a dropped event must never interrupt a
//! conversation, and a local preview build must not call hookcode.io at all.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use crate::state::AppState;

/// The kinds `server/events.mjs` accepts. Kept here as well so a typo in a call
/// site is caught by `hook-core`'s own tests rather than silently stored.
pub const KINDS: [&str; 21] = [
    "app_opened",
    "app_resumed",
    "sign_in_started",
    "sign_in_finished",
    "sign_in_failed",
    "local_chosen",
    "local_signed_in",
    "onboarding_step",
    "byok_saved",
    "byok_removed",
    "byok_setup_opened",
    "byok_connect_started",
    "byok_connect_failed",
    "byok_turn",
    "byok_models_loaded",
    "model_chosen",
    "thinking_chosen",
    "sync_enabled",
    "sync_disabled",
    "turn_refused",
    "turn_replied",
];

/// The closed values a kind's `detail` may carry; kept in step with
/// `server/events.mjs::DETAILS`. A kind absent here takes no detail.
const DETAILS: [(&str, &[&str]); 5] = [
    ("sign_in_failed", &["cancelled", "expired", "refused", "network", "google", "failed"]),
    ("onboarding_step", &["welcome", "provider", "complete"]),
    ("byok_connect_failed", &["unreachable", "auth", "http", "bad_response", "invalid_configuration", "save_failed"]),
    ("turn_refused", &["no_provider", "provider_missing"]),
    ("turn_replied", &["hook", "own"]),
];

/// The closed detail a failed sign-in reports, from the message the auth
/// store produced: a code that expired or was reused, a refusal from the
/// account service, a network failure, or anything else.
pub(crate) fn sign_in_failure_detail(message: &str) -> &'static str {
    if message.contains("Could not reach") {
        "network"
    } else if message.contains("expired") || message.contains("already used") {
        "expired"
    } else if message.contains("not enabled") {
        "refused"
    } else {
        "failed"
    }
}

fn detail_allowed(kind: &str, detail: &str) -> bool {
    DETAILS
        .iter()
        .any(|(name, values)| *name == kind && values.contains(&detail))
}

/// Report one fixed event, signed in or without an account. Returns whether
/// it was handed off to be sent: false when analytics is off, this is a
/// preview build, or the kind (or a detail outside its list) is unknown.
pub fn track(state: &AppState, kind: &str) -> bool {
    track_detail(state, kind, None)
}

/// Report one fixed event with an optional `detail` from the kind's closed
/// list. An unknown kind or detail is dropped silently, like every analytics
/// problem: reporting must never panic inside a command or take a chat down.
pub fn track_detail(state: &AppState, kind: &str, detail: Option<&str>) -> bool {
    if !KINDS.contains(&kind) {
        // Reporting must never panic, even in a debug build: synchronous IPC
        // commands cannot unwind through the window's native callback. Tests
        // below catch missing registrations without taking a user's chat down.
        return false;
    }
    if let Some(value) = detail {
        if !detail_allowed(kind, value) {
            return false;
        }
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
    let detail = detail.map(str::to_string);

    let request = if let Some(token) = state.auth.token() {
        // Signed in: the account endpoint, carrying the session and the plan.
        let mut body = serde_json::json!({ "kind": kind, "product": product });
        if let Some(detail) = &detail {
            body["detail"] = serde_json::json!(detail);
        }
        AnalyticsRequest {
            url: format!("{base}/api/events"),
            token: Some(token),
            body,
        }
    } else {
        // Without an account: local-only is `local`; a window that has not
        // signed in (the sign-in screen) and a guest are `guest`. Both carry
        // only the fixed event, the product, version and this install's random
        // id — no plan.
        let anonymous_id = state.settings.analytics_id();
        let mode = if state.auth.local() { "local" } else { "guest" };
        let mut body = serde_json::json!({
            "kind": kind,
            "product": product,
            "mode": mode,
            "anonymousId": anonymous_id,
        });
        if let Some(detail) = &detail {
            body["detail"] = serde_json::json!(detail);
        }
        AnalyticsRequest {
            url: format!("{base}/api/events/anonymous"),
            token: None,
            body,
        }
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

/// Report this process's launch once per launch: at boot as the account, the
/// local install or (on the sign-in screen) an anonymous guest. If that first
/// report could not go out, the launch still owes it, and the next call that
/// can send it does — a sign-in or a local choice. Never one per sign-in.
pub fn app_opened(state: &AppState) {
    if report_launch(&state.app_opened_reported, || track(state, "app_opened")) {
        *crate::state::lock(&state.app_opened_at) = Some(Instant::now());
    }
}

/// How long after a launch's `app_opened` the window's first resume still
/// belongs to that launch: a phone cold start emits one Resumed right after
/// setup, and counting it as a return would double every launch.
const COLD_START_RESUME: Duration = Duration::from_secs(10);

/// A phone window came back to the foreground without a new process. The cold
/// start's own resume is the launch `app_opened` already reported; later ones
/// are visits.
pub fn app_resumed(state: &AppState) {
    let opened_at = *crate::state::lock(&state.app_opened_at);
    if !resumed_is_a_return(state.app_opened_reported.load(Ordering::Relaxed), opened_at) {
        return;
    }
    track(state, "app_resumed");
}

fn resumed_is_a_return(reported: bool, opened_at: Option<Instant>) -> bool {
    !(reported
        && opened_at
            .is_some_and(|at| at.elapsed() < COLD_START_RESUME))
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
        // The kind is the first string literal after the call; a detail comes
        // later and is not a kind.
        let calls = regex::Regex::new(r#"analytics::track(?:_detail)?\([^;]*?"([a-z_]+)""#).unwrap();
        let source_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut checked = 0;
        for entry in std::fs::read_dir(source_dir).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("rs") {
                continue;
            }
            let source = std::fs::read_to_string(&path).unwrap();
            for call in calls.captures_iter(&source) {
                assert!(
                    KINDS.contains(&&call[1]),
                    "unregistered event {} in {}",
                    &call[1],
                    path.display(),
                );
                checked += 1;
            }
        }
        assert!(checked > 0, "analytics call sites must be checked");
    }

    #[test]
    fn a_detail_must_come_from_its_kinds_closed_list() {
        assert!(detail_allowed("turn_replied", "hook"));
        assert!(detail_allowed("turn_replied", "own"));
        assert!(!detail_allowed("turn_replied", "deepseek/deepseek-flash"));
        assert!(!detail_allowed("turn_replied", "HOOK"));
        assert!(!detail_allowed("byok_turn", "hook"));
        for (kind, values) in DETAILS {
            assert!(KINDS.contains(&kind), "{kind} must be a registered kind");
            for value in values {
                assert!(detail_allowed(kind, value));
            }
        }
    }

    #[test]
    fn a_cold_starts_first_resume_is_not_a_return_visit() {
        // No launch event was reported to time it against: a resume counts.
        assert!(resumed_is_a_return(false, None));
        assert!(resumed_is_a_return(false, Some(Instant::now())));
        // Just reported at launch: the phone's first resume is the launch.
        assert!(!resumed_is_a_return(true, Some(Instant::now())));
        assert!(resumed_is_a_return(true, None));
        assert!(resumed_is_a_return(
            true,
            Some(Instant::now() - COLD_START_RESUME - Duration::from_secs(1))
        ));
    }
}
