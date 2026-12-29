//! "Connect with OpenRouter": the official OAuth PKCE flow that hands back a
//! normal API key for the user's own OpenRouter account.
//!
//! Desktop-class products run the loopback flow: a tiny local HTTP server
//! receives the authorization code the browser is redirected with. A phone or
//! a browser tab uses the headless flow: OpenRouter shows a code and the person
//! pastes it here. Both finish by exchanging code + verifier for the key at
//! `/api/v1/auth/keys`; the key is then saved by the ordinary provider form.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use base64::Engine;
use serde::Serialize;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const AUTHORIZE_URL: &str = "https://openrouter.ai/auth";
const EXCHANGE_URL: &str = "https://openrouter.ai/api/v1/auth/keys";
const KEY_LABEL: &str = "Hook";
const FLOW_LIFETIME: Duration = Duration::from_secs(600);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenRouterStart {
    pub flow_id: String,
    pub url: String,
    pub headless: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenRouterPoll {
    /// `pending`, `done` or `error`.
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

enum Phase {
    Pending,
    Done(String),
    Failed(String),
}

struct Flow {
    verifier: String,
    headless: bool,
    cancel: Arc<AtomicBool>,
    phase: Arc<Mutex<Phase>>,
}

static FLOWS: OnceLock<Mutex<HashMap<String, Flow>>> = OnceLock::new();

fn flows() -> &'static Mutex<HashMap<String, Flow>> {
    FLOWS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn code_challenge(verifier: &str) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

fn encode_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        let ch = byte as char;
        if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.' | '~') {
            out.push(ch);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(high), Some(low)) = (hex_value(bytes[i + 1]), hex_value(bytes[i + 2])) {
                out.push(high * 16 + low);
                i += 3;
                continue;
            }
        }
        if bytes[i] == b'+' {
            out.push(b' ');
        } else {
            out.push(bytes[i]);
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn parse_query(query: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
        let name = percent_decode(name);
        if name.is_empty() {
            continue;
        }
        out.insert(name, percent_decode(value));
    }
    out
}

/// A code in the callback request line, e.g. `GET /callback?code=abc HTTP/1.1`.
fn callback_target(request: &str) -> Option<String> {
    let line = request.lines().next()?;
    let mut parts = line.split_whitespace();
    let _method = parts.next()?;
    let target = parts.next()?;
    Some(target.to_string())
}

async fn respond(stream: &mut tokio::net::TcpStream, status: u16, body: &str) {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        _ => "Error",
    };
    let page = format!(
        "<!doctype html><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>Hook</title><body style=\"font-family:system-ui,sans-serif;max-width:34rem;margin:12vh auto;padding:0 1.5rem;line-height:1.6\"><h1 style=\"font-size:1.25rem\">Hook</h1><p>{}</p></body>",
        body
    );
    let response = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n{page}",
        page.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.shutdown().await;
}

fn set_phase(phase: &Arc<Mutex<Phase>>, next: Phase) {
    if let Ok(mut guard) = phase.lock() {
        *guard = next;
    }
}

async fn exchange(code: &str, verifier: &str) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(25))
        .build()
        .map_err(|_| "Could not prepare the connection to OpenRouter. Try again.".to_string())?;
    let response = client
        .post(EXCHANGE_URL)
        .json(&serde_json::json!({
            "code": code,
            "code_verifier": verifier,
            "code_challenge_method": "S256",
        }))
        .send()
        .await
        .map_err(|_| "Could not reach OpenRouter. Check your connection and try again.".to_string())?;
    let status = response.status();
    let body = response.json::<serde_json::Value>().await.unwrap_or(serde_json::Value::Null);
    if !status.is_success() {
        return Err(match status.as_u16() {
            400 | 403 | 404 => "OpenRouter did not accept that sign-in code. Start again and use a new code.".to_string(),
            429 => "OpenRouter is busy right now. Wait a moment and try again.".to_string(),
            _ => "OpenRouter could not finish connecting. Try again.".to_string(),
        });
    }
    let key = body.get("key").and_then(|v| v.as_str()).unwrap_or("").trim();
    if key.is_empty() {
        return Err("OpenRouter returned no key. Try again.".to_string());
    }
    Ok(key.to_string())
}

/// Start a sign-in. The caller opens `url`; a loopback flow then polls
/// `poll`, a headless flow waits for `complete` with the code OpenRouter showed.
pub async fn start(headless: bool) -> Result<OpenRouterStart, String> {
    let verifier = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
    let challenge = code_challenge(&verifier);
    let flow_id = uuid::Uuid::new_v4().to_string();
    let cancel = Arc::new(AtomicBool::new(false));
    let phase = Arc::new(Mutex::new(Phase::Pending));
    let url = if headless {
        format!(
            "{AUTHORIZE_URL}?code_challenge={challenge}&code_challenge_method=S256&key_label={KEY_LABEL}"
        )
    } else {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|_| "Could not open a local sign-in listener. Try again.".to_string())?;
        let port = listener
            .local_addr()
            .map_err(|_| "Could not open a local sign-in listener. Try again.".to_string())?
            .port();
        let callback = encode_component(&format!("http://127.0.0.1:{port}/callback"));
        let url = format!(
            "{AUTHORIZE_URL}?callback_url={callback}&code_challenge={challenge}&code_challenge_method=S256&key_label={KEY_LABEL}"
        );
        let task_verifier = verifier.clone();
        let task_phase = phase.clone();
        let task_cancel = cancel.clone();
        tokio::spawn(async move {
            serve_loopback(listener, task_verifier, task_cancel, task_phase).await;
        });
        url
    };
    flows().lock().unwrap_or_else(|e| e.into_inner()).insert(
        flow_id.clone(),
        Flow { verifier, headless, cancel, phase },
    );
    Ok(OpenRouterStart { flow_id, url, headless })
}

async fn serve_loopback(
    listener: TcpListener,
    verifier: String,
    cancel: Arc<AtomicBool>,
    phase: Arc<Mutex<Phase>>,
) {
    let deadline = tokio::time::Instant::now() + FLOW_LIFETIME;
    loop {
        if cancel.load(Ordering::SeqCst) {
            return;
        }
        let now = tokio::time::Instant::now();
        if now >= deadline {
            set_phase(&phase, Phase::Failed("OpenRouter sign-in timed out. Try again.".to_string()));
            return;
        }
        // Wake periodically so a Cancel drops the listener instead of holding
        // the port until the ten-minute deadline.
        let step = (deadline - now).min(Duration::from_millis(500));
        let accepted = match tokio::time::timeout(step, listener.accept()).await {
            Ok(result) => result,
            Err(_) => continue,
        };
        let Ok((mut stream, _)) = accepted else {
            set_phase(&phase, Phase::Failed("OpenRouter sign-in could not listen for the browser. Try again.".to_string()));
            return;
        };
        let mut buffer = vec![0u8; 8192];
        let read = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut buffer)).await;
        let Ok(Ok(count)) = read else {
            continue;
        };
        let request = String::from_utf8_lossy(&buffer[..count]).to_string();
        let Some(target) = callback_target(&request) else {
            let _ = respond(&mut stream, 400, "That request was not understood.").await;
            continue;
        };
        let (path, query) = match target.split_once('?') {
            Some((path, query)) => (path, query),
            None => (target.as_str(), ""),
        };
        if path != "/callback" {
            let _ = respond(&mut stream, 404, "Nothing is here.").await;
            continue;
        }
        let params = parse_query(query);
        if params.contains_key("error") {
            let _ = respond(&mut stream, 400, "The sign-in was cancelled. You can close this window.").await;
            set_phase(&phase, Phase::Failed("OpenRouter sign-in was cancelled.".to_string()));
            return;
        }
        let code = params.get("code").map(|value| value.trim().to_string()).filter(|value| !value.is_empty());
        let Some(code) = code else {
            let _ = respond(&mut stream, 400, "OpenRouter did not return a sign-in code.").await;
            set_phase(&phase, Phase::Failed("OpenRouter did not return a sign-in code. Try again.".to_string()));
            return;
        };
        let _ = respond(&mut stream, 200, "You are connected to Hook. Close this window and return to Hook.").await;
        match exchange(&code, &verifier).await {
            Ok(key) => set_phase(&phase, Phase::Done(key)),
            Err(error) => set_phase(&phase, Phase::Failed(error)),
        }
        return;
    }
}

fn poll_view(phase: &Phase) -> OpenRouterPoll {
    match phase {
        Phase::Pending => OpenRouterPoll { status: "pending".into(), api_key: None, message: None },
        Phase::Done(key) => OpenRouterPoll { status: "done".into(), api_key: Some(key.clone()), message: None },
        Phase::Failed(message) => OpenRouterPoll { status: "error".into(), api_key: None, message: Some(message.clone()) },
    }
}

pub fn poll(flow_id: &str) -> OpenRouterPoll {
    let phase = {
        let map = flows().lock().unwrap_or_else(|e| e.into_inner());
        map.get(flow_id).map(|flow| flow.phase.clone())
    };
    let Some(phase) = phase else {
        return OpenRouterPoll {
            status: "error".into(),
            api_key: None,
            message: Some("That sign-in has expired. Start again.".into()),
        };
    };
    let view = {
        let guard = phase.lock().unwrap_or_else(|e| e.into_inner());
        poll_view(&guard)
    };
    if view.status != "pending" {
        flows().lock().unwrap_or_else(|e| e.into_inner()).remove(flow_id);
    }
    view
}

pub async fn complete(flow_id: &str, code: &str) -> Result<String, String> {
    let code = code.trim();
    if code.is_empty() {
        return Err("Paste the code OpenRouter showed you.".into());
    }
    let flow = flows()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(flow_id)
        .ok_or_else(|| "That sign-in has expired. Start again.".to_string())?;
    if !flow.headless {
        return Err("This sign-in finishes in your browser.".into());
    }
    exchange(code, &flow.verifier).await
}

pub fn cancel(flow_id: &str) {
    if let Some(flow) = flows().lock().unwrap_or_else(|e| e.into_inner()).remove(flow_id) {
        flow.cancel.store(true, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_challenge_matches_the_reference_vector() {
        assert_eq!(code_challenge("abc"), "ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0");
        let verifier = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
        let challenge = code_challenge(&verifier);
        assert_eq!(challenge.len(), 43);
        assert!(challenge.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
    }

    #[test]
    fn callback_queries_decode_codes() {
        let request = "GET /callback?code=abc%2D123&state=x HTTP/1.1\r\nHost: 127.0.0.1\r\n";
        let target = callback_target(request).unwrap();
        let (path, query) = target.split_once('?').unwrap();
        assert_eq!(path, "/callback");
        let params = parse_query(query);
        assert_eq!(params.get("code").map(String::as_str), Some("abc-123"));
    }

    #[test]
    fn callback_url_is_percent_encoded() {
        assert_eq!(
            encode_component("http://127.0.0.1:41234/callback"),
            "http%3A%2F%2F127.0.0.1%3A41234%2Fcallback"
        );
    }

    #[test]
    fn a_poll_of_an_unknown_flow_is_an_error() {
        let view = poll("no-such-flow");
        assert_eq!(view.status, "error");
        assert!(view.api_key.is_none());
    }
}