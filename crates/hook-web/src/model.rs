//! The model boundary, on a transport a page can have.
//!
//! `hook-core`'s adapter is built on `reqwest`; a tab has `fetch`. Both end in the
//! same place — one OpenAI-compatible request, a streamed body — so this crate
//! takes the *bytes* as an injected [`Transport`] and keeps everything that
//! decides what the model sees inside Rust:
//!
//! - the history is built by `hook_engine::history`, the same serializer the
//!   desktop uses, so the request prefix is identical across products;
//! - the framing, the deltas and the tool-call accumulation are [`crate::sse`];
//! - the engine sees one [`Completion`] either way.
//!
//! A page supplies a transport that calls `fetch`; a test supplies one that
//! replays a recorded stream. Neither can change what is sent.

use std::pin::Pin;
use std::sync::Arc;

use futures_util::{Stream, StreamExt};
use hook_code::Cancellation;
use hook_engine::events::{EngineEvent, EventSink};
use hook_engine::history::{provider_history, ReasoningEcho};
use hook_engine::message::Message;
use hook_engine::model::{Completion, Model, ModelError, Request, StopReason, Usage};

use crate::sse::{Delta, StreamParser};

/// The response body as it arrives: bytes, then more bytes, then an end.
///
/// A page's reader holds a `Uint8Array` from a `ReadableStream`, which is not
/// `Send`; a native stream is. Same alias, same use, and the target decides —
/// the rule `hook_code::MaybeSend` states for a trait, applied to a stream.
#[cfg(not(target_arch = "wasm32"))]
pub type ByteStream = Pin<Box<dyn Stream<Item = Result<Vec<u8>, String>> + Send>>;
#[cfg(target_arch = "wasm32")]
pub type ByteStream = Pin<Box<dyn Stream<Item = Result<Vec<u8>, String>>>>;

/// One request to the provider.
#[derive(Clone, Debug)]
pub struct HttpRequest {
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: String,
}

/// Sends one request and streams the answer.
///
/// The browser implementation calls `fetch` and yields the body reader's chunks.
/// It holds a JS handle, which is not `Send`; a page builds it behind an index
/// into a thread-local registry so this trait stays uniform with the native one.
#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
pub trait Transport: hook_code::MaybeSend {
    async fn post(&self, request: HttpRequest) -> Result<ByteStream, String>;
}

/// The model, as a tab reaches it.
pub struct WebModel {
    pub transport: Arc<dyn Transport>,
    pub url: String,
    pub model: String,
    pub headers: Vec<(String, String)>,
    /// How reasoning from earlier turns is replayed. `Auto` is what the desktop
    /// uses by default.
    pub echo: ReasoningEcho,
    /// Thinking models reject a request that drops their own reasoning.
    pub require_reasoning: bool,
    /// An extra body field the endpoint wants, e.g. a thinking level.
    pub reasoning_param: Option<(String, String)>,
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
impl Model for WebModel {
    async fn complete(
        &self,
        request: &Request,
        events: &dyn EventSink,
        cancel: &Cancellation,
    ) -> Result<Completion, ModelError> {
        if cancel.is_cancelled() {
            return Err(ModelError::Cancelled);
        }

        // The stream's wall-clock span on the page's own clock: the same
        // milliseconds the desktop times with std::time::Instant, so the
        // average speed means one thing in both products. A page has no
        // Instant on wasm32; `crate::now_ms` is Date.now() there.
        let stream_started = crate::now_ms();
        let body = self.body(request);
        let stream = self
            .transport
            .post(HttpRequest {
                url: self.url.clone(),
                headers: self.headers.clone(),
                body,
            })
            .await
            .map_err(|error| {
                if cancel.is_cancelled() {
                    ModelError::Cancelled
                } else {
                    ModelError::Failed(error)
                }
            })?;

        let mut parser = StreamParser::new();
        let mut stream = stream;
        while let Some(chunk) = stream.next().await {
            if cancel.is_cancelled() {
                return Err(ModelError::Cancelled);
            }
            let bytes = chunk.map_err(|error| {
                if cancel.is_cancelled() {
                    ModelError::Cancelled
                } else {
                    ModelError::Failed(error)
                }
            })?;
            for delta in parser.push(&bytes) {
                match delta {
                    Delta::Text(text) => events.event(EngineEvent::TextDelta(text)),
                    Delta::Reasoning { text, .. } => {
                        events.event(EngineEvent::ReasoningDelta(text))
                    }
                    Delta::Usage(usage) => events.event(EngineEvent::Usage(usage)),
                    Delta::Error(message) => return Err(ModelError::Failed(message)),
                    Delta::Done | Delta::Ignored => {}
                }
            }
            if parser.is_done() {
                break;
            }
        }

        if cancel.is_cancelled() {
            return Err(ModelError::Cancelled);
        }
        if let Some(failure) = parser.failure() {
            return Err(ModelError::Failed(failure.to_string()));
        }

        let calls = parser.tool_calls();
        let mut message = Message::assistant(parser.text().to_string());
        if let Some((field, text)) = parser.reasoning() {
            message.reasoning = Some(text.to_string());
            message.reasoning_field = Some(field.to_string());
        }
        let stop = if calls.is_empty() {
            StopReason::End
        } else {
            message.tool_calls = calls;
            StopReason::ToolCall
        };

        Ok(Completion {
            message,
            usage: parser.usage(),
            stop,
            stream_ms: (crate::now_ms() - stream_started).max(0) as u64,
        })
    }
}

impl WebModel {
    /// The request body, which is the one thing a provider contract fixes.
    ///
    /// Built by `hook_engine::request::chat_body`, the same builder the desktop
    /// uses: the tool list, `tool_choice`, `stream_options.include_usage` and
    /// the reasoning field are the desktop's, not this transport's opinion.
    fn body(&self, request: &Request) -> String {
        let history = provider_history(
            &request.system,
            &request.messages,
            &self.echo,
            self.require_reasoning,
        );
        let tools = hook_engine::request::tool_schemas(&request.tools);
        let reasoning = self
            .reasoning_param
            .as_ref()
            .map(|(field, value)| (field.as_str(), value.as_str()));
        let body = hook_engine::request::chat_body(&hook_engine::request::ChatBody {
            model: &self.model,
            messages: &history,
            tools: Some(&tools),
            // The desktop asks every endpoint for the usage block in the stream
            // (`[provider] stream_usage`, on by default), and a gateway that
            // honours it only when asked sends no token counts in the tab
            // without it.
            include_usage: true,
            reasoning,
            temperature: None,
            max_tokens: None,
        });
        body.to_string()
    }
}

/// Usage is re-exported so a caller reading a [`Completion`] does not have to
/// reach into `hook-engine` for the type it sees there.
pub use hook_engine::model::Usage as ModelUsage;
const _: fn() -> Usage = || Usage::default();

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::stream;
    use hook_engine::events::EventSink;
    use hook_engine::message::Role;
    use hook_engine::model::ToolSchema;
    use serde_json::{json, Value};
    use std::sync::Mutex;

    struct Replay {
        chunks: Mutex<Option<Vec<Result<Vec<u8>, String>>>>,
        seen: Mutex<Vec<HttpRequest>>,
    }

    impl Replay {
        fn new(chunks: Vec<Result<Vec<u8>, String>>) -> Arc<Self> {
            Arc::new(Self {
                chunks: Mutex::new(Some(chunks)),
                seen: Mutex::new(Vec::new()),
            })
        }
    }

    #[async_trait::async_trait]
    impl Transport for Replay {
        async fn post(&self, request: HttpRequest) -> Result<ByteStream, String> {
            self.seen.lock().unwrap().push(request);
            let chunks = self.chunks.lock().unwrap().take().unwrap_or_default();
            Ok(Box::pin(stream::iter(chunks)))
        }
    }

    #[derive(Default)]
    struct Collected(Mutex<Vec<String>>);

    impl EventSink for Collected {
        fn event(&self, event: EngineEvent) {
            let label = match event {
                EngineEvent::TextDelta(text) => format!("text:{text}"),
                EngineEvent::ReasoningDelta(text) => format!("reasoning:{text}"),
                EngineEvent::Usage(usage) => format!("usage:{}", usage.input_tokens),
                EngineEvent::ToolStarted { .. } => "tool-started".into(),
                EngineEvent::ToolFinished { .. } => "tool-finished".into(),
                EngineEvent::Round { .. } => "round".into(),
            };
            self.0.lock().unwrap().push(label);
        }
    }

    fn request() -> Request {
        Request {
            system: "SYSTEM".into(),
            messages: vec![Message::user("hello")],
            tools: vec![ToolSchema {
                name: "execute_code".into(),
                description: "run code".into(),
                parameters: json!({ "type": "object" }),
            }],
        }
    }

    fn model(transport: Arc<dyn Transport>) -> WebModel {
        WebModel {
            transport,
            url: "https://example.test/v1/chat/completions".into(),
            model: "some-model".into(),
            headers: vec![("Authorization".into(), "Bearer t".into())],
            echo: ReasoningEcho::Auto,
            require_reasoning: true,
            reasoning_param: None,
        }
    }

    #[test]
    fn an_answer_streams_through_and_becomes_one_message() {
        let replay = Replay::new(vec![Ok(
            b"data: {\"choices\":[{\"delta\":{\"content\":\"Hel\"}}]}\n\n\
              data: {\"choices\":[{\"delta\":{\"content\":\"lo\"}}]}\n\n\
              data: {\"usage\":{\"prompt_tokens\":12,\"completion_tokens\":3}}\n\n\
              data: [DONE]\n\n"
                .to_vec(),
        )]);
        let events = Collected::default();
        let done = futures::executor::block_on(
            model(replay.clone()).complete(&request(), &events, &Cancellation::new()),
        )
        .expect("a completion");

        assert_eq!(done.message.content, "Hello");
        assert_eq!(done.message.role, Role::Assistant);
        assert_eq!(done.stop, StopReason::End);
        assert_eq!(done.usage.input_tokens, 12);
        assert_eq!(done.usage.output_tokens, 3);
        assert_eq!(
            *events.0.lock().unwrap(),
            vec!["text:Hel".to_string(), "text:lo".to_string(), "usage:12".to_string()]
        );
    }

    #[test]
    fn the_body_carries_the_shared_history_and_the_tools() {
        let replay = Replay::new(vec![Ok(b"data: [DONE]\n\n".to_vec())]);
        let _ = futures::executor::block_on(
            model(replay.clone()).complete(&request(), &Collected::default(), &Cancellation::new()),
        );
        let seen = replay.seen.lock().unwrap();
        let body: Value = serde_json::from_str(&seen[0].body).expect("a request body");
        assert_eq!(body["model"], "some-model");
        assert_eq!(body["stream"], true);
        assert_eq!(body["messages"][0]["role"], "system");
        assert_eq!(body["messages"][0]["content"], "SYSTEM");
        assert_eq!(body["messages"][1]["role"], "user");
        assert_eq!(body["messages"][1]["content"], "hello");
        assert_eq!(body["tools"][0]["function"]["name"], "execute_code");
        // The desktop's body fields, from the shared builder: without these the
        // two products sent different requests to the same provider.
        assert_eq!(body["tool_choice"], "auto");
        assert_eq!(body["stream_options"]["include_usage"], true);
        assert_eq!(seen[0].url, "https://example.test/v1/chat/completions");
        assert_eq!(seen[0].headers[0].1, "Bearer t");
    }

    #[test]
    fn a_tool_call_ends_the_round_so_the_engine_runs_the_script() {
        let replay = Replay::new(vec![Ok(
            b"data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\
              \"function\":{\"name\":\"execute_code\",\"arguments\":\"{\\\"machine\\\":\\\"studio\\\"}\"}}]}}]}\n\n\
              data: [DONE]\n\n"
                .to_vec(),
        )]);
        let done = futures::executor::block_on(model(replay).complete(
            &request(),
            &Collected::default(),
            &Cancellation::new(),
        ))
        .expect("a completion");
        assert_eq!(done.stop, StopReason::ToolCall);
        assert_eq!(done.message.tool_calls.len(), 1);
        assert_eq!(done.message.tool_calls[0].name, "execute_code");
        assert_eq!(done.message.tool_calls[0].arguments, json!({ "machine": "studio" }));
    }

    #[test]
    fn a_stopped_turn_does_not_become_a_half_written_answer() {
        let replay = Replay::new(vec![Ok(
            b"data: {\"choices\":[{\"delta\":{\"content\":\"half\"}}]}\n\n".to_vec(),
        )]);
        let cancel = Cancellation::new();
        cancel.cancel();
        let outcome = futures::executor::block_on(
            model(replay).complete(&request(), &Collected::default(), &cancel),
        );
        assert!(matches!(outcome, Err(ModelError::Cancelled)));
    }

    #[test]
    fn a_connect_failure_is_reported_as_the_transport_said_it() {
        struct Down;
        #[async_trait::async_trait]
        impl Transport for Down {
            async fn post(&self, _request: HttpRequest) -> Result<ByteStream, String> {
                Err("Could not connect to the endpoint.".into())
            }
        }
        let outcome = futures::executor::block_on(
            model(Arc::new(Down)).complete(&request(), &Collected::default(), &Cancellation::new()),
        );
        match outcome {
            Err(ModelError::Failed(message)) => {
                assert!(message.contains("Could not connect"), "{message}")
            }
            other => panic!("expected a failure, got {other:?}"),
        }
    }
}