//! The operations a conversation is driven through.
//!
//! Three surfaces reach the same store and the same turn: Tauri's IPC
//! (`commands.rs`), the loopback channel Hook Browser reads (`channel.rs`) and
//! the relay's remote commands (`remote.rs`). A message from the dock, a Stop
//! pressed on a phone, and a Delete in the relay all end up here — one
//! implementation per operation, so the three cannot disagree about what a chat
//! is allowed to do.
//!
//! This module is deliberately free of Tauri: the host process
//! (`crates/hook-host`) has no window and serves the same channel.

use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use serde_json::json;

use crate::auth::{AuthView, LoginOutcome};
use crate::state::{lock, AppState};
use crate::store::{now_ms, Chat, Message};

/// Remove a conversation this machine owns. Both the local command and the
/// relay's `coding.delete` end here: a host deletes the same way whichever
/// device asked.
pub(crate) fn delete_local_chat(state: &Arc<AppState>, chat_id: &str) -> Result<(), String> {
    // The children are part of this conversation, not orphans in the list.
    crate::subagents::delete_for_parent(state, chat_id);
    // Its background scripts stop with it.
    crate::jobs::remove_chat(state, chat_id);
    state.preview.stop_chat(chat_id);
    state.store.delete(chat_id)?;
    state.sync.wake();
    Ok(())
}

/// Starts the device flow for the browser's sign-in card.
///
/// The browser is the thing on screen, so nothing is opened here. The page shows
/// the code and polls `auth/status`; the poll still runs in this process,
/// because `auth.rs` is what writes the shared account file, and the browser only
/// reads it.
pub(crate) async fn begin_browser_sign_in(state: &Arc<AppState>) -> Result<AuthView, String> {
    crate::analytics::track(state, "sign_in_started");
    let (generation, _device_code, _interval) = match state.auth.begin().await {
        Ok(started) => started,
        Err(error) => {
            let detail = if error.starts_with("Could not reach") {
                "network"
            } else {
                "failed"
            };
            crate::analytics::track_detail(state, "sign_in_failed", Some(detail));
            return Err(error);
        }
    };
    let view = state.auth.view();

    let poll_state = state.clone();
    crate::rt::spawn(async move {
        match poll_state.auth.wait_for_approval(generation).await {
            LoginOutcome::Approved => {
                // Show the app as soon as the token is stored; the model-card
                // probe can finish in the background.
                crate::auth::emit(&poll_state.events, &poll_state.auth.view());
                poll_state.sync.wake();
                poll_state.relay.wake();
                crate::analytics::track(&poll_state, "sign_in_finished");
                // A launch that began on the login screen reports its one
                // `app_opened` now, as the account.
                crate::analytics::app_opened(&poll_state);
                crate::provider::refresh_capabilities(&poll_state).await;
            }
            LoginOutcome::Cancelled => {
                crate::analytics::track_detail(&poll_state, "sign_in_failed", Some("cancelled"));
                crate::auth::emit(&poll_state.events, &poll_state.auth.view());
            }
            LoginOutcome::Failed(message) => {
                poll_state.auth.cancel();
                let detail = crate::analytics::sign_in_failure_detail(&message);
                crate::analytics::track_detail(&poll_state, "sign_in_failed", Some(detail));
                let mut view = poll_state.auth.view();
                view.message = Some(message);
                crate::auth::emit(&poll_state.events, &view);
            }
        }
    });

    Ok(view)
}

/// Write a person's message into a chat and start the turn that answers it.
///
/// The fast path: only the new row is written (Store::append_message), so a
/// message into a conversation whose older rows are still loading is accepted
/// at once and drawn at once; the turn fetches whatever history it needs
/// before it reads the chat (SyncEngine::ensure_complete at the top of a run).
/// A new conversation gets its first row with its first message, so a chat the
/// user opened and left alone never appears in the list.
///
/// `context` is what the sender's window was showing when this message was
/// written. It is recorded for this chat's next turn only — the turn takes it
/// when it starts — so it can never outlive the message that came with it. A
/// send with no context (`None`) clears anything an earlier message left
/// waiting for this chat.
pub(crate) fn send_to_chat(
    state: &Arc<AppState>,
    chat_id: Option<&str>,
    message: Message,
    context: Option<&str>,
) -> Result<String, String> {
    let existing = match chat_id {
        Some(id) => Some(
            state
                .store
                .head(id)?
                .filter(|head| !head.trashed)
                .map(|head| head.meta.id)
                .ok_or_else(|| "Chat not found".to_string())?,
        ),
        None => None,
    };
    let id = match existing {
        Some(id) => {
            state.store.append_message(&id, &message)?;
            id
        }
        None => {
            let mut chat = Chat::new();
            chat.messages.push(message);
            chat.meta.updated_at = now_ms();
            state.store.create(&mut chat)?;
            chat.meta.id.clone()
        }
    };
    state.set_turn_context(&id, context);
    crate::turn::trace("send_message saved");
    state.sync.wake();
    crate::turn::trace("sync woken");

    // A message a person writes always starts its turn here. A conversation is
    // still taken over automatically when the machine holding it goes away
    // mid-turn — the relay's `leaseExpired`, not this function — but sending a
    // message to another machine by hand is gone.
    crate::turn::kick(state.clone(), id.clone());
    // Analytics only: the request has already left, and a personal endpoint is
    // the one thing Hook's own metering never sees.
    if state.settings.custom_provider().is_some() && state.auth.required() {
        crate::analytics::track(state, "byok_turn");
    }
    crate::turn::trace("turn kicked");
    Ok(id)
}

/// A message typed in Hook Browser's dock: text only, an ordinary chat, and the
/// same code path the window uses. The dock's context (the tab it is showing)
/// rides on this message's turn only; it is never written into the process's
/// window context, which belongs to the product window on this computer.
pub(crate) fn send_chat_message(
    state: &Arc<AppState>,
    chat_id: &str,
    text: &str,
    context: Option<&str>,
) -> Result<(), String> {
    let text = text.trim();
    if text.is_empty() {
        return Err("Message is empty".into());
    }
    let mut message = Message::new("user", text, "complete");
    message.origin = Some(crate::devices::origin(state));
    // A message typed while the agent works steers the running turn, the way
    // the window's own send does.
    if state.turns.is_busy(chat_id)
        && crate::engine_turn::steer(state, chat_id, message.clone())?
    {
        return Ok(());
    }
    send_to_chat(state, Some(chat_id), message, context)?;
    Ok(())
}

/// Cancel a chat's stream, without the coding/remote branches `stop_stream`
/// needs: the channel only serves ordinary chats, and the relay's `turn.stop`
/// reaches a phone that is running the conversation's turn. True when there was
/// a stream here to cancel.
pub(crate) fn stop_chat_turn(state: &Arc<AppState>, chat_id: &str) -> bool {
    match lock(&state.streams).get(chat_id).cloned() {
        Some(token) => {
            token.cancel();
            true
        }
        None => false,
    }
}

/// What a Stop got, as the window reads it: whether an engine was told to
/// stop, and which machine's turn it was when the stop was handed to another
/// process (the device's display name, for the sentence the window shows when
/// nothing stopped here).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StopOutcome {
    pub stopped: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
}

/// Stop a chat's turn, wherever its engine runs.
///
/// - A stream in this process is cancelled at once: `stopped: true`.
/// - Otherwise the chat's lease says who holds the turn. No live lease, or a
///   lease this process holds but with no local stream (nothing to cancel
///   here), is `stopped: false` — the window clears its spinner and says so.
/// - A live lease held by another owner — another of the account's machines, or
///   another process of this same computer (Hook's window while the browser's
///   host runs the turn) — gets `turn.stop` sent to that owner; its answer
///   decides `stopped` and its machine's name comes back as `owner`.
pub(crate) async fn stop_turn(state: &Arc<AppState>, chat_id: &str) -> Result<StopOutcome, String> {
    if stop_chat_turn(state, chat_id) {
        return Ok(StopOutcome {
            stopped: true,
            owner: None,
        });
    }
    let Some(lease) = crate::lease::current(state, chat_id).await else {
        return Ok(StopOutcome {
            stopped: false,
            owner: None,
        });
    };
    if !lease.live || lease.owned_here(state) {
        return Ok(StopOutcome {
            stopped: false,
            owner: None,
        });
    }
    let owner = crate::lease::owner_name(state, &lease);
    let answer = remote_rpc(
        state,
        &lease.owner_device,
        "turn.stop",
        json!({ "chatId": chat_id }),
        Duration::from_secs(10),
    )
    .await?;
    Ok(StopOutcome {
        stopped: answer
            .get("stopped")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false),
        owner: Some(owner),
    })
}

/// One RPC to another machine, with its failure flattened to the sentence the
/// host gave.
pub(crate) async fn remote_rpc(
    state: &AppState,
    device_id: &str,
    method: &str,
    params: serde_json::Value,
    timeout: Duration,
) -> Result<serde_json::Value, String> {
    state
        .relay
        .rpc(device_id, method, params, timeout)
        .await
        .map_err(|failure| failure.message)
}

/// A sub-agent conversation whose engine lives on another machine is read-only
/// here: its turn, its folder and its files belong to the host. The window can
/// open its synced copy and read it, but a local edit would start a second
/// engine on a stale copy and then be overwritten by the next sync.
pub(crate) fn owned_elsewhere(state: &AppState, chat: &Chat) -> Option<String> {
    owned_elsewhere_meta(state, &chat.meta)
}

/// The same rule on a chat's meta alone, so a command that only needs the meta
/// does not load the conversation.
pub(crate) fn owned_elsewhere_meta(
    state: &AppState,
    meta: &crate::store::ChatMeta,
) -> Option<String> {
    if meta.agent.is_none() {
        return None;
    }
    let device = meta.device_id.as_deref()?.trim();
    if device.is_empty() || device == crate::devices::local_id(state) {
        return None;
    }
    Some(
        meta.device_name
            .clone()
            .unwrap_or_else(|| "another machine".into()),
    )
}

/// The model one conversation answers with, and this product's default for the
/// next one. The chat window's picker and Hook Browser's dock both write it
/// through here, so the two surfaces cannot disagree about what a pick means.
pub(crate) fn save_chat_model(
    state: &AppState,
    chat_id: &str,
    model: Option<String>,
) -> Result<crate::store::ChatMeta, String> {
    let chosen = model
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    if let Some(ref value) = chosen {
        if value.len() > 200 || !value.contains('/') {
            return Err("A model is named `provider/model`.".into());
        }
    }
    let loaded = state.store.load(chat_id)?;
    if let Some(name) = owned_elsewhere(state, &loaded) {
        return Err(format!(
            "This sub-agent runs on {name}. Change its model on that machine."
        ));
    }
    let chat = state.store.update(chat_id, |chat| {
        chat.meta.model = chosen.clone();
    })?;
    // The next chat, and every sub-agent, starts from the same choice: the
    // picker is one control, not a per-conversation puzzle.
    state.settings.set_model(chosen.as_deref())?;
    crate::analytics::track(state, "model_chosen");
    Ok(chat.meta)
}

/// GET one account route with this product's token.
///
/// Reads of account data with no side effect (the model catalogue, the credit
/// balance): the chat window's picker and Hook Browser's dock both read them
/// here rather than through the sync engine.
pub(crate) async fn account_get(
    state: &AppState,
    path: &str,
) -> Result<serde_json::Value, String> {
    let token = state.auth.token().ok_or("Sign in to Hook first.")?;
    let base = state.auth.base_url().trim_end_matches('/').to_string();
    let response = state
        .auth
        .http()
        .get(format!("{base}{path}"))
        .bearer_auth(token)
        .header("x-hook-device", state.auth.device_id())
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|error| format!("Could not reach Hook: {error}"))?;
    let status = response.status();
    let body: serde_json::Value = response.json().await.unwrap_or_else(|_| serde_json::json!({}));
    if !status.is_success() {
        let message = body
            .pointer("/error/message")
            .and_then(|value| value.as_str())
            .unwrap_or("Hook's service did not answer.");
        return Err(message.to_string());
    }
    Ok(body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stop_outcome_serialises_the_fields_the_window_reads() {
        let stopped = serde_json::to_value(StopOutcome {
            stopped: true,
            owner: None,
        })
        .unwrap();
        assert_eq!(stopped, json!({ "stopped": true }));
        let elsewhere = serde_json::to_value(StopOutcome {
            stopped: false,
            owner: Some("Ben's PC".into()),
        })
        .unwrap();
        assert_eq!(
            elsewhere,
            json!({ "stopped": false, "owner": "Ben's PC" })
        );
    }

    #[tokio::test]
    async fn a_stop_with_a_local_stream_cancels_it_and_reports_stopped() {
        let state = crate::state::test_state("stop-local");
        let mut chat = Chat::new();
        let id = chat.meta.id.clone();
        state.store.save(&mut chat).unwrap();
        let token = crate::provider::CancelToken::new();
        lock(&state.streams).insert(id.clone(), token.clone());

        let outcome = stop_turn(&state, &id).await.unwrap();
        assert!(outcome.stopped);
        assert!(outcome.owner.is_none());
        assert!(token.is_cancelled(), "the local stream's token was pulled");
    }

    #[tokio::test]
    async fn a_stop_with_nothing_running_here_reports_not_stopped() {
        let state = crate::state::test_state("stop-idle");
        let mut chat = Chat::new();
        let id = chat.meta.id.clone();
        state.store.save(&mut chat).unwrap();

        // No local stream and (in this test) no relay to ask about a lease.
        let outcome = stop_turn(&state, &id).await.unwrap();
        assert!(!outcome.stopped);
        assert!(outcome.owner.is_none());
    }
}