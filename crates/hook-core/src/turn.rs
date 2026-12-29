use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};

use serde::Serialize;
use serde_json::{json, Value};

use crate::auth::RefreshOutcome;
use crate::state::AppState;
use crate::events::EmitExt;
use crate::config::{self, ReasoningEcho};
use crate::provider::{self, CancelToken, Chunk, Outcome};
use crate::store::{now_ms, truncate, Attachment, Chat, ChatMeta, Message, ToolCallRecord};
use crate::tools::{self, ToolEnv};

/// Instructions for the chat model. The user never sees any of this; it only
/// describes the tools and how to behave around them. Override with
/// `[agent] system_prompt` in harness.config.toml.


/// A note the chat agent decided not to talk about. It drops out of the prompt
/// without producing a message.
const STATUS_CONSUMED: &str = "consumed";

/// The hidden user frame a continued turn starts from: the model is told its
/// last reply was cut off and where to pick the work up. Stored like any other
/// message, so it is part of the conversation the next request carries, but
/// never drawn as something the person typed.
pub const KIND_CONTINUE: &str = "continue";

/// What a continued turn is told, appended after whatever rounds did finish.
/// Deliberately short and at the end of the request: the prefix before it is
/// byte-identical to the request that was cut off, so the provider's cached
/// conversation is reused.
pub const CONTINUE_TEXT: &str = "Your reply was interrupted before it finished. The work and the scripts from the rounds before this message already happened: do not repeat them. Continue from where you left off and finish answering the user's last message.";

/// A reply that was cut off mid-way: not an error the person has to start over
/// from, and not a stopped turn they asked to stop. Its finished rounds are in
/// the chat already, and a continue picks the turn up from them.
pub const STATUS_INTERRUPTED: &str = "interrupted";

/// The hidden user message that continues an interrupted reply.
pub fn continue_frame() -> Message {
    continue_frame_with(CONTINUE_TEXT)
}

/// The same frame with the words this caller needs the model to hear: an
/// adoption from another machine says which device went away and what became
/// unknown with it.
pub fn continue_frame_with(text: &str) -> Message {
    let mut frame = Message::new("user", text, "complete");
    frame.hidden = true;
    frame.kind = Some(KIND_CONTINUE.to_string());
    frame
}

/// Whether this conversation's last word is an interrupted reply: the one
/// state a continue applies to.
pub fn can_continue(chat: &Chat) -> bool {
    chat.messages
        .iter()
        .rev()
        .find(|m| !m.hidden && (m.role == "user" || m.role == "assistant"))
        .map(|m| m.role == "assistant" && m.status == STATUS_INTERRUPTED)
        .unwrap_or(false)
}

/// Continue an interrupted reply: keep every round that finished, and run the
/// turn again from the hidden frame that tells the model where it stopped.
///
/// The frame is written by the turn that runs (`engine_turn::run`), not here.
/// A continue asked for on a device that does not own the chat's turn stands
/// down for the machine that does, and it must leave nothing behind: a frame
/// written before that was known stayed in the conversation for good and was
/// pushed to every other device with it.
///
/// `context` is the continuing window's context, if a window on this machine
/// asked for it; a continuation relayed from another device has none.
pub fn continue_chat(
    state: &Arc<AppState>,
    chat_id: &str,
    context: Option<&str>,
) -> Result<(), String> {
    let chat = state.store.load(chat_id)?;
    if state.turns.is_busy(chat_id) {
        return Err("A reply is already streaming in this chat.".into());
    }
    if !can_continue(&chat) {
        return Err("There is no interrupted reply to continue.".into());
    }
    state.set_continue_pending(chat_id);
    state.set_turn_context(chat_id, context);
    spawn_turn(state.clone(), chat_id.to_string());
    Ok(())
}

/// A reply that was still streaming when the process died: the stream is gone
/// because the process that owned it is gone, so the message stops claiming to
/// be live and becomes one a continue can pick up from its last checkpointed
/// round.
///
/// Only this machine's own ordinary conversations are touched. A sub-agent is
/// settled by `subagents::recover` (its state is a child's, not a reply a person
/// continues), and a cached copy of a chat another machine owns is left alone:
/// the owner knows what happened to its turn.
pub fn recover_streams(store: &crate::store::Store) {
    let Ok(metas) = store.list() else {
        return;
    };
    for meta in metas {
        if meta.agent.is_some() || meta.remote || meta.is_local_only() {
            continue;
        }
        let Ok(chat) = store.load(&meta.id) else {
            continue;
        };
        if !chat
            .messages
            .iter()
            .any(|message| message.role == "assistant" && message.status == "streaming")
        {
            continue;
        }
        let _ = store.update(&meta.id, |chat| {
            for message in &mut chat.messages {
                if message.role == "assistant" && message.status == "streaming" {
                    message.status = STATUS_INTERRUPTED.to_string();
                    if message.error.is_none() {
                        message.error = Some("Hook closed before this reply finished.".into());
                    }
                }
            }
            chat.meta.updated_at = now_ms();
        });
    }
}

/// Upper bound on pictures carried by one progress batch.
const MAX_BATCH_IMAGES: usize = 4;

#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum StreamEvent {
    /// A turn began on this chat. The rows it wrote (the placeholder, the
    /// continue frame, memory frames) reach windows through hook://chat-rows;
    /// this event only announces the turn and the chat's new meta.
    Started {
        meta: ChatMeta,
    },
    Delta {
        text: String,
    },
    Reasoning {
        text: String,
    },
    /// What the turn is doing right now, in the product's words. `None` means
    /// this batch of labels is over; the turn is not. Sent before each tool
    /// runs, never persisted with the chat.
    Activity {
        label: Option<String>,
    },
    /// The turn's standing description: what the script is doing, in the
    /// model's own words. It replaces the line's fallback text (`Thinking…`)
    /// and stays until another note, another script or the end of the turn.
    /// `None` ends the turn's line with it, which is what `finish` sends.
    Note {
        text: Option<String>,
    },
    /// The conversation's name changed while the turn runs, by the agent's own
    /// `set_title`. Sent as soon as the store has the new name, so the sidebar
    /// and the header show it while the turn is still going instead of waiting
    /// for `Done` to carry the same meta.
    Title {
        title: String,
        updated_at: i64,
    },
    /// One question card, sent the moment it is asked and again whenever its
    /// state changes (answered, skipped, or no longer answerable).
    ///
    /// The row itself, not the conversation: a turn parked on an answer has to
    /// show the card while it waits, and shipping the whole chat for it is
    /// both needless and — as a card that never appeared until the turn was
    /// stopped proved — a way for the announcement to be lost.
    Question {
        message: Message,
    },
    /// A script the model wrote, sent when it starts. The stored transcript
    /// gets the same call when the turn ends; this is what lets the code box
    /// appear while the script is still running. The arguments are raw JSON,
    /// exactly as the model wrote them.
    Tool {
        id: String,
        name: String,
        arguments: String,
        machine: String,
    },
    /// The script ended. `output` is the shaped result the model will read.
    ToolDone {
        id: String,
        output: String,
        is_error: bool,
    },
    /// How full the conversation's context window is right now, while a turn
    /// runs: the tokens the next request would carry and the window they are
    /// measured against. Sent as the estimate moves (streamed text, the
    /// provider's own usage after a round, tool output), so the meter under the
    /// composer fills as the model works instead of jumping at the end.
    Context {
        used_tokens: u64,
        window_tokens: u64,
        threshold_percent: u8,
        auto: bool,
    },
    /// One model call (or the checkpoint between two rounds) ended. `running`
    /// is true while the turn goes on — the window keeps its live block.
    /// The rows the round wrote have already arrived as hook://chat-rows.
    Done {
        meta: ChatMeta,
        running: bool,
    },
    /// The turn failed or was stopped with an error to show. The rows it
    /// settled are in hook://chat-rows.
    Error {
        message: String,
        meta: ChatMeta,
    },
    /// The background jobs of a conversation changed: one started, finished or
    /// was stopped. The whole list travels, oldest first, so the window draws
    /// the panel from the backend instead of guessing at it.
    Jobs {
        jobs: Vec<crate::jobs::JobView>,
    },
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatEvent {
    pub chat_id: String,
    pub event: StreamEvent,
}

/// Opt-in tracing for "the window is thinking but nothing is happening":
/// `HOOK_DEBUG_TURN=1` turns each step of a turn into a stderr line.
pub fn trace(step: &str) {
    if std::env::var_os("HOOK_DEBUG_TURN").is_some() {
        eprintln!("hook: turn {step}");
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// How often a streaming turn may publish to the relay.
///
/// A turn emits one `Delta` per token and a direct coding agent one per
/// `message_update`, so mirroring each of them closed the host's relay socket
/// every few seconds (`server/relay.mjs` allows 240 frames a minute per
/// connection) and quietly cut a controller's stream off mid-answer. Nothing is
/// dropped: text accumulates here and goes out on the next step or on the next
/// tick, and the closing `Done` flushes whatever is left before it. The window
/// on the machine that owns the chat still gets every delta.
const MIRROR_INTERVAL_MS: i64 = 400;

/// The largest single mirrored frame, in bytes. The relay closes a connection
/// that sends it more than its 8 MB frame, so an event carrying a conversation
/// too big to fit is left to sync rather than allowed to kill the socket.
const MIRROR_MAX_BYTES: usize = 2 * 1024 * 1024;

/// Deltas waiting for the next relay frame, per chat.
#[derive(Default)]
pub struct MirrorState {
    frames: Mutex<HashMap<String, MirrorFrame>>,
}

#[derive(Default)]
struct MirrorFrame {
    text: String,
    reasoning: String,
    /// When the last frame went out. None publishes the first delta at once.
    sent_at: Option<i64>,
}

/// One relay frame's worth of a stream: the thinking and the answer text that
/// arrived since the last one.
#[derive(Debug, PartialEq)]
struct MirrorBatch {
    reasoning: String,
    text: String,
}

impl MirrorState {
    /// Buffer one delta. What comes back is due to be published now; a delta
    /// inside the interval just waits for the next frame.
    fn push(&self, chat_id: &str, text_part: bool, text: &str, now: i64) -> Option<MirrorBatch> {
        let mut frames = lock(&self.frames);
        let frame = frames.entry(chat_id.to_string()).or_default();
        if text_part {
            frame.text.push_str(text);
        } else {
            frame.reasoning.push_str(text);
        }
        if let Some(sent_at) = frame.sent_at {
            if now - sent_at < MIRROR_INTERVAL_MS {
                return None;
            }
        }
        Some(frame.take(now))
    }

    /// Everything buffered for this chat, for a step that must not overtake it.
    fn take(&self, chat_id: &str, now: i64) -> Option<MirrorBatch> {
        let mut frames = lock(&self.frames);
        let frame = frames.get_mut(chat_id)?;
        if frame.text.is_empty() && frame.reasoning.is_empty() {
            return None;
        }
        Some(frame.take(now))
    }
}

impl MirrorFrame {
    fn take(&mut self, now: i64) -> MirrorBatch {
        self.sent_at = Some(now);
        MirrorBatch {
            reasoning: std::mem::take(&mut self.reasoning),
            text: std::mem::take(&mut self.text),
        }
    }
}

pub(crate) fn emit(state: &AppState, chat_id: &str, event: StreamEvent) {
    // A controller watching this chat gets the same stream the local window
    // gets, coalesced so a fast model cannot outrun the relay's frame budget.
    // So does the chat's other devices when this one holds its turn's lease:
    // the phone that runs the turn of a message written on it publishes it,
    // and the computer watching the chat sees the same thinking and answer
    // instead of a reply that never starts.
    if crate::remote::is_remote(state, chat_id) || crate::lease::is_leased(state, chat_id) {
        mirror(state, chat_id, &event);
    }
    state.events.emit(
        "hook://chat",
        ChatEvent {
            chat_id: chat_id.to_string(),
            event,
        },
    );
}

fn mirror(state: &AppState, chat_id: &str, event: &StreamEvent) {
    let now = now_ms();
    match event {
        StreamEvent::Delta { text } => {
            publish_mirror(state, chat_id, state.mirror.push(chat_id, true, text, now))
        }
        StreamEvent::Reasoning { text } => {
            publish_mirror(state, chat_id, state.mirror.push(chat_id, false, text, now))
        }
        // A context meter tick is for the window that owns the turn: a relay
        // frame per tick would compete with the delta frames it rides on.
        StreamEvent::Context { .. } => {}
        // Anything else is a step, not a character. Whatever is still buffered
        // belongs before it, or a `Done` would overtake the text it completes.
        other => {
            publish_mirror(state, chat_id, state.mirror.take(chat_id, now));
            if let Ok(payload) = serde_json::to_value(other) {
                // A `started` or `done` event carries the whole conversation. A
                // chat big enough to outgrow a relay frame would take the
                // connection down with it, and the sync copy says the same
                // thing a moment later: leave that one frame out.
                let bytes = serde_json::to_vec(&payload).map(|bytes| bytes.len()).unwrap_or(0);
                if bytes <= MIRROR_MAX_BYTES {
                    let _ = state.relay.publish(chat_id, payload);
                }
            }
        }
    }
}

fn publish_mirror(state: &AppState, chat_id: &str, batch: Option<MirrorBatch>) {
    let Some(batch) = batch else {
        return;
    };
    // Thinking first: the thread keeps the two apart, and a reasoning frame
    // costs the same as a text one.
    if !batch.reasoning.is_empty() {
        let _ = state
            .relay
            .publish(chat_id, json!({ "kind": "reasoning", "text": batch.reasoning }));
    }
    if !batch.text.is_empty() {
        let _ = state
            .relay
            .publish(chat_id, json!({ "kind": "delta", "text": batch.text }));
    }
}

/// Tracks which chats are mid-turn and which have a pending wake.
#[derive(Default)]
pub struct TurnState {
    active: Mutex<HashSet<String>>,
    queued: Mutex<HashSet<String>>,
}

impl TurnState {
    pub(crate) fn begin(&self, chat_id: &str) -> bool {
        lock(&self.active).insert(chat_id.to_string())
    }

    pub(crate) fn queue(&self, chat_id: &str) {
        lock(&self.queued).insert(chat_id.to_string());
    }

    fn release(&self, chat_id: &str) -> bool {
        lock(&self.active).remove(chat_id);
        lock(&self.queued).remove(chat_id)
    }

    pub fn is_busy(&self, chat_id: &str) -> bool {
        lock(&self.active).contains(chat_id)
    }

    /// A turn is waiting for the active one to end. A wake must not jump in
    /// front of it: the person's message was already queued.
    pub fn is_queued(&self, chat_id: &str) -> bool {
        lock(&self.queued).contains(chat_id)
    }
}

/// What taking a chat over from a machine that went away means for this copy.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TakeOver {
    /// The dead machine recorded a reply that never finished (still marked
    /// streaming, or already settled as interrupted): continue from the last
    /// round it wrote, saying which machine went away.
    Continue,
    /// The dead machine recorded no reply at all before it stopped. The last
    /// thing in this copy is the person's own message, and this host answers
    /// it: nothing was cut off part-way, so there is nothing to continue.
    Answer,
}

/// Whether a copy of a chat holds a turn somebody was still running, and what
/// taking it over means. The last visible message decides.
///
/// A reply that is streaming or interrupted was cut off part-way and can be
/// continued. The person's own message with no reply after it is a turn that
/// started and left nothing behind — the phone that stopped within a second of
/// sending, before its first round reached sync. A finished reply, a stopped
/// one, an error: those turns are over, and nothing is taken over.
fn take_over(chat: &Chat) -> Option<TakeOver> {
    let last = chat
        .messages
        .iter()
        .rev()
        .find(|m| !m.hidden && (m.role == "user" || m.role == "assistant"))?;
    if last.role == "assistant" {
        (last.status == STATUS_INTERRUPTED || last.status == "streaming").then_some(TakeOver::Continue)
    } else {
        Some(TakeOver::Answer)
    }
}

/// Take a chat over after the machine that was running it went away.
///
/// The relay offers an expired lease to the account's other hosts. This host
/// takes the chat only when it holds a copy of it (sync delivered the message,
/// or the rounds the other machine checkpointed — pulled now, in case it
/// stopped a moment ago), the copy is its own (not a sub-agent, not a cached
/// remote chat, not a coding chat), the copy carries no newer epoch than the
/// expired lease, and there is a turn still waiting in it: an unfinished reply
/// to continue, or the person's own unanswered message to answer.
///
/// It then claims the lease itself (a plain claim of an expired lease, with the
/// epoch the relay will hand out next). An unfinished reply is continued with a
/// frame that tells the model which device went away: any script that ran there
/// afterwards has an unknown result, and its files and shell are not reachable
/// from here. An unanswered message is simply answered here — the dead machine
/// left no round anyone could be misled by.
pub async fn adopt(state: &Arc<AppState>, chat_id: &str, owner_device: &str, epoch: i64) {
    // The account's copy is the only one that has what the dead machine synced;
    // read it now rather than wait for the next cycle. A copy that has not
    // arrived yet looks like a chat with nothing unfinished in it.
    if let Err(error) = state.sync.pull_now().await {
        crate::turn::trace(&format!("adopt could not pull the chat first: {error}"));
    }
    let Ok(chat) = state.store.load(chat_id) else {
        return;
    };
    if chat.meta.agent.is_some() || chat.meta.remote || chat.meta.is_local_only() {
        return;
    }
    if state.turns.is_busy(chat_id) {
        return;
    }
    // A copy that already carries a newer epoch belongs to a turn that is
    // running or ran after the one that expired; do not touch it.
    let local_epoch = chat.meta.lease_epoch.unwrap_or(0);
    if local_epoch > epoch {
        return;
    }
    let Some(step) = take_over(&chat) else {
        return;
    };
    let granted = match crate::lease::claim(state, chat_id).await {
        crate::lease::Ownership::Granted(lease) => lease,
        // Someone else got there first, or there is no relay: stand down.
        _ => return,
    };
    let name = {
        let view = state.relay.view();
        view.devices
            .iter()
            .find(|device| device.id == owner_device)
            .map(|device| device.name.clone())
            .filter(|name| !name.trim().is_empty())
            .unwrap_or_else(|| "Another of your machines".to_string())
    };
    if step == TakeOver::Continue {
        // The streaming row the dead device left becomes one this host
        // continues from, the same way boot recovery settles a leftover stream.
        let frame = continue_frame_with(&format!(
            "The reply above was interrupted: the work stopped part-way because the machine running it ({name}) went away before this turn finished. Its finished rounds already happened and are in the conversation — do not repeat them. Anything that machine's scripts may have done after the last recorded result is unknown, so check before relying on it, and that machine's own files and shell are not available for the rest of this turn. Continue from the last recorded round and finish the user's request."
        ));
        let settled = state.store.update(chat_id, |stored| {
            for message in &mut stored.messages {
                if message.role == "assistant" && message.status == "streaming" {
                    message.status = STATUS_INTERRUPTED.to_string();
                    if message.error.is_none() {
                        message.error = Some(format!("{name} stopped before this reply finished."));
                    }
                }
            }
            stored.messages.push(frame);
            stored.meta.lease_device = Some(granted.owner_device.clone());
            stored.meta.lease_epoch = Some(granted.epoch);
            stored.meta.updated_at = now_ms();
        });
        if settled.is_ok() {
            state.sync.wake();
            spawn_turn(state.clone(), chat_id.to_string());
        }
        return;
    }
    // Nothing of the dead turn reached this copy but the message itself: the
    // new turn here answers it, and stamps the chat with the lease it runs
    // under the way any turn does.
    let stamped = state.store.update(chat_id, |stored| {
        stored.meta.lease_device = Some(granted.owner_device.clone());
        stored.meta.lease_epoch = Some(granted.epoch);
        stored.meta.updated_at = now_ms();
    });
    if stamped.is_ok() {
        state.sync.wake();
        spawn_turn(state.clone(), chat_id.to_string());
    }
}

/// Stops a run that stood down before starting: the chat's turn was taken by
/// another machine, so the slot this run took goes back without marking the
/// chat as failed and without a note or an activity line the owner did not say.
pub(crate) fn release_suspended(state: &Arc<AppState>, chat_id: &str) {
    lock(&state.streams).remove(chat_id);
    if state.turns.release(chat_id) {
        // Something queued behind this stand-down runs now, on this machine,
        // and will claim the lease itself.
        spawn_turn(state.clone(), chat_id.to_string());
    }
}

/// Starts a turn if the chat is free, otherwise remembers to run one later.
pub fn kick(state: Arc<AppState>, chat_id: String) {
    spawn_turn(state, chat_id);
}

/// A turn that panics would otherwise leave the chat marked as busy forever and
/// the window waiting for an event that never comes. Catch it, say so, release.
fn spawn_turn(state: Arc<AppState>, chat_id: String) {
    use futures_util::FutureExt;

    crate::rt::spawn(async move {
        let outcome =
            std::panic::AssertUnwindSafe(run_turn(state.clone(), chat_id.clone()))
                .catch_unwind()
                .await;
        if outcome.is_err() {
            fail_turn(
                &state,
                &chat_id,
                "Something went wrong while composing this reply. Try again.",
            );
            finish(&state, &chat_id);
            crate::subagents::turn_finished(
                &state,
                &chat_id,
                crate::subagents::TurnResult::failed(
                    "The sub-agent stopped unexpectedly.",
                ),
            );
        }
    });
}

/// Compact this chat now, outside the turn that would otherwise have done it.
/// `/compact` lands here; the work is a pseudo-turn, so the window sees the
/// same activity line and the Stop button can abort the summary call.
pub fn kick_compact(
    state: Arc<AppState>,
    chat_id: String,
    instructions: Option<String>,
) -> Result<(), String> {
    spawn_compact(state, chat_id, instructions, true)
}

/// Fold a conversation the automatic threshold just crossed, now that its
/// turn is over. It runs like any other automatic fold: no "compacting" line
/// and no user-requested marker.
pub fn kick_auto_compact(state: Arc<AppState>, chat_id: String) -> Result<(), String> {
    spawn_compact(state, chat_id, None, false)
}

fn spawn_compact(
    state: Arc<AppState>,
    chat_id: String,
    instructions: Option<String>,
    requested: bool,
) -> Result<(), String> {
    if state.turns.is_busy(&chat_id) {
        return Err("Wait for this reply to finish before compacting.".into());
    }
    use futures_util::FutureExt;
    crate::rt::spawn(async move {
        let outcome = std::panic::AssertUnwindSafe(compact_turn(
            state.clone(),
            chat_id.clone(),
            instructions,
            requested,
        ))
        .catch_unwind()
        .await;
        if outcome.is_err() {
            finish(&state, &chat_id);
        }
    });
    Ok(())
}

async fn compact_turn(
    state: Arc<AppState>,
    chat_id: String,
    instructions: Option<String>,
    requested: bool,
) {
    // A turn that is somehow already running is not queued the way a message is:
    // the chat has nothing new to answer, it just cannot be compacted now.
    if !state.turns.begin(&chat_id) {
        return;
    }
    // Folding rewrites the conversation's history: every row has to be here.
    if let Err(error) = state.sync.ensure_complete(&chat_id).await {
        fail_compact(&state, &chat_id, error);
        return;
    }
    let cancel = CancelToken::new();
    lock(&state.streams).insert(chat_id.clone(), cancel.clone());

    let cfg = match config::get() {
        Ok(cfg) => cfg.clone(),
        Err(error) => {
            fail_compact(&state, &chat_id, error);
            return;
        }
    };
    let providers = state.settings.providers();
    let chosen = state.model_for(&chat_id);
    let target = match provider::ProviderTarget::resolve_for(
        &cfg,
        &providers,
        state.auth.token(),
        chosen.as_deref(),
    ) {
        Ok(target) => target,
        Err(error) => {
            fail_compact(&state, &chat_id, error);
            return;
        }
    };
    // The user message that made this chat long is the one the summary belongs
    // to: the free plan counts messages, and compaction is not a new one.
    let message_id = state.store.load(&chat_id).ok().and_then(|chat| {
        chat.messages
            .iter()
            .rev()
            .find(|message| message.role == "user")
            .map(|message| message.id.clone())
    });
    let rules = state.compact_rules(&chat_id);
    if let Err(error) = crate::compact::run(
        &state,
        &chat_id,
        &target.cfg,
        &rules,
        &target.token,
        target.byok,
        message_id,
        instructions.as_deref(),
        requested,
        None,
        requested,
        cancel,
    )
    .await
    {
        trace(&format!("compact failed: {error}"));
        emit_error(&state, &chat_id, error);
    } else {
        emit_done(&state, &chat_id);
    }
    finish(&state, &chat_id);
}

/// Say why nothing was compacted, then let the chat go back to normal.
fn fail_compact(state: &Arc<AppState>, chat_id: &str, error: String) {
    emit_error(state, chat_id, error);
    finish(state, chat_id);
}

/// A finished round (or turn) for a chat as the store now holds it: the meta a
/// window draws its list row from, and whether a reply is still streaming into
/// the chat (the turn goes on, or another machine is writing it).
pub(crate) fn emit_done(state: &AppState, chat_id: &str) {
    let Ok(Some(head)) = state.store.head(chat_id) else {
        return;
    };
    let running = state.store.has_streaming(chat_id);
    emit(
        state,
        chat_id,
        StreamEvent::Done {
            meta: head.meta,
            running,
        },
    );
}

/// A failure to show for a chat; nothing when the chat is gone.
pub(crate) fn emit_error(state: &AppState, chat_id: &str, message: String) {
    let Ok(Some(head)) = state.store.head(chat_id) else {
        return;
    };
    emit(
        state,
        chat_id,
        StreamEvent::Error {
            message,
            meta: head.meta,
        },
    );
}

/// Put a message the turn did not write into the chat where the reader saw
/// it, around the streaming placeholder the turn is answering into.
///
/// `below_round` is true when the placeholder still holds the round that
/// produced the message — a picture a script just drew — so the message goes
/// after it: under the work, above the reply that follows.
///
/// It is false when the round has already been cut in two for this message
/// (the ask cut its round before writing the card), so the placeholder is the
/// fresh slot the reply after the answer streams into and the message goes
/// before it.
pub(crate) fn push_mid_turn(chat: &mut Chat, message: Message, below_round: bool) {
    let at = chat
        .messages
        .iter()
        .rposition(|entry| entry.role == "assistant" && entry.status == "streaming");
    match at {
        Some(index) if below_round => chat.messages.insert(index + 1, message),
        Some(index) => chat.messages.insert(index, message),
        None => chat.messages.push(message),
    }
}

/// Change the chat this turn is writing, on the copy that is on disk now, and
/// carry on from that copy.
///
/// A turn holds its conversation for the length of a reply, and it is not the
/// only writer: a rename, the memory tools, the sync engine and the chat's own
/// tool calls all save the same file. Writing back the copy the turn loaded
/// would put their change back, so every save is a `Store::update` —
/// the lock is taken and released around the change, never across an `await`.
pub(crate) fn change_chat<F>(state: &AppState, chat_id: &str, chat: &mut Chat, change: F) -> Result<(), String>
where
    F: FnOnce(&mut Chat),
{
    *chat = state.store.update(chat_id, change)?;
    Ok(())
}

/// Turn any assistant message still marked as streaming into a visible error.
fn fail_turn(state: &AppState, chat_id: &str, message: &str) {
    let mut failed = false;
    let result = state.store.update(chat_id, |chat| {
        let Some(entry) = chat
            .messages
            .iter_mut()
            .rev()
            .find(|entry| entry.role == "assistant" && entry.status == "streaming")
        else {
            return;
        };
        entry.status = "error".into();
        entry.error = Some(message.to_string());
        chat.meta.updated_at = now_ms();
        failed = true;
    });
    let Ok(chat) = result else {
        eprintln!("hook: could not record the failed turn");
        return;
    };
    if !failed {
        return;
    }
    let _ = chat;
    emit_error(state, chat_id, message.to_string());
}

/// One turn, on the engine. The old JSON-tool loop is gone; this is the only
/// driver a command can reach.
pub async fn run_turn(state: Arc<AppState>, chat_id: String) {
    crate::engine_turn::run(state, chat_id).await;
}

pub(crate) fn finish(state: &Arc<AppState>, chat_id: &str) {
    trace(&format!("{chat_id} finish"));
    // The turn is over, so whatever the status line said is no longer true.
    // This is the one event that ends the line with its note; a `Done` only
    // ends one model call, and a tool round hands straight over to the next
    // one.
    emit(state, chat_id, StreamEvent::Note { text: None });
    emit(state, chat_id, StreamEvent::Activity { label: None });
    lock(&state.streams).remove(chat_id);
    // A turn that is over cannot answer a question it asked: the card stops
    // looking answerable with it.
    crate::question::close_chat(state, chat_id);
    // The lease is given up (or lost) by now; either way this chat's stream is
    // this process's to publish no longer.
    crate::lease::clear_leased(state, chat_id);
    // Every exit goes through here, including the silent ones (a chat file that
    // could not be read, a panic). A message left "streaming" would keep the
    // window thinking until the app restarts, so it becomes an error now.
    fail_turn(state, chat_id, "This reply did not finish. Try again.");
    // Make the finished turn visible on the other computers without waiting
    // for the next poll.
    state.sync.wake();
    if state.turns.release(chat_id) {
        // Something arrived while this turn was running.
        spawn_turn(state.clone(), chat_id.to_string());
    }
    // Cleanup the turn's scripts registered runs now, after the reply is out
    // and off this path: a stopped or failed turn still puts back what it
    // changed, and the person never waits for a cleanup script to finish.
    crate::cleanup::finish_turn(state, chat_id);
}

/// The single system message: Hook's instructions. Everything volatile —
/// coding-agent notes, memory frames, what the user is looking at — is a
/// separate message, appended once and never rewritten.
///
/// That is deliberate. Providers cache a request by its longest common prefix
/// with an earlier one, so a conversation whose opening message is byte-identical
/// from turn to turn stays cached end to end. Writing the notes into this
/// message instead (which is what Hook used to do) invalidated the whole
/// conversation every time a coding agent reported in.
pub(crate) fn system_message(cfg: &config::HarnessConfig) -> String {
    system_prompt(cfg)
}

/// What changed since the last request, as one trailing message: the sub-agents
/// that are working and what the window is showing. It sits at the very end, so
/// changing it costs one small message instead of the whole prefix.
pub(crate) fn context_frame(state: &AppState, chat: &Chat, context: Option<&str>) -> Option<String> {
    let mut parts: Vec<String> = Vec::new();
    // Who is asking, before anything about what they are looking at. It is
    // account state rather than something to be worked out from the tasks on
    // screen, so it travels with every request and cannot go stale.
    if let Some(who) = identity_frame(state.auth.session().as_ref()) {
        parts.push(who);
    }
    if let Some(hint) = live_agent_hint(state, &chat.meta.id) {
        parts.push(hint);
    }
    // The first reply names the conversation. The prompt already says so, but a
    // model that read it once can still answer without the tool; one line at
    // the end of the request is what makes it happen. It disappears the moment
    // the title exists, and being last it costs one small message rather than
    // the cached prefix.
    if let Some(hint) = title_hint(chat) {
        parts.push(hint);
    }
    // What the user is looking at, for this request only: "this board" has to
    // mean the board on screen when this message was written — never a screen
    // some earlier message came from.
    if let Some(frame) = looking_at(context) {
        parts.push(frame);
    }
    hook_engine::machines::context_frame(parts)
}

/// The "what the user is looking at" part of the trailing frame for the
/// context a request was sent with. `None` when the message carried none (a
/// desktop window that set no context, a continue or a takeover with no window
/// of its own) or only whitespace: the frame is simply absent, never inherited
/// from an earlier message or another product.
pub(crate) fn looking_at(context: Option<&str>) -> Option<String> {
    let context = context?.trim();
    if context.is_empty() {
        return None;
    }
    Some(format!(
        "## What the user is looking at right now\n{context}\nUse it when the message is about \"this\" or \"that\"; do not recite it back."
    ))
}

/// The signed-in person, as the account service reports them: the one answer
/// to "who am I talking to", used by every product that embeds the chat. The
/// frame itself is shared (`hook_engine::machines::identity_frame`); this only
/// reads the desktop's session.
///
/// It is a frame rather than part of the instructions because the account can
/// change between turns (a sign-out, another person on the same machine) and
/// the leading system message is never rewritten. `None` when nobody is signed
/// in, which is the only case where the agent has to ask.
fn identity_frame(session: Option<&crate::auth::StoredSession>) -> Option<String> {
    let session = session?;
    let identity = hook_engine::machines::Identity::new(
        session.name.as_deref(),
        Some(session.email.as_str()),
        &session.subject,
        session.plan.as_deref(),
    );
    hook_engine::machines::identity_frame(&identity)
}

/// The reminder that goes with the first reply of an untitled conversation.
/// `None` once it has a title, and on later turns: `set_title`'s own description
/// already says to name it first, and this is not a rule the store enforces, so
/// nagging after turn one would only be noise.
fn title_hint(chat: &Chat) -> Option<String> {
    let untitled = chat.meta.title == crate::store::DEFAULT_TITLE;
    let visible = chat.messages.iter().filter(|m| m.role == "user" && !m.hidden).count();
    hook_engine::machines::title_hint(untitled, visible)
}

/// The role a trailing frame uses. The live context is the main one; the
/// compaction reminder is the other, and both have to agree, because an endpoint
/// that refuses a `system` message which is not the first refuses it either way.
/// "none" in the config turns the live context off — it does not silence the
/// reminder, which is the mechanism's own line rather than what the user is
/// looking at.
pub(crate) fn trailing_role(state: &AppState, cfg: &config::HarnessConfig) -> &'static str {
    if cfg.memory.context_role() == "user"
        || state
            .context_role_off
            .load(std::sync::atomic::Ordering::Relaxed)
    {
        "user"
    } else {
        "system"
    }
}

/// An ephemeral line for this request only. A live coding agent means the
/// user's message is almost certainly guidance for it, and naming the agent id
/// here is what makes the chat agent steer instead of starting a second run.
/// It is never stored in the chat, so it can never turn into a fake note.
fn live_agent_hint(state: &AppState, chat_id: &str) -> Option<String> {
    let running: Vec<_> = state
        .store
        .list()
        .unwrap_or_default()
        .into_iter()
        .filter(|meta| {
            meta.agent
                .as_ref()
                .is_some_and(|agent| agent.parent == chat_id && agent.state == "running")
        })
        .collect();
    if running.is_empty() {
        return None;
    }
    let mut hint = String::from("[sub-agents]
");
    hint.push_str(&format!(
        "{} sub-agent{} running from this conversation. ",
        running.len(),
        if running.len() == 1 { " is" } else { "s are" }
    ));
    hint.push_str(
        "`agents.list()` has their ids and states; `agents.wait` waits, `agents.send` follows up, `agents.stop` ends one. Do not repeat their work here.
",
    );
    Some(hint)
}

/// Only notes that arrived after the last assistant reply are waiting for an
/// answer. A note that has already been answered stays in the history — it is
/// what keeps the prefix stable — but it never wakes the agent again, and
/// `no_update` is only offered while one is genuinely pending.
fn pending_notes<'a>(chat: &'a Chat, exclude_id: &str) -> Vec<&'a Message> {
    let last_reply = chat.messages.iter().rposition(|m| {
        m.role == "assistant" && m.id != exclude_id && m.status == "complete"
    });
    let start = last_reply.map(|i| i + 1).unwrap_or(0);
    chat.messages
        .iter()
        .skip(start)
        .filter(|m| m.id != exclude_id)
        .filter(|m| m.role == "system" && !m.content.trim().is_empty())
        // Memory frames are context, not news: a revision bump is not something
        // to report to the user.
        .filter(|m| m.kind.is_none())
        // Notes the chat agent explicitly left unanswered stay answered.
        .filter(|m| m.status != STATUS_CONSUMED)
        .collect()
}

/// Whether the chat may use memory at all: the build allows it and the user has
/// not turned it off.
pub(crate) fn memory_on(settings: &crate::settings::SettingsStore, cfg: &config::HarnessConfig) -> bool {
    cfg.memory.enabled && settings.memory_enabled()
}

/// Put the memory picture into the chat as frames, once.
///
/// The first turn of a chat gets everything pinned (`marker_frame`); a later
/// turn gets only what changed since the newest frame (`delta_frame`). Frames
/// are ordinary hidden messages, so they are replayed in order and sync with the
/// conversation. Returns true when something was added.
pub(crate) fn ensure_memory_frames(store: &crate::memory::MemoryStore, chat: &mut Chat, exclude_id: &str) -> bool {
    let seen = chat
        .messages
        .iter()
        .filter(|message| message.id != exclude_id)
        .filter(|message| message.kind.as_deref() == Some(crate::memory::FRAME_KIND))
        .filter_map(|message| crate::memory::frame_rev(&message.content))
        .max();
    match seen {
        Some(rev) => match store.delta_frame(rev) {
            Some(text) => {
                let frame = Message::frame(crate::memory::FRAME_KIND, &text);
                let at = chat
                    .messages
                    .iter()
                    .position(|message| message.id == exclude_id)
                    .unwrap_or(chat.messages.len());
                chat.messages.insert(at, frame);
                true
            }
            None => false,
        },
        None => {
            let mut frame = Message::frame(crate::memory::FRAME_KIND, &store.marker_frame());
            // Two devices can open the same conversation offline and both write
            // the opening frame. A derived id makes the sync merge collapse them
            // into one instead of telling the model twice.
            frame.id = format!("memory-{}", chat.meta.id);
            if chat.messages.iter().any(|message| message.id == frame.id) {
                return false;
            }
            // The pinned picture belongs at the top of the conversation, before
            // the question it is meant to inform.
            let at = crate::compact::context_start(chat);
            chat.messages.insert(at, frame);
            true
        }
    }
}



/// The one system message: the instructions, then the API they can call.
///
/// Built in `hook_api` so a product that cannot link this crate — the browser's
/// wasm instance — produces the same bytes, which is what the append-only rule
/// depends on. The build's own custom prompt, when it has one, replaces the
/// default instructions and nothing else.
fn system_prompt(cfg: &config::HarnessConfig) -> String {
    hook_api::system_prompt(cfg.agent.custom_prompt())
}

fn non_empty(value: String) -> Option<String> {
    if value.trim().is_empty() {
        None
    } else {
        Some(value)
    }
}

/// Run a `workspace_*` call for a conversation: the tool's answer, with the
/// panel half applied.
///
/// Both drivers of a conversation call this — the chat agent's own turn, and a
/// directly-driven coding agent, whose tools arrive over `bridge.rs`. It used to
/// be the turn's step alone, which is why a `workspace_preview` asked for from a
/// direct chat answered with the entity while the panel never changed: the
/// answer looked like a preview and nothing was shown.
pub async fn workspace_tool(state: &AppState, chat_id: &str, name: &str, args: &Value) -> String {
    let raw = crate::workspace::execute(&state.workspace, chat_id, name, args).await;
    if let Some(answer) =
        show_workspace_preview(&state.preview, &state.capabilities, chat_id, &raw)
    {
        return answer;
    }
    // A write the panel is showing belongs on screen as it happens: the reader
    // should not have to close the document and open it again.
    workspace_changed(state, chat_id, args, &raw).await;
    raw
}

/// The panel half of a `workspace_*` answer: show what the call asked to
/// preview.
///
/// `Some(answer)` when the call carried a preview — either because the panel now
/// shows it, or because this product has no panel to show it in. `None` when it
/// carried none, and the caller still has a refresh to consider.
fn show_workspace_preview(
    preview: &crate::preview::PreviewManager,
    capabilities: &crate::Capabilities,
    chat_id: &str,
    raw: &str,
) -> Option<String> {
    let value = serde_json::from_str::<Value>(raw).ok()?;
    let parts = preview_parts(value.get("preview")?);
    let kind = parts.kind.as_str();

    if !capabilities.preview_workspace {
        return Some(
            json!({
                "shown": false,
                "reason": "This window has no preview panel.",
                "hint": "Answer with a short summary instead.",
            })
            .to_string(),
        );
    }
    preview.show_workspace(
        chat_id,
        kind,
        &parts.title,
        parts.document,
        parts.task,
        parts.comments,
        parts.board,
        parts.tasks,
        parts.roadmap,
        parts.milestones,
        parts.brainstorm,
        parts.ideas,
    );
    let hint = "The panel is already open. Do not say so in your reply. Make sure your final message contains the complete answer, with all the details the user needs.";
    Some(
        json!({
            "shown": true,
            "kind": kind,
            "title": parts.title,
            // The panel is the confirmation. The last message still has to
            // carry the answer, because that is what every view reads.
            "hint": hint,
        })
        .to_string(),
    )
}

/// One `workspace_preview` answer, taken apart.
struct PreviewParts {
    kind: String,
    title: String,
    document: Option<Value>,
    task: Option<Value>,
    comments: Option<Value>,
    board: Option<Value>,
    tasks: Option<Value>,
    roadmap: Option<Value>,
    milestones: Option<Value>,
    brainstorm: Option<Value>,
    ideas: Option<Value>,
}

fn preview_parts(preview: &Value) -> PreviewParts {
    let document = preview.get("document").cloned();
    let task = preview.get("task").cloned();
    let comments = preview.get("comments").cloned();
    let board = preview.get("board").cloned();
    let tasks = preview.get("tasks").cloned();
    let roadmap = preview.get("roadmap").cloned();
    let milestones = preview.get("milestones").cloned();
    let brainstorm = preview.get("brainstorm").cloned();
    let ideas = preview.get("ideas").cloned();
    let title = document
        .as_ref()
        .and_then(|value| value.get("title"))
        .or_else(|| task.as_ref().and_then(|value| value.get("title")))
        .or_else(|| board.as_ref().and_then(|value| value.get("name")))
        .or_else(|| roadmap.as_ref().and_then(|value| value.get("name")))
        .or_else(|| brainstorm.as_ref().and_then(|value| value.get("name")))
        .and_then(Value::as_str)
        .unwrap_or("Preview")
        .to_string();
    PreviewParts {
        kind: preview
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        title,
        document,
        task,
        comments,
        board,
        tasks,
        roadmap,
        milestones,
        brainstorm,
        ideas,
    }
}

/// Tell the product to drain its existing changes feed after a successful write.
/// No entity content travels in the event; the account API remains authoritative.
fn notify_workspace_change(
    events: &dyn crate::events::EventSink,
    chat_id: &str,
    args: &Value,
    result: &str,
) -> bool {
    let Ok(value) = serde_json::from_str::<Value>(result) else {
        return false;
    };
    if value.get("error").is_some() || !matches!(
        args.get("action").and_then(Value::as_str),
        Some("create" | "update" | "edit" | "delete" | "restore" | "invite" | "set_role" | "remove" | "accept" | "decline"
            | "create_view" | "update_view" | "share_view" | "delete_view" | "set_default_view")
    ) {
        return false;
    }
    events.emit("hook://workspace-changed", json!({ "chatId": chat_id }));
    true
}

/// Refresh the Workspace window even without a preview; refresh an existing
/// preview too, without reopening a panel the reader closed.
pub async fn workspace_changed(state: &AppState, chat_id: &str, args: &Value, result: &str) {
    if !notify_workspace_change(state.events.as_ref(), chat_id, args, result) {
        return;
    }
    let Some((owner, kind, id)) = state.preview.workspace_target() else {
        return;
    };
    if owner != chat_id {
        return;
    }
    let request = json!({ "kind": kind, "id": id });
    let raw = crate::workspace::execute(
        &state.workspace,
        chat_id,
        "workspace_preview",
        &request,
    )
    .await;
    let Ok(value) = serde_json::from_str::<Value>(&raw) else {
        return;
    };
    let Some(preview) = value.get("preview") else {
        return;
    };
    let parts = preview_parts(preview);
    state.preview.refresh_workspace(
        chat_id,
        &parts.kind,
        &parts.title,
        parts.document,
        parts.task,
        parts.comments,
        parts.board,
        parts.tasks,
        parts.roadmap,
        parts.milestones,
        parts.brainstorm,
        parts.ideas,
    );
}

/// What the status line under a turn says while a tool runs.
///
/// It is derived from the tool's own name and arguments, so nothing extra is
/// asked of the model and the line cannot drift from what is actually running.
/// Arguments that name the object make it specific; `no_update` is silent
/// because it is a decision not to do anything.
pub(crate) fn activity_label(name: &str, arguments: &str) -> Option<String> {
    let args = serde_json::from_str::<serde_json::Value>(arguments).unwrap_or_else(|_| json!({}));
    let text = |key: &str| -> Option<&str> {
        args.get(key)
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
    };
    let action = text("action").unwrap_or_default();
    let titled = |verb: &str, key: &str, fallback: &str| -> String {
        match text(key) {
            Some(value) => format!("{verb} “{}”…", short(value, 42)),
            None => fallback.to_string(),
        }
    };

    let label: String = match name {
        "no_update" => return None,
        // A script's own note is emitted by the host as it runs; this keeps the
        // line sensible for a caller that only has the arguments.
        "progress_note" => match text("text") {
            Some(value) => format!("{}…", short(value, 80)),
            None => "Working…".into(),
        },
        // The turn is not doing anything any more: it is waiting for the reader,
        // and the card above says what for.
        "ask_user_question" => "Waiting for your answer…".into(),
        "set_title" => match text("title") {
            Some(title) => format!("Naming this conversation “{}”…", short(title, 42)),
            None => "Naming this conversation…".into(),
        },
        "web_search" => match text("query") {
            Some(query) => format!("Searching the web for “{}”…", short(query, 42)),
            None => "Searching the web…".into(),
        },
        "look_at_picture" => "Looking at a picture…".into(),
        "pictures" => match action {
            "add_to_document" => "Putting a picture in a document…".into(),
            "save" => "Saving a picture…".into(),
            "look" => "Looking at a picture…".into(),
            _ => "Going through the pictures…".into(),
        },
        "attach_image" => "Showing a picture…".into(),
        "generate_image" => match text("prompt") {
            Some(prompt) => format!("Drawing “{}”…", short(prompt, 42)),
            None => "Drawing a picture…".into(),
        },
        "list_projects" => "Looking at your projects…".into(),
        "list_machines" => "Checking which computers are on…".into(),
        "list_tabs" => "Looking at the tabs…".into(),
        "read_page" => match text("tab") {
            Some(tab) => format!("Reading tab {tab}…"),
            None => "Reading the page…".into(),
        },
        "find_in_page" => match text("query") {
            Some(query) => format!("Looking for “{}” on the page…", short(query, 42)),
            None => "Looking through the page…".into(),
        },
        "run_js" => match text("code") {
            Some(code) => format!("Running a script on the page — {}…", short(code, 40)),
            None => "Running a script on the page…".into(),
        },
        "browser_fill" => match text("text") {
            Some(value) => format!("Filling the field with {} characters…", value.chars().count()),
            None => "Filling the field…".into(),
        },
        "browser_type" => match text("text") {
            Some(value) => format!("Typing {} characters into the field…", value.chars().count()),
            None => "Typing into the field…".into(),
        },
        "browser_upload" => "Uploading files to the page…".into(),
        "browser_cdp" => match text("method") {
            Some(method) => format!("Asking the browser for {method}…"),
            None => "Talking to the browser…".into(),
        },
        "screenshot_tab" => match text("tab") {
            Some(tab) => format!("Looking at tab {tab}…"),
            None => "Looking at the page…".into(),
        },
        "open_tab" => match text("url") {
            Some(url) => format!("Opening {}…", short(url, 48)),
            None => "Opening a tab…".into(),
        },
        "show_tab" => "Showing the hidden tab…".into(),
        "wait_for_text" => match text("text").or_else(|| text("regex")) {
            Some(what) => format!("Waiting for “{}” on the page…", short(what, 42)),
            None => "Waiting for the page to change…".into(),
        },
        "close_tab" => match text("tab") {
            Some(tab) => format!("Closing tab {tab}…"),
            None => "Closing a tab…".into(),
        },
        "switch_tab" => match text("tab") {
            Some(tab) => format!("Switching to tab {tab}…"),
            None => "Switching tabs…".into(),
        },
        "navigate" => match text("url") {
            Some(url) => format!("Going to {}…", short(url, 48)),
            None => "Opening a page…".into(),
        },
        "remember" => match text("text") {
            Some(value) => format!("Remembering “{}”…", short(value, 42)),
            None => "Remembering something…".into(),
        },
        "memory_search" => match text("query") {
            Some(value) => format!("Checking what it remembers about “{}”…", short(value, 40)),
            None => "Checking what it remembers…".into(),
        },
        "forget" => "Forgetting something…".into(),
        "chats.list" => match text("query") {
            Some(value) => format!("Looking for a chat about “{}”…", short(value, 40)),
            None => "Looking through your conversations…".into(),
        },
        "chats.find" => match text("regex") {
            Some(value) => format!("Searching your conversations for “{}”…", short(value, 40)),
            None => "Searching your conversations…".into(),
        },
        "chats.read" => "Reading that conversation…".into(),
        "context.compact" => "Folding the conversation…".into(),
        "remember_in_project" => titled("Noting how", "project", "Noting how the project works…"),
        "create_project" => titled("Creating", "name", "Creating a project…"),
        "delete_project" => titled("Deleting", "project", "Deleting a project…"),
        "restore_project" => match text("project") {
            Some(project) => format!("Restoring “{}”…", short(project, 32)),
            None => "Looking at recently deleted projects…".into(),
        },
        "update_project_description" => "Updating a project…".into(),
        "start_coding_agent" => match text("machine") {
            Some(machine) => format!("Starting work on {}…", short(machine, 32)),
            None => "Starting a coding agent…".into(),
        },
        "list_folders" => "Looking through your folders…".into(),
        "list_agents" => "Checking on the agents…".into(),
        "agent_status" => match text("machine") {
            Some(machine) => format!("Checking on {}…", short(machine, 32)),
            None => "Checking on the agent…".into(),
        },
        "steer_agent" => "Redirecting the agent…".into(),
        "answer_agent" => "Answering the agent…".into(),
        "stop_agent" => "Stopping the agent…".into(),
        "list_coding_sessions" => "Looking up coding sessions…".into(),
        "workspace_projects" => match action {
            "create" => titled("Creating", "name", "Creating a project…"),
            "update" => "Updating a project…".into(),
            "delete" => "Deleting a project…".into(),
            "get" => "Opening a project…".into(),
            _ => "Looking at your projects…".into(),
        },
        "workspace_folders" => match action {
            "create" => titled("Creating", "name", "Creating a folder…"),
            "update" => "Updating a folder…".into(),
            "delete" => "Deleting a folder…".into(),
            _ => "Reading the folders…".into(),
        },
        "workspace_boards" => match action {
            "create" => titled("Creating", "name", "Creating a board…"),
            "update" => "Updating a board…".into(),
            "delete" => "Deleting a board…".into(),
            _ => "Reading the boards…".into(),
        },
        "workspace_tasks" => match action {
            "create" => titled("Adding", "title", "Adding a task…"),
            "update" => "Updating a task…".into(),
            "delete" => "Deleting a task…".into(),
            "get" => "Opening a task…".into(),
            _ => "Reading the tasks…".into(),
        },
        "workspace_comments" => match action {
            "create" => "Writing a comment…".into(),
            "delete" => "Deleting a comment…".into(),
            _ => "Reading the comments…".into(),
        },
        "workspace_documents" => match action {
            "create" => titled("Writing", "title", "Writing a document…"),
            "update" => "Updating a document…".into(),
            "delete" => "Deleting a document…".into(),
            "get" => "Opening a document…".into(),
            "outline" => "Reading the headings of a document…".into(),
            "edit" => {
                // The section is inside the first op, not beside it: the line
                // says what is being edited, not that a document is.
                let section = args
                    .get("edits")
                    .and_then(serde_json::Value::as_array)
                    .and_then(|edits| edits.first())
                    .and_then(|op| op.get("section"))
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty());
                match section {
                    Some(section) => format!("Editing “{}”…", short(section, 42)),
                    None => "Editing a document…".into(),
                }
            }
            _ => "Reading the documents…".into(),
        },
        "workspace_roadmaps" => match action {
            "create" => titled("Creating", "name", "Creating a roadmap…"),
            "update" => "Updating a roadmap…".into(),
            "delete" => "Deleting a roadmap…".into(),
            "get" => "Opening a roadmap…".into(),
            _ => "Reading the roadmaps…".into(),
        },
        "workspace_milestones" => match action {
            "create" => titled("Creating", "title", "Creating a milestone…"),
            "update" => "Updating a milestone…".into(),
            "delete" => "Deleting a milestone…".into(),
            "get" => "Opening a milestone…".into(),
            _ => "Reading the milestones…".into(),
        },
        "workspace_brainstorms" => match action {
            "create" => titled("Creating", "name", "Creating a brainstorm…"),
            "update" => "Updating a brainstorm…".into(),
            "delete" => "Deleting a brainstorm…".into(),
            "get" => "Opening a brainstorm…".into(),
            _ => "Reading the brainstorms…".into(),
        },
        "workspace_brainstorm_ideas" => match action {
            "create" => titled("Adding", "text", "Adding an idea…"),
            "delete" => "Deleting an idea…".into(),
            _ => "Reading the ideas…".into(),
        },
        "workspace_members" => match action {
            "invite" => titled("Inviting", "email", "Inviting someone…"),
            "set_role" => "Changing a role…".into(),
            "remove" => "Removing a member…".into(),
            _ => "Checking the members…".into(),
        },
        "workspace_invites" => match action {
            "accept" => "Accepting an invitation…".into(),
            "decline" => "Declining an invitation…".into(),
            "revoke" => "Revoking an invitation…".into(),
            _ => "Checking invitations…".into(),
        },
        "workspace_preview" => "Showing a preview…".into(),
        "document_markdown" => "Checking the document syntax…".into(),
        // The tools of the coding engine itself. The chat agent never calls
        // these, but a direct coding-agent chat shows them in the same status
        // line.
        "bash" | "shell" => match text("command") {
            Some(command) => format!("Running `{}`…", short(command, 52)),
            None => "Running a command…".into(),
        },
        "read" => match text("path").or_else(|| text("file_path")) {
            Some(path) => format!("Reading {}…", short(path, 52)),
            None => "Reading a file…".into(),
        },
        "write" => match text("path").or_else(|| text("file_path")) {
            Some(path) => format!("Writing {}…", short(path, 52)),
            None => "Writing a file…".into(),
        },
        "edit" => match text("path").or_else(|| text("file_path")) {
            Some(path) => format!("Editing {}…", short(path, 52)),
            None => "Editing a file…".into(),
        },
        "grep" | "find" | "ls" => "Looking through the project…".into(),
        "update_plan" => "Updating the checklist…".into(),
        "show_preview" => "Showing a preview…".into(),
        _ => "Working…".into(),
    };
    Some(label)
}

/// A tool argument that has to fit on one line of the status line: whitespace
/// collapsed, cut back to a word boundary. The line's own ellipsis marks the
/// cut, so this one does not add another.
fn short(text: &str, max: usize) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= max {
        return flat;
    }
    let mut cut: String = flat.chars().take(max).collect();
    if let Some(space) = cut.rfind(' ') {
        if cut[..space].chars().count() >= max / 2 {
            cut.truncate(space);
        }
    }
    cut.trim_end().to_string()
}

/// `set_title`, applied to the chat this turn is holding.
/// `set_title` from the chat agent's own tool call.
///
/// The rename is a `Store::update`, never a change to the copy this turn is
/// carrying: a stale copy written back afterwards is exactly what used to
/// un-name a conversation halfway through its first reply.
pub(crate) fn title_tool_in_store(state: &AppState, chat_id: &str, arguments: &str) -> String {
    let mut answer = String::new();
    let mut renamed: Option<(String, i64)> = None;
    let result = state.store.update(chat_id, |chat| {
        let args =
            serde_json::from_str::<serde_json::Value>(arguments).unwrap_or_else(|_| json!({}));
        match tools::title(chat, &args) {
            Ok(value) => {
                renamed = Some((chat.meta.title.clone(), chat.meta.updated_at));
                answer = value.to_string();
            }
            Err(message) => answer = json!({ "error": message }).to_string(),
        }
    });
    match result {
        Ok(_) => {
            // The store holds the new name now: tell the window at once, so a
            // renaming script does not stay `Untitled` until the turn ends.
            if let Some((title, updated_at)) = renamed {
                emit(state, chat_id, StreamEvent::Title { title, updated_at });
            }
            answer
        }
        Err(error) => json!({ "error": error }).to_string(),
    }
}

/// What one tool call answered: the text the model reads, and any picture it
/// opened.
///
/// A `tool` message is text-only for every provider, so a picture cannot ride on
/// the result itself: `build_history` replays it as the user frame right after,
/// which is the same shape pi uses for its own `read` tool.
#[derive(Default)]
pub(crate) struct ToolOutcome {
    pub(crate) text: String,
    /// Pictures that belong to the model's context, replayed by `build_history`
    /// right after the tool result. A `tool` message cannot carry them, so they
    /// live on their own message. Never set together with `picture`.
    pub(crate) images: Vec<Attachment>,
    /// A picture that belongs in the conversation: the caption drawn with it (may
    /// be empty) and the pictures themselves. The thread draws it, and
    /// `build_history` replays it as a user frame where it sits, so its
    /// attachments are never in `images` as well.
    pub(crate) picture: Option<(String, Vec<Attachment>)>,
}

impl ToolOutcome {
    pub(crate) fn text(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            images: Vec::new(),
            picture: None,
        }
    }

    /// Pictures for both the model and the user: they go into the chat as a
    /// `picture` message, which is also what carries them into the next request.
    pub(crate) fn pictures(
        text: impl Into<String>,
        caption: impl Into<String>,
        images: Vec<Attachment>,
    ) -> Self {
        Self {
            text: text.into(),
            images: Vec::new(),
            picture: Some((caption.into(), images)),
        }
    }
}

pub(crate) async fn run_tool(
    state: &AppState,
    chat_id: &str,
    call: &ToolCallRecord,
    user_initiated: bool,
    cancel: &crate::provider::CancelToken,
    deadline: Option<std::time::Instant>,
) -> ToolOutcome {
    let args = serde_json::from_str::<serde_json::Value>(&call.arguments)
        .unwrap_or_else(|_| json!({}));
    // The turn parks here until the answer arrives: a question is the one tool
    // that waits for a person, and Stop reaches it through the turn's token.
    // The script's own deadline reaches it too: a question cannot outlive the
    // execution that asked it.
    if call.name == crate::question::TOOL {
        return ToolOutcome::text(
            crate::question::ask_tool(state, chat_id, &args, Some(cancel), deadline).await,
        );
    }
    if call.name == "web_search" {
        return ToolOutcome::text(web_search(state, &args).await);
    }
    if call.name == "look_at_picture" {
        return look_at_picture(state, chat_id, &args);
    }
    if call.name == "generate_image" {
        return generate_image(state, chat_id, &args).await;
    }
    if call.name == "attach_image" {
        return attach_image(state, chat_id, &args);
    }
    if call.name == "screenshot_tab" {
        let env = tools::ToolEnv {
            projects: &state.projects,
            settings: &state.settings,
            chat_id,
            user_initiated,
            state: Some(state),
        };
        return screenshot_tab(state, chat_id, &env, &args).await;
    }
    if crate::history::handles(&call.name) {
        return ToolOutcome::text(crate::history::execute(
            &state.store,
            &call.name,
            &args,
            chat_id,
        ));
    }
    if crate::memory::TOOLS.contains(&call.name.as_str()) {
        if !memory_on(&state.settings, &state.cfg) {
            return ToolOutcome::text(
                json!({ "error": "Memory is turned off in Settings." }).to_string(),
            );
        }
      // A wake is not the user talking. A note can quote a coding agent, and a
        // coding agent can quote a web page: neither may become a permanent fact
        // about the person. Reading is fine; writing waits for their words.
        if !user_initiated && matches!(call.name.as_str(), "remember" | "forget") {
            return ToolOutcome::text(
                json!({
                    "error": "Memory is only written from something the user said. Answer this update, or wait for their next message."
                })
                .to_string(),
            );
        }
        return ToolOutcome::text(crate::memory::execute(
            &state.memory,
            &call.name,
            &args,
            chat_id,
        ));
    }
    // Pictures: one id for every image, wherever it is used. Dispatched before
    // the Workspace family because `pictures` is not a `workspace_` name.
    if crate::pictures::handles(&call.name) {
        return crate::pictures::execute(state, chat_id, &call.name, &args).await;
    }
    // The family is defined by what `workspace::execute` answers, not by the
    // name's prefix: `document_markdown` is part of it.
    if crate::workspace::handles(&call.name) {
        return ToolOutcome::text(workspace_tool(state, chat_id, &call.name, &args).await);
    }
    ToolOutcome::text(
        tools::execute_async(
            &ToolEnv {
                projects: &state.projects,
                settings: &state.settings,
                chat_id,
                user_initiated,
                state: Some(state),
            },
            &call.name,
            &args,
        )
        .await,
    )
}

/// A picture from this computer, opened for the model rather than described to
/// it: the bytes are copied into the chat's own image folder and `build_history`
/// hands them over as the frame that follows this result.
fn look_at_picture(state: &AppState, chat_id: &str, args: &serde_json::Value) -> ToolOutcome {
    let path = args
        .get("path")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    if path.is_empty() {
        return ToolOutcome::text(
            json!({ "error": "look_at_picture needs the path of an image file on this computer." })
                .to_string(),
        );
    }
    let attachment = match state
        .store
        .adopt_image(chat_id, std::path::Path::new(path), Some("picture"))
    {
        Ok(attachment) => attachment,
        Err(error) => {
            return ToolOutcome::text(
                json!({
                    "error": format!("{error} It has to be the full path of an image file on this computer.")
                })
                .to_string(),
            )
        }
    };
    let size = if attachment.width > 0 {
        format!(
            "{}x{} {}",
            attachment.width,
            attachment.height,
            attachment.mime.trim_start_matches("image/")
        )
    } else {
        attachment.mime.trim_start_matches("image/").to_string()
    };
    // A model that cannot see pictures would answer from the file name alone.
    // Say so, and let the user look at the picture in the chat instead.
    if !state.sees_images(chat_id) {
        return ToolOutcome {
            text: json!({
                "picture": path,
                "size": size,
                "note": "The picture is in the chat for the user, but this model cannot see images, so say what you know for certain and never guess what it shows."
            })
            .to_string(),
            images: Vec::new(),
            picture: Some((String::new(), vec![attachment])),
        };
    }
    ToolOutcome::pictures(
        json!({
            "opened": path,
            "size": size,
            "note": "The picture is attached right after this result. Answer from what you actually see in it."
        })
        .to_string(),
        // A picture the agent looked at is worth the user seeing too: it lands
        // in the conversation with no caption of its own.
        String::new(),
        vec![attachment],
    )
}

/// Pictures a `generate_image` call may work from. The endpoint takes ten; the
/// per-picture cap matches the service's, so a refusal happens here with a
/// sentence rather than as a 400 from halfway through a request.
const MAX_REFERENCES: usize = 10;
const MAX_REFERENCE_BYTES: usize = 3 * 1024 * 1024;

/// Every picture the conversation shows, in the order the thread draws it,
/// numbered from 1. Hidden tool traffic is skipped: a picture the reader cannot
/// see is not one the model can point at.
pub(crate) fn chat_pictures(chat: &Chat) -> Vec<Attachment> {
    chat.messages
        .iter()
        .filter(|message| {
            !message.hidden
                && !matches!(message.role.as_str(), "system" | "tool" | "compaction")
        })
        .flat_map(|message| message.attachments.iter().cloned())
        .collect()
}

/// How many pictures the conversation shows right now: what the next one will be
/// numbered after.
fn picture_count(state: &AppState, chat_id: &str) -> usize {
    state
        .store
        .load(chat_id)
        .map(|chat| chat_pictures(&chat).len())
        .unwrap_or(0)
}

/// What one `references` entry names.
#[derive(Debug, PartialEq)]
enum Reference {
    /// A picture in this conversation: 1-based, or `None` for the newest one.
    Picture(Option<usize>),
    /// A picture by its own id, anywhere Hook holds it.
    PictureId(String),
    /// An image file on this computer.
    Path(String),
}

/// `#3`, `#last`, `3` or a path. A bare number is a picture too: a model that
/// drops the `#` still means the same one, and no image file is called "3".
fn parse_reference(value: &str) -> Reference {
    let trimmed = value.trim();
    // A picture id is the one name that means the same picture everywhere, so
    // it is checked before anything that could also be a path.
    if crate::pictures::is_picture_id(trimmed) {
        return Reference::PictureId(trimmed.to_string());
    }
    if let Some(rest) = trimmed.strip_prefix('#') {
        if rest.eq_ignore_ascii_case("last") {
            return Reference::Picture(None);
        }
        if let Ok(index) = rest.parse::<usize>() {
            return Reference::Picture(Some(index));
        }
        return Reference::Path(trimmed.to_string());
    }
    if !trimmed.is_empty() && trimmed.chars().all(|character| character.is_ascii_digit()) {
        if let Ok(index) = trimmed.parse::<usize>() {
            return Reference::Picture(Some(index));
        }
    }
    Reference::Path(trimmed.to_string())
}

/// Turn what the model named into data URLs: `#3` is the third picture in this
/// conversation, `#last` the newest one, anything else is an image file on this
/// computer. Answers the label to report back, so the model can see which
/// picture it actually used.
async fn resolve_references(
    state: &AppState,
    chat_id: &str,
    args: &serde_json::Value,
) -> Result<Vec<(String, String)>, String> {
    let wanted: Vec<String> = args
        .get("references")
        .and_then(serde_json::Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    if wanted.is_empty() {
        return Ok(Vec::new());
    }
    if wanted.len() > MAX_REFERENCES {
        return Err(format!(
            "A picture can work from at most {MAX_REFERENCES} references; {} were named.",
            wanted.len()
        ));
    }

    let mut resolved = Vec::with_capacity(wanted.len());
    let mut pictures: Option<Vec<Attachment>> = None;
    for reference in wanted {
        match parse_reference(&reference) {
            Reference::Picture(number) => {
                let all = pictures.get_or_insert_with(|| {
                    state
                        .store
                        .load(chat_id)
                        .map(|chat| chat_pictures(&chat))
                        .unwrap_or_default()
                });
                if all.is_empty() {
                    return Err(
                        "This conversation has no pictures to work from yet. Generate or attach one first, or give a path."
                            .into(),
                    );
                }
                let index = match number {
                    None => all.len() - 1,
                    Some(value) if value >= 1 && value <= all.len() => value - 1,
                    Some(_) => {
                        return Err(format!(
                            "There is no picture {reference} in this conversation; it has {} (use #1 to #{}, or #last).",
                            all.len(),
                            all.len()
                        ))
                    }
                };
                let attachment = &all[index];
                // Same ceiling as a file on disk: the service refuses anything
                // bigger, and a sentence about the picture beats a 400.
                if attachment.bytes as usize > MAX_REFERENCE_BYTES {
                    return Err(format!(
                        "Picture #{} is {:.1} MB; a reference picture can be at most {} MB.",
                        index + 1,
                        attachment.bytes as f64 / 1_048_576.0,
                        MAX_REFERENCE_BYTES / 1_048_576
                    ));
                }
                let url = state.store.read_image(chat_id, &attachment.id)?;
                resolved.push((format!("#{}", index + 1), url));
            }
            Reference::PictureId(id) => {
                let (picture, _) = crate::pictures::load(state, Some(chat_id), &id).await?;
                if picture.bytes as usize > MAX_REFERENCE_BYTES {
                    return Err(format!(
                        "{id} is {:.1} MB; a reference picture can be at most {} MB.",
                        picture.bytes as f64 / 1_048_576.0,
                        MAX_REFERENCE_BYTES / 1_048_576
                    ));
                }
                let url = state
                    .store
                    .pictures()
                    .data_url(&picture.id)
                    .map_err(|_| format!("{id} could not be read."))?;
                resolved.push((picture.id, url));
            }
            Reference::Path(path) => {
                // The same limits the service enforces, said here so the
                // sentence is about the picture and not about a request.
                let source = std::path::Path::new(&path);
                let meta = std::fs::metadata(source)
                    .map_err(|error| format!("{}: {error}", source.display()))?;
                if !meta.is_file() {
                    return Err(format!("{} is not a file.", source.display()));
                }
                if meta.len() as usize > MAX_REFERENCE_BYTES {
                    return Err(format!(
                        "{} is {:.1} MB; a reference picture can be at most {} MB.",
                        source.display(),
                        meta.len() as f64 / 1_048_576.0,
                        MAX_REFERENCE_BYTES / 1_048_576
                    ));
                }
                let bytes =
                    std::fs::read(source).map_err(|error| format!("{}: {error}", source.display()))?;
                if bytes.is_empty() {
                    return Err(format!("{} is empty.", source.display()));
                }
                let mime = crate::imagegen::mime_of(&bytes, None);
                let url = format!("data:{mime};base64,{}", crate::store::base64_encode(&bytes));
                resolved.push((path, url));
            }
        }
    }
    Ok(resolved)
}

/// A picture Hook made, or one the user can see.
///
/// The endpoint answers with bytes (see `imagegen`), and the picture then goes
/// wherever the call asked for: into the conversation, onto this computer, or
/// both. A picture nobody can see is worth nothing, so `attach: false` without
/// a `save_to` writes it to `Pictures/Hook` rather than dropping it.
async fn generate_image(state: &AppState, chat_id: &str, args: &serde_json::Value) -> ToolOutcome {
    let prompt = args
        .get("prompt")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    if prompt.is_empty() {
        return ToolOutcome::text(
            json!({ "error": "generate_image needs a prompt describing the picture." }).to_string(),
        );
    }
    if !state.cfg.image.available(state.auth.account_available()) {
        return ToolOutcome::text(
            json!({ "error": "Making pictures needs a Hook account. Sign in, or make the picture with your own tool." })
                .to_string(),
        );
    }
    let attach = args
        .get("attach")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(true);
    let save_to = args
        .get("save_to")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let count = args
        .get("count")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(1)
        .clamp(1, state.cfg.image.max_per_call() as u64) as u8;
    // Pictures to work from, resolved here so the error names the picture
    // rather than arriving as a 400 from the service.
    let references = match resolve_references(state, chat_id, args).await {
        Ok(references) => references,
        Err(error) => return ToolOutcome::text(json!({ "error": error }).to_string()),
    };
    let request = crate::imagegen::Request {
        prompt,
        aspect_ratio: args.get("aspect_ratio").and_then(serde_json::Value::as_str),
        count,
        references: references.iter().map(|(_, url)| url.clone()).collect(),
    };

    // The account service makes it, with the token this turn already uses.
    let target = match crate::imagegen::Target::new(
        &state.cfg.auth.base_url,
        state.auth.token(),
    ) {
        Ok(target) => target,
        Err(error) => return ToolOutcome::text(json!({ "error": error }).to_string()),
    };
    let made = match crate::imagegen::generate(&target, &request).await {
        Ok(made) => made,
        Err(error) => return ToolOutcome::text(json!({ "error": error }).to_string()),
    };
    let described = made.first().map(|image| image.describe()).unwrap_or_default();

    let target = save_to
        .map(std::path::PathBuf::from)
        .or_else(|| (!attach).then(crate::imagegen::default_folder));
    let mut saved: Vec<String> = Vec::new();
    let mut problems: Vec<String> = Vec::new();
    if let Some(target) = target.as_deref() {
        for (index, image) in made.iter().enumerate() {
            match crate::imagegen::save_copy(target, image, prompt, index) {
                Ok(path) => saved.push(path.display().to_string()),
                Err(error) => problems.push(error),
            }
        }
    }

    let mut attached: Vec<Attachment> = Vec::new();
    if attach {
        // The chat's own copy: this is what the thread draws and what sync
        // carries to the account. A picture over the store's cap is still on
        // disk if the call also saved it, so say so instead of failing outright.
        for image in &made {
            match state.store.save_image(
                chat_id,
                &image.mime,
                &image.bytes,
                image.width,
                image.height,
                Some("generated"),
            ) {
                Ok(attachment) => attached.push(attachment),
                Err(error) => problems.push(error),
            }
        }
    }

    // The thread numbers pictures from 1 as they are drawn, so the model can
    // point at this one next time without a path or an id.
    let before = picture_count(state, chat_id);
    let numbers: Vec<usize> = (1..=attached.len()).map(|step| before + step).collect();
    let ids: Vec<String> = attached.iter().map(|attachment| attachment.id.clone()).collect();
    let mut text = json!({
        "made": made.len(),
        "size": described,
        "in_chat": !attached.is_empty(),
        "pictures": numbers,
        // The id is how the picture is named anywhere else in Hook: another
        // document, another conversation, a generation that works from it.
        "picture_ids": ids,
        "saved": saved,
        "worked_from": references.iter().map(|(label, _)| label).collect::<Vec<_>>(),
        "note": if attached.is_empty() {
            "The picture is on this computer at the paths above."
        } else {
            "The picture is in the conversation now, above this reply. Say what you made in one line; `picture_ids` is how to use it again - in another conversation, or in a document with the pictures tool."
        },
    });
    if !problems.is_empty() {
        text["problems"] = json!(problems);
    }
    if attached.is_empty() && saved.is_empty() && !problems.is_empty() {
        return ToolOutcome::text(json!({ "error": problems.join(" ") }).to_string());
    }
    ToolOutcome::pictures(text.to_string(), image_caption(prompt), attached)
}

/// `attach_image`: a picture already on this computer, put in front of the user.
///
/// The file is copied into the chat's image folder, so deleting the original
/// does not empty the conversation. The model is not promised a look at it: this
/// tool is for showing, and `look_at_picture` is for reading.
fn attach_image(state: &AppState, chat_id: &str, args: &serde_json::Value) -> ToolOutcome {
    let path = args
        .get("path")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    if path.is_empty() {
        return ToolOutcome::text(
            json!({ "error": "attach_image needs the path of an image file on this computer." })
                .to_string(),
        );
    }
    let attachment = match state
        .store
        .adopt_image(chat_id, std::path::Path::new(path), Some("attached"))
    {
        Ok(attachment) => attachment,
        Err(error) => {
            return ToolOutcome::text(
                json!({ "error": format!("{error} It has to be the full path of an image file on this computer.") })
                    .to_string(),
            )
        }
    };
    let caption = args
        .get("caption")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .unwrap_or_default()
        .chars()
        .take(160)
        .collect::<String>();
    let size = if attachment.width > 0 {
        format!("{}x{} {}", attachment.width, attachment.height, attachment.mime.trim_start_matches("image/"))
    } else {
        attachment.mime.trim_start_matches("image/").to_string()
    };
    let number = picture_count(state, chat_id) + 1;
    ToolOutcome::pictures(
        json!({
            "attached": path,
            "size": size,
            "picture": number,
            "note": "The picture is in the conversation now, under this result, as picture #{number}. Do not describe what is in it unless you have opened it with look_at_picture."
        })
        .to_string(),
        caption,
        vec![attachment],
    )
}


/// `screenshot_tab`: a tab's picture, put in the conversation so the model can
/// see it and the user sees what it looked at. Like `look_at_picture`, the
/// pictures are the message; the caption under them names the tab.
async fn screenshot_tab(
    state: &AppState,
    chat_id: &str,
    env: &tools::ToolEnv<'_>,
    args: &serde_json::Value,
) -> ToolOutcome {
    let shot = match crate::tools::screenshot_tab(env, args).await {
        Ok(shot) => shot,
        Err(error) => return ToolOutcome::text(json!({ "error": error }).to_string()),
    };
    let bytes = match crate::store::base64_decode(&shot.data) {
        Ok(bytes) => bytes,
        Err(error) => {
            return ToolOutcome::text(
                json!({ "error": format!("The browser sent a screenshot that could not be read: {error}") })
                    .to_string(),
            )
        }
    };
    let attachment = match state
        .store
        .save_image(chat_id, "image/png", &bytes, 0, 0, Some("screenshot"))
    {
        Ok(attachment) => attachment,
        Err(error) => return ToolOutcome::text(json!({ "error": error }).to_string()),
    };
    let size = if attachment.width > 0 {
        format!("{}x{} png", attachment.width, attachment.height)
    } else {
        "png".to_string()
    };
    let title = shot.title.trim();
    let caption = if title.is_empty() {
        format!("Screenshot of tab {}", shot.tab)
    } else {
        format!("Screenshot of “{}”", truncate(title, 140))
    };
    // A model that cannot see pictures would answer from the URL alone. Say so,
    // and let the user look at the screenshot in the chat instead.
    if !state.sees_images(chat_id) {
        return ToolOutcome {
            text: json!({
                "tab": shot.tab,
                "title": shot.title,
                "url": shot.url,
                "size": size,
                "note": "The screenshot is in the chat for the user, but this model cannot see images, so say what you know for certain and never guess what it shows."
            })
            .to_string(),
            images: Vec::new(),
            picture: Some((caption, vec![attachment])),
        };
    }
    ToolOutcome::pictures(
        json!({
            "tab": shot.tab,
            "title": shot.title,
            "url": shot.url,
            "size": size,
            "note": "The screenshot is attached right after this result, and is in the conversation for the user too. Answer from what you actually see in it."
        })
        .to_string(),
        caption,
        vec![attachment],
    )
}

/// The line under a picture Hook made: the prompt, shortened to something a
/// reader can scan. Empty prompts are already refused.
fn image_caption(prompt: &str) -> String {
    let flat = prompt.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate(&flat, 160)
}

/// A `picture` message: what the thread draws and what the next request carries.
fn picture_message(caption: &str, attachments: Vec<Attachment>) -> Message {
    let mut message = Message::new("picture", caption, "complete");
    message.attachments = attachments;
    message
}

/// The picture tools, for a chat Hook does not drive itself.
///
/// A direct coding agent reaches Hook over the loopback bridge (`bridge.rs`), so
/// nobody is there to put its picture into the conversation: it is written here
/// and announced like any other change to the chat.
pub(crate) async fn run_picture_tool(
    state: &Arc<AppState>,
    chat_id: &str,
    name: &str,
    args: &Value,
) -> String {
    let outcome = match name {
        "generate_image" => generate_image(state, chat_id, args).await,
        // A picture opened or saved by id, or put into a document, from a chat
        // Hook does not drive: the same code the chat agent's turn runs.
        "pictures" => crate::pictures::execute(state, chat_id, name, args).await,
        _ => attach_image(state, chat_id, args),
    };
    let Some((caption, pictures)) = outcome.picture.filter(|(_, pictures)| !pictures.is_empty())
    else {
        return outcome.text;
    };
    // The picture is a message in the conversation, written where every other
    // writer writes: this chat is not necessarily Hook's own turn.
    if state
        .store
        .update(chat_id, |chat| {
            chat.messages.push(picture_message(&caption, pictures));
            chat.meta.updated_at = now_ms();
        })
        .is_err()
    {
        return outcome.text;
    }
    emit_done(state, chat_id);
    outcome.text
}

/// The chat agent's web search. The model calls this as an ordinary function
/// tool; the proxy turns it into DeepSeek's standalone Search API request. The
/// built-in `deepseek_web_search` server tool cannot be mixed with the agent's
/// own tools, so this keeps the same search engine without that conflict.
async fn web_search(state: &AppState, args: &serde_json::Value) -> String {
    let query = args
        .get("query")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .unwrap_or_default();
    if query.is_empty() || query.chars().count() > 128 {
        return json!({ "error": "web_search needs a query of 1 to 128 characters." })
            .to_string();
    }
    let count = args
        .get("count")
        .and_then(|value| value.as_u64())
        .unwrap_or(6)
        .clamp(1, 10) as usize;
    let Some(token) = state.auth.token() else {
        return json!({ "error": "Web search needs a signed-in Hook account." })
            .to_string();
    };
    let base = state.cfg.auth.base_url.trim_end_matches('/');
    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
    {
        Ok(client) => client,
        Err(error) => {
            return json!({ "error": format!("Web search failed: {error}") }).to_string()
        }
    };
    let response = match client
        .post(format!("{base}/api/v1/search"))
        .bearer_auth(token)
        .json(&json!({ "query": query, "count": count }))
        .send()
        .await
    {
        Ok(response) => response,
        Err(error) => {
            return json!({ "error": format!("Web search failed: {error}") }).to_string()
        }
    };
    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        return json!({
            "error": format!("Web search failed ({status}): {}", truncate(&body, 300))
        })
        .to_string();
    }
    let payload = match response.json::<serde_json::Value>().await {
        Ok(payload) => payload,
        Err(error) => {
            return json!({ "error": format!("Web search returned an invalid response: {error}") })
                .to_string()
        }
    };
    let results = payload
        .get("results")
        .and_then(|value| value.as_array())
        .cloned()
        .unwrap_or_default();
    let compact: Vec<serde_json::Value> = results
        .iter()
        .take(count)
        .map(|result| {
            json!({
                "title": result.get("title").cloned().unwrap_or(serde_json::Value::Null),
                "url": result.get("url").cloned().unwrap_or(serde_json::Value::Null),
                "snippet": result.get("snippet").cloned().unwrap_or(serde_json::Value::Null),
                "summary": result.get("summary").cloned().unwrap_or(serde_json::Value::Null),
                "date": result.get("date").cloned().unwrap_or(serde_json::Value::Null),
                "site": result.get("site_name").cloned().unwrap_or(serde_json::Value::Null),
            })
        })
        .collect();
    if compact.is_empty() {
        return json!({
            "query": query,
            "results": [],
            "note": "No web results found."
        })
        .to_string();
    }
    json!({
        "query": query,
        "results": compact,
        "note": "Cite the URLs you use. Results can be incomplete or disagree; say so when they do."
    })
    .to_string()
}

/// True when the newest visible word in the chat is the user's: they asked for
/// something and no reply has been written yet. A turn woken by a coding-agent
/// note is never user-initiated, even when an older user message sits above it.
pub(crate) fn user_is_waiting(chat: &Chat) -> bool {
    chat.messages
        .iter()
        .rev()
        .find(|m| m.kind.as_deref() == Some(KIND_CONTINUE) || (!m.hidden && (m.role == "user" || m.role == "assistant")))
        .map(|m| m.kind.as_deref() == Some(KIND_CONTINUE) || m.role == "user")
        .unwrap_or(false)
}

fn build_history(
    chat: &Chat,
    exclude_id: &str,
    echo: &ReasoningEcho,
    require_reasoning: bool,
    images: Option<&dyn Fn(&Attachment) -> Option<String>>,
) -> Vec<serde_json::Value> {
    // A tool result is not a message in its own right: the endpoint requires it
    // directly after the assistant message that asked for it, one for every
    // `tool_call_id`. So the two are replayed as a pair, taken from wherever
    // they sit in the chat. That also repairs a conversation an older sync
    // merge reordered, or one whose turn died between saving the calls and
    // saving the results: half a tool batch makes the whole request invalid
    // ("an assistant message with 'tool_calls' must be followed by tool
    // messages responding to each 'tool_call_id'").
    // A summary from an earlier compaction is the context's beginning. The
    // messages before it are still in the chat — the thread draws them and the
    // search finds them — but this request starts from the summary and the
    // turns kept after it.
    let start = crate::compact::context_start(chat);
    let mut history = Vec::new();
    if let Some(summary) = crate::compact::summary(chat) {
        history.push(json!({ "role": "system", "content": summary }));
    }
    let mut replayed: HashSet<String> = HashSet::new();

    for message in chat.messages[start..].iter() {
        if message.id == exclude_id || message.status == "error" {
            continue;
        }
        match message.role.as_str() {
            // Already the first message of this list, and never a message of
            // its own: its summary is what the request starts from.
            "compaction" => {}
            // Emitted with the assistant message that called them, below.
            "tool" => {}
            // A picture the agent made or attached. It sits where it happened,
            // and the model reads it there: the tool result above says what was
            // asked for, this says what it looks like.
            "picture" => {
                if let Some(entry) = picture_history_entry(message, images) {
                    history.push(entry);
                }
            }
            "user" => {
                if let Some(entry) = user_history_entry(message, images) {
                    history.push(entry);
                }
            }
            // Context frames and coding-agent notes. They are kept in place, in
            // the order they arrived, so the request prefix never shifts: a note
            // that is replayed identically is cached, and one that vanished
            // would take everything after it out of the cache with it.
            "system" if !message.content.trim().is_empty() => {
                history.push(json!({ "role": "system", "content": message.content }));
            }
            "assistant" => {
                let calls = message.tool_calls.as_deref().unwrap_or_default();
                if calls.is_empty() {
                    if let Some(entry) = assistant_history_entry(message, echo, require_reasoning) {
                        history.push(entry);
                    }
                    continue;
                }
                // A call needs its own result. When one is missing the calls are
                // replayed as plain text instead of as a batch nothing answers:
                // the endpoint refuses the request otherwise, which used to make
                // a conversation like that fail on every later message.
                let mut results: Vec<&Message> = Vec::with_capacity(calls.len());
                let mut complete = true;
                for call in calls {
                    let Some(result) = chat.messages.iter().find(|result| {
                        result.role == "tool"
                            && result.id != exclude_id
                            && result.status != "error"
                            && !replayed.contains(&result.id)
                            && result.tool_call_id.as_deref() == Some(call.id.as_str())
                    }) else {
                        complete = false;
                        break;
                    };
                    results.push(result);
                }
                let mut entry = assistant_history_entry(message, echo, require_reasoning);
                if !complete {
                    results.clear();
                    // A tool-call-only turn has nothing left to say once its
                    // calls are gone.
                    if message.content.trim().is_empty() {
                        continue;
                    }
                    if let Some(object) = entry
                        .as_mut()
                        .and_then(serde_json::Value::as_object_mut)
                    {
                        object.remove("tool_calls");
                    }
                }
                if let Some(entry) = entry {
                    history.push(entry);
                }
                for result in results {
                    replayed.insert(result.id.clone());
                    history.push(tool_history_entry(result));
                    // A picture the tool opened arrives right after the result
                    // that opened it. A `tool` message cannot carry it, and one
                    // the model never receives is one it would describe from
                    // the tool's own words.
                    if let Some(entry) = tool_picture_entry(result, images) {
                        history.push(entry);
                    }
                }
            }
            _ => {}
        }
    }
    history
}

/// A tool result as the provider expects it: the call it answers and its text.
/// It is never replayed on its own.
fn tool_history_entry(message: &Message) -> serde_json::Value {
    json!({
        "role": "tool",
        "tool_call_id": message.tool_call_id,
        "content": message.content,
    })
}

/// The pictures a tool opened, as the frame that carries them to the model.
///
/// `None` when the result has no pictures, when the model cannot see them (the
/// tool already said so in words), or when they fell outside the newest-N image
/// budget - in which case the model must not be told about pixels it never got.
fn tool_picture_entry(
    message: &Message,
    images: Option<&dyn Fn(&Attachment) -> Option<String>>,
) -> Option<serde_json::Value> {
    let read = images?;
    if message.attachments.is_empty() {
        return None;
    }
    let mut parts = vec![json!({ "type": "text", "text": "Picture from the tool call above:" })];
    for attachment in &message.attachments {
        if let Some(url) = read(attachment) {
            parts.push(json!({ "type": "image_url", "image_url": { "url": url } }));
        }
    }
    (parts.len() > 1).then(|| json!({ "role": "user", "content": parts }))
}

/// A picture in the conversation as the provider sees it: a user frame carrying
/// the bytes, and the caption the tool wrote above it.
///
/// A model that cannot take an image gets one plain string instead of a parts
/// array - the same shape `user_history_entry` answers with - so the picture is
/// still described to it rather than silently dropped.
fn picture_history_entry(
    message: &Message,
    images: Option<&dyn Fn(&Attachment) -> Option<String>>,
) -> Option<serde_json::Value> {
    if message.attachments.is_empty() {
        return None;
    }
    let caption = message.content.trim();
    let text = if caption.is_empty() { "[picture]" } else { caption };
    let mut parts = vec![json!({ "type": "text", "text": text })];
    let mut notes = Vec::new();
    match images {
        Some(read) => {
            for attachment in &message.attachments {
                match read(attachment) {
                    Some(url) => {
                        parts.push(json!({ "type": "image_url", "image_url": { "url": url } }))
                    }
                    None => notes.push(omitted_note(attachment)),
                }
            }
        }
        None => notes.extend(
            message
                .attachments
                .iter()
                .map(|attachment| format!("[picture: {}]", size_note(attachment))),
        ),
    }
    if notes.is_empty() && parts.len() == 1 {
        return None;
    }
    if parts.len() == 1 {
        return Some(json!({ "role": "user", "content": format!("{text}
{}", notes.join("
")) }));
    }
    parts.extend(
        notes
            .into_iter()
            .map(|note| json!({ "type": "text", "text": note })),
    );
    Some(json!({ "role": "user", "content": parts }))
}

/// A user turn: plain text, or text plus the pictures they attached.
///
/// Pictures only travel when the model can see them; otherwise the text gains a
/// short note so the model still knows something was attached.
/// The pictures that will actually be sent: the newest `limit` attachments in
/// the conversation. Everything older becomes a text note, so a chat with fifty
/// screenshots still fits whatever image budget the provider has.
pub(crate) fn newest_image_ids(chat: &Chat, exclude_id: &str, limit: usize) -> HashSet<String> {
    let mut keep = HashSet::new();
    if limit == 0 {
        return keep;
    }
    // Pictures from turns that were folded into a summary are no longer sent,
    // so they must not take a slot from the ones that still are.
    let start = crate::compact::context_start(chat);
    for message in chat.messages[start..].iter().rev() {
        if message.id == exclude_id || message.status == "error" {
            continue;
        }
        for attachment in message.attachments.iter().rev() {
            if keep.len() >= limit {
                return keep;
            }
            keep.insert(attachment.id.clone());
        }
    }
    keep
}

pub(crate) fn size_note(attachment: &Attachment) -> String {
    let size = if attachment.width > 0 {
        format!("{}x{} ", attachment.width, attachment.height)
    } else {
        String::new()
    };
    format!("{size}{}", attachment.mime.trim_start_matches("image/"))
}

/// A picture the model cannot see, kept in the text so the conversation still
/// makes sense.
pub(crate) fn omitted_note(attachment: &Attachment) -> String {
    format!("[older image omitted: {}]", size_note(attachment))
}

fn user_history_entry(
    m: &Message,
    images: Option<&dyn Fn(&Attachment) -> Option<String>>,
) -> Option<serde_json::Value> {
    let mut text = m.content.clone();
    if let Some(origin) = m.origin.as_deref().map(str::trim).filter(|origin| !origin.is_empty()) {
        text.push_str("

[Sent from ");
        text.push_str(origin);
        text.push(']');
    }
    if text.trim().is_empty() && m.attachments.is_empty() {
        return None;
    }

    let mut image_parts = Vec::new();
    let mut notes = Vec::new();
    match images {
        Some(read) => {
            for attachment in &m.attachments {
                match read(attachment) {
                    Some(url) => image_parts
                        .push(json!({ "type": "image_url", "image_url": { "url": url } })),
                    None => notes.push(omitted_note(attachment)),
                }
            }
        }
        // Vision is off: every picture is described instead of sent.
        None => notes.extend(
            m.attachments
                .iter()
                .map(|a| format!("[attached image: {}]", size_note(a))),
        ),
    }

    if image_parts.is_empty() {
        for note in notes {
            text.push('\n');
            text.push_str(&note);
        }
        return if text.trim().is_empty() {
            None
        } else {
            Some(json!({ "role": "user", "content": text }))
        };
    }

    if text.trim().is_empty() {
        text = "What do you make of this?".into();
    }
    let mut content = vec![json!({ "type": "text", "text": text })];
    content.extend(image_parts);
    if !notes.is_empty() {
        content.push(json!({ "type": "text", "text": notes.join("\n") }));
    }
    Some(json!({ "role": "user", "content": content }))
}

/// Did the endpoint complain about the pictures rather than the request?
/// True when an endpoint refused a `system` message that was not the first one.
/// Deliberately narrow: a false positive costs one retry, which is cheap, but a
/// false negative would break every coding session.
fn rejects_context_role(error: &str) -> bool {
    let text = error.to_lowercase();
    if !text.contains("system") {
        return false;
    }
    ["role", "message", "content", "order", "first"]
        .iter()
        .any(|word| text.contains(word))
}

fn rejects_images(error: &str) -> bool {
    let lower = error.to_lowercase();
    (lower.contains("400") || lower.contains("415") || lower.contains("invalid_request"))
        && (lower.contains("image") || lower.contains("vision") || lower.contains("modal"))
}

/// One assistant message as the provider expects to see it again. Thinking
/// models (DeepSeek among them) reject the follow-up request unless the
/// reasoning that produced the turn is replayed in the same field.
fn assistant_history_entry(
    m: &Message,
    echo: &ReasoningEcho,
    require_reasoning: bool,
) -> Option<serde_json::Value> {
    let empty_text = m.content.trim().is_empty();
    let calls = m.tool_calls.as_deref().filter(|calls| !calls.is_empty());
    if empty_text && calls.is_none() {
        return None;
    }

    let mut object = serde_json::Map::new();
    object.insert("role".into(), json!("assistant"));
    object.insert(
        "content".into(),
        if empty_text {
            serde_json::Value::Null
        } else {
            json!(m.content)
        },
    );
    if let Some(calls) = calls {
        object.insert("tool_calls".into(), tool_calls_json(calls));
    }
    if let Some(field) = echo.field_for(m.reasoning_field.as_deref()) {
        match m.reasoning.as_deref().filter(|text| !text.trim().is_empty()) {
            Some(reasoning) => {
                object.insert(field, json!(reasoning));
            }
            // DeepSeek rejects the whole request, tools and all, unless every
            // assistant turn echoes this field — including turns where the
            // model produced no reasoning. An empty string satisfies it.
            None if require_reasoning => {
                object.insert(field, json!(""));
            }
            None => {}
        }
    }
    Some(serde_json::Value::Object(object))
}

fn tool_calls_json(calls: &[ToolCallRecord]) -> serde_json::Value {
    serde_json::Value::Array(
        calls
            .iter()
            .map(|call| {
                json!({
                    "id": call.id,
                    "type": "function",
                    "function": { "name": call.name, "arguments": call.arguments },
                })
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn successful_workspace_writes_notify_the_window_without_a_preview() {
        #[derive(Default)]
        struct Seen(Mutex<Vec<(String, Value)>>);
        impl crate::events::EventSink for Seen {
            fn emit_value(&self, event: &str, payload: Value) {
                self.0.lock().unwrap().push((event.into(), payload));
            }
        }
        let seen = Seen::default();
        for action in ["create", "update", "edit", "delete", "create_view", "share_view", "set_role"] {
            assert!(notify_workspace_change(&seen, "c1", &json!({ "action": action }), r#"{"ok":true}"#));
        }
        let events = seen.0.lock().unwrap();
        assert_eq!(events.len(), 7);
        assert!(events.iter().all(|(event, payload)| event == "hook://workspace-changed" && payload == &json!({ "chatId": "c1" })));
        drop(events);
        for action in ["get", "list", "outline", "trash", "views"] {
            assert!(!notify_workspace_change(&seen, "c1", &json!({ "action": action }), r#"{"document":{}}"#));
        }
        assert!(!notify_workspace_change(&seen, "c1", &json!({ "action": "edit" }), r#"{"error":"Conflict"}"#));
        assert!(!notify_workspace_change(&seen, "c1", &json!({ "action": "edit" }), "not JSON"));
        assert!(!notify_workspace_change(&seen, "c1", &json!({}), r#"{"ok":true}"#));
        assert_eq!(seen.0.lock().unwrap().len(), 7);
    }

    fn chat_with(messages: Vec<Message>) -> Chat {
        let mut chat = Chat::new();
        chat.messages = messages;
        chat
    }

    #[test]
    fn a_continued_turn_is_a_user_turn_and_needs_an_interrupted_reply() {
        let interrupted = chat_with(vec![
            Message::new("user", "build it", "complete"),
            Message::new("assistant", "Halfway", "interrupted"),
        ]);
        assert!(can_continue(&interrupted));
        assert!(!can_continue(&chat_with(vec![
            Message::new("user", "hi", "complete"),
            Message::new("assistant", "Done.", "complete"),
        ])));

        // The hidden continue frame is the user's word: scripts that only run
        // because the user asked for them still run in a continued turn.
        let mut continued = interrupted.clone();
        continued.messages.push(continue_frame());
        assert!(user_is_waiting(&continued));
        // And it is not a coding-agent note waiting to be answered.
        assert!(pending_notes(&continued, "x").is_empty());
    }

    #[test]
    fn a_stream_left_behind_by_a_dead_process_becomes_interrupted() {
        let dir = std::env::temp_dir().join(format!("hook-streams-{}", uuid::Uuid::new_v4()));
        let store = crate::store::Store::new(dir.clone()).expect("a store");
        let mut chat = Chat::new();
        chat.messages = vec![
            Message::new("user", "hi", "complete"),
            Message::new("assistant", "Halfway", "streaming"),
        ];
        let id = chat.meta.id.clone();
        store.create(&mut chat).expect("a chat");
        recover_streams(&store);
        let after = store.load(&id).expect("the chat");
        assert_eq!(after.messages[1].status, "interrupted");
        assert!(can_continue(&after));
        std::fs::remove_dir_all(dir).ok();
    }

    fn signed_in(name: Option<&str>, email: &str, subject: &str) -> crate::auth::StoredSession {
        crate::auth::StoredSession {
            token: "token".into(),
            email: email.into(),
            name: name.map(str::to_string),
            subject: subject.into(),
            signed_in_at: 0,
            git_token: None,
            plan: Some("plus".into()),
            cloud_sync: Some(true),
            advanced_mode: None,
            compact_auto: None,
            compact_at: None,
            compact_self: None,
        }
    }

    /// The panel half of a `workspace_*` answer, without a whole app around it:
    /// a direct coding agent reaches this through `bridge::dispatch`, the chat
    /// agent through `workspace_tool`, and this is what both get.
    #[test]
    fn a_workspace_preview_opens_the_panel_and_says_so() {
        let seen: Arc<Mutex<Vec<crate::preview::PreviewView>>> = Arc::new(Mutex::new(Vec::new()));
        let collected = seen.clone();
        let preview = crate::preview::PreviewManager::new(Arc::new(move |event| {
            if let crate::preview::PreviewEvent::Open(view) = event {
                collected.lock().unwrap().push(view);
            }
        }));
        let mut capabilities = crate::Capabilities::chat();
        let answer = json!({
            "preview": {
                "kind": "task",
                "task": { "id": "tk_1", "title": "A task" },
                "comments": [],
            }
        })
        .to_string();

        let shown = show_workspace_preview(&preview, &capabilities, "c1", &answer)
            .expect("an answer for a preview");
        let shown: Value = serde_json::from_str(&shown).unwrap();
        assert_eq!(shown["shown"], true);
        assert_eq!(shown["kind"], "task");
        assert_eq!(shown["title"], "A task");
        // The panel holds the entity, so a write from either driver re-reads it.
        assert_eq!(
            preview.workspace_target(),
            Some(("c1".to_string(), "task".to_string(), "tk_1".to_string()))
        );
        assert!(
            seen.lock().unwrap()[0].open,
            "a preview asked for is what opens the panel"
        );

        // A product with no panel says so instead of promising one.
        capabilities.preview_workspace = false;
        let refused = show_workspace_preview(&preview, &capabilities, "c2", &answer)
            .expect("an answer either way");
        let refused: Value = serde_json::from_str(&refused).unwrap();
        assert_eq!(refused["shown"], false);
        assert_eq!(seen.lock().unwrap().len(), 1, "nothing was shown");

        // A call that carried no preview is not this function's business: the
        // caller still has a refresh to consider.
        assert!(show_workspace_preview(&preview, &capabilities, "c1", "{\"tasks\":[]}").is_none());
    }

    #[test]
    fn every_request_says_who_is_asking() {
        // Identity is read from the account, not deduced from the tasks: this
        // block is what turned "probably Ben, his name is on everything" into
        // "Lidor is asking, and Lidor is an editor here".
        let session = signed_in(Some("Lidor German"), "lidor@example.com", "1150");
        let block = identity_frame(Some(&session)).expect("an identity block");
        assert!(block.starts_with("## Who you are talking to"));
        assert!(block.contains("Name: Lidor German"), "{block}");
        assert!(block.contains("Email: lidor@example.com"), "{block}");
        assert!(block.contains("Account subject: 1150"), "{block}");
        assert!(block.contains("Plan: plus"), "{block}");
        // A profile with no name still answers with the address, never blank.
        let mut unnamed = session.clone();
        unnamed.name = None;
        assert!(identity_frame(Some(&unnamed)).unwrap().contains("Name: lidor"));
        // Signed out there is nobody to name, and nothing is invented.
        assert!(identity_frame(None).is_none());
    }

    #[test]
    fn the_instructions_never_name_a_person() {
        // The leading system message is cached and shared by every account on
        // this machine, so identity belongs in the trailing frame only.
        let cfg = crate::config::get().expect("harness.config.toml").clone();
        let prompt = system_message(&cfg);
        assert!(prompt.contains("## Who you are talking to"));
        assert!(!prompt.contains("Account subject"));
        assert!(!prompt.contains("lidor@example.com"));
    }

    #[test]
    fn history_keeps_tool_pairs_and_hidden_notes() {
        let mut assistant = Message::new("assistant", "", "complete");
        assistant.tool_calls = Some(vec![ToolCallRecord {
            id: "call_1".into(),
            name: "list_projects".into(),
            arguments: "{}".into(),
        }]);
        assistant.hidden = true;
        let mut tool = Message::new("tool", "{\"projects\":[]}", "complete");
        tool.tool_call_id = Some("call_1".into());
        tool.hidden = true;
        let note = Message::hidden("system", "[coding agent update] done");
        let user = Message::new("user", "hello", "complete");

        // Real order after a wake: the note lands after the last reply.
        let chat = chat_with(vec![user, assistant, tool, note]);
        let notes: Vec<&Message> = pending_notes(&chat, "none");
        let history = build_history(&chat, "none", &ReasoningEcho::Auto, true, None);

        // The note is replayed where it landed, not folded into the prompt:
        // that is what keeps the request prefix stable from turn to turn.
        assert_eq!(notes.len(), 1);
        assert!(notes[0].content.contains("coding agent update"));
        assert_eq!(history.len(), 4);
        assert_eq!(history[0]["role"], "user");
        assert_eq!(history[1]["role"], "assistant");
        assert!(history[1]["content"].is_null());
        assert_eq!(history[1]["tool_calls"][0]["id"], "call_1");
        assert_eq!(history[2]["role"], "tool");
        assert_eq!(history[2]["tool_call_id"], "call_1");
        assert_eq!(history[3]["role"], "system");
        assert!(history[3]["content"]
            .as_str()
            .unwrap()
            .contains("coding agent update"));
    }

    #[test]
    fn notes_stop_being_pending_once_the_agent_has_answered() {
        let note = Message::hidden("system", "[coding agent update] done");
        let user = Message::new("user", "hi", "complete");
        let reply = Message::new("assistant", "All done.", "complete");
        let chat = chat_with(vec![user, note, reply]);
        assert!(pending_notes(&chat, "none").is_empty());

        // A fresh event after the reply is pending again.
        let mut chat = chat;
        chat.messages
            .push(Message::hidden("system", "[coding agent update] needs input"));
        assert_eq!(pending_notes(&chat, "none").len(), 1);
    }

    #[test]
    fn reasoning_is_replayed_in_the_field_the_provider_used() {
        let mut reply = Message::new("assistant", "All done.", "complete");
        reply.reasoning = Some("I compared the two files first.".into());
        reply.reasoning_field = Some("reasoning_content".into());
        let user = Message::new("user", "do it", "complete");
        let chat = chat_with(vec![user, reply]);

        let history = build_history(&chat, "x", &ReasoningEcho::Auto, true, None);
        assert_eq!(
            history[1]["reasoning_content"],
            "I compared the two files first."
        );

        // A legacy message with no recorded field still replays correctly.
        let mut legacy = Message::new("assistant", "Done.", "complete");
        legacy.reasoning = Some("legacy thoughts".into());
        let chat = chat_with(vec![Message::new("user", "hi", "complete"), legacy]);
        let history = build_history(&chat, "x", &ReasoningEcho::Auto, true, None);
        assert_eq!(history[1]["reasoning_content"], "legacy thoughts");

        // "off" drops it entirely.
        let history = build_history(&chat, "x", &ReasoningEcho::Off, true, None);
        assert!(history[1].get("reasoning_content").is_none());

        // An explicit field name wins.
        let history = build_history(&chat, "x", &ReasoningEcho::Fixed("reasoning".into()), true, None);
        assert_eq!(history[1]["reasoning"], "legacy thoughts");
    }

    #[test]
    fn tool_turns_without_reasoning_still_carry_the_field() {
        // The exact DeepSeek failure mode: a tool call with no reasoning text.
        let mut call = Message::new("assistant", "", "complete");
        call.tool_calls = Some(vec![ToolCallRecord {
            id: "call_1".into(),
            name: "list_projects".into(),
            arguments: "{}".into(),
        }]);
        call.hidden = true;
        let mut result = Message::new("tool", "{\"projects\":[]}", "complete");
        result.tool_call_id = Some("call_1".into());
        let chat = chat_with(vec![
            Message::new("user", "hi", "complete"),
            call,
            result,
        ]);

        let history = build_history(&chat, "x", &ReasoningEcho::Auto, true, None);
        assert_eq!(history[1]["reasoning_content"], "");

        // With thinking off there is nothing to satisfy, so nothing is added.
        let history = build_history(&chat, "x", &ReasoningEcho::Auto, false, None);
        assert!(history[1].get("reasoning_content").is_none());
    }

    fn picture() -> Attachment {
        Attachment {
            id: "img_1".into(),
            file: "img_1.png".into(),
            mime: "image/png".into(),
            width: 1200,
            height: 800,
            bytes: 32,
            kind: Some("user".into()),
            sha256: None,
        }
    }

    #[test]
    fn user_pictures_become_parts_only_for_models_that_can_see() {
        let mut user = Message::new("user", "look at this", "complete");
        user.attachments.push(picture());
        let chat = chat_with(vec![user]);

        let read = |attachment: &Attachment| {
            Some(format!("data:{};base64,AAAA", attachment.mime))
        };
        let history = build_history(&chat, "x", &ReasoningEcho::Auto, true, Some(&read));
        assert_eq!(history[0]["content"][0]["type"], "text");
        assert_eq!(history[0]["content"][0]["text"], "look at this");
        assert_eq!(history[0]["content"][1]["type"], "image_url");
        assert_eq!(
            history[0]["content"][1]["image_url"]["url"],
            "data:image/png;base64,AAAA"
        );

        // A text-only model still learns that something was attached.
        let history = build_history(&chat, "x", &ReasoningEcho::Auto, true, None);
        let text = history[0]["content"].as_str().unwrap();
        assert!(text.contains("[attached image: 1200x800 png]"));
    }

    #[test]
    fn a_picture_a_tool_opened_rides_on_the_frame_after_its_result() {
        let mut args = Message::new("assistant", "", "complete");
        args.tool_calls = Some(vec![ToolCallRecord {
            id: "call_1".into(),
            name: "look_at_picture".into(),
            arguments: r#"{"path":"C:/shot.png"}"#.into(),
        }]);
        let mut result = Message::new("tool", r#"{"opened":"C:/shot.png"}"#, "complete");
        result.tool_call_id = Some("call_1".into());
        result.hidden = true;
        result.attachments.push(picture());
        let chat = chat_with(vec![Message::new("user", "what is in it", "complete"), args, result]);

        let read = |attachment: &Attachment| {
            Some(format!("data:{};base64,AAAA", attachment.mime))
        };
        let history = build_history(&chat, "x", &ReasoningEcho::Auto, false, Some(&read));
        // user, assistant(call), tool(result), user(picture)
        assert_eq!(history.len(), 4);
        assert_eq!(history[2]["role"], "tool");
        assert_eq!(history[3]["role"], "user");
        assert_eq!(history[3]["content"][1]["type"], "image_url");

        // A model that cannot see pictures is not fed a frame of pixels it
        // would only be told about: the tool said so in its own words.
        let history = build_history(&chat, "x", &ReasoningEcho::Auto, false, None);
        assert_eq!(history.len(), 3);

        // And a picture outside the newest-N budget never becomes a frame.
        let thin = |_: &Attachment| -> Option<String> { None };
        let history = build_history(&chat, "x", &ReasoningEcho::Auto, false, Some(&thin));
        assert_eq!(history.len(), 3);
    }

    fn picture_named(id: &str) -> Attachment {
        let mut a = picture();
        a.id = id.to_string();
        a.file = format!("{id}.png");
        a
    }

    #[test]
    fn only_the_newest_pictures_are_sent() {
        let mut old = Message::new("user", "first", "complete");
        old.attachments.push(picture_named("img_old"));
        let mut middle = Message::new("user", "second", "complete");
        middle.attachments.push(picture_named("img_mid"));
        let mut newest = Message::new("user", "third", "complete");
        newest.attachments.push(picture_named("img_new"));
        let chat = chat_with(vec![old, middle, newest]);

        let keep = newest_image_ids(&chat, "x", 2);
        assert_eq!(keep.len(), 2);
        assert!(keep.contains("img_new"), "the newest picture must win");
        assert!(keep.contains("img_mid"));
        assert!(!keep.contains("img_old"), "the oldest picture becomes a note");

        // The budget is zero-safe.
        assert!(newest_image_ids(&chat, "x", 0).is_empty());
        // Everything fits, nothing is dropped.
        assert_eq!(newest_image_ids(&chat, "x", 9).len(), 3);
    }

    #[test]
    fn pictures_over_the_budget_become_a_placeholder_not_a_silent_drop() {
        let mut old = Message::new("user", "older", "complete");
        old.attachments.push(picture_named("img_old"));
        let mut newest = Message::new("user", "newer", "complete");
        newest.attachments.push(picture_named("img_new"));
        let chat = chat_with(vec![old, newest]);

        let keep = newest_image_ids(&chat, "x", 1);
        let read = |attachment: &Attachment| {
            keep.contains(&attachment.id)
                .then(|| format!("data:{};base64,AAAA", attachment.mime))
        };
        let history = build_history(&chat, "x", &ReasoningEcho::Auto, true, Some(&read));

        // The old message keeps its text and says what happened to the picture.
        assert_eq!(history[0]["role"], "user");
        let text = history[0]["content"].as_str().expect("plain text for a dropped picture");
        assert!(text.contains("older"));
        assert!(text.contains("[older image omitted: 1200x800 png]"));

        // The new one still carries the actual image.
        assert_eq!(history[1]["content"][1]["type"], "image_url");
        assert!(history[1]["content"]
            .as_array()
            .unwrap()
            .iter()
            .all(|p| p["type"] != "text" || !p["text"].as_str().unwrap().contains("omitted")));
    }

    #[test]
    fn a_message_with_mixed_pictures_keeps_the_newest_and_notes_the_rest() {
        let mut user = Message::new("user", "three shots", "complete");
        for id in ["img_a", "img_b", "img_c"] {
            user.attachments.push(picture_named(id));
        }
        let chat = chat_with(vec![user]);
        // Budget of two: the third attachment in the message is the newest, so
        // the first one drops.
        let keep = newest_image_ids(&chat, "x", 2);
        assert!(keep.contains("img_c"));
        assert!(keep.contains("img_b"));
        assert!(!keep.contains("img_a"));

        let read = |attachment: &Attachment| {
            keep.contains(&attachment.id)
                .then(|| format!("data:{};base64,AAAA", attachment.mime))
        };
        let history = build_history(&chat, "x", &ReasoningEcho::Auto, true, Some(&read));
        let parts = history[0]["content"].as_array().unwrap();
        let images = parts.iter().filter(|p| p["type"] == "image_url").count();
        assert_eq!(images, 2);
        let last = parts.last().unwrap();
        assert_eq!(last["type"], "text");
        assert!(last["text"].as_str().unwrap().contains("older image omitted"));
    }

    #[test]
    fn a_picture_without_text_still_reaches_the_model() {
        let mut user = Message::new("user", "", "complete");
        user.attachments.push(picture());
        let chat = chat_with(vec![user]);
        let history = build_history(&chat, "x", &ReasoningEcho::Auto, true, None);
        assert!(history[0]["content"].as_str().unwrap().contains("attached image"));
    }

    #[test]
    fn the_first_reply_is_reminded_to_name_the_conversation() {
        let mut chat = Chat::new();
        assert!(title_hint(&chat).is_none(), "there is nothing to name yet");
        chat.messages.push(Message::new("user", "hi", "complete"));
        let hint = title_hint(&chat).expect("a reminder on the first reply");
        assert!(hint.contains("set_title"));
        // The hint is a request, not a message: naming the chat ends it.
        chat.set_agent_title("Saying hello").unwrap();
        assert!(title_hint(&chat).is_none());
        // A first reply that forgot is not reminded again later. The tool still
        // works there (the user can ask for a name), but this line belongs to
        // the first reply.
        let late = chat_with(vec![
            Message::new("user", "first", "complete"),
            Message::new("assistant", "hello", "complete"),
            Message::new("user", "second", "complete"),
        ]);
        assert!(title_hint(&late).is_none());
    }

    #[test]
    fn a_wake_turn_echoes_reasoning_on_the_trailing_reply() {
        // This is the shape that 400s on DeepSeek: an agent report arrives, so
        // the request ends with the last assistant reply plus a system note.
        let mut call = Message::new("assistant", "Setting it up.", "complete");
        call.tool_calls = Some(vec![ToolCallRecord {
            id: "call_1".into(),
            name: "start_coding_agent".into(),
            arguments: "{}".into(),
        }]);
        call.hidden = true;
        let mut result = Message::new("tool", "{\"agent_id\":\"ag_1\"}", "complete");
        result.tool_call_id = Some("call_1".into());
        let reply = Message::new("assistant", "The agent is building it.", "complete");
        let note = Message::hidden("system", "[coding agent update] state: idle");

        let chat = chat_with(vec![
            Message::new("user", "build it", "complete"),
            call,
            result,
            reply,
            note,
        ]);

        let history = build_history(&chat, "x", &ReasoningEcho::Auto, true, None);
        // Every assistant turn carries the field, empty when nothing streamed.
        assert_eq!(history[1]["reasoning_content"], "");
        assert_eq!(history[3]["reasoning_content"], "");
        assert_eq!(history[3]["content"], "The agent is building it.");

        // Without thinking there is nothing to satisfy.
        let history = build_history(&chat, "x", &ReasoningEcho::Auto, false, None);
        assert!(history[3].get("reasoning_content").is_none());
    }

    #[test]
    fn a_wake_turn_has_the_shape_thinking_providers_require() {
        // [instructions] user, assistant(tool_calls), tool, system note
        let mut call = Message::new("assistant", "", "complete");
        call.tool_calls = Some(vec![ToolCallRecord {
            id: "call_1".into(),
            name: "start_coding_agent".into(),
            arguments: "{}".into(),
        }]);
        call.hidden = true;
        let mut result = Message::new("tool", "{\"agent_id\":\"ag_1\"}", "complete");
        result.tool_call_id = Some("call_1".into());
        let note = Message::hidden("system", "[coding agent update] state: idle");
        let chat = chat_with(vec![
            Message::new("user", "build it", "complete"),
            call,
            result,
            note,
        ]);

        let history = build_history(&chat, "placeholder", &ReasoningEcho::Auto, true, None);
        assert_eq!(history.len(), 4);
        assert_eq!(history[1]["reasoning_content"], "");
        // A system message between a tool call and its result would be rejected,
        // so the note must sit after the complete pair.
        assert_eq!(history[3]["role"], "system");

        let notes = pending_notes(&chat, "placeholder");
        assert_eq!(notes.len(), 1);
    }

    fn temp_memory() -> (std::path::PathBuf, crate::memory::MemoryStore) {
        let root = std::env::temp_dir().join(format!("hook-turn-memory-{}", uuid::Uuid::new_v4()));
        let data = root.join("app.hook.chat");
        std::fs::create_dir_all(&data).unwrap();
        let store = crate::memory::MemoryStore::new(
            &data,
            Some(root.join("app.hook")),
            Default::default(),
        );
        store.bind(Some("acct"));
        (root, store)
    }

    #[test]
    fn a_refused_trailing_system_message_is_recognised() {
        assert!(rejects_context_role(
            "400 invalid_request: a system message must be the first message"
        ));
        assert!(rejects_context_role(
            "The role 'system' is not allowed in this position"
        ));
        assert!(!rejects_context_role("401 unauthorized"));
        assert!(!rejects_context_role("500 upstream timeout"));
    }

    #[test]
    fn memory_is_told_once_and_then_only_what_changed() {
        let (root, store) = temp_memory();
        store
            .add("Prefers pnpm over npm.", Some("user"), Some(true), None)
            .unwrap();

        let user = Message::new("user", "hi", "complete");
        let placeholder = Message::new("assistant", "", "streaming");
        let placeholder_id = placeholder.id.clone();
        let mut chat = chat_with(vec![user, placeholder]);

        // First turn of a chat: the pinned picture, at the top of the
        // conversation, before the question it informs.
        assert!(ensure_memory_frames(&store, &mut chat, &placeholder_id));
        assert_eq!(chat.messages[0].role, "system");
        assert_eq!(chat.messages[0].kind.as_deref(), Some(crate::memory::FRAME_KIND));
        assert!(chat.messages[0].content.contains("Prefers pnpm"));
        assert!(chat.messages[0].hidden);
        let frames = chat
            .messages
            .iter()
            .filter(|m| m.kind.as_deref() == Some(crate::memory::FRAME_KIND))
            .count();
        assert_eq!(frames, 1);

        // Nothing changed: another turn must not rewrite anything, or the
        // provider's cache would be thrown away on every request.
        assert!(!ensure_memory_frames(&store, &mut chat, &placeholder_id));

        // Something did change: one short frame, appended before the reply
        // being written, never a rewritten prompt.
        store
            .add("Works in Rust.", Some("user"), Some(true), None)
            .unwrap();
        assert!(ensure_memory_frames(&store, &mut chat, &placeholder_id));
        let frame = chat
            .messages
            .iter()
            .find(|m| m.content.contains("Works in Rust."))
            .expect("a delta frame");
        assert!(frame.content.contains("New since this chat started"));
        assert!(!frame.content.contains("Prefers pnpm"), "only the change");
        assert_eq!(chat.messages[0].content.contains("Works in Rust."), false);
        std::fs::remove_dir_all(root).ok();
    }

    #[test]
    fn a_memory_frame_is_not_a_note_waiting_for_an_answer() {
        let (root, store) = temp_memory();
        store.add("Prefers pnpm.", Some("user"), None, None).unwrap();
        let placeholder = Message::new("assistant", "", "streaming");
        let placeholder_id = placeholder.id.clone();
        let mut chat = chat_with(vec![
            Message::new("user", "hi", "complete"),
            placeholder,
        ]);
        ensure_memory_frames(&store, &mut chat, &placeholder_id);
        assert!(pending_notes(&chat, &placeholder_id).is_empty());
        std::fs::remove_dir_all(root).ok();
    }

    #[test]
    fn the_instructions_do_not_move_when_memory_does() {
        let cfg = crate::config::get().expect("harness.config.toml").clone();
        let before = system_message(&cfg);
        let (root, store) = temp_memory();
        store.add("Prefers pnpm.", Some("user"), None, None).unwrap();
        let after = system_message(&cfg);
        assert_eq!(before, after, "the prompt is a function of the build only");
        assert!(after.contains("## Memory"));
        std::fs::remove_dir_all(root).ok();
    }

    #[test]
    fn a_note_left_unanswered_stops_being_pending() {
        // The chat agent may answer a weak progress note with silence. That
        // note must not come back on every later turn.
        let note = Message::hidden("system", "[coding agent update] nothing new");
        let mut answered = Message::hidden("system", "[coding agent update] menu done");
        answered.status = "consumed".into();
        let chat = chat_with(vec![Message::new("user", "hi", "complete"), note, answered]);

        let pending = pending_notes(&chat, "x");
        assert_eq!(pending.len(), 1, "only the unanswered note is pending");
        assert!(pending[0].content.contains("nothing new"));
        assert_eq!(pending_notes(&chat, "x").len(), 1);
    }

    #[test]
    fn no_update_is_only_offered_alongside_a_note() {
        let tools = hook_api::schemas::tools::definitions();
        let names: Vec<&str> = tools
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|tool| tool["function"]["name"].as_str())
            .collect();
        assert!(names.contains(&"no_update"));
        assert!(names.contains(&"list_projects"));
    }

    #[test]
    fn only_an_unanswered_user_message_permits_coding_work() {
        // A note woke the turn, and the user's earlier request was answered.
        let answered = chat_with(vec![
            Message::new("user", "build it", "complete"),
            Message::new("assistant", "Built it.", "complete"),
            Message::hidden("system", "[coding agent update] state: idle"),
        ]);
        assert!(!user_is_waiting(&answered));

        // The user has asked for a change and is waiting for the answer.
        let waiting = chat_with(vec![
            Message::new("assistant", "Built it.", "complete"),
            Message::new("user", "make it bolder", "complete"),
            Message::hidden("system", "[coding agent update] state: idle"),
        ]);
        assert!(user_is_waiting(&waiting));
    }

    #[test]
    fn taking_over_reads_the_last_visible_message() {
        // A phone that stopped within a second of sending synced the message
        // and nothing else: the turn left no reply row to continue, and the
        // message is simply answered here.
        let waiting = chat_with(vec![
            Message::new("assistant", "Done.", "complete"),
            Message::new("user", "make the buttons the same width", "complete"),
        ]);
        assert_eq!(take_over(&waiting), Some(TakeOver::Answer));

        // A reply still streaming or settled as interrupted is continued from
        // its last recorded round.
        let mut streaming = waiting.clone();
        streaming.messages.push(Message::new("assistant", "", "streaming"));
        assert_eq!(take_over(&streaming), Some(TakeOver::Continue));
        streaming.messages.last_mut().unwrap().status = STATUS_INTERRUPTED.to_string();
        assert_eq!(take_over(&streaming), Some(TakeOver::Continue));

        // A reply that ended — answered, stopped, or failed — is not a turn
        // anyone is still running.
        for status in ["complete", "aborted", "error"] {
            let mut finished = streaming.clone();
            finished.messages.last_mut().unwrap().status = status.to_string();
            assert_eq!(take_over(&finished), None, "{status} is over");
        }

        // A hidden frame after the answer is not something the person said.
        let mut folded = chat_with(vec![
            Message::new("user", "hi", "complete"),
            Message::new("assistant", "Hello.", "complete"),
            continue_frame(),
        ]);
        assert_eq!(take_over(&folded), None);
        folded.messages.push(Message::new("user", "one more thing", "complete"));
        assert_eq!(take_over(&folded), Some(TakeOver::Answer));
    }

    #[test]
    fn a_failed_reply_does_not_consume_the_pending_note() {
        let note = Message::hidden("system", "[coding agent update] done");
        let mut failed = Message::new("assistant", "", "error");
        failed.error = Some("400".into());
        let chat = chat_with(vec![Message::new("user", "hi", "complete"), note, failed]);
        assert_eq!(pending_notes(&chat, "x").len(), 1);
    }

    #[test]
    fn orphan_tool_results_are_dropped() {
        let mut orphan = Message::new("tool", "{\"projects\":[]}", "complete");
        orphan.tool_call_id = Some("call_gone".into());
        let user = Message::new("user", "hi", "complete");
        let chat = chat_with(vec![user, orphan]);
        let history = build_history(&chat, "x", &ReasoningEcho::Auto, true, None);
        assert_eq!(history.len(), 1);
        assert_eq!(history[0]["role"], "user");
    }

    fn call(id: &str) -> ToolCallRecord {
        ToolCallRecord {
            id: id.into(),
            name: "workspace_tasks".into(),
            arguments: "{}".into(),
        }
    }

    fn result(id: &str, content: &str) -> Message {
        let mut message = Message::new("tool", content, "complete");
        message.tool_call_id = Some(id.into());
        message.hidden = true;
        message
    }

    fn a_picture_message(caption: &str) -> Message {
        let mut message = Message::new("picture", caption, "complete");
        message.attachments.push(picture());
        message
    }

    #[test]
    fn a_reference_names_a_picture_by_number_or_a_file_by_path() {
        assert_eq!(parse_reference("#3"), Reference::Picture(Some(3)));
        assert_eq!(parse_reference(" #last "), Reference::Picture(None));
        assert_eq!(parse_reference("#LAST"), Reference::Picture(None));
        // A model that drops the `#` still means the same picture.
        assert_eq!(parse_reference("2"), Reference::Picture(Some(2)));
        // Anything else is a file, including things that merely look numeric.
        assert_eq!(
            parse_reference("C:/Users/me/Pictures/shot.png"),
            Reference::Path("C:/Users/me/Pictures/shot.png".into())
        );
        assert_eq!(parse_reference("#0"), Reference::Picture(Some(0)));
        assert_eq!(parse_reference("#12ab.png"), Reference::Path("#12ab.png".into()));
    }

    #[test]
    fn pictures_are_numbered_in_the_order_the_thread_draws_them() {
        // The numbering the model talks about: visible pictures only, oldest
        // first. A hidden tool result carries pictures for the model's context,
        // and a number the reader cannot see is one the model must not use.
        let mut first = Message::new("user", "", "complete");
        first.attachments.push(picture());
        let mut hidden = Message::hidden("tool", "{\"opened\":1}");
        hidden.attachments.push(picture());
        let mut later = Message::new("picture", "a red panda", "complete");
        later.attachments.push(picture());
        later.attachments.push(picture());
        let chat = chat_with(vec![
            Message::new("user", "make me something", "complete"),
            hidden,
            first,
            later,
        ]);
        assert_eq!(chat_pictures(&chat).len(), 3);
    }

    #[test]
    fn a_picture_in_the_chat_is_replayed_as_a_user_frame() {
        // A generated picture is its own message: the thread draws it, and the
        // model reads it in the place it happened - right after the tool result
        // that made it, never as the tool result itself. A `tool` message can
        // carry no pictures.
        let mut assistant = Message::new("assistant", "", "complete");
        assistant.tool_calls = Some(vec![call("call_1")]);
        let chat = chat_with(vec![
            Message::new("user", "make me a red panda in space", "complete"),
            assistant,
            result("call_1", "{\"made\":1}"),
            a_picture_message("a red panda in space"),
            Message::new("assistant", "Here it is.", "complete"),
        ]);
        let read = |_attachment: &Attachment| Some("data:image/png;base64,AAAA".to_string());
        let history = build_history(&chat, "x", &ReasoningEcho::Auto, true, Some(&read));
        let roles: Vec<&str> = history
            .iter()
            .map(|entry| entry["role"].as_str().unwrap())
            .collect();
        assert_eq!(roles, vec!["user", "assistant", "tool", "user", "assistant"]);
        let frame = &history[3];
        assert_eq!(frame["content"][0]["text"], "a red panda in space");
        assert_eq!(frame["content"][1]["type"], "image_url");
    }

    #[test]
    fn a_picture_a_blind_model_cannot_see_is_still_in_the_conversation() {
        // The model that cannot take an image still has to know one is there,
        // and the message stays in the chat for the reader.
        let chat = chat_with(vec![
            Message::new("user", "look", "complete"),
            a_picture_message("a red panda in space"),
        ]);
        let history = build_history(&chat, "x", &ReasoningEcho::Auto, true, None);
        assert_eq!(history.len(), 2);
        assert_eq!(history[1]["role"], "user");
        let text = history[1]["content"].as_str().unwrap_or_default();
        assert!(text.contains("a red panda in space"), "caption is kept: {text}");
        assert!(text.contains("1200x800"), "the size is all it gets: {text}");
    }

    #[test]
    fn a_call_without_all_its_results_is_replayed_as_text() {
        // A turn that died between saving the calls and saving the results used
        // to make every later message fail with a 400. One result of two is not
        // a tool batch: the calls go, the sentence stays.
        let mut assistant = Message::new("assistant", "Let me check that.", "complete");
        assistant.tool_calls = Some(vec![call("call_1"), call("call_2")]);
        let chat = chat_with(vec![
            Message::new("user", "what tasks do i have?", "complete"),
            assistant,
            result("call_1", "{\"tasks\":[]}"),
        ]);
        let history = build_history(&chat, "x", &ReasoningEcho::Auto, true, None);
        assert_eq!(history.len(), 2);
        assert_eq!(history[1]["role"], "assistant");
        assert_eq!(history[1]["content"], "Let me check that.");
        assert!(history[1].get("tool_calls").is_none());
    }

    #[test]
    fn a_call_with_nothing_to_say_and_no_result_is_dropped() {
        let mut assistant = Message::new("assistant", "", "complete");
        assistant.tool_calls = Some(vec![call("call_1")]);
        assistant.hidden = true;
        let chat = chat_with(vec![
            Message::new("user", "hi", "complete"),
            assistant,
        ]);
        let history = build_history(&chat, "x", &ReasoningEcho::Auto, true, None);
        assert_eq!(history.len(), 1);
        assert_eq!(history[0]["role"], "user");
    }

    #[test]
    fn a_frame_between_a_call_and_its_result_does_not_split_the_pair() {
        // The sync merge used to sort messages by createdAt, which moved the
        // memory frame (written at the top of the chat, created a moment later)
        // between a tool call and its result. Replay has to keep them together.
        let mut assistant = Message::new("assistant", "", "complete");
        assistant.tool_calls = Some(vec![call("call_1")]);
        assistant.hidden = true;
        let frame = Message::frame(crate::memory::FRAME_KIND, "[memory rev 1]\nPinned.");
        let chat = chat_with(vec![
            Message::new("user", "hi", "complete"),
            assistant,
            frame,
            result("call_1", "{\"tasks\":[]}"),
        ]);
        let history = build_history(&chat, "x", &ReasoningEcho::Auto, true, None);
        let roles: Vec<&str> = history
            .iter()
            .map(|entry| entry["role"].as_str().unwrap())
            .collect();
        assert_eq!(roles, vec!["user", "assistant", "tool", "system"]);
        assert_eq!(history[1]["tool_calls"][0]["id"], "call_1");
        assert_eq!(history[2]["tool_call_id"], "call_1");
    }

    #[test]
    fn an_errored_tool_result_leaves_no_dangling_call() {
        let mut assistant = Message::new("assistant", "Looking.", "complete");
        assistant.tool_calls = Some(vec![call("call_1")]);
        let mut failed = result("call_1", "{\"error\":\"offline\"}");
        failed.status = "error".into();
        let chat = chat_with(vec![
            Message::new("user", "hi", "complete"),
            assistant,
            failed,
        ]);
        let history = build_history(&chat, "x", &ReasoningEcho::Auto, true, None);
        assert_eq!(history.len(), 2);
        assert!(history[1].get("tool_calls").is_none());
    }

    #[test]
    fn empty_assistant_placeholders_are_dropped() {
        let user = Message::new("user", "hi", "complete");
        let placeholder = Message::new("assistant", "", "streaming");
        let chat = chat_with(vec![user, placeholder]);
        let history = build_history(&chat, "not-the-placeholder", &ReasoningEcho::Auto, true, None);
        assert_eq!(history.len(), 1);
        assert_eq!(history[0]["role"], "user");
    }

    #[test]
    fn errored_messages_are_not_replayed() {
        let mut bad = Message::new("assistant", "half a thought", "error");
        bad.error = Some("boom".into());
        let user = Message::new("user", "hi", "complete");
        let chat = chat_with(vec![user, bad]);
        assert_eq!(build_history(&chat, "x", &ReasoningEcho::Auto, true, None).len(), 1);
    }

    #[test]
    fn a_compaction_starts_the_history_from_its_summary() {
        let mut marker = Message::compaction("earlier: we decided on Astro");
        marker.status = "complete".into();
        let chat = chat_with(vec![
            Message::new("user", "one", "complete"),
            Message::new("assistant", "answer one", "complete"),
            marker,
            Message::new("user", "two", "complete"),
        ]);
        let history = build_history(&chat, "x", &ReasoningEcho::Auto, true, None);
        assert_eq!(history.len(), 2);
        assert_eq!(history[0]["role"], "system");
        assert!(history[0]["content"].as_str().unwrap().contains("Astro"));
        assert_eq!(history[1]["role"], "user");
        assert_eq!(history[1]["content"], "two");
        // The folded turns are still in the chat; only the request skips them.
        assert_eq!(chat.messages.len(), 4);
    }

    #[test]
    fn turn_state_queues_instead_of_overlapping() {
        let turns = TurnState::default();
        assert!(turns.begin("c1"));
        assert!(!turns.begin("c1"));
        turns.queue("c1");
        assert!(turns.release("c1"));
        assert!(turns.begin("c1"));
    }

    #[test]
    fn a_burst_of_deltas_becomes_one_frame() {
        let mirror = MirrorState::default();
        // The first delta opens the stream at once, so a slow model still
        // starts filling the conversation immediately.
        assert_eq!(
            mirror.push("chat", true, "Hel", 1_000),
            Some(MirrorBatch { reasoning: String::new(), text: "Hel".into() })
        );
        // Then the rest of the burst waits: one frame per interval, not one
        // per token.
        for (index, text) in ["lo", ", ", "wor", "ld"].iter().enumerate() {
            assert_eq!(mirror.push("chat", true, text, 1_200 + index as i64), None);
        }
        assert_eq!(
            mirror.push("chat", true, "!", 6_000),
            Some(MirrorBatch { reasoning: String::new(), text: "lo, world!".into() })
        );
    }

    #[test]
    fn thinking_and_answer_travel_together_but_apart() {
        let mirror = MirrorState::default();
        assert_eq!(
            mirror.push("chat", false, "Looking", 0),
            Some(MirrorBatch { reasoning: "Looking".into(), text: String::new() })
        );
        // Inside the interval the text waits with the frame that follows it.
        assert_eq!(mirror.push("chat", true, "Half an", 10), None);
        assert_eq!(
            mirror.push("chat", true, " answer", MIRROR_INTERVAL_MS),
            Some(MirrorBatch { reasoning: String::new(), text: "Half an answer".into() })
        );
    }

    #[test]
    fn a_step_flushes_what_is_waiting_and_nothing_else() {
        let mirror = MirrorState::default();
        assert_eq!(mirror.take("chat", 10), None);
        assert!(mirror.push("chat", true, "first", 0).is_some());
        // Buffered behind the frame that just went out.
        assert_eq!(mirror.push("chat", true, " and second", 10), None);
        assert_eq!(
            mirror.take("chat", 20),
            Some(MirrorBatch {
                reasoning: String::new(),
                text: " and second".into()
            })
        );
        // A `Done` right after a flush publishes itself, not an empty delta.
        assert_eq!(mirror.take("chat", 30), None);
        // Chats do not share a buffer.
        assert_eq!(mirror.take("other", 30), None);
    }
}

#[cfg(test)]
mod universal_prompt_tests {
    use super::*;

    fn config() -> config::HarnessConfig {
        config::get().expect("harness.config.toml").clone()
    }

    #[test]
    fn the_prompt_is_one_universal_message() {
        let prompt = system_prompt(&config());
        assert!(prompt.contains("## How you work"));
        assert!(prompt.contains("You have one tool, `execute_code`"));
        assert!(prompt.contains("## The API"));
        assert!(prompt.contains("declare function set_title"));
        assert!(prompt.contains("declare namespace machines"));
        assert!(prompt.contains("Never say \"here\" or \"this computer\""));
        // Every section a product used to trim is still here: a function a
        // machine cannot serve returns an error, and the prompt does not change.
        for heading in [
            "## Who you are talking to",
            "## Machines",
            "## Sub-agents",
            "## Projects and files",
            "## Memory",
            "## Web search",
            "## Hook Workspace",
            "## Browsers",
            "## Pictures",
            "## Charts and drawings",
            "## Asking the person",
            "## Title",
            "## Style",
            "## Right-to-left text",
        ] {
            assert!(prompt.contains(heading), "{heading} is missing");
        }
    }

    #[test]
    fn the_prompt_is_identical_for_every_product() {
        // There is one prompt. The capabilities no longer reach it.
        assert_eq!(system_prompt(&config()), system_prompt(&config()));
    }

    #[test]
    fn the_rules_that_protected_the_answer_survive() {
        let prompt = system_prompt(&config());
        assert!(prompt.contains("Your final message of a turn is the answer"));
        assert!(prompt.contains("never put part of the answer there"));
        for block in [":::chart", ":::sketch", ":::diagram"] {
            assert!(prompt.contains(block), "{block} is not taught");
        }
        assert!(prompt.contains("see Charts and drawings"));
        assert!(prompt.contains("## Right-to-left text"));
    }

    #[test]
    fn a_custom_prompt_still_gets_the_api() {
        let mut cfg = config();
        cfg.agent.system_prompt = Some("Only this sentence.".into());
        let prompt = system_prompt(&cfg);
        assert!(prompt.starts_with("Only this sentence."));
        assert!(prompt.contains("## The API"));
        assert!(prompt.contains("declare namespace machines"));
    }

    #[test]
    fn the_api_declaration_is_a_function_of_the_build() {
        assert_eq!(crate::api::declaration(), crate::api::declaration());
    }
}

#[cfg(test)]
mod activity_tests {
    use super::*;

    #[test]
    fn the_activity_event_has_the_shape_the_window_expects() {
        let event = StreamEvent::Activity {
            label: Some("Thinking…".into()),
        };
        assert_eq!(
            serde_json::to_value(&event).unwrap(),
            json!({ "kind": "activity", "label": "Thinking…" })
        );
        // `None` is how a label batch ends, so it must survive the trip as a
        // null rather than disappearing from the object.
        assert_eq!(
            serde_json::to_value(StreamEvent::Activity { label: None }).unwrap(),
            json!({ "kind": "activity", "label": null })
        );
        // The standing note is its own event: a window that only understands
        // labels would otherwise draw `{"label": …}`.
        assert_eq!(
            serde_json::to_value(StreamEvent::Note {
                text: Some("Reading the test".into()),
            })
            .unwrap(),
            json!({ "kind": "note", "text": "Reading the test" })
        );
        assert_eq!(
            serde_json::to_value(StreamEvent::Note { text: None }).unwrap(),
            json!({ "kind": "note", "text": null })
        );
    }

    #[test]
    fn the_title_event_carries_the_new_name_and_its_stamp() {
        assert_eq!(
            serde_json::to_value(StreamEvent::Title {
                title: "Pricing".into(),
                updated_at: 42,
            })
            .unwrap(),
            json!({ "kind": "title", "title": "Pricing", "updatedAt": 42 })
        );
    }

    #[test]
    fn the_question_event_carries_the_one_card_it_asks() {
        let mut row = Message::new(crate::question::ROLE, "", crate::question::STATUS_WAITING);
        row.id = "q1".into();
        let value = serde_json::to_value(StreamEvent::Question {
            message: row.clone(),
        })
        .unwrap();
        assert_eq!(value["kind"], "question");
        assert_eq!(value["message"]["id"], "q1");
        assert_eq!(value["message"]["role"], "question");
        assert_eq!(value["message"]["status"], "waiting");
        // The one row, not the conversation: an event that never grows with
        // the chat it is asked in.
        assert!(value.get("messages").is_none());
        assert_eq!(value.as_object().map(|object| object.len()), Some(2));
    }

    #[test]
    fn every_advertised_tool_says_what_it_is_doing() {
        let chat = hook_api::schemas::tools::definitions();
        let workspace = hook_api::schemas::workspace::definitions();
        let pictures = hook_api::schemas::pictures::definitions();
        let memory = hook_api::schemas::memory::definitions();
        let browser = hook_api::schemas::tools::browser_definitions();
        let names = chat
            .as_array()
            .expect("tools are an array")
            .iter()
            .chain(workspace.iter())
            .chain(pictures.iter())
            .chain(memory.iter())
            .chain(browser.iter())
            .filter_map(|tool| tool["function"]["name"].as_str())
            .filter(|name| *name != "no_update");
        for name in names {
            let label = activity_label(name, "{}");
            assert!(label.is_some(), "{name} has no activity label");
            assert!(!label.unwrap().is_empty(), "{name} has an empty label");
        }
        // A note's answer is silence, not an action.
        assert_eq!(activity_label("no_update", "{}"), None);
        // A tool added tomorrow still gets a line rather than a blank one.
        assert_eq!(activity_label("brand_new_tool", "{}").as_deref(), Some("Working…"));
    }

    #[test]
    fn activity_labels_name_what_the_tool_touches() {
        let label = |name: &str, args: serde_json::Value| {
            activity_label(name, &args.to_string()).unwrap()
        };
        assert_eq!(
            label("web_search", json!({ "query": "deepseek v4" })),
            "Searching the web for “deepseek v4”…"
        );
        assert_eq!(label("web_search", json!({})), "Searching the web…");
        assert_eq!(
            label("workspace_tasks", json!({ "action": "create", "title": "Fix login" })),
            "Adding “Fix login”…"
        );
        assert_eq!(
            label("workspace_tasks", json!({ "action": "list" })),
            "Reading the tasks…"
        );
        assert_eq!(
            label("create_project", json!({ "name": "Website" })),
            "Creating “Website”…"
        );
        assert_eq!(
            label("delete_project", json!({ "project": "site (2)" })),
            "Deleting “site (2)”…"
        );
        // No arguments (a model that dropped them) still reads as a sentence.
        assert_eq!(
            label("workspace_documents", json!({ "action": "create" })),
            "Writing a document…"
        );
    }

    #[test]
    fn a_long_argument_becomes_one_short_line() {
        let label = activity_label(
            "web_search",
            &json!({ "query": "how do I make a very long and rambling search query that should be cut down" })
                .to_string(),
        )
        .unwrap();
        assert!(label.chars().count() < 70, "{label}");
        assert!(label.ends_with("”…"), "{label}");
        // Whitespace never reaches the line.
        assert!(!label.contains('\n'));
    }
}

#[cfg(test)]
mod prompt_tests {
    use super::*;

    fn cfg() -> crate::config::HarnessConfig {
        toml::from_str(
            r#"
[provider]
base_url = "https://example.invalid"
api_key = "test"
[model]
name = "test-model"
"#,
        )
        .expect("test config")
    }

    /// Project files are not uploaded while `git::ACCOUNT_SYNC` is off, so the
    /// instructions must not tell the model that work follows the user between
    /// computers or that an account keeps a git history of it.
    #[test]
    fn the_prompt_promises_no_project_sync_while_it_is_off() {
        let text = system_prompt(&cfg());
        assert!(text.contains("## Projects"), "the section is still there");
        assert!(!text.contains("Projects are saved to the user-s account"));
        assert!(!text.contains("git history on the account"));
        assert!(!text.contains("pulls the latest version first"));
    }

}

#[cfg(test)]
mod context_frame_tests {
    use super::*;

    const BROWSER: &str = "Browser: Hook Browser\nTab: 1 of 1\nTitle: hookcode.io\nURL: https://hookcode.io/";

    #[test]
    fn a_message_with_no_context_carries_no_looking_at_frame() {
        assert_eq!(looking_at(None), None);
        assert_eq!(looking_at(Some("")), None);
        assert_eq!(looking_at(Some("  \n  ")), None);
    }

    #[test]
    fn a_context_is_the_looking_at_frame_of_its_own_request() {
        let frame = looking_at(Some(BROWSER)).expect("a frame");
        assert!(frame.starts_with("## What the user is looking at right now\n"), "{frame}");
        assert!(frame.contains(BROWSER), "{frame}");
        // Trimmed before it is sent: surrounding blank lines never reach the frame.
        let trimmed = looking_at(Some("  the Pricing board  ")).expect("a frame");
        assert!(trimmed.contains("\nthe Pricing board\n"), "{trimmed}");
    }
}
