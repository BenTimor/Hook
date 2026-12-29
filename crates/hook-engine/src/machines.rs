//! Machines: what one is, how a product names it, and how a script reaches
//! another one.
//!
//! Every Hook product has the same machine model, and the same rules about it:
//! a machine's row in `machines.list`, the errors a name that does not resolve
//! produces, the "[Sent from …]" suffix a user message carries, the frame that
//! says who the person is, and the one request a relayed `execute_code` sends.
//! They live here rather than in one product because a second copy is how two
//! products start giving the model different answers to the same question.
//!
//! What stays outside is the transport: a desktop's relay is a tokio socket, a
//! page's is the browser's WebSocket. Both implement [`Relay`], and the rules on
//! top of it — the request, the timeout, the mapping back to an [`Execution`] —
//! are written once, here.

use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use hook_code::{
    Cancellation, CodeRuntime, Execution, Host, MaybeSend, RunRequest, ScriptErrorKind,
};

/// One row of the account's device list, merged with the live connection state
/// by the relay. The desktop's Machines UI and every product's `machines.list`
/// read this shape.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceView {
    pub id: String,
    pub name: String,
    pub kind: String,
    #[serde(default)]
    pub platform: Option<String>,
    #[serde(default)]
    pub arch: Option<String>,
    #[serde(default)]
    pub app_version: Option<String>,
    #[serde(default)]
    pub product: Option<String>,
    #[serde(default)]
    pub can_host: bool,
    #[serde(default)]
    pub online: bool,
    /// Whether Hook Browser is running on that machine *now*. Products share a
    /// device row and one account file, so `capabilities` holds whichever of
    /// them connected last; this is the live answer the server reads off the
    /// sockets.
    #[serde(default)]
    pub browser_online: bool,
    #[serde(default)]
    pub host_online: bool,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub remote_allowed: bool,
    #[serde(default)]
    pub last_seen: Option<String>,
    #[serde(default)]
    pub capabilities: Option<Value>,
    #[serde(default)]
    pub specs: Option<Value>,
}

/// One machine as `machines.list` shows it: the same row shape whichever
/// product is answering, so the model does not have two kinds of machine to
/// learn.
pub fn device_row(device: &DeviceView, self_id: &str) -> Value {
    json!({
        "machine": device.name,
        "id": device.id,
        "kind": device.kind,
        "platform": device.platform,
        "online": device.online,
        "can_run_agents": device.host_online,
        "this_computer": device.id == self_id,
        "remote_allowed": device.remote_allowed,
        "projects": device.specs.as_ref().and_then(|specs| specs.get("projects")).cloned(),
        // A tab can be read where Hook Browser is *running*. Without this the
        // model has to try a machine to find out.
        "can_read_pages": device.browser_online,
    })
}

/// The whole answer of `machines.list`: the rows, whether anything is
/// connected, and the one line that tells the model what to do with them.
pub fn machines_view(machines: Vec<Value>, connected: bool, message: Option<String>) -> Value {
    let hint = if machines.is_empty() {
        "No computers are connected. Ask the user to turn one on, or add a cloud machine."
    } else {
        "Name one of these machines in `execute_code`; the functions inside do not take a machine."
    };
    json!({
        "machines": machines,
        "connected": connected,
        "message": message,
        "hint": hint,
    })
}

/// The sentence for a name that is on no machine of the account.
pub fn no_such_machine(requested: &str) -> String {
    format!(
        "There is no machine called \"{requested}\". Call list_machines for the current names."
    )
}

/// The sentence the engine gives when a script named a machine that is not in
/// its book. It is a tool result rather than a refusal, because the model can
/// read the name list and try again.
pub fn unavailable_message(machine: &str) -> String {
    format!(
        "No machine named `{machine}` is running Hook right now. Call machines.list for the current names."
    )
}

/// Resolves a machine name against the account's devices: an exact id or name
/// first, then a substring of a name. An ambiguous name is a question, not a
/// guess.
pub fn pick_device<'a>(
    devices: &'a [DeviceView],
    requested: &str,
) -> Result<&'a DeviceView, String> {
    let exact: Vec<&DeviceView> = devices
        .iter()
        .filter(|device| device.id == requested || device.name.eq_ignore_ascii_case(requested))
        .collect();
    let candidates: Vec<&DeviceView> = if exact.is_empty() {
        let needle = requested.to_ascii_lowercase();
        devices
            .iter()
            .filter(|device| device.name.to_ascii_lowercase().contains(&needle))
            .collect()
    } else {
        exact
    };
    match candidates.as_slice() {
        [] => Err(no_such_machine(requested)),
        [one] => Ok(one),
        many => Err(format!(
            "Which machine? {}",
            many.iter()
                .map(|device| device.name.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        )),
    }
}

/// Why a machine cannot take agent work, or `None` when it can. One answer for
/// every product: a phone that names a machine gets the same words a desktop
/// does.
pub fn agent_refusal(device: &DeviceView) -> Option<String> {
    if !device.can_host {
        return Some(format!(
            "\"{}\" cannot run coding agents. Choose a computer running Hook.",
            device.name
        ));
    }
    if !device.host_online {
        return Some(format!(
            "\"{}\" is not running Hook right now. Turn it on, then ask again.",
            device.name
        ));
    }
    None
}

/// How a user message names the device it was typed on. It is stored on the
/// message, not put in the prompt, so the request prefix stays the same when
/// the conversation is read on another host.
pub fn origin(machine: &str) -> String {
    let name = machine.trim();
    if name.is_empty() {
        "Hook".into()
    } else {
        format!("Hook on {name}")
    }
}

/// Appends the "[Sent from …]" line a user message carries to the model. The
/// stored message stays what the person typed; this is only what is sent.
pub fn with_origin(text: &mut String, origin: Option<&str>) {
    if let Some(origin) = origin.map(str::trim).filter(|origin| !origin.is_empty()) {
        text.push_str("\n\n[Sent from ");
        text.push_str(origin);
        text.push(']');
    }
}

/// The signed-in person, as the account service reports them. Every product
/// builds this from its own session (a desktop's store, a tab's boot) and the
/// frame below is written once.
#[derive(Clone, Debug, Default)]
pub struct Identity {
    pub name: String,
    pub email: String,
    pub subject: String,
    pub plan: Option<String>,
}

impl Identity {
    /// Normalises what a product knows: an empty name falls back to the email's
    /// local part, exactly as the desktop always did.
    pub fn new(
        name: Option<&str>,
        email: Option<&str>,
        subject: &str,
        plan: Option<&str>,
    ) -> Self {
        let email = email.unwrap_or_default().trim().to_string();
        let name = name
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_string)
            .or_else(|| email.split('@').next().map(str::to_string))
            .unwrap_or_default();
        Self {
            name,
            email,
            subject: subject.trim().to_string(),
            plan: plan
                .map(str::trim)
                .filter(|plan| !plan.is_empty())
                .map(str::to_string),
        }
    }
}

/// The frame that says who the agent is talking to. `None` when nobody is
/// signed in, which is the only case where the agent has to ask.
pub fn identity_frame(identity: &Identity) -> Option<String> {
    if identity.name.is_empty() && identity.subject.is_empty() {
        return None;
    }
    let mut text = String::from("## Who you are talking to\n");
    if !identity.name.is_empty() {
        text.push_str(&format!("- Name: {}\n", identity.name));
    }
    if !identity.email.is_empty() {
        text.push_str(&format!("- Email: {}\n", identity.email));
    }
    text.push_str(&format!("- Account subject: {}\n", identity.subject));
    if let Some(plan) = identity.plan.as_deref() {
        text.push_str(&format!("- Plan: {plan}\n"));
    }
    text.push_str(
        "\nThis is the signed-in account on this machine, read from their profile - not something to work out from the data. In their messages, \"I\", \"me\" and \"my\" always mean this person: filter on the subject above rather than on the name that appears on most of the work, because someone can be an editor looking at a board its owner filled. Say the name (and, when a project is in view, their role in it) when the answer depends on who they are, so a wrong assumption is visible instead of silent.",
    );
    Some(text)
}

/// The reminder that goes with the first reply of an untitled conversation.
/// `None` once it has a title, and on later turns.
pub fn title_hint(untitled: bool, visible_user_messages: usize) -> Option<String> {
    if !untitled || visible_user_messages != 1 {
        return None;
    }
    Some(
        "## This conversation has no title yet\nCall `set_title` now with a short name for it (three to six words, no quotes), then carry on with your answer."
            .to_string(),
    )
}

/// Joins the parts of one request's trailing frame. `None` when there is
/// nothing to say, so a request never ends in an empty message.
pub fn context_frame(parts: Vec<String>) -> Option<String> {
    let parts: Vec<String> = parts
        .into_iter()
        .filter(|part| !part.trim().is_empty())
        .collect();
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("\n\n"))
    }
}

/// Why a relay RPC failed, as the relay itself reports it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RelayFailure {
    pub code: String,
    pub message: String,
}

/// The relay, as a product has it: one request to one machine, and the clock
/// that lets a stopped turn stop waiting for the answer.
#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
pub trait Relay: MaybeSend {
    async fn rpc(
        &self,
        host_id: &str,
        method: &str,
        params: Value,
        wait: Duration,
    ) -> Result<Value, RelayFailure>;

    /// Resolves when the turn is stopped, so a pending RPC stops being waited
    /// on. The transport supplies the clock: tokio on a computer, nothing at
    /// all in a page, where a stop only takes effect between rounds.
    async fn stopped(&self, cancel: &Cancellation) {
        let _ = cancel;
        std::future::pending::<()>().await
    }
}

/// Where the turn that sent a remote script lives.
///
/// A script's `cleanup.add` is recorded on the machine running the turn, not on
/// the machine the script happens to run on, so that machine has to be
/// reachable when the turn ends. The relay address is the device id plus the
/// process instance, because two processes of one computer can be connected at
/// once (Hook's window and Hook Browser's host).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RemoteOrigin {
    pub device: String,
    pub instance: String,
}

/// What a remote script needs to know about its turn beyond the code itself.
#[derive(Clone, Debug, Default)]
pub struct CodeRunRoute {
    /// The turn's machine, when this script is part of a turn. Cleanup calls go
    /// there over the relay; an older controller sends none, and cleanup is
    /// refused on that machine.
    pub origin: Option<RemoteOrigin>,
    /// True when the script is itself a cleanup step: it runs after the turn
    /// and cannot register or cancel cleanup.
    pub cleanup: bool,
}

/// The request a controller sends to run a script on another machine, and how
/// long it waits for the answer. Fifty seconds is the relay's budget, not the
/// model's timeout.
pub fn code_run_params(
    chat_id: &str,
    user_initiated: bool,
    request: &RunRequest,
    route: &CodeRunRoute,
) -> (Value, Duration) {
    let timeout_ms = (request.limits.timeout.as_millis() as u64).clamp(1_000, 50_000);
    let mut params = json!({
        "chatId": chat_id,
        "userInitiated": user_initiated,
        "code": request.code,
        "timeoutMs": timeout_ms,
        "maxOutputBytes": request.limits.max_output_bytes,
        "maxOutputLines": request.limits.max_output_lines,
        "memoryBytes": request.limits.memory_bytes,
        "stackBytes": request.limits.stack_bytes,
        "maxHostCalls": request.limits.max_host_calls,
    });
    if let Some(origin) = &route.origin {
        if !origin.device.trim().is_empty() {
            params["origin"] = Value::String(origin.device.clone());
            params["originInstance"] = Value::String(origin.instance.clone());
        }
    }
    if route.cleanup {
        params["cleanup"] = Value::Bool(true);
    }
    (params, Duration::from_millis(timeout_ms + 5_000))
}

/// What a machine's answer to `code.run` means: the execution it sent, or the
/// error a relay failure becomes.
pub fn execution_from_reply(answer: Result<Value, RelayFailure>) -> Execution {
    match answer {
        Ok(value) => serde_json::from_value::<Execution>(value).unwrap_or_else(|error| {
            Execution::failed(
                ScriptErrorKind::Internal,
                format!("The machine answered with an execution this build cannot read: {error}"),
            )
        }),
        Err(error) => {
            let timed_out = error.code == "timeout";
            Execution::failed(
                if timed_out {
                    ScriptErrorKind::Timeout
                } else {
                    ScriptErrorKind::Unavailable
                },
                if timed_out {
                    "The remote run did not finish within the relay's 50-second budget.".into()
                } else {
                    error.message
                },
            )
        }
    }
}

/// A machine reached over the relay. The script travels as one `code.run` RPC
/// and the host that answers runs it with its own engine host, so the rules in
/// the script are the rules of the machine it ran on.
#[derive(Clone)]
pub struct RemoteCodeRuntime {
    relay: Arc<dyn Relay>,
    host_id: String,
    chat_id: String,
    user_initiated: bool,
    route: CodeRunRoute,
}

impl RemoteCodeRuntime {
    pub fn new(
        relay: Arc<dyn Relay>,
        host_id: impl Into<String>,
        chat_id: impl Into<String>,
        user_initiated: bool,
    ) -> Self {
        Self {
            relay,
            host_id: host_id.into(),
            chat_id: chat_id.into(),
            user_initiated,
            route: CodeRunRoute::default(),
        }
    }

    /// Send this script as part of a turn: a cleanup step it registers is
    /// recorded on the machine running the turn (`origin`), and at the end of
    /// that turn the step runs on the machine the script ran on.
    pub fn with_route(mut self, route: CodeRunRoute) -> Self {
        self.route = route;
        self
    }
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
impl CodeRuntime for RemoteCodeRuntime {
    async fn run(&self, request: RunRequest, _host: Arc<dyn Host>) -> Execution {
        let (params, wait) =
            code_run_params(&self.chat_id, self.user_initiated, &request, &self.route);
        let call = Box::pin(self.relay.rpc(&self.host_id, "code.run", params, wait));
        let stopped = Box::pin(self.relay.stopped(&request.cancel));
        match futures_util::future::select(call, stopped).await {
            futures_util::future::Either::Left((answer, _)) => execution_from_reply(answer),
            futures_util::future::Either::Right(((), _)) => Execution::failed(
                ScriptErrorKind::Cancelled,
                "The turn was stopped. The machine may finish the script it had already started.",
            ),
        }
    }
}

/// A machine that cannot run a script right now, and the sentence saying why.
/// It is a runtime rather than an error so the engine's tool result carries the
/// reason the model can act on.
pub struct UnavailableRuntime {
    message: String,
}

impl UnavailableRuntime {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
impl CodeRuntime for UnavailableRuntime {
    async fn run(&self, _request: RunRequest, _host: Arc<dyn Host>) -> Execution {
        Execution::failed(ScriptErrorKind::Unavailable, self.message.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    struct MockRelay {
        sent: Mutex<Vec<(String, String, Value)>>,
        answer: Result<Value, RelayFailure>,
        cancel_first: bool,
        /// Never answers, like a machine that is still thinking.
        hangs: bool,
    }

    #[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
    #[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
    impl Relay for MockRelay {
        async fn rpc(
            &self,
            host_id: &str,
            method: &str,
            params: Value,
            _wait: Duration,
        ) -> Result<Value, RelayFailure> {
            self.sent
                .lock()
                .unwrap()
                .push((host_id.to_string(), method.to_string(), params));
            if self.hangs {
                std::future::pending::<()>().await;
            }
            self.answer.clone()
        }

        async fn stopped(&self, cancel: &Cancellation) {
            if self.cancel_first {
                cancel.cancel();
            }
            if cancel.is_cancelled() {
                return;
            }
            std::future::pending::<()>().await
        }
    }

    fn request() -> RunRequest {
        RunRequest {
            code: "return 1".into(),
            functions: vec![],
            limits: hook_code::Limits::default(),
            cancel: Cancellation::new(),
        }
    }

    #[test]
    fn a_user_message_says_which_origin_sent_it() {
        let mut text = "hello".to_string();
        with_origin(&mut text, Some("Hook on Hook Web"));
        assert_eq!(text, "hello\n\n[Sent from Hook on Hook Web]");
        let mut plain = "hello".to_string();
        with_origin(&mut plain, None);
        assert_eq!(plain, "hello");
        assert_eq!(origin("BMO"), "Hook on BMO");
        assert_eq!(origin("  "), "Hook");
    }

    #[test]
    fn the_identity_frame_is_the_desktop_one() {
        let who = Identity::new(Some(" Ben "), Some("ben@example.com"), "sub_1", Some("pro"));
        let frame = identity_frame(&who).expect("frame");
        assert!(frame.starts_with("## Who you are talking to\n"), "{frame}");
        assert!(frame.contains("- Name: Ben\n"), "{frame}");
        assert!(frame.contains("- Email: ben@example.com\n"), "{frame}");
        assert!(frame.contains("- Account subject: sub_1\n"), "{frame}");
        assert!(frame.contains("- Plan: pro\n"), "{frame}");
        // No name: the email's local part stands in, as the desktop always did.
        let anon = Identity::new(None, Some("ben@example.com"), "sub_1", None);
        assert_eq!(anon.name, "ben");
        // Nobody signed in: no frame at all.
        assert!(identity_frame(&Identity::new(None, None, "", None)).is_none());
    }

    #[test]
    fn the_title_hint_fires_once_on_an_untitled_first_reply() {
        assert!(title_hint(true, 1).is_some());
        assert!(title_hint(true, 2).is_none());
        assert!(title_hint(false, 1).is_none());
    }

    #[test]
    fn a_context_frame_joins_what_there_is_and_is_none_when_empty() {
        assert!(context_frame(vec![]).is_none());
        assert_eq!(
            context_frame(vec!["a".into(), " ".into(), "b".into()]).as_deref(),
            Some("a\n\nb")
        );
    }

    #[test]
    fn a_machine_name_resolves_exactly_then_by_substring() {
        let devices = vec![
            DeviceView {
                id: "dev_a".into(),
                name: "studio".into(),
                kind: "desktop".into(),
                platform: None,
                arch: None,
                app_version: None,
                product: None,
                can_host: true,
                online: true,
                browser_online: false,
                host_online: true,
                role: "host".into(),
                remote_allowed: true,
                last_seen: None,
                capabilities: None,
                specs: None,
            },
            DeviceView {
                id: "dev_b".into(),
                name: "studio laptop".into(),
                kind: "desktop".into(),
                platform: None,
                arch: None,
                app_version: None,
                product: None,
                can_host: true,
                online: false,
                browser_online: false,
                host_online: false,
                role: "controller".into(),
                remote_allowed: false,
                last_seen: None,
                capabilities: None,
                specs: None,
            },
        ];
        assert_eq!(pick_device(&devices, "STUDIO").unwrap().id, "dev_a");
        assert_eq!(pick_device(&devices, "dev_b").unwrap().id, "dev_b");
        // A substring matching both asks rather than guessing.
        let error = pick_device(&devices, "stu").unwrap_err();
        assert!(error.starts_with("Which machine? "), "{error}");
        let missing = pick_device(&devices, "phone").unwrap_err();
        assert!(missing.contains("no machine called \"phone\""), "{missing}");
        assert_eq!(agent_refusal(&devices[1]).unwrap(), "\"studio laptop\" is not running Hook right now. Turn it on, then ask again.");
        assert!(agent_refusal(&devices[0]).is_none());
    }

    #[test]
    fn a_relayed_run_sends_code_run_and_reads_the_execution_back() {
        let relay = Arc::new(MockRelay {
            sent: Mutex::new(Vec::new()),
            answer: Ok(serde_json::to_value(Execution::ok(
                Some(json!(42)),
                "hi".into(),
                String::new(),
            ))
            .unwrap()),
            cancel_first: false,
            hangs: false,
        });
        let runtime = RemoteCodeRuntime::new(relay.clone(), "dev_a", "chat_1", true);
        let execution = futures::executor::block_on(runtime.run(request(), Arc::new(NoHost)));
        assert!(execution.error.is_none(), "{execution:?}");
        assert_eq!(execution.value, Some(json!(42)));
        let sent = relay.sent.lock().unwrap();
        assert_eq!(sent[0].0, "dev_a");
        assert_eq!(sent[0].1, "code.run");
        assert_eq!(sent[0].2["chatId"], "chat_1");
        assert_eq!(sent[0].2["userInitiated"], true);
        assert_eq!(sent[0].2["code"], "return 1");
        assert!(sent[0].2["timeoutMs"].as_u64().unwrap() <= 50_000);
    }

    #[test]
    fn a_turn_route_travels_with_the_script() {
        let route = CodeRunRoute {
            origin: Some(RemoteOrigin {
                device: "dev_bmo".into(),
                instance: "inst_1".into(),
            }),
            cleanup: false,
        };
        let (params, _) = code_run_params("chat_1", true, &request(), &route);
        assert_eq!(params["origin"], "dev_bmo");
        assert_eq!(params["originInstance"], "inst_1");
        assert!(params.get("cleanup").is_none());
        let cleanup = CodeRunRoute {
            origin: None,
            cleanup: true,
        };
        let (params, _) = code_run_params("chat_1", true, &request(), &cleanup);
        assert_eq!(params["cleanup"], true);
        assert!(params.get("origin").is_none());
        let (params, _) = code_run_params("chat_1", true, &request(), &CodeRunRoute::default());
        assert!(params.get("origin").is_none());
        assert!(params.get("cleanup").is_none());
    }

    #[test]
    fn a_relay_timeout_is_a_timeout_and_anything_else_is_unavailable() {
        let timed = execution_from_reply(Err(RelayFailure {
            code: "timeout".into(),
            message: "The machine did not answer in time.".into(),
        }));
        assert_eq!(
            timed.error.as_ref().unwrap().kind,
            ScriptErrorKind::Timeout
        );
        let offline = execution_from_reply(Err(RelayFailure {
            code: "device_offline".into(),
            message: "That machine is not running Hook right now.".into(),
        }));
        assert_eq!(
            offline.error.as_ref().unwrap().kind,
            ScriptErrorKind::Unavailable
        );
        assert_eq!(
            offline.error.unwrap().message,
            "That machine is not running Hook right now."
        );
        let garbled = execution_from_reply(Ok(json!({ "nope": true })));
        assert_eq!(
            garbled.error.as_ref().unwrap().kind,
            ScriptErrorKind::Internal
        );
    }

    #[test]
    fn a_stopped_turn_does_not_wait_for_the_machine() {
        let relay = Arc::new(MockRelay {
            sent: Mutex::new(Vec::new()),
            answer: Err(RelayFailure {
                code: "timeout".into(),
                message: String::new(),
            }),
            cancel_first: true,
            hangs: true,
        });
        let runtime = RemoteCodeRuntime::new(relay.clone(), "dev_a", "chat_1", true);
        let execution = futures::executor::block_on(runtime.run(request(), Arc::new(NoHost)));
        assert_eq!(
            execution.error.as_ref().unwrap().kind,
            ScriptErrorKind::Cancelled
        );
    }

    #[test]
    fn an_unavailable_machine_explains_itself() {
        let runtime = UnavailableRuntime::new(unavailable_message("ghost"));
        let execution = futures::executor::block_on(runtime.run(request(), Arc::new(NoHost)));
        let error = execution.error.unwrap();
        assert_eq!(error.kind, ScriptErrorKind::Unavailable);
        assert_eq!(
            error.message,
            "No machine named `ghost` is running Hook right now. Call machines.list for the current names."
        );
    }

    struct NoHost;

    #[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
    #[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
    impl Host for NoHost {
        fn call(&self, name: &str, _args: &Value) -> Result<Value, hook_code::HostError> {
            Err(hook_code::HostError::unavailable("no host").at(name))
        }

        fn call_future<'a>(&'a self, _name: &'a str, _args: &'a Value) -> hook_code::HostFuture<'a> {
            Box::pin(async { Err(hook_code::HostError::unavailable("no host")) })
        }

        fn context(&self) -> hook_code::HostContext {
            hook_code::HostContext::default()
        }
    }
}
