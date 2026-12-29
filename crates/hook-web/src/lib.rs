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
//!
//! A signed-in tab is a controller as well: its relay connection lives in the
//! page, and `relay.rs` is the Rust half of it. `execute_code` can name another
//! of the account's machines, and the machine-scoped calls (`projects.*`,
//! `folders.*`, `browser.*`) are forwarded to the machine that owns them. The tab
//! is also a machine of its own on that relay — `Hook Web`, `kind: "web"`, never
//! a host. The rules about machines are `hook_engine::machines`, shared with the
//! desktop.

pub mod chats;
pub mod host;
pub mod memory;
pub mod model;
pub mod relay;
/// A conversation's rows on this device, and how its copy stands against the
/// account's (sync v2).
pub mod rows;
pub mod session;
pub mod sse;
pub mod store;
pub mod sync;

/// The wasm surface a page calls. Nothing here is compiled on a desktop.
#[cfg(target_arch = "wasm32")]
pub mod web;

pub use host::{route, Answer, Backend, HttpCall, WebHost};
pub use model::{ByteStream, HttpRequest, Transport, WebModel};
pub use sse::{Delta, StreamParser};
pub use session::{HttpModels, Models, TurnRef, TurnSummary, WebSession};
pub use store::{Chat, ChatMeta, Endpoint, Message, Settings};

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

/// One id a chat, a message or a memory entry can be named by.
///
/// The account service accepts `[A-Za-z0-9_-]{1,64}`, and two devices have to
/// agree that they named different things: the clock alone collides when both
/// are quick, so a per-process counter (salted once, from the clock, so two
/// tabs do not start at the same number) is mixed in.
pub fn next_id(prefix: &str) -> String {
    use std::sync::atomic::{AtomicU32, Ordering};
    static COUNTER: AtomicU32 = AtomicU32::new(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let salt = salt();
    format!("{prefix}_{:013}_{n:x}_{salt:04x}", now_ms())
}

/// A number that differs between two processes that booted in the same
/// millisecond. A page has a random source; a test is happy with the clock.
fn salt() -> u32 {
    use std::sync::OnceLock;
    static SALT: OnceLock<u32> = OnceLock::new();
    *SALT.get_or_init(|| {
        #[cfg(target_arch = "wasm32")]
        {
            (js_sys::Math::random() * 65_536.0) as u32
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            (now_ms() as u32) & 0xffff
        }
    })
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
