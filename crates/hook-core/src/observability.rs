//! Sentry error reporting for the backend every Hook product links.
//!
//! One initialization point, in `boot::start`, shared by the desktop windows
//! (Hook and Hook Workspace), Hook Browser's host and the phone. The product
//! chooses the Sentry project; `HOOK_SENTRY_DSN_<PROJECT>` (or the generic
//! `HOOK_SENTRY_DSN`) overrides the built-in client key, and an empty value
//! disables reporting. Release builds send by default; debug builds and tests
//! stay quiet unless an override names a DSN.
//!
//! What travels is the failure itself: the error or panic type, its message
//! and stack trace, the product, version and environment, and the signed-in
//! account's subject (or the anonymous install id from `analytics.rs` when
//! signed out) as the user id. Never chat text, prompts, documents, file
//! contents, emails or tokens: `send_default_pii` is false and `before_send`
//! keeps only the user id and the product tag. `docs/observability.md` has
//! the whole rule.

use std::sync::{OnceLock, RwLock};

use crate::Product;

/// Client keys (DSNs) of the Sentry projects. A DSN is a public write key, not
/// a secret; `docs/observability.md` names the four projects.
const DESKTOP_DSN: &str =
    "https://a7f0336e822269b08e6af09abce037d2@o4508704472629248.ingest.de.sentry.io/4512681654354000";
const BROWSER_DSN: &str =
    "https://690a1dee9fb569b89086fa1268f5114b@o4508704472629248.ingest.de.sentry.io/4512681657630800";
const MOBILE_DSN: &str =
    "https://b68284e4c2111618890930cb25647ae8@o4508704472629248.ingest.de.sentry.io/4512681659334736";

/// The Sentry project and built-in DSN for a product.
fn project(product: Product) -> (&'static str, &'static str) {
    match product {
        Product::Chat | Product::Workspace => ("hook-desktop", DESKTOP_DSN),
        Product::Browser => ("hook-browser", BROWSER_DSN),
        Product::Mobile => ("hook-mobile", MOBILE_DSN),
    }
}

/// The environment variable that overrides a product's project DSN.
fn dsn_env_name(product: Product) -> &'static str {
    match product {
        Product::Chat | Product::Workspace => "HOOK_SENTRY_DSN_DESKTOP",
        Product::Browser => "HOOK_SENTRY_DSN_BROWSER",
        Product::Mobile => "HOOK_SENTRY_DSN_MOBILE",
    }
}

/// The DSN to report to, or `None` when reporting is off. A variable that is
/// set wins over the built-in key even when it is empty: an empty override is
/// how a machine or a test run turns reporting off.
fn configured_dsn(product: Product) -> Option<String> {
    if let Ok(value) = std::env::var(dsn_env_name(product)) {
        let value = value.trim().to_string();
        return (!value.is_empty()).then_some(value);
    }
    if let Ok(value) = std::env::var("HOOK_SENTRY_DSN") {
        let value = value.trim().to_string();
        return (!value.is_empty()).then_some(value);
    }
    // Debug builds and tests stay quiet unless a DSN is named explicitly.
    if cfg!(test) || cfg!(debug_assertions) {
        return None;
    }
    Some(project(product).1.to_string())
}

/// The account subject or anonymous install id every event carries as its
/// user id. Kept here rather than in a Sentry scope so a panic on any thread
/// reports the same identity.
static USER_ID: RwLock<Option<String>> = RwLock::new(None);

/// Keeps the Sentry client alive for the whole process, and remembers that
/// initialization happened (it runs once even if a product boots twice).
static GUARD: OnceLock<Option<sentry::ClientInitGuard>> = OnceLock::new();

/// Start error reporting for this process. Idempotent and silent on failure:
/// reporting must never take a product's startup down with it.
pub fn init(product: Product, version: &'static str) {
    GUARD.get_or_init(|| {
        let dsn = configured_dsn(product)?;
        let parsed = match dsn.parse::<sentry::types::Dsn>() {
            Ok(parsed) => parsed,
            Err(_) => {
                eprintln!("hook: the Sentry DSN is not valid; error reporting is off");
                return None;
            }
        };
        let (project, _) = project(product);
        let environment = if cfg!(debug_assertions) {
            "development"
        } else {
            "production"
        };
        let slug = product.slug();
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            sentry::init(sentry::ClientOptions {
                dsn: Some(parsed),
                release: Some(format!("{project}@{version}").into()),
                environment: Some(environment.into()),
                // Never email, name, IP address or any other default PII.
                send_default_pii: false,
                // Errors only: no transactions, no release-health sessions.
                traces_sample_rate: 0.0,
                auto_session_tracking: false,
                attach_stacktrace: true,
                max_breadcrumbs: 0,
                before_breadcrumb: Some(std::sync::Arc::new(|_| None)),
                before_send: Some(std::sync::Arc::new(move |event| scrub(event, slug))),
                ..Default::default()
            })
        }));
        match outcome {
            Ok(guard) => Some(guard),
            Err(_) => {
                eprintln!("hook: Sentry could not start; error reporting is off");
                None
            }
        }
    });
}

/// What is allowed out of the process: a product tag, the user id, and the
/// exception or message itself. Anything a request or a caller attached is
/// dropped here as well, so a future call site cannot widen what leaves.
fn scrub(
    mut event: sentry::protocol::Event<'static>,
    product: &'static str,
) -> Option<sentry::protocol::Event<'static>> {
    event.tags.insert("product".into(), product.to_string());
    let id = USER_ID.read().ok().and_then(|id| id.clone());
    event.user = id.map(|id| sentry::protocol::User {
        id: Some(id),
        ..Default::default()
    });
    event.request = None;
    event.extra.clear();
    event.breadcrumbs = sentry::protocol::Values::new();
    Some(event)
}

/// Point later events at an identity: the account's subject when signed in,
/// the anonymous analytics install id otherwise, or `None` to clear it.
pub fn set_user(id: Option<String>) {
    if let Ok(mut current) = USER_ID.write() {
        *current = id;
    }
}

/// Report a handled failure from one of the few places where it means
/// something went wrong rather than a person being offline. `category` is a
/// fixed tag (`"startup"`, `"sync"`, `"channel"`), never free text; the message
/// is clamped so a stray server response cannot grow an event without bound.
pub fn report(category: &'static str, message: &str) {
    let message = clamp(message);
    sentry::with_scope(
        |scope| {
            scope.set_tag("category", category);
        },
        || {
            sentry::capture_message(&message, sentry::Level::Error);
        },
    );
}

/// Keep an event message to a bounded length.
fn clamp(message: &str) -> String {
    message.chars().take(200).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_report_carries_only_the_user_id_and_the_product() {
        set_user(Some("acct-1".into()));
        let mut event = sentry::protocol::Event::default();
        event.user = Some(sentry::protocol::User {
            id: Some("acct-1".into()),
            email: Some("someone@example.com".into()),
            username: Some("Someone".into()),
            ..Default::default()
        });
        event.request = Some(sentry::protocol::Request {
            data: Some("the whole conversation".into()),
            ..Default::default()
        });
        event.extra.insert("prompt".into(), "secret".into());
        event.breadcrumbs = sentry::protocol::Values::new();
        let scrubbed = scrub(event, "chat").expect("the event still goes out");
        assert_eq!(scrubbed.tags.get("product").map(String::as_str), Some("chat"));
        let user = scrubbed.user.expect("the user id travels");
        assert_eq!(user.id.as_deref(), Some("acct-1"));
        assert_eq!(user.email, None);
        assert_eq!(user.username, None);
        assert!(scrubbed.request.is_none());
        assert!(scrubbed.extra.is_empty());
        set_user(None);
        let none = scrub(sentry::protocol::Event::default(), "chat").unwrap();
        assert!(none.user.is_none());
    }

    #[test]
    fn a_reported_message_is_clamped() {
        let long = "x".repeat(500);
        assert_eq!(clamp(&long).chars().count(), 200);
        assert_eq!(clamp("short"), "short");
        // Reporting with no client initialized is a silent no-op.
        report("test", &long);
    }
}
