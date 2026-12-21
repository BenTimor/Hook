//! The OpenAI-compatible wire: the headers and the body a model request carries.
//!
//! The loop, the API and the prompt are shared by every product, and so is the
//! history serializer (`history.rs») — the request prefix has to be identical or
//! a provider's prompt cache is thrown away. The same is true of the rest of the
//! request, and it lives here, once:
//!
//! - `chat_body» / `tool_schemas» — what a chat-completions call carries;
//! - `request_headers» — Hook's attribution headers for its own proxy, and the
//!   ones a provider itself demands (OpenCode routes a conversation by
//!   `x-opencode-session» and answers `400» without it).
//!
//! This module exists because those drifted once: the desktop sent the OpenCode
//! session header and the tab did not, so the same model worked in the window
//! and answered `400 Request is missing x-opencode-session» in the browser —
//! and the two products were two different provider sessions for one
//! conversation. A provider-level rule belongs here, where both transports read
//! it, rather than in either transport.

use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use crate::model::ToolSchema;

/// A stable, opaque routing id, shared by chat turns, compaction and agents in
/// the same conversation. No account identifiers or project paths travel here.
///
/// The account service derives the same value for the sessions it routes by
/// (`server/deepseek.mjs::sessionId»), so a conversation is one provider session
/// whichever product, and whichever route, the request came from.
pub fn opencode_session(chat_id: &str) -> String {
    format!(
        "hook-{:x}",
        Sha256::digest(format!("hook/opencode/session/{chat_id}")),
    )
}

/// Whether `endpoint» is OpenCode's gateway: `opencode.ai» or a subdomain of
/// it, read from the parsed host — never from a provider's editable name or a
/// substring of the URL.
pub fn is_opencode_endpoint(endpoint: &str) -> bool {
    host_of(endpoint)
        .map(|host| host == "opencode.ai" || host.ends_with(".opencode.ai"))
        .unwrap_or(false)
}

/// The host of an absolute URL, lowercased, without userinfo, port or trailing
/// dot — just enough of RFC 3986 for the one question asked above.
///
/// It is parsed here rather than with a URL crate because this crate is linked
/// into wasm as well as into the desktop, and a browser tab has no networking
/// stack to parse a URL with.
fn host_of(url: &str) -> Option<String> {
    let url = url.trim();
    let (scheme, rest) = url.split_once("://")?;
    if scheme.is_empty()
        || !scheme
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '-' || c == '.')
    {
        return None;
    }
    // The authority ends at the first path, query or fragment. A userinfo part
    // (`opencode.ai@other.example») is not the host.
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host_port = authority.rsplit_once('@').map(|(_, host)| host).unwrap_or(authority);
    let host = if let Some(inner) = host_port.strip_prefix('[') {
        inner.split(']').next()?
    } else {
        host_port.split(':').next().unwrap_or("")
    };
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() {
        None
    } else {
        Some(host)
    }
}

/// Which product, and which conversation, a model request belongs to.
#[derive(Clone, Debug, Default)]
pub struct RequestIdentity<'a> {
    /// The client, as Hook's proxy attributes usage: `hook-desktop» for the
    /// window and the phone, `hook-web» for the tab.
    pub product: &'a str,
    pub version: &'a str,
    /// `chat», `coding», ...
    pub surface: &'a str,
    pub chat_id: &'a str,
    pub agent_id: Option<&'a str>,
    /// The user message this request answers. Every model call of one turn
    /// repeats it, which is how the proxy counts messages rather than requests.
    pub message_id: Option<&'a str>,
}

/// The headers one model request carries, in the order a transport sends them.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct RequestHeaders {
    /// Who is asking, for Hook's own proxy. Empty for a personal endpoint: an
    /// endpoint the person typed learns the model and the messages, nothing
    /// about the account.
    pub attribution: Vec<(String, String)>,
    /// What the provider itself requires, from its host: OpenCode routes by
    /// conversation and refuses a request without `x-opencode-session». Always
    /// sent; a configured header of the same name cannot replace it.
    pub automatic: Vec<(String, String)>,
    /// The client a provider asks to identify. A transport that can set
    /// `User-Agent» sends it; a browser cannot set that header at all, and its
    /// relay names itself.
    pub user_agent: Option<String>,
}

/// The headers a model request carries.
///
/// `endpoint» is the upstream the request is *for* — the provider's own URL,
/// not a relay's — because OpenCode is recognised by host.
pub fn request_headers(endpoint: &str, identity: &RequestIdentity, byok: bool) -> RequestHeaders {
    let mut headers = RequestHeaders::default();
    if !byok {
        headers.attribution.extend([
            ("X-Hook-Client".to_string(), identity.product.to_string()),
            ("X-Hook-Surface".to_string(), identity.surface.to_string()),
            ("X-Hook-Chat-Id".to_string(), identity.chat_id.to_string()),
            ("X-Hook-App-Version".to_string(), identity.version.to_string()),
        ]);
        if let Some(message_id) = identity.message_id.filter(|value| !value.is_empty()) {
            headers
                .attribution
                .push(("X-Hook-Message-Id".to_string(), message_id.to_string()));
        }
        if let Some(agent_id) = identity.agent_id.filter(|value| !value.is_empty()) {
            headers
                .attribution
                .push(("X-Hook-Agent-Id".to_string(), agent_id.to_string()));
        }
    }
    if is_opencode_endpoint(endpoint) {
        headers.automatic.push((
            "x-opencode-session".to_string(),
            opencode_session(identity.chat_id),
        ));
        if !identity.version.is_empty() {
            headers.user_agent = Some(format!("Hook/{}", identity.version));
        }
    }
    headers
}

/// The tool list of a request, in the shape a chat-completions provider reads.
pub fn tool_schemas(tools: &[ToolSchema]) -> Value {
    Value::Array(
        tools
            .iter()
            .map(|tool| {
                json!({
                    "type": "function",
                    "function": {
                        "name": &tool.name,
                        "description": &tool.description,
                        "parameters": &tool.parameters,
                    }
                })
            })
            .collect(),
    )
}

/// One chat-completions request body.
pub struct ChatBody<'a> {
    pub model: &'a str,
    pub messages: &'a [Value],
    /// From `tool_schemas». Absent or empty means the request has no tools.
    pub tools: Option<&'a Value>,
    /// `stream_options.include_usage»: the provider reports the turn's tokens
    /// in the stream. OpenAI-compatible gateways send no usage without it.
    pub include_usage: bool,
    /// A thinking level as the endpoint spells it: `("reasoning_effort", "high")».
    /// A field of `none» sends nothing at all.
    pub reasoning: Option<(&'a str, &'a str)>,
    pub temperature: Option<f64>,
    pub max_tokens: Option<u32>,
}

/// The request body of one chat turn, the same on every product.
pub fn chat_body(spec: &ChatBody) -> Value {
    let mut body = Map::new();
    body.insert("model".into(), json!(spec.model));
    body.insert("messages".into(), json!(spec.messages));
    body.insert("stream".into(), json!(true));
    if let Some(tools) = spec
        .tools
        .filter(|tools| !tools.as_array().map(|a| a.is_empty()).unwrap_or(true))
    {
        body.insert("tools".into(), tools.clone());
        body.insert("tool_choice".into(), json!("auto"));
    }
    if spec.include_usage {
        body.insert("stream_options".into(), json!({ "include_usage": true }));
    }
    if let Some((field, level)) = spec.reasoning {
        if !field.eq_ignore_ascii_case("none") {
            body.insert(field.to_string(), json!(level));
        }
    }
    if let Some(temperature) = spec.temperature {
        body.insert("temperature".into(), json!(temperature));
    }
    if let Some(max_tokens) = spec.max_tokens {
        body.insert("max_tokens".into(), json!(max_tokens));
    }
    Value::Object(body)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn identity<'a>(chat_id: &'a str) -> RequestIdentity<'a> {
        RequestIdentity {
            product: "hook-web",
            version: "1.2.3",
            surface: "chat",
            chat_id,
            agent_id: None,
            message_id: Some("m_1"),
        }
    }

    #[test]
    fn opencode_is_recognised_by_its_host_and_nothing_else() {
        for endpoint in [
            "https://opencode.ai/zen/v1",
            "https://opencode.ai/zen/go/v1/chat/completions",
            "https://OPENCODE.AI/inference/go/openai/v1",
            "https://api.opencode.ai/v1",
            "https://opencode.ai.:443/v1",
        ] {
            assert!(is_opencode_endpoint(endpoint), "{endpoint}");
        }
        for endpoint in [
            "https://api.deepseek.com/v1",
            "https://hookcode.io/api/v1",
            "https://opencode.ai.example.test/v1",
            "https://notopencode.ai/v1",
            "https://opencode.ai@other.example.test/v1",
            "https://example.test/opencode.ai?provider=opencode.ai",
            "https://byok.hookcode.io/v1/chat/completions",
            "opencode.ai/v1",
            "not a URL",
        ] {
            assert!(!is_opencode_endpoint(endpoint), "{endpoint}");
        }
    }

    #[test]
    fn one_conversation_is_one_opencode_session_everywhere() {
        // The value is derived, not invented: the same chat is the same session
        // on every request, in every product, and a different chat is another.
        let first = request_headers(
            "https://opencode.ai/zen/go/v1/chat/completions",
            &identity("chat_a"),
            true,
        );
        let next = request_headers(
            "https://opencode.ai/zen/go/v1/chat/completions",
            &identity("chat_a"),
            true,
        );
        let other = request_headers(
            "https://opencode.ai/zen/go/v1/chat/completions",
            &identity("chat_b"),
            true,
        );
        let session = &first.automatic[0].1;
        assert_eq!(first.automatic[0].0, "x-opencode-session");
        assert_eq!(session, &opencode_session("chat_a"));
        assert!(session.starts_with("hook-"));
        assert_eq!(first, next);
        assert_ne!(session, &other.automatic[0].1);
        // The provider is told which client is calling.
        assert_eq!(first.user_agent.as_deref(), Some("Hook/1.2.3"));
    }

    #[test]
    fn a_personal_endpoint_gets_no_attribution_and_others_get_it_all() {
        let personal = request_headers("https://api.example.test/v1", &identity("chat_a"), true);
        assert!(personal.attribution.is_empty());
        assert!(personal.automatic.is_empty());
        assert!(personal.user_agent.is_none());

        let proxied = request_headers(
            "https://hookcode.io/api/v1/chat/completions",
            &identity("chat_a"),
            false,
        );
        let names: Vec<&str> = proxied.attribution.iter().map(|(name, _)| name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "X-Hook-Client",
                "X-Hook-Surface",
                "X-Hook-Chat-Id",
                "X-Hook-App-Version",
                "X-Hook-Message-Id"
            ]
        );
        let value = |name: &str| {
            proxied
                .attribution
                .iter()
                .find(|(key, _)| key == name)
                .map(|(_, value)| value.as_str())
                .unwrap()
        };
        assert_eq!(value("X-Hook-Client"), "hook-web");
        assert_eq!(value("X-Hook-Chat-Id"), "chat_a");
        assert_eq!(value("X-Hook-Message-Id"), "m_1");
        assert!(proxied.automatic.is_empty());
    }

    #[test]
    fn a_chat_body_is_the_same_shape_on_every_product() {
        let messages = vec![json!({ "role": "user", "content": "hi" })];
        let tools = tool_schemas(&[ToolSchema {
            name: "execute_code".into(),
            description: "run code".into(),
            parameters: json!({ "type": "object" }),
        }]);
        let body = chat_body(&ChatBody {
            model: "some-model",
            messages: &messages,
            tools: Some(&tools),
            include_usage: true,
            reasoning: Some(("reasoning_effort", "high")),
            temperature: None,
            max_tokens: None,
        });
        assert_eq!(body["model"], "some-model");
        assert_eq!(body["stream"], true);
        assert_eq!(body["tool_choice"], "auto");
        assert_eq!(body["stream_options"]["include_usage"], true);
        assert_eq!(body["reasoning_effort"], "high");
        assert_eq!(body["tools"][0]["function"]["name"], "execute_code");

        // No tools, no usage: neither field is invented, and a reasoning field
        // of "none" sends no level at all.
        let plain = chat_body(&ChatBody {
            model: "m",
            messages: &messages,
            tools: Some(&Value::Array(vec![])),
            include_usage: false,
            reasoning: Some(("none", "high")),
            temperature: Some(0.2),
            max_tokens: Some(64),
        });
        assert!(plain.get("tools").is_none());
        assert!(plain.get("tool_choice").is_none());
        assert!(plain.get("stream_options").is_none());
        assert!(plain.get("none").is_none());
        assert_eq!(plain["temperature"], 0.2);
        assert_eq!(plain["max_tokens"], 64);
    }
}
