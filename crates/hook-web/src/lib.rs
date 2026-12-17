//! Hook in a browser tab.
//!
//! The loop is the real one: `hook-engine`, the same `execute_code` tool, the
//! same prompt and the same API. What a tab cannot have, it does not pretend to
//! have — a script's `fs` call is refused rather than served from somewhere
//! invented, because a browser has no project folder.
//!
//! The two things a page *does* have are behind traits, so the whole model path
//! is testable without a browser:
//!
//! - [`Transport`] sends one request and streams the response bytes. In a page
//!   that is `fetch`; in a test it is a script.
//! - the host's backend answers the functions in the universal API. In a page it
//!   is IndexedDB locally and HTTP to the account when signed in.

pub mod host;
pub mod memory;
pub mod model;
pub mod session;
pub mod sse;
pub mod store;

/// The wasm surface a page calls. Nothing here is compiled on a desktop.
#[cfg(target_arch = "wasm32")]
pub mod web;

pub use host::{route, Answer, Backend, HttpCall, WebHost};
pub use model::{ByteStream, HttpRequest, Transport, WebModel};
pub use sse::{Delta, StreamParser};
pub use session::{HttpModels, Models, TurnSummary, WebSession};
pub use store::{Chat, Endpoint, Settings, StoredMessage};

/// The clock.
///
/// `std::time::Instant` has no implementation on `wasm32-unknown-unknown`, and a
/// page's clock is `Date.now()`. One function so nothing else has to care.
pub fn now_ms() -> i64 {
    #[cfg(not(target_arch = "wasm32"))]
    {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.as_millis() as i64)
            .unwrap_or(0)
    }
    #[cfg(target_arch = "wasm32")]
    {
        js_sys::Date::now() as i64
    }
}

/// The document syntax the model reads through `workspace.document_markdown`.
///
/// The same file `hook-core` embeds, so a tab and a desktop cannot describe the
/// dialect differently.
pub const DOCUMENT_MARKDOWN: &str = include_str!("../../../docs/document-markdown.md");

/// The system message a tab sends.
///
/// It is `hook-api`'s, not a local copy: the request prefix is what a provider
/// caches and what makes a conversation portable between a phone, a desktop and
/// a tab, so a second copy would be a different product.
pub fn system_message(custom: Option<&str>) -> String {
    hook_api::system_prompt(custom)
}
