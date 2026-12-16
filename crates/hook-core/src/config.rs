use std::collections::BTreeMap;
use std::sync::OnceLock;

use serde::Deserialize;

/// Everything here is baked into the binary at compile time via `include_str!`.
/// Changing any of it requires a rebuild. The one runtime override is a user's
/// own model endpoint, chosen in this product's Settings and resolved by
/// `provider::ProviderTarget`; it is stored on the machine and never in this file.
#[derive(Debug, Clone, Deserialize)]
pub struct HarnessConfig {
    pub provider: ProviderConfig,
    pub model: ModelConfig,
    /// Where the desktop app signs in. Optional; defaults to hookcode.io.
    #[serde(default)]
    pub auth: AuthConfig,
    /// The historical `[coding]` section. It no longer launches anything; it
    /// carries the model's context window, which compaction measures against.
    #[serde(default)]
    pub coding: CodingConfig,
    /// Chat-agent behaviour. Optional section.
    #[serde(default)]
    pub agent: AgentConfig,
    /// When a long chat is summarized so its context stays small.
    #[serde(default)]
    pub compact: CompactConfig,
    /// What the chat agent remembers between conversations. Optional section.
    #[serde(default)]
    pub memory: MemoryConfig,
    /// Update channel details. Optional section.
    #[serde(default)]
    pub update: UpdateConfig,
    /// Making pictures. Optional section; without a key the image tools are
    /// simply not offered, and nothing else changes.
    #[serde(default)]
    pub image: ImageConfig,
    /// The code-mode agent. Optional section; on by default.
    #[serde(default)]
    pub engine: EngineSettings,
}

/// One agent, one script, one machine. The limits resolve per call: the model
/// may raise an output cap up to the hard one, and the timeout has no ceiling.
#[derive(Debug, Clone, Deserialize)]
pub struct EngineSettings {
    /// Model rounds one turn may take.
    #[serde(default = "default_engine_steps")]
    pub max_steps: usize,
    #[serde(default = "default_output_bytes")]
    pub default_output_bytes: usize,
    #[serde(default = "default_max_output_bytes")]
    pub max_output_bytes: usize,
    #[serde(default = "default_output_lines")]
    pub default_output_lines: usize,
    #[serde(default = "default_max_output_lines")]
    pub max_output_lines: usize,
    #[serde(default = "default_memory_bytes")]
    pub memory_bytes: usize,
    #[serde(default = "default_stack_bytes")]
    pub stack_bytes: usize,
    #[serde(default = "default_host_calls")]
    pub max_host_calls: usize,
    /// How many sub-agents may be running at once across this process.
    #[serde(default = "default_subagents")]
    pub max_subagents: usize,
    /// How many parent links deep a sub-agent may go.
    #[serde(default = "default_subagent_depth")]
    pub max_subagent_depth: u32,
}

fn default_engine_steps() -> usize { 32 }
fn default_output_bytes() -> usize { 64 * 1024 }
fn default_max_output_bytes() -> usize { 8 * 1024 * 1024 }
fn default_output_lines() -> usize { 2_000 }
fn default_max_output_lines() -> usize { 20_000 }
fn default_memory_bytes() -> usize { 64 * 1024 * 1024 }
fn default_stack_bytes() -> usize { 1024 * 1024 }
fn default_host_calls() -> usize { 1_000 }
fn default_subagents() -> usize { 4 }
fn default_subagent_depth() -> u32 { 3 }

impl Default for EngineSettings {
    fn default() -> Self {
        Self {
            max_steps: default_engine_steps(),
            default_output_bytes: default_output_bytes(),
            max_output_bytes: default_max_output_bytes(),
            default_output_lines: default_output_lines(),
            max_output_lines: default_max_output_lines(),
            memory_bytes: default_memory_bytes(),
            stack_bytes: default_stack_bytes(),
            max_host_calls: default_host_calls(),
            max_subagents: default_subagents(),
            max_subagent_depth: default_subagent_depth(),
        }
    }
}

/// Making pictures.
///
/// There is no key here on purpose: a picture is an account request, made by
/// the service that holds the image endpoint's key (`server/images.mjs`), with
/// the same opaque token a message uses. A desktop binary that shipped a key
/// would hand it to anyone who extracted strings from it.
#[derive(Debug, Clone, Deserialize)]
pub struct ImageConfig {
    /// Offer the picture tools at all. A build that turns this off is one whose
    /// deployment has no image endpoint behind the account service.
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Ceiling on how many pictures one call may ask for. The service clamps it
    /// again, per picture rather than per request.
    #[serde(default = "default_image_count")]
    pub max_per_call: u8,
}

fn default_image_count() -> u8 {
    4
}

impl Default for ImageConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            max_per_call: default_image_count(),
        }
    }
}

impl ImageConfig {
    /// Pictures need the account service: a standalone or mock build has no
    /// endpoint behind it, and neither does a computer using Hook without an
    /// account. Offering a tool that can only fail is worse than not offering
    /// it, so both the tool list and the prompt section follow this.
    pub fn available(&self, account: bool) -> bool {
        self.enabled && account
    }

    pub fn max_per_call(&self) -> u8 {
        self.max_per_call.clamp(1, 10)
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct UpdateConfig {
    /// Microsoft Store product id. Empty opens the Store's update page.
    ///
    /// This is the chat app's listing: it predates the second product, and it
    /// is only ever offered to the chat app. A product with no answer in
    /// `store_ids` opens the Store's downloads page instead of someone else's
    /// product page, because a Workspace install that opened HookChat would
    /// offer an app the reader does not have.
    #[serde(default)]
    pub store_id: Option<String>,
    /// One Store product id per product slug: `[update.store_ids]` in the TOML
    /// (`chat`, `workspace`). Two products in one account are two listings.
    #[serde(default)]
    pub store_ids: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AuthConfig {
    /// Origin of the Hook account service (no trailing slash needed).
    #[serde(default = "default_auth_base")]
    pub base_url: String,
    /// Mock builds can turn the account gate off; production always requires it.
    #[serde(default = "default_true")]
    pub required: bool,
}

fn default_auth_base() -> String {
    "https://hookcode.io".to_string()
}

impl Default for AuthConfig {
    fn default() -> Self {
        Self {
            base_url: default_auth_base(),
            required: true,
        }
    }
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct AgentConfig {
    /// Replaces Hook's built-in instructions when non-empty.
    #[serde(default)]
    pub system_prompt: Option<String>,
}

impl AgentConfig {
    pub fn custom_prompt(&self) -> Option<&str> {
        self.system_prompt
            .as_deref()
            .map(str::trim)
            .filter(|p| !p.is_empty())
    }
}

/// Compacting a chat's context. A conversation that keeps growing is replayed in
/// every request, so past a share of the window its older turns are summarized
/// into one hidden message and only the recent ones are sent whole.
#[derive(Debug, Clone, Deserialize)]
pub struct CompactConfig {
    /// Summarize automatically. Off leaves `/compact` as the only way.
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Share of the context window at which a chat is compacted (0.0–1.0).
    /// 0.3 means the older turns go once a request would spend 30% of the
    /// window on them.
    #[serde(default = "default_compact_at")]
    pub at: f32,
    /// Recent user turns kept verbatim after the summary. The cut always lands
    /// on a user message, so no tool call is separated from its result.
    #[serde(default = "default_keep_turns")]
    pub keep_turns: usize,
    /// The window the share is measured against. 0 uses `[coding]
    /// context_window`, which is also what the engine is told the model takes.
    #[serde(default)]
    pub window: u64,
}

impl Default for CompactConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            at: default_compact_at(),
            keep_turns: default_keep_turns(),
            window: 0,
        }
    }
}

impl CompactConfig {
    /// The window to measure against: the build's own number unless the section
    /// overrides it. Zero is never a window.
    pub fn window(&self, coding: &CodingConfig) -> u64 {
        if self.window > 0 {
            self.window
        } else {
            coding.context_window
        }
    }

    /// The share, clamped to something that can actually fire.
    pub fn share(&self) -> f32 {
        self.at.clamp(0.05, 0.95)
    }
}

fn default_compact_at() -> f32 {
    0.30
}

fn default_keep_turns() -> usize {
    3
}

/// Long-term memory. The caps are budgets, not preferences: the pinned block is
/// paid for on every single request, so it has a hard ceiling.
#[derive(Debug, Clone, Deserialize)]
pub struct MemoryConfig {
    /// Offer the memory tools and the prompt section at all.
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// How a context frame is sent: as a trailing `system` message (the default)
    /// or as a `user` message when an endpoint rejects a system message that is
    /// not the first one.
    #[serde(default)]
    pub context_role: Option<String>,
    /// Ceiling on stored entries (pinned and not), tombstones excluded.
    #[serde(default = "default_max_entries")]
    pub max_entries: usize,
    /// Ceiling on pinned entries. They ride on every request.
    #[serde(default = "default_max_pinned")]
    pub max_pinned: usize,
    /// Ceiling on the characters the pinned block may occupy in the prompt
    /// (roughly four characters per token).
    #[serde(default = "default_pinned_budget")]
    pub pinned_budget_chars: usize,
    /// Longest single memory. Longer facts are cut rather than rejected.
    #[serde(default = "default_max_text")]
    pub max_text_chars: usize,
}

impl Default for MemoryConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            context_role: None,
            max_entries: default_max_entries(),
            max_pinned: default_max_pinned(),
            pinned_budget_chars: default_pinned_budget(),
            max_text_chars: default_max_text(),
        }
    }
}

impl MemoryConfig {
    /// `"system"` unless the build says otherwise.
    pub fn context_role(&self) -> &str {
        match self.context_role.as_deref().map(str::trim) {
            Some("user") => "user",
            Some("none") | Some("off") => "",
            _ => "system",
        }
    }
}

fn default_max_entries() -> usize {
    400
}

fn default_max_pinned() -> usize {
    40
}

fn default_pinned_budget() -> usize {
    2400
}

fn default_max_text() -> usize {
    400
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct CodingConfig {
    /// The model's context window, used by compaction. The name is historical:
    /// `[coding]` used to configure the `pi` subprocess, and the section is kept
    /// so an existing `harness.config.toml` still parses. A new key does not
    /// belong here; the engine's own limits are in `[engine]`.
    #[serde(default = "default_context_window")]
    pub context_window: u64,
}

fn default_context_window() -> u64 {
    1_048_576
}

fn default_max_images() -> usize {
    3
}


#[derive(Debug, Clone, Deserialize)]
pub struct ProviderConfig {
    pub base_url: String,
    /// Reserved for direct-provider development builds. The Hook proxy uses
    /// the signed-in session token instead.
    #[allow(dead_code)]
    pub api_key: String,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub reasoning_param: Option<String>,
    #[serde(default = "default_true")]
    pub stream_usage: bool,
    /// Offer the agent tools to the chat model. Disable if the endpoint
    /// rejects the `tools` field.
    #[serde(default = "default_true")]
    pub tools: bool,
    /// How many pictures from the conversation go into one request. The newest
    /// ones win; older pictures stay in the chat but reach the model as a text
    /// note instead of image parts. Providers differ on how many they accept,
    /// so this stays conservative unless the endpoint says otherwise.
    #[serde(default = "default_max_images")]
    pub max_images: usize,
    /// How assistant reasoning is echoed back in the conversation history.
    ///   "auto" (default) - the same field the provider streamed it in
    ///                     ("reasoning_content", or "reasoning"), which is what
    ///                     thinking-mode APIs such as DeepSeek require
    ///   "off"            - never send reasoning back
    ///   "<field>"        - always echo it under this field name
    #[serde(default)]
    pub reasoning_echo: Option<String>,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ModelConfig {
    pub name: String,
    #[serde(default)]
    pub thinking: Option<String>,
    #[serde(default)]
    pub temperature: Option<f64>,
    #[serde(default)]
    pub max_tokens: Option<u32>,
}

fn default_true() -> bool {
    true
}

const RAW: &str = include_str!("../../../harness.config.toml");

static CONFIG: OnceLock<Result<HarnessConfig, String>> = OnceLock::new();

pub fn get() -> Result<&'static HarnessConfig, String> {
    CONFIG
        .get_or_init(|| {
            toml::from_str::<HarnessConfig>(RAW)
                .map_err(|e| format!("Invalid harness.config.toml — {e}"))
        })
        .as_ref()
        .map_err(|e| e.to_string())
}

impl ProviderConfig {
    /// Full chat-completions URL. Tolerates a `base_url` that already includes the path.
    pub fn endpoint(&self) -> String {
        let base = self.base_url.trim_end_matches('/');
        if base.ends_with("/chat/completions") || base.ends_with("/completions") {
            return base.to_string();
        }
        let raw_path = self.path.as_deref().unwrap_or("/chat/completions");
        let path = if raw_path.starts_with('/') {
            raw_path.to_string()
        } else {
            format!("/{raw_path}")
        };
        format!("{base}{path}")
    }

    /// Where the model list lives. Derived from the chat endpoint by cutting the
    /// chat path off, so a provider that mounts its API under a prefix
    /// (`/v1`, `/openai`) gets the right `…/models` URL without extra config.
    pub fn models_endpoint(&self) -> String {
        let endpoint = self.endpoint();
        let root = endpoint
            .strip_suffix("/chat/completions")
            .or_else(|| endpoint.strip_suffix("/completions"))
            .unwrap_or_else(|| self.base_url.trim_end_matches('/'));
        format!("{}/models", root.trim_end_matches('/'))
    }

    /// Host only — the UI never needs the full URL or the key.
    pub fn host(&self) -> String {
        let without_scheme = self
            .base_url
            .split_once("://")
            .map(|(_, rest)| rest)
            .unwrap_or(&self.base_url);
        without_scheme
            .split('/')
            .next()
            .unwrap_or(without_scheme)
            .to_string()
    }

    pub fn reasoning_param(&self) -> &str {
        self.reasoning_param.as_deref().unwrap_or("reasoning_effort")
    }
}

/// How reasoning from previous assistant turns is replayed to the provider.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReasoningEcho {
    Off,
    /// Use the field this message was streamed in, falling back to
    /// `reasoning_content` for messages stored before the field was recorded.
    Auto,
    Fixed(String),
}

impl ProviderConfig {
    pub fn reasoning_echo(&self) -> ReasoningEcho {
        match self.reasoning_echo.as_deref().map(str::trim) {
            Some("off") | Some("false") | Some("none") => ReasoningEcho::Off,
            Some(other) if !other.is_empty() && other != "auto" => {
                ReasoningEcho::Fixed(other.to_string())
            }
            _ => ReasoningEcho::Auto,
        }
    }
}

impl ReasoningEcho {
    /// Field name to use for one assistant message, if any.
    pub fn field_for(&self, recorded: Option<&str>) -> Option<String> {
        match self {
            ReasoningEcho::Off => None,
            ReasoningEcho::Fixed(name) => Some(name.clone()),
            ReasoningEcho::Auto => Some(
                recorded
                    .filter(|name| !name.is_empty())
                    .unwrap_or("reasoning_content")
                    .to_string(),
            ),
        }
    }
}

impl ModelConfig {
    /// `None` means "send no reasoning parameter at all".
    pub fn thinking_level(&self) -> Option<&str> {
        match self.thinking.as_deref() {
            None | Some("") => None,
            Some(level)
                if level.eq_ignore_ascii_case("off")
                    || level.eq_ignore_ascii_case("none")
                    || level.eq_ignore_ascii_case("false") =>
            {
                None
            }
            Some(level) => Some(level),
        }
    }

}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_is_on_with_budgets_by_default() {
        let cfg = get().expect("harness.config.toml");
        assert!(cfg.memory.enabled);
        assert!(cfg.memory.max_pinned > 0);
        assert!(cfg.memory.pinned_budget_chars > 0);
        assert_eq!(cfg.memory.context_role(), "system");
    }

    #[test]
    fn the_memory_section_is_optional_and_typed() {
        let raw = r#"
[provider]
base_url = "https://example.test/v1"
api_key = ""
[model]
name = "m"
[memory]
enabled = false
max_pinned = 5
context_role = "user"
"#;
        let cfg: HarnessConfig = toml::from_str(raw).expect("parse");
        assert!(!cfg.memory.enabled);
        assert_eq!(cfg.memory.max_pinned, 5);
        assert_eq!(cfg.memory.context_role(), "user");
        // Keys the file does not mention keep their built-in default.
        assert_eq!(cfg.memory.max_entries, 400);
    }

    #[test]
    fn an_unknown_context_role_falls_back_to_system() {
        let raw = r#"
[provider]
base_url = "https://example.test/v1"
api_key = ""
[model]
name = "m"
[memory]
context_role = "assistant"
"#;
        let cfg: HarnessConfig = toml::from_str(raw).expect("parse");
        assert_eq!(cfg.memory.context_role(), "system");
    }
}
