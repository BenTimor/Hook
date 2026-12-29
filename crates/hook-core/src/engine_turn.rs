//! One turn, driven by `hook-engine`.
//!
//! This is the desktop half of the engine: it turns a stored chat into the
//! messages the engine reads, adapts Hook's provider client to the `Model`
//! trait, and lets the sandbox call Hook's own tools through one host. Nothing
//! in `hook-engine` or `hook-code` knows that any of it exists.
//!
//! The old JSON-tool loop in `turn.rs` is still compiled but no command reaches
//! it; phase 5 of `docs/agent-engine.md` deletes it.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use hook_code::{Cancellation, CodeRuntime, Host, HostContext, HostError, HostImage, RunRequest};
use hook_engine::machines::{self, Relay, RelayFailure, RemoteCodeRuntime, UnavailableRuntime};
use hook_engine::{
    Completion, Engine, EngineConfig as RunConfig, EngineError, EngineEvent, EventSink,
    ImagePart,
    Message as EngineMessage, Model, ModelError, Request, Role, RoundHook, RoundUpdate,
    RuntimeBook, StopReason, ToolCall, TurnInput, TurnStop, Usage as EngineUsage,
};
use serde_json::{json, Value};

use crate::config::{self, HarnessConfig};
use hook_engine::history::{arguments_text, provider_assistant, provider_history, ReasoningEcho};
use crate::provider::{self, CancelToken, Chunk, ModelKey, Outcome, ProviderTarget};
use crate::state::AppState;
use crate::store::{
    now_ms, Attachment, Chat, Message as StoredMessage, ToolCallRecord, Usage as StoredUsage,
};
use crate::subagents::TurnResult;
use crate::turn::{self, StreamEvent};

/// Runs a turn through the engine. `run_turn` calls this for every turn.
///
/// The returned value is what a sub-agent's parent is waiting for. Ordinary
/// chats ignore it; the manager records it only when the chat carries
/// `ChatMeta.agent`.
pub async fn run(state: Arc<AppState>, chat_id: String) -> TurnResult {
    turn::trace(&format!("{chat_id} engine start"));
    if !state.turns.begin(&chat_id) {
        state.turns.queue(&chat_id);
        return TurnResult::done(String::new());
    }
    // What this message was sent with (Hook Browser's active tab, a window's
    // board), taken now so it belongs to this one turn: nothing else can read
    // it, and the next message's context is its own. Taken only once the turn
    // has really begun, so a run that queues behind another leaves it waiting.
    let turn_context = state.take_turn_context(&chat_id);
    // A continue: the person (or a controller) asked for an interrupted reply
    // to be picked up. Its frame is written further down, by the machine that
    // actually runs this turn — a run that stands down for another machine's
    // lease never gets there and so leaves no frame in the conversation.
    let continuing = state.take_continue_pending(&chat_id);

    let cancel = CancelToken::new();
    crate::state::lock(&state.streams).insert(chat_id.clone(), cancel.clone());

    let base_cfg = match config::get() {
        Ok(cfg) => cfg.clone(),
        Err(error) => {
            return error_turn(&state, &chat_id, error);
        }
    };
    let providers = state.settings.providers();
    let chosen = state.model_for(&chat_id);
    let mut target = match ProviderTarget::resolve_for(
        &base_cfg,
        &providers,
        state.auth.token(),
        chosen.as_deref(),
    ) {
        Ok(target) => target,
        Err(error) => {
            // Only the two refusals resolve_for answers with: nothing is
            // configured at all, or the chat names a provider this computer
            // does not have. The message itself stays in the chat.
            let detail = if error.contains("not one of your providers") {
                "provider_missing"
            } else {
                "no_provider"
            };
            crate::analytics::track_detail(&state, "turn_refused", Some(detail));
            return error_turn(&state, &chat_id, error);
        }
    };
    // Advanced mode's thinking control. Absent is the model's own default, which
    // is why the simple view does not send a level at all. A personal endpoint
    // gets the level the same way Hook's proxy does — the picker only offers
    // what that model's card published, and `off` sends nothing.
    if let Some(level) = state.thinking_for(&chat_id) {
        target.cfg.model.thinking = Some(level);
    }
    let cfg = target.cfg.clone();
    let provider_token = target.token.clone();
    let byok = target.byok;

    if !cfg.provider.tools {
        return error_turn(
            &state,
            &chat_id,
            "This model endpoint does not support tool calling, which the agent needs.".into(),
        );
    }

    let Ok(mut chat) = state.store.load(&chat_id) else {
        crate::turn::finish(&state, &chat_id);
        return TurnResult::failed("The conversation could not be read.");
    };

    state
        .extensions
        .emit("turn.start", json!({ "chatId": chat_id }), &chat_id);
    let turn_message_id = chat
        .messages
        .iter()
        .rev()
        .find(|message| message.role == "user")
        .map(|message| message.id.clone());
    // A continue is the person asking for the rest of a reply, whether or not
    // its frame is in the chat yet (it is written below, once this turn owns
    // the chat).
    let user_initiated = turn::user_is_waiting(&chat) || continuing;

    // Which of the account's own machines may run this turn. A live lease held
    // by another machine means it is answering this conversation right now:
    // stand down rather than start a second engine on the same chat. A lease
    // this machine gets is renewed while the turn runs, so a suspended or
    // crashed owner stops renewing and another machine may take the chat on.
    let ownership = crate::lease::claim(&state, &chat_id).await;
    let lease = match ownership {
        crate::lease::Ownership::Granted(lease) => Some(lease),
        crate::lease::Ownership::Held(held) => {
            let name = crate::lease::owner_name(&state, &held);
            turn::trace(&format!("lease held by {name}; not running here"));
            // The chat's turn belongs to another process right now: another of
            // the account's machines, or — on this same computer — another
            // instance (the browser's host while Hook's window sent a message).
            // This machine pushes what it has (the message the person just sent
            // is in the chat) and asks that holder to run it. The holder's
            // `turn.start` steers the message into the turn already running
            // there; sent to the owner process by its instance when the lease
            // names one, so the relay delivers it to that process and not to the
            // machine's host-first choice.
            let holder = held.owner_device.clone();
            let holder_instance = held
                .owner_instance
                .clone()
                .filter(|instance| !instance.trim().is_empty());
            let state_for_handoff = state.clone();
            let chat_for_handoff = chat_id.clone();
            let name_for_handoff = name.clone();
            crate::rt::spawn(async move {
                if let Err(error) = state_for_handoff.sync.push_chats_now().await {
                    turn::trace(&format!("handoff push failed: {error}"));
                }
                let from = crate::devices::local_id(&state_for_handoff);
                let params = serde_json::json!({ "chatId": chat_for_handoff, "from": from });
                let answer = match &holder_instance {
                    Some(instance) => {
                        state_for_handoff
                            .relay
                            .rpc_to(
                                &holder,
                                instance,
                                "turn.start",
                                params,
                                Duration::from_secs(20),
                            )
                            .await
                    }
                    None => {
                        state_for_handoff
                            .relay
                            .rpc(&holder, "turn.start", params, Duration::from_secs(20))
                            .await
                    }
                };
                let chat_id = chat_for_handoff;
                match answer {
                    // The owner took the chat on: its turn runs there and its
                    // events reach this device over the relay.
                    Ok(_) => {}
                    // Mid-turn on that machine already and it could not take
                    // the message into its running turn (none was waiting in
                    // its copy). What this device sent is in the chat it is
                    // reading, so it answers it in its next round: not a
                    // failure, and nothing to report as one.
                    Err(failure) if failure.code == "busy" => {
                        turn::trace(&format!("handoff to the lease owner: {}", failure.message));
                    }
                    // The hand-off did not land, so nothing is answering this
                    // conversation. Say so, rather than leave the window
                    // waiting for a reply that is not coming.
                    Err(failure) => {
                        turn::trace(&format!("handoff to the lease owner: {}", failure.message));
                        if let Ok(chat) = state_for_handoff.store.load(&chat_id) {
                            turn::emit(
                                &state_for_handoff,
                                &chat_id,
                                StreamEvent::Error {
                                    message: format!(
                                        "This could not be handed to {name_for_handoff}: {}. Nothing is running this conversation — send it again.",
                                        failure.message
                                    ),
                                    messages: chat.messages,
                                    meta: chat.meta,
                                },
                            );
                        }
                        return;
                    }
                }
                // Which machine is answering, on screen until that machine's own
                // turn ends and its `done` clears the line.
                turn::emit(
                    &state_for_handoff,
                    &chat_id,
                    StreamEvent::Note {
                        text: Some(format!("Running on {name_for_handoff}")),
                    },
                );
            });
            // Let the reader see the message they sent and that another machine
            // is taking it: a settled "done" for this window without a reply.
            let shown = state.store.load(&chat_id).unwrap_or(chat);
            turn::emit(
                &state,
                &chat_id,
                StreamEvent::Done {
                    messages: shown.messages.clone(),
                    meta: shown.meta.clone(),
                },
            );
            crate::turn::release_suspended(&state, &chat_id);
            return TurnResult::done(String::new());
        }
        crate::lease::Ownership::Local => None,
    };
    // Stamp the chat with the ownership this turn runs under before anything
    // is written, so every checkpoint and the final save carry it and sync
    // prefers them over a stale copy from a machine that lost the lease.
    if let Some(lease) = &lease {
        // This process holds the chat's turn: what it writes is mirrored to the
        // relay, so the other devices watching the chat see the reply arrive.
        crate::lease::mark_leased(&state, &chat_id);
        let _ = state.store.update(&chat_id, |stored| {
            stored.meta.lease_device = Some(lease.owner_device.clone());
            stored.meta.lease_epoch = Some(lease.epoch);
        });
        if let Ok(fresh) = state.store.load(&chat_id) {
            chat = fresh;
        }
    }
    let lease_cancel = crate::provider::CancelToken::new();
    let lease_hold = lease
        .as_ref()
        .map(|lease| crate::lease::LeaseHold::start(state.clone(), lease, lease_cancel.clone()));

    // How this conversation is folded, resolved once: the person's switches, the
    // account's answer and the build's section, against this model's window — the
    // one its `/models` card published, when the endpoint published one.
    let card_window = state.cards.window(&ModelKey::of(&cfg));
    let rules = crate::compact::Rules::resolve(&cfg, state.compact_preferences(), card_window);

    // A long conversation is folded before the engine sees it. The summary is
    // the first system message of the history and the cut is where a request can
    // start, so no call is separated from its result.
    if crate::compact::wanted(&chat, &rules).is_some() {
        turn::trace("compacting the conversation");
        match crate::compact::run(
            &state,
            &chat_id,
            &cfg,
            &rules,
            &provider_token,
            byok,
            turn_message_id.clone(),
            None,
            false,
            None,
            true,
            cancel.clone(),
        )
        .await
        {
            Ok(_) => {
                if let Ok(fresh) = state.store.load(&chat_id) {
                    chat = fresh;
                }
            }
            Err(error) => {
                eprintln!("hook: automatic compaction failed: {error}");
                turn::emit(
                    &state,
                    &chat_id,
                    StreamEvent::Note {
                        text: Some(one_line(
                            &format!("Automatic compaction failed: {error}"),
                            240,
                        )),
                    },
                );
            }
        }
    }

    // The assistant placeholder is written before anything is sent, so the
    // window can draw the reply while it streams and a crash leaves a visible
    // error rather than a turn that never finishes.
    let assistant = StoredMessage::new("assistant", "", "streaming");
    let assistant_id = assistant.id.clone();
    // The message the turn starts after: its rows are written back after this
    // one, and whatever arrives while the turn runs keeps its place among them.
    let mut anchor: Option<String> = None;
    let _ = turn::change_chat(&state, &chat_id, &mut chat, |stored| {
        // The continue's frame, written here because this is the machine that
        // runs the turn: it tells the model where the reply it is finishing
        // stopped, and belongs to the request this turn sends. A reply that is
        // no longer the last word (someone wrote while this turn was starting)
        // is not continued.
        if continuing && turn::can_continue(stored) {
            stored.messages.push(turn::continue_frame());
        }
        anchor = stored.messages.last().map(|message| message.id.clone());
        stored.messages.push(assistant);
        if turn::memory_on(&state.settings, &cfg) {
            turn::ensure_memory_frames(&state.memory, stored, &assistant_id);
        }
        stored.meta.updated_at = now_ms();
    });
    turn::emit(
        &state,
        &chat_id,
        StreamEvent::Started {
            messages: chat.messages.clone(),
            meta: chat.meta.clone(),
        },
    );

    // What this model can see, and which pictures fit in its budget.
    let vision_key = ModelKey::of(&cfg);
    let vision = state.cards.sees(&vision_key);
    let send_images = if vision {
        turn::newest_image_ids(&chat, &assistant_id, cfg.provider.max_images)
    } else {
        HashSet::new()
    };
    let read_image = |attachment: &Attachment| -> Option<String> {
        if !send_images.contains(&attachment.id) {
            return None;
        }
        state.store.read_image(&chat_id, &attachment.id).ok()
    };

    let mut history = engine_history(
        &chat,
        &assistant_id,
        vision,
        &send_images,
        &read_image,
    );
    // A provider that refuses a trailing `system` message is remembered and gets
    // `user`. The frame stays at the end either way, so the prefix before it never
    // moves. The same code runs after a fold, which is why it is a closure rather
    // than a block: `reload` below rebuilds the whole request, frame included.
    let add_context = |history: &mut Vec<EngineMessage>, chat: &Chat| {
        if let Some(context) = turn::context_frame(&state, chat, turn_context.as_deref()) {
            let configured = cfg.memory.context_role();
            let role = if state
                .context_role_off
                .load(std::sync::atomic::Ordering::Relaxed)
                && configured == "system"
            {
                "user"
            } else {
                configured
            };
            if !role.is_empty() {
                history.push(if role == "user" {
                    EngineMessage::user(context)
                } else {
                    EngineMessage::system(context)
                });
            }
        }
        // The turn opens with how full the conversation is once it is past the
        // first third: the agent may consider folding itself before it goes
        // on. It is the agent's call, so the line suggests and never forces.
        if let Some(hint) = crate::compact::consider_hint(chat, &rules) {
            let role = turn::trailing_role(&state, &cfg);
            history.push(if role == "user" {
                EngineMessage::user(hint)
            } else {
                EngineMessage::system(hint)
            });
        }
    };
    add_context(&mut history, &chat);

    // What the engine reads after the agent folds its own context. The chat in
    // the store is the only truth at that moment: this turn's rounds are inside
    // the summary the agent wrote, and the store has the marker.
    // Every row this turn puts in the chat, shared with the reload closure so a
    // rebuild after a fold reads the conversation without them: the checkpointed
    // rounds are this turn's own news, and the engine is holding them already.
    let owned_rows: Arc<Mutex<HashSet<String>>> = Arc::new(Mutex::new(HashSet::new()));
    {
        owned_rows
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(assistant_id.clone());
    }
    let reload: hook_engine::Reload = {
        let state = state.clone();
        let chat_id = chat_id.clone();
        let images = send_images.clone();
        let owned = owned_rows.clone();
        let turn_context = turn_context.clone();
        Arc::new(move || {
            let Ok(mut chat) = state.store.load(&chat_id) else {
                return Vec::new();
            };
            {
                let owned = owned.lock().unwrap_or_else(|error| error.into_inner());
                // The streaming placeholder is not part of the rebuilt history.
                // Completed rows this turn wrote stay when the fold kept them:
                // an automatic fold can keep the current turn's recent rounds
                // after the summary, and those are still this turn's context —
                // including the first row, which took the original placeholder's
                // id when the turn checkpointed.
                chat.messages.retain(|message| {
                    !(owned.contains(&message.id) && message.status == "streaming")
                });
            }
            let read = |attachment: &Attachment| -> Option<String> {
                if !images.contains(&attachment.id) {
                    return None;
                }
                state.store.read_image(&chat_id, &attachment.id).ok()
            };
            let mut history = engine_history(&chat, "", vision, &images, &read);
            // The frame is part of the request, not of the chat: rebuild it, or
            // the request after a fold would quietly lose who is signed in and
            // what the window is showing.
            if let Some(fragment) = turn::context_frame(&state, &chat, turn_context.as_deref()) {
                let role = turn::trailing_role(&state, &state.cfg);
                history.push(if role == "user" {
                    EngineMessage::user(fragment)
                } else {
                    EngineMessage::system(fragment)
                });
            }
            let current = state.compact_rules(&chat_id);
            if let Some(hint) = crate::compact::consider_hint(&chat, &current) {
                let role = turn::trailing_role(&state, &state.cfg);
                history.push(if role == "user" {
                    EngineMessage::user(hint)
                } else {
                    EngineMessage::system(hint)
                });
            }
            history
        })
    };

    let require_reasoning = (cfg.model.thinking_level().is_some()
        || chat.messages.iter().any(|message| message.reasoning_field.is_some()))
        && cfg.provider.tools;

    let engine_cancel = Cancellation::new();
    if cancel.is_cancelled() {
        engine_cancel.cancel();
    }
    // What arrives while the turn runs — the person's next message, a note
    // from a finished background job — comes down this inbox; a Stop wakes it
    // too, so a script that is running is noticed at once.
    let inbox = hook_engine::Steer::new();
    // Losing the lease mid-turn cancels the engine the same way a Stop does:
    // the machine that took the chat on owns its next rounds.
    let lost_watch = {
        let engine_cancel = engine_cancel.clone();
        let mine = lease_cancel.clone();
        let woken = inbox.clone();
        crate::rt::spawn(async move {
            mine.wait().await;
            engine_cancel.cancel();
            woken.wake();
        })
    };
    let turn_cancel = cancel.clone();
    let watched = engine_cancel.clone();
    let woken = inbox.clone();
    let watcher = crate::rt::spawn(async move {
        loop {
            if turn_cancel.is_cancelled() {
                watched.cancel();
                woken.wake();
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    });

    let model = Arc::new(ProviderModel {
        cfg: cfg.clone(),
        token: provider_token,
        context: provider::RequestContext::chat(chat_id.clone())
            .for_message(turn_message_id)
            .byok(byok),
        echo: cfg.provider.reasoning_echo(),
        require_reasoning,
        cancel: cancel.clone(),
    });
    let view = state.relay.view();
    let local = local_machine_name(&state);
    // Where a cleanup step a remote script registers is recorded: this machine
    // and this process (`instance_id`), because two processes of one computer
    // can be connected at once.
    let origin = machines::RemoteOrigin {
        device: {
            let self_id = view.self_id.trim();
            if self_id.is_empty() {
                crate::devices::local_id(&state)
            } else {
                self_id.to_string()
            }
        },
        instance: state.instance_id.clone(),
    };
    let mut remote = HashMap::new();
    for (name, id) in remote_hosts(&view) {
        remote.insert(
            name,
            RemoteCodeRuntime::new(
                Arc::new(StateRelay(state.clone())),
                id,
                chat_id.clone(),
                user_initiated,
            )
            .with_route(machines::CodeRunRoute {
                origin: Some(origin.clone()),
                cleanup: false,
            }),
        );
    }
    let local_runtime = local_runtime(&state);
    let runtime: Arc<dyn RuntimeBook> = Arc::new(MachineBook {
        local,
        local_runtime,
        remote,
    });
    // A relayed turn runs with the reading's context: a session the user
    // started from another device has no window on this machine to say what is
    // being looked at. The turn's own machine is the local one either way; the
    // relayed execution context is only what a script started from here would
    // have been given.
    // Ids of messages that arrived while the turn ran and were written into
    // the chat between its rows — a picture it showed, a question it asked.
    // They belong after the rows that had been produced by that moment.
    let mid_turn: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    // The chat's way in while this turn runs: a message pushed into the inbox
    // is read at the next step, and its row is written after the round that was
    // running when it arrived.
    crate::state::lock(&state.steers).insert(
        chat_id.clone(),
        crate::state::TurnSteer {
            steer: inbox.clone(),
            mid: mid_turn.clone(),
        },
    );
    let sink = Arc::new(EngineSink::new(
        state.clone(),
        chat_id.clone(),
        assistant_id.clone(),
        rules,
        owned_rows.clone(),
        anchor,
        mid_turn.clone(),
    ));
    let host: Arc<dyn Host> = Arc::new(
        EngineHost::new(
            state.clone(),
            chat_id.clone(),
            user_initiated,
            cancel.clone(),
            true,
            mid_turn,
            crate::cleanup::Route::Local,
        )
        .with_sink(sink.clone()),
    );
    // The meter starts from the conversation's own estimate; each round's
    // reported usage then replaces it with the provider's true count.
    sink.seed_context(crate::compact::estimate(&chat));
    // Between model rounds the turn checks the live size itself: a long run
    // that crosses the fold mark is compacted before its next request instead
    // of waiting for a later turn, and a run entering the warning band is
    // reminded once. Both read the same rules and meter the UI shows.
    let auto_round = Arc::new(AutoRound {
        state: state.clone(),
        chat_id: chat_id.clone(),
        sink: sink.clone(),
        cancel: cancel.clone(),
        reminder: Mutex::new(crate::compact::ReminderState::default()),
        rounds: AtomicUsize::new(0),
    });
    let before_round: RoundHook = Arc::new(move || {
        let auto = auto_round.clone();
        let future: hook_engine::RoundFuture = Box::pin(async move { auto.prepare().await });
        future
    });

    let engine = Engine::new(
        model,
        runtime,
        RunConfig {
            max_steps: cfg.engine.max_steps,
            default_output_bytes: cfg.engine.default_output_bytes,
            max_output_bytes: cfg.engine.max_output_bytes,
            default_output_lines: cfg.engine.default_output_lines,
            max_output_lines: cfg.engine.max_output_lines,
            memory_bytes: cfg.engine.memory_bytes,
            stack_bytes: cfg.engine.stack_bytes,
            max_host_calls: cfg.engine.max_host_calls,
        },
        turn::system_message(&cfg),
        crate::api::paths(),
    );

    turn::trace("engine calling the model");
    let result = engine
        .run(
            TurnInput {
                messages: history,
                cancel: engine_cancel,
                reload: Some(reload),
                steer: Some(inbox.clone()),
                before_round: Some(before_round),
            },
            host,
            sink.as_ref(),
        )
        .await;
    watcher.abort();
    lost_watch.abort();
    // The engine reads no more of its inbox: a message that arrives from here
    // on starts a turn of its own (see `steer` below).
    crate::state::lock(&state.steers).remove(&chat_id);
    // True when another machine took the chat on mid-turn: the rounds this
    // turn wrote after that belong to the machine that owns the chat now. The
    // lease itself is given up once the turn's last events are out: a machine
    // publishes the stream only while it holds the lease, and the Done (or
    // Error) and the closing of the status line belong to that stream.
    let lease_lost = lease_hold.as_ref().is_some_and(|hold| hold.lost());
    turn::trace("engine returned");

    let content = sink.content();
    let reasoning = sink.reasoning();
    // Set when the endpoint refused the request as too long; the fold happens
    // after `finish`, once the chat is free.
    let mut overflow = false;

    let result = match result {
        Ok(outcome) => {
            let cancelled = outcome.stop == TurnStop::Cancelled;
            if lease_lost {
                turn::trace("the lease moved to another machine; its owner has this chat now");
            }
            let (mut converted, owned, live) = sink.finalize(&outcome.messages);

            if converted.is_empty() && !content.trim().is_empty() {
                let mut stored = StoredMessage::new(
                    "assistant",
                    &content,
                    if cancelled { "aborted" } else { "complete" },
                );
                stored.id = live.clone();
                stored.reasoning = Some(reasoning).filter(|text| !text.trim().is_empty());
                converted.push(stored);
            } else if cancelled && !content.trim().is_empty() {
                // Stopped mid-stream after a finished round: the words that had
                // arrived so far stay where the reader saw them.
                let mut stored = StoredMessage::new("assistant", &content, "aborted");
                stored.id = live.clone();
                stored.reasoning = Some(reasoning).filter(|text| !text.trim().is_empty());
                converted.push(stored);
            }

            let step_limit = (outcome.stop == TurnStop::StepLimit).then(|| {
                "The agent reached its step limit before it answered. Ask it to continue."
            });

            if let Some(last) = converted
                .iter_mut()
                .rev()
                .find(|message| message.role == "assistant")
            {
                // One usage block on the answer carries the whole turn: the
                // tokens it spent (`promptTokens`, `completionTokens`), the
                // size of the context it last answered from (`contextTokens`),
                // and how long its streams were live (`streamMs`). The window
                // reads speed and context from the one record.
                last.usage = Some(StoredUsage {
                    prompt_tokens: outcome.usage.input_tokens.min(u32::MAX as u64) as u32,
                    completion_tokens: outcome.usage.output_tokens.min(u32::MAX as u64) as u32,
                    context_tokens: outcome.context_tokens.min(u32::MAX as u64) as u32,
                    stream_ms: outcome.stream_ms,
                });
            }

            // Nothing is streaming by the time a turn stops at its ceiling — the
            // last thing it wrote was a tool result — so `settle` in the window
            // has no message to put the reason on, and the turn would just stop
            // with no word about why. Give it a message of its own, the way a
            // failed model call does.
            if let Some(message) = step_limit {
                let mut stored = StoredMessage::new("assistant", "", "error");
                stored.error = Some(message.to_string());
                converted.push(stored);
            }

            let saved = turn::change_chat(&state, &chat_id, &mut chat, |stored| {
                // Every row this turn put in the chat — the checkpoints the
                // rounds left behind and the placeholder they streamed into —
                // becomes the one finished transcript of the whole turn, back
                // where those rows stood, with what arrived mid-turn left
                // where it happened.
                sink.restore(stored, converted, &owned, live.clone());
                stored.meta.updated_at = now_ms();
            });
            if let Err(error) = saved {
                eprintln!("hook: could not save the engine's reply: {error}");
            }

            // The last assistant message is the answer. Earlier ones are the
            // preambles that called a script; a child's parent should get the
            // answer, not the narration around it.
            let answer = outcome
                .messages
                .iter()
                .rev()
                .find(|message| matches!(message.role, Role::Assistant))
                .map(|message| message.content.clone())
                .unwrap_or_else(|| content.clone());

            match outcome.stop {
                TurnStop::StepLimit => {
                    let message = step_limit.unwrap_or(
                        "The agent reached its step limit before it answered. Ask it to continue.",
                    );
                    turn::emit(
                        &state,
                        &chat_id,
                        StreamEvent::Error {
                            message: message.into(),
                            messages: chat.messages.clone(),
                            meta: chat.meta.clone(),
                        },
                    );
                    TurnResult::failed(message)
                }
                TurnStop::Cancelled => {
                    turn::emit(
                        &state,
                        &chat_id,
                        StreamEvent::Done {
                            messages: chat.messages.clone(),
                            meta: chat.meta.clone(),
                        },
                    );
                    TurnResult::stopped()
                }
                TurnStop::End => {
                    turn::emit(
                        &state,
                        &chat_id,
                        StreamEvent::Done {
                            messages: chat.messages.clone(),
                            meta: chat.meta.clone(),
                        },
                    );
                    TurnResult::done(answer)
                }
            }
        }
        Err(EngineError::Model { error, messages }) => {
            let mut message = error.to_string();
            let cancelled = matches!(error, ModelError::Cancelled) || cancel.is_cancelled();
            // The share compaction measures is an estimate of the window, and a
            // model can be smaller than the number this build was told. When the
            // endpoint says the request does not fit, the conversation is folded
            // once it is over (below) and the person is told to send the message
            // again — a retry that re-ran their script could repeat what the
            // script already did.
            overflow = !cancelled && crate::compact::looks_like_overflow(&message);
            if overflow {
                message.push_str("\n\nHook is folding the older turns of this conversation now. Send your message again and it will fit.");
            }
            let (mut converted, owned, live) = sink.finalize(&messages);

            if converted.is_empty() {
                // No round finished, so there is nothing to continue from: the
                // reply is an error the person retries, as it always was.
                let mut stored = StoredMessage::new(
                    "assistant",
                    &content,
                    if cancelled { "aborted" } else { "error" },
                );
                stored.id = live.clone();
                if !cancelled {
                    stored.error = Some(message.clone());
                }
                stored.reasoning = Some(reasoning).filter(|text| !text.trim().is_empty());
                converted.push(stored);
            } else if !cancelled {
                // The rounds before the failure already ran and are saved, so
                // the reply can be continued from the last of them. An overflow
                // is the exception: it is answered by sending again after the
                // fold, and the sentence saying so has to be read as an error.
                // A Stop that came after a round is a stopped turn, not a
                // failure: it keeps its "Stopped", and Continue is still there.
                let status = if overflow {
                    "error"
                } else if cancelled {
                    "aborted"
                } else {
                    "interrupted"
                };
                let mut stored = StoredMessage::new("assistant", &content, status);
                stored.error = (!cancelled).then(|| message.clone());
                stored.reasoning = Some(reasoning).filter(|text| !text.trim().is_empty());
                converted.push(stored);
            }

            let _ = turn::change_chat(&state, &chat_id, &mut chat, |chat| {
                sink.restore(chat, converted, &owned, live.clone());
                chat.meta.updated_at = now_ms();
            });

            if cancelled {
                turn::emit(
                    &state,
                    &chat_id,
                    StreamEvent::Done {
                        messages: chat.messages.clone(),
                        meta: chat.meta.clone(),
                    },
                );
                TurnResult::stopped()
            } else {
                turn::emit(
                    &state,
                    &chat_id,
                    StreamEvent::Error {
                        message: message.clone(),
                        messages: chat.messages.clone(),
                        meta: chat.meta.clone(),
                    },
                );
                TurnResult::failed(message)
            }
        }
    };

    // A turn that ended with an answer (not stopped, not failed) is the one
    // outcome `turn_refused` cannot describe: the reply came back, through
    // Hook's service or the person's own endpoint.
    if result.error.is_none() && !result.stopped {
        crate::analytics::track_detail(
            &state,
            "turn_replied",
            Some(if byok { "own" } else { "hook" }),
        );
    }

    // The reply is written and its closing events are out: the status line and
    // the lease go now, and the chat is free for whatever was queued behind it.
    turn::emit(&state, &chat_id, StreamEvent::Note { text: None });
    turn::emit(&state, &chat_id, StreamEvent::Activity { label: None });
    crate::lease::clear_leased(&state, &chat_id);
    if let Some(hold) = lease_hold {
        hold.release().await;
    }
    state
        .extensions
        .emit("turn.end", json!({ "chatId": chat_id }), &chat_id);
    turn::finish(&state, &chat_id);
    // The conversation did not fit, so fold it between turns, at the cut the
    // rules choose. `finish` has released the chat, so this is the first moment a
    // fold is allowed; if something was queued behind this turn, its own start
    // folds anyway.
    if overflow {
        if let Err(error) = turn::kick_compact(state.clone(), chat_id.clone(), None) {
            turn::trace(&format!("compaction after an overflow was refused: {error}"));
        }
    } else if result.error.is_none() && !result.stopped {
        // The turn's final answer can be what pushed the conversation over the
        // fold mark: with no next round to check at, fold it now instead of
        // leaving it above the threshold until somebody writes again.
        if let Ok(chat) = state.store.load(&chat_id) {
            let rules = state.compact_rules(&chat_id);
            if crate::compact::wanted(&chat, &rules).is_some() {
                if let Err(error) = turn::kick_auto_compact(state.clone(), chat_id.clone()) {
                    turn::trace(&format!(
                        "automatic compaction after the turn was refused: {error}"
                    ));
                }
            }
        }
    }
    crate::subagents::turn_finished(&state, &chat_id, result.clone());
    // A child that finished while this turn was running gets its note answered
    // now, once the chat is no longer busy.
    crate::subagents::parent_turn_finished(&state, &chat_id);
    crate::jobs::parent_turn_finished(&state, &chat_id);
    // A message that landed in the inbox after the engine stopped reading it is
    // in the chat already: answer it in a turn of its own.
    if !inbox.take().is_empty() {
        crate::turn::kick(state.clone(), chat_id.clone());
    }
    result
}

/// The engine's new messages as the store keeps them. The first assistant reply
/// takes the placeholder's id, so the window's in-flight bubble becomes the
/// saved message instead of a second one appearing beside it.
fn stored_from_engine(messages: &[EngineMessage], ids: &[String]) -> Vec<StoredMessage> {
    let mut converted = Vec::new();
    // Only assistant messages and tool results are rows; the ids were handed
    // out for those in this order, so the count skips what is not written.
    let mut rows = 0usize;
    for message in messages {
        let role = &message.role;
        if !matches!(role, Role::Assistant | Role::Tool) {
            continue;
        }
        let Some(id) = ids.get(rows) else {
            continue;
        };
        rows += 1;
        match message.role {
            Role::Assistant => {
                let mut stored = StoredMessage::new("assistant", &message.content, "complete");
                stored.id = id.clone();
                stored.reasoning = message
                    .reasoning
                    .clone()
                    .filter(|text| !text.trim().is_empty());
                stored.reasoning_field = message.reasoning_field.clone();
                if !message.tool_calls.is_empty() {
                    stored.tool_calls = Some(
                        message
                            .tool_calls
                            .iter()
                            .map(|call| ToolCallRecord {
                                id: call.id.clone(),
                                name: call.name.clone(),
                                arguments: arguments_text(&call.arguments),
                            })
                            .collect(),
                    );
                    stored.hidden = stored.content.trim().is_empty();
                }
                converted.push(stored);
            }
            Role::Tool => {
                if let Some(result) = &message.tool_result {
                    let mut stored = StoredMessage::new("tool", &message.content, "complete");
                    stored.id = id.clone();
                    stored.tool_call_id = Some(result.call_id.clone());
                    stored.hidden = true;
                    converted.push(stored);
                }
            }
            // Pictures a host opened are for the model's next round; the tool
            // result already says what was opened.
            Role::User => {}
            _ => {}
        }
    }
    converted
}

fn error_turn(state: &Arc<AppState>, chat_id: &str, message: String) -> TurnResult {
    if let Ok(chat) = state.store.load(chat_id) {
        turn::emit(
            state,
            chat_id,
            StreamEvent::Error {
                message: message.clone(),
                messages: chat.messages.clone(),
                meta: chat.meta.clone(),
            },
        );
    }
    turn::finish(state, chat_id);
    let result = TurnResult::failed(message);
    crate::subagents::turn_finished(state, chat_id, result.clone());
    result
}


/// A status line is one line: the model may send a sentence, never a row of
/// newlines that would push the conversation up.
fn one_line(text: &str, max: usize) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= max {
        return flat;
    }
    let mut clipped: String = flat.chars().take(max.saturating_sub(1)).collect();
    clipped.push('…');
    clipped
}

/// The stored chat as the engine reads it.
///
/// This mirrors `build_history` in `turn.rs`, but for `engine::Message`: the
/// provider conversion happens once, in `ProviderModel`, so the engine's own
/// history has no JSON in it.
fn engine_history(
    chat: &Chat,
    exclude_id: &str,
    vision: bool,
    send_images: &HashSet<String>,
    read_image: &dyn Fn(&Attachment) -> Option<String>,
) -> Vec<EngineMessage> {
    let start = crate::compact::context_start(chat);
    let mut history = Vec::new();
    if let Some(summary) = crate::compact::summary(chat) {
        history.push(EngineMessage::system(summary));
    }

    let mut replayed: HashSet<String> = HashSet::new();
    for message in &chat.messages[start..] {
        if message.id == exclude_id || message.status == "error" {
            continue;
        }
        match message.role.as_str() {
            "compaction" | "tool" => {}
            "system" if !message.content.trim().is_empty() => {
                history.push(EngineMessage::system(message.content.clone()));
            }
            "user" => {
                if let Some(entry) = user_message(
                    &message.content,
                    message.origin.as_deref(),
                    &message.paths,
                    &message.attachments,
                    vision,
                    send_images,
                    read_image,
                ) {
                    history.push(entry);
                }
            }
            "picture" => {
                let caption = if message.content.trim().is_empty() {
                    "[picture]"
                } else {
                    message.content.as_str()
                };
                if let Some(entry) = user_message(
                    caption,
                    None,
                    &[],
                    &message.attachments,
                    vision,
                    send_images,
                    read_image,
                ) {
                    history.push(entry);
                }
            }
            "assistant" => {
                // A reply that was cut off mid-stream still said what it said:
                // it is the assistant's half of the conversation so far, and a
                // continued turn carries on from its words instead of starting
                // the answer again. Its tool calls (if any were half-arrived)
                // are not replayed — there is no result to pair them with.
                if message.status == "interrupted" {
                    if let Some(entry) = assistant_message(message, Vec::new()) {
                        history.push(entry);
                    }
                    continue;
                }
                let calls = message.tool_calls.clone().unwrap_or_default();
                if calls.is_empty() {
                    if let Some(entry) = assistant_message(message, Vec::new()) {
                        history.push(entry);
                    }
                    continue;
                }

                let mut results = Vec::with_capacity(calls.len());
                let mut complete = true;
                for call in &calls {
                    let Some(result) = chat.messages.iter().find(|result| {
                        result.role == "tool"
                            && result.id != exclude_id
                            && result.status != "error"
                            && result.status != "interrupted"
                            && !replayed.contains(&result.id)
                            && result.tool_call_id.as_deref() == Some(call.id.as_str())
                    }) else {
                        complete = false;
                        break;
                    };
                    results.push(result);
                }

                if complete {
                    let engine_calls: Vec<ToolCall> = calls
                        .iter()
                        .map(|call| ToolCall {
                            id: call.id.clone(),
                            name: call.name.clone(),
                            arguments: serde_json::from_str(&call.arguments)
                                .unwrap_or(Value::Null),
                        })
                        .collect();
                    if let Some(entry) = assistant_message(message, engine_calls) {
                        history.push(entry);
                    }
                    for result in results {
                        replayed.insert(result.id.clone());
                        history.push(EngineMessage::tool_result(
                            result.tool_call_id.clone().unwrap_or_default(),
                            result.content.clone(),
                            false,
                        ));
                    }
                } else if !message.content.trim().is_empty() {
                    history.push(EngineMessage::assistant(message.content.clone()));
                }
            }
            _ => {}
        }
    }
    history
}

fn assistant_message(
    message: &StoredMessage,
    calls: Vec<ToolCall>,
) -> Option<EngineMessage> {
    if message.content.trim().is_empty() && calls.is_empty() {
        return None;
    }
    let mut out = EngineMessage::assistant_with_calls(message.content.clone(), calls);
    out.reasoning = message
        .reasoning
        .clone()
        .filter(|text| !text.trim().is_empty());
    out.reasoning_field = message.reasoning_field.clone();
    Some(out)
}

fn user_message(
    text: &str,
    origin: Option<&str>,
    paths: &[crate::store::MessagePath],
    attachments: &[Attachment],
    vision: bool,
    send_images: &HashSet<String>,
    read_image: &dyn Fn(&Attachment) -> Option<String>,
) -> Option<EngineMessage> {
    let mut text = text.to_string();
    // The paths the person attached to this message travel with it, in the one
    // place the model reads: the words they typed stay what the thread shows.
    if !paths.is_empty() {
        if !text.trim().is_empty() {
            text.push_str("\n\n");
        }
        text.push_str("[Pointed at]");
        for path in paths {
            let kind = match path.kind {
                crate::store::PathKind::Folder => "folder",
                crate::store::PathKind::File => "file",
            };
            text.push_str(&format!("\n- {kind}: {}", path.path));
        }
    }
    machines::with_origin(&mut text, origin);
    let mut images = Vec::new();

    for attachment in attachments {
        if vision && send_images.contains(&attachment.id) {
            if let Some(url) = read_image(attachment) {
                images.push(ImagePart { data_url: url });
                continue;
            }
        }
        text.push('\n');
        if vision {
            text.push_str(&turn::omitted_note(attachment));
        } else {
            text.push_str(&format!("[attached image: {}]", turn::size_note(attachment)));
        }
    }

    if text.trim().is_empty() && images.is_empty() {
        return None;
    }
    if text.trim().is_empty() {
        text = "What do you make of this?".into();
    }
    Some(EngineMessage::user(text).with_images(images))
}

/// Hand a message to the turn that is running in this chat: the person's next
/// message, or a note from a finished background job.
///
/// The message's row is written into the chat where the reader saw it — after
/// the round that was running when it arrived — and the engine reads it as the
/// newest word at its next step, cutting the model stream or moving a running
/// script to the background. `Ok(false)` means no turn has an inbox in this
/// chat (it ended in the meantime): the caller starts a turn instead.
///
/// A message that reached this process another way first — sync delivered a
/// message sent from another window while the turn ran — is already a row in
/// the chat. It is not written a second time under the same id; the turn is
/// still handed the id (so the next checkpoint keeps the row after the round it
/// arrived during) and the message itself.
pub(crate) fn steer(
    state: &Arc<AppState>,
    chat_id: &str,
    message: StoredMessage,
) -> Result<bool, String> {
    let Some(handle) = crate::state::lock(&state.steers).get(chat_id).cloned() else {
        return Ok(false);
    };
    let engine_message = steer_engine_message(state, chat_id, &message);
    let id = message.id.clone();
    write_steered_row(state, chat_id, message)?;
    handle
        .mid
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .push(id);
    if let Some(engine_message) = engine_message {
        handle.steer.push(engine_message);
    }
    state.sync.wake();
    Ok(true)
}

/// Write a steered message's row into this process's copy of the chat, unless
/// that copy already holds a message with its id.
///
/// The row is inserted after the round that was running when the message
/// arrived (`push_mid_turn`). A copy that already has the row — the message was
/// synced here before the turn was told about it — keeps it where it stands;
/// inserting it again would draw the same message twice in the thread.
fn write_steered_row(
    state: &Arc<AppState>,
    chat_id: &str,
    message: StoredMessage,
) -> Result<(), String> {
    let id = message.id.clone();
    let already = state
        .store
        .load(chat_id)
        .map(|chat| chat.messages.iter().any(|entry| entry.id == id))
        .unwrap_or(false);
    if already {
        return Ok(());
    }
    state.store.update(chat_id, |chat| {
        // Again under the chat's lock: another writer could have added the row
        // between the read above and this save.
        if chat.messages.iter().any(|entry| entry.id == id) {
            return;
        }
        crate::turn::push_mid_turn(chat, message, true);
        chat.meta.updated_at = now_ms();
    })?;
    Ok(())
}

/// The same stored message as the engine reads it — the rendering the history
/// uses, so a steered message looks to the model exactly like one that arrived
/// between turns.
fn steer_engine_message(
    state: &AppState,
    chat_id: &str,
    message: &StoredMessage,
) -> Option<EngineMessage> {
    match message.role.as_str() {
        "user" | "picture" => {
            let vision = state.sees_images(chat_id);
            let send_images: HashSet<String> = if vision {
                message.attachments.iter().map(|entry| entry.id.clone()).collect()
            } else {
                HashSet::new()
            };
            let read_image = |attachment: &Attachment| -> Option<String> {
                if !send_images.contains(&attachment.id) {
                    return None;
                }
                state.store.read_image(chat_id, &attachment.id).ok()
            };
            user_message(
                &message.content,
                message.origin.as_deref(),
                &message.paths,
                &message.attachments,
                vision,
                &send_images,
                &read_image,
            )
        }
        "system" if !message.content.trim().is_empty() => {
            Some(EngineMessage::system(message.content.clone()))
        }
        _ => None,
    }
}

/// Hook's provider client behind the engine's `Model` trait.
struct ProviderModel {
    cfg: HarnessConfig,
    token: String,
    context: provider::RequestContext,
    echo: ReasoningEcho,
    require_reasoning: bool,
    cancel: CancelToken,
}

#[async_trait]
impl Model for ProviderModel {
    async fn complete(
        &self,
        request: &Request,
        events: &dyn EventSink,
        cancel: &Cancellation,
    ) -> Result<Completion, ModelError> {
        if cancel.is_cancelled() || self.cancel.is_cancelled() {
            return Err(ModelError::Cancelled);
        }

        let history = provider_history(&request.system, &request.messages, &self.echo, self.require_reasoning);
        let tools = hook_engine::request::tool_schemas(&request.tools);

        // The stream stops on the turn's Stop (self.cancel) or on the round's own
        // cancellation — a new message arrived while the model was answering —
        // and one token follows both.
        let stream_cancel = CancelToken::new();
        let linked = stream_cancel.clone();
        let stop = self.cancel.clone();
        let round = cancel.clone();
        let follow = crate::rt::spawn(async move {
            loop {
                if stop.is_cancelled() || round.is_cancelled() {
                    linked.cancel();
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        });

        let outcome = provider::stream_chat(
            &self.cfg,
            &self.token,
            &self.context,
            &history,
            Some(&tools),
            stream_cancel,
            |chunk| match chunk {
                Chunk::Text(text) => events.event(EngineEvent::TextDelta(text)),
                Chunk::Reasoning(text) => events.event(EngineEvent::ReasoningDelta(text)),
            },
        )
        .await;
        follow.abort();

        match outcome {
            Ok(Outcome::Completed(done)) => {
                let calls: Vec<ToolCall> = done
                    .tool_calls
                    .iter()
                    .map(|call| ToolCall {
                        id: call.id.clone(),
                        name: call.name.clone(),
                        arguments: serde_json::from_str(&call.arguments).unwrap_or(Value::Null),
                    })
                    .collect();
                let stop = if calls.is_empty() {
                    StopReason::End
                } else {
                    StopReason::ToolCall
                };
                let mut message = if calls.is_empty() {
                    EngineMessage::assistant(done.text)
                } else {
                    EngineMessage::assistant_with_calls(done.text, calls)
                };
                message.reasoning = Some(done.reasoning).filter(|text| !text.trim().is_empty());
                message.reasoning_field = done.reasoning_field;

                let usage = done.usage.unwrap_or_default();
                Ok(Completion {
                    message,
                    usage: EngineUsage {
                        input_tokens: usage.prompt_tokens as u64,
                        output_tokens: usage.completion_tokens as u64,
                        cached_input_tokens: 0,
                    },
                    stop,
                    stream_ms: done.stream_ms,
                })
            }
            Ok(Outcome::Cancelled(partial)) => {
                if self.cancel.is_cancelled() {
                    // A Stop: the host keeps the partial text itself, the way
                    // it always did, and the turn ends here.
                    return Err(ModelError::Cancelled);
                }
                // A new message arrived while the model was answering: what it
                // had already said stands as its own message, without the tool
                // call it may have been half-way through writing.
                let mut message = EngineMessage::assistant(partial.text);
                message.reasoning = Some(partial.reasoning).filter(|text| !text.trim().is_empty());
                message.reasoning_field = partial.reasoning_field;
                let usage = partial.usage.unwrap_or_default();
                Ok(Completion {
                    message,
                    usage: EngineUsage {
                        input_tokens: usage.prompt_tokens as u64,
                        output_tokens: usage.completion_tokens as u64,
                        cached_input_tokens: 0,
                    },
                    stop: StopReason::Interrupted,
                    stream_ms: partial.stream_ms,
                })
            }
            Err(error) => {
                if self.cancel.is_cancelled() || cancel.is_cancelled() {
                    Err(ModelError::Cancelled)
                } else {
                    Err(ModelError::Failed(error))
                }
            }
        }
    }
}


/// A running count of how full the conversation's context is, for the live
/// meter under the composer. `base_tokens` is the last authoritative size (the
/// stored estimate at the start, then each round's reported input), and
/// `pending_chars` is everything written since that is about to join it.
struct LiveMeter {
    base_tokens: u64,
    pending_chars: u64,
}

impl LiveMeter {
    fn used(&self) -> u64 {
        self.base_tokens + self.pending_chars / 4
    }
}

/// The rows a message list is written under: a position already seen keeps its
/// row, the first new one after them takes over the placeholder whose text was
/// being streamed into it, and anything past that gets a row of its own.
/// How many of an engine message list become rows a checkpoint writes: every
/// assistant message and every tool result, and nothing else.
fn row_count(messages: &[EngineMessage]) -> usize {
    messages
        .iter()
        .filter(|message| matches!(message.role, Role::Assistant | Role::Tool))
        .count()
}

fn assign_rows(book: &mut RoundBook, len: usize) -> Vec<String> {
    let first_new = book.rows.len();
    for index in first_new..len {
        if index == first_new {
            let live = book.live.clone();
            book.rows.push(live);
        } else {
            let id = uuid::Uuid::new_v4().to_string();
            book.owned.push(id.clone());
            book.rows.push(id);
        }
    }
    book.rows[..len].to_vec()
}

/// Put a turn's transcript back into the chat where its rows stood.
///
/// Every message that arrived while the turn ran — a picture it showed, a
/// question card, a folded summary, a note from a child — keeps the place it
/// happened: after the rows that had been produced before it and before the
/// rows that came after it. `marks` says how many rows stood before each such
/// message; `pending` names the messages that arrived since the last round
/// completed, so they go after all of `rows`. `live` is the placeholder being
/// replaced; `placeholder`, when given, is the fresh one the answer still
/// streams into, standing after the rows.
fn restore_turn(
    chat: &mut Chat,
    owned: &HashSet<String>,
    rows: Vec<StoredMessage>,
    marks: &mut Vec<(usize, String)>,
    pending: &[String],
    live: &str,
    placeholder: Option<StoredMessage>,
    anchor: Option<&str>,
) {
    // The turn's rows start after the message it began after. When that
    // message is gone, they start where the turn's own rows already stand.
    let from = anchor
        .and_then(|id| chat.messages.iter().position(|message| message.id == id))
        .map(|at| at + 1)
        .unwrap_or_else(|| {
            chat.messages
                .iter()
                .position(|message| owned.contains(&message.id))
                .unwrap_or(chat.messages.len())
        });
    let from = from.min(chat.messages.len());
    // Everything after the placeholder being replaced belongs to the
    // conversation rather than to this turn: it stays after the new rows.
    let after = chat.messages[from..]
        .iter()
        .position(|message| message.id == live)
        .or_else(|| {
            chat.messages[from..]
                .iter()
                .rposition(|message| owned.contains(&message.id))
        })
        .map(|at| from + at + 1)
        .unwrap_or(from);
    // How many of the turn's rows stood before each message of the chat.
    let mut rows_before = Vec::with_capacity(chat.messages.len() + 1);
    let mut seen = 0usize;
    rows_before.push(0);
    for message in &chat.messages {
        if owned.contains(&message.id) {
            seen += 1;
        }
        rows_before.push(seen);
    }
    let total = rows.len();
    let mut out: Vec<StoredMessage> = Vec::with_capacity(chat.messages.len() + total + 1);
    let mut inside: Vec<(usize, StoredMessage)> = Vec::new();
    let mut tail: Vec<StoredMessage> = Vec::new();
    for (index, message) in std::mem::take(&mut chat.messages).into_iter().enumerate() {
        if index < from {
            out.push(message);
        } else if owned.contains(&message.id) {
            // One of the turn's own rows: the transcript replaces it.
        } else if index < after
            // A question card or a picture is written after the placeholder
            // (so it stands under the work that produced it), and it still
            // belongs inside the turn's rows rather than after the new
            // placeholder.
            || pending.iter().any(|id| *id == message.id)
            || marks.iter().any(|(_, id)| *id == message.id)
        {
            inside.push((index, message));
        } else {
            tail.push(message);
        }
    }
    let mut placed: Vec<(usize, usize, StoredMessage)> = Vec::new();
    for (index, message) in inside {
        let offset = marks
            .iter()
            .find(|(_, id)| *id == message.id)
            .map(|(offset, _)| *offset)
            .or_else(|| pending.iter().any(|id| *id == message.id).then_some(total))
            .unwrap_or(rows_before[index])
            .min(total);
        placed.push((offset, index, message));
    }
    // Two messages of the same moment keep the order they arrived in.
    placed.sort_by_key(|(offset, index, _)| (*offset, *index));
    let mut source = rows.into_iter();
    let mut done = 0usize;
    let mut kept: Vec<(usize, String)> = Vec::with_capacity(placed.len());
    for (offset, _, message) in placed {
        while done < offset {
            let Some(row) = source.next() else {
                break;
            };
            out.push(row);
            done += 1;
        }
        kept.push((offset, message.id.clone()));
        out.push(message);
    }
    out.extend(source);
    if let Some(placeholder) = placeholder {
        out.push(placeholder);
    }
    out.extend(tail);
    chat.messages = out;
    *marks = kept;
}

/// The messages standing between the one the turn started after and the
/// placeholder it is streaming into, in the order the chat holds them.
fn inside_turn(messages: &[StoredMessage], anchor: Option<&str>, live: &str) -> Vec<String> {
    let from = anchor
        .and_then(|id| messages.iter().position(|message| message.id == id))
        .map(|at| at + 1)
        .unwrap_or(0);
    let to = messages
        .iter()
        .position(|message| message.id == live)
        .unwrap_or(messages.len());
    if to <= from {
        return Vec::new();
    }
    messages[from..to]
        .iter()
        .map(|message| message.id.clone())
        .collect()
}

/// Put a turn back on its feet after the agent folded its own context: the
/// marker the fold wrote is where the turn's next rows stand, the placeholder
/// the reply streams into starts empty, and what arrived after the cut keeps
/// its place between the marker and the next round. Nothing is removed from
/// the chat — the rows the turn wrote before the cut are the history the
/// summary replaced, and a message deleted here would only come back from the
/// account's merge of the two copies anyway.
fn reanchor_after_fold(
    chat: &mut Chat,
    live: &str,
    anchor: &mut Option<String>,
    pending: &[String],
) -> Vec<(usize, String)> {
    if let Some(marker) = chat
        .messages
        .iter()
        .rev()
        .find(|message| message.role == "compaction")
    {
        *anchor = Some(marker.id.clone());
    }
    if let Some(placeholder) = chat.messages.iter_mut().find(|message| message.id == live) {
        placeholder.content.clear();
        placeholder.reasoning = None;
        placeholder.tool_calls = None;
    }
    inside_turn(&chat.messages, anchor.as_deref(), live)
        .into_iter()
        .chain(pending.iter().cloned())
        .map(|id| (0usize, id))
        .collect()
}

/// The rows one turn has put in the chat while it runs.
///
/// The engine reports every finished round (`EngineEvent::Round`), and the
/// sink writes what the turn has produced so far into the store as a
/// for-the-moment transcript with a fresh streaming placeholder after it. A
/// reply cut off by a locked phone, a quit or a crash is then a transcript that
/// stops between two rounds and can be continued, not a stream that has to
/// start over.
#[derive(Default)]
struct RoundBook {
    /// The row each message of the turn's list was written under, by position.
    /// A later checkpoint and the finished turn hand out the same ids, so the
    /// rows a reader saw while the turn ran are the rows the chat keeps.
    rows: Vec<String>,
    /// Every row this turn has put in the chat, the placeholder included. The
    /// finished turn replaces all of them in one save.
    owned: Vec<String>,
    /// The row the answer is streaming into right now.
    live: String,
    /// How many of the turn's rows stood before a message that arrived while
    /// it ran — a picture, a question card, a note — when it was last written.
    /// The next save puts the message back after that many rows, so it stays
    /// where the reader saw it as the transcript grows around it.
    marks: Vec<(usize, String)>,
}

struct EngineSink {
    state: Arc<AppState>,
    chat_id: String,
    /// The row ids this turn has in the chat, shared with the reload closure so
    /// a history rebuilt after a fold leaves this turn's own rounds out.
    owned_rows: Arc<Mutex<HashSet<String>>>,
    round: Mutex<RoundBook>,
    content: Mutex<String>,
    reasoning: Mutex<String>,
    last_save: Mutex<Instant>,
    /// The live context reading, updated as the turn writes and as each round
    /// reports its own input size.
    live: Mutex<LiveMeter>,
    /// When the meter last reached the window, so a stream of tokens emits a
    /// handful of reading a second instead of one per delta.
    last_context: Mutex<Instant>,
    /// The compaction rules this turn obeys: the window and the fold mark the
    /// meter shows. Re-resolved between rounds so a Settings change is obeyed
    /// while the turn runs.
    rules: Mutex<crate::compact::Rules>,
    /// The row the turn's rows go back after: the message it started after,
    /// until a fold re-anchors them to the row the round that asked was cut
    /// into. A fold moves it mid-turn, hence the lock.
    anchor: Mutex<Option<String>>,
    /// Ids of messages that arrived while the turn ran and are already in the
    /// chat before its placeholder. The host writes the id after it has
    /// written the message; the next save places it after the rows completed
    /// by that moment.
    mid_turn: Arc<Mutex<Vec<String>>>,
    /// The scripts the round now running has started, in the order they
    /// started: what the row this round streams into carries when a question
    /// cuts the round in two before its calls have all returned.
    calls: Mutex<Vec<ToolCallRecord>>,
}

impl EngineSink {
    fn new(
        state: Arc<AppState>,
        chat_id: String,
        assistant_id: String,
        rules: crate::compact::Rules,
        owned_rows: Arc<Mutex<HashSet<String>>>,
        anchor: Option<String>,
        mid_turn: Arc<Mutex<Vec<String>>>,
    ) -> Self {
        let live = assistant_id.clone();
        Self {
            state,
            chat_id,
            owned_rows,
            round: Mutex::new(RoundBook {
                rows: Vec::new(),
                owned: vec![live.clone()],
                live,
                marks: Vec::new(),
            }),
            anchor: Mutex::new(anchor),
            mid_turn,
            calls: Mutex::new(Vec::new()),
            content: Mutex::new(String::new()),
            reasoning: Mutex::new(String::new()),
            last_save: Mutex::new(Instant::now()),
            live: Mutex::new(LiveMeter {
                base_tokens: 0,
                pending_chars: 0,
            }),
            last_context: Mutex::new(Instant::now()),
            rules: Mutex::new(rules),
        }
    }

    fn used_tokens(&self) -> u64 {
        self.live
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .used()
    }

    fn set_rules(&self, rules: crate::compact::Rules) {
        *self
            .rules
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = rules;
    }

    fn current_rules(&self) -> crate::compact::Rules {
        *self
            .rules
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }

    /// Put the live meter back on the stored conversation's estimate after a
    /// fold: the request it measured is gone, and the next round starts from
    /// the summary the chat now holds.
    fn reseed_context_from_store(&self) {
        if let Ok(chat) = self.state.store.load(&self.chat_id) {
            let used = crate::compact::estimate(&chat);
            {
                let mut live = self.live.lock().unwrap_or_else(|error| error.into_inner());
                live.base_tokens = used;
                live.pending_chars = 0;
            }
            self.emit_context(true);
        }
    }

    /// Seed the meter with the conversation's own estimate, before the first
    /// round has reported anything.
    fn seed_context(&self, used_tokens: u64) {
        {
            let mut live = self.live.lock().unwrap_or_else(|e| e.into_inner());
            live.base_tokens = used_tokens;
            live.pending_chars = 0;
        }
        self.emit_context(true);
    }

    /// A finished tool result: add its characters, then move everything
    /// pending into the base so the next round's input does not count it again.
    fn fold_pending(&self, chars: u64) {
        {
            let mut live = self.live.lock().unwrap_or_else(|e| e.into_inner());
            live.pending_chars = live.pending_chars.saturating_add(chars);
            live.base_tokens = live.base_tokens.saturating_add(live.pending_chars / 4);
            live.pending_chars = 0;
        }
        self.emit_context(false);
    }

    /// The characters this text adds to the context that is about to be sent.
    fn add_pending(&self, chars: u64) {
        {
            let mut live = self.live.lock().unwrap_or_else(|e| e.into_inner());
            live.pending_chars = live.pending_chars.saturating_add(chars);
        }
        self.emit_context(false);
    }

    /// A model round finished and reported what it read: replace the estimate
    /// with the true size plus what this round has already produced, so the
    /// number never goes backwards when the provider's own count arrives.
    fn settle_context(&self, input_tokens: u64) {
        {
            let mut live = self.live.lock().unwrap_or_else(|e| e.into_inner());
            live.base_tokens = input_tokens.saturating_add(live.pending_chars / 4);
            live.pending_chars = 0;
        }
        self.emit_context(true);
    }

    /// Push the reading to the window, at most a few times a second unless
    /// something new (a round's usage, a tool result) just changed it.
    fn emit_context(&self, force: bool) {
        let used_tokens = self
            .live
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .used();
        if !force {
            let mut last = self
                .last_context
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if last.elapsed() < Duration::from_millis(250) {
                return;
            }
            *last = Instant::now();
        } else {
            *self
                .last_context
                .lock()
                .unwrap_or_else(|e| e.into_inner()) = Instant::now();
        }
        let rules = self.current_rules();
        turn::emit(
            &self.state,
            &self.chat_id,
            StreamEvent::Context {
                used_tokens,
                window_tokens: rules.window,
                threshold_percent: rules.threshold_percent(),
                auto: rules.enabled,
            },
        );
    }

    fn content(&self) -> String {
        self.content.lock().unwrap_or_else(|error| error.into_inner()).clone()
    }

    fn reasoning(&self) -> String {
        self.reasoning.lock().unwrap_or_else(|error| error.into_inner()).clone()
    }

    /// Keep the stored placeholder warm, at most a few times a second. The
    /// window gets every delta over the event sink; this copy is what the tree's
    /// read-only inspector and another device's next sync see.
    fn persist(&self) {
        {
            let mut last = self
                .last_save
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if last.elapsed() < Duration::from_millis(400) {
                return;
            }
            *last = Instant::now();
        }
        let content = self.content();
        let reasoning = self.reasoning();
        let live = self.live_id();
        let _ = self.state.store.update(&self.chat_id, |chat| {
            if let Some(message) = chat.messages.iter_mut().find(|m| m.id == live) {
                message.content = content;
                message.reasoning = Some(reasoning).filter(|text| !text.trim().is_empty());
            }
        });
    }

    fn live_id(&self) -> String {
        self.round
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .live
            .clone()
    }

    fn assign_rows(&self, book: &mut RoundBook, len: usize) -> Vec<String> {
        assign_rows(book, len)
    }

    /// The turn's list as the chat stores it, the ids of every row this turn
    /// put there (so the finished turn can replace all of them), and the row
    /// the answer is streaming into.
    fn finalize(&self, messages: &[EngineMessage]) -> (Vec<StoredMessage>, Vec<String>, String) {
        let mut book = self.round.lock().unwrap_or_else(|error| error.into_inner());
        let ids = self.assign_rows(&mut book, row_count(messages));
        let converted = stored_from_engine(messages, &ids);
        self.sync_owned(&book);
        (converted, book.owned.clone(), book.live.clone())
    }

    /// Mirror the book's row ids into the set the reload closure reads: every
    /// row this turn wrote must be left out of a history rebuilt mid-fold.
    fn sync_owned(&self, book: &RoundBook) {
        let mut owned = self
            .owned_rows
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        owned.clear();
        owned.extend(book.owned.iter().cloned());
    }

    /// One round finished: write what the turn has produced so far into the
    /// chat, with a fresh streaming placeholder after it for the answer still to
    /// come.
    ///
    /// `fresh` is a fold the agent made itself. The summary marker is already
    /// in the chat where the cut happened, and the rows this turn wrote before
    /// it stay there: they are the history the summary replaced, and
    /// `chats.read` returns them. Only the turn's bookkeeping starts over —
    /// its next rows stand after the marker — and the placeholder the fold
    /// left is the slot the next round streams into.
    fn checkpoint(&self, messages: &[EngineMessage], fresh: bool) {
        let mut book = self.round.lock().unwrap_or_else(|error| error.into_inner());
        if fresh {
            let live = book.live.clone();
            book.rows.clear();
            book.marks.clear();
            book.owned = vec![live.clone()];
            self.sync_owned(&book);
            drop(book);
            let mut marks: Vec<(usize, String)> = Vec::new();
            let mut anchor = self
                .anchor
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .clone();
            let _ = self.state.store.update(&self.chat_id, |chat| {
                // What arrived after the cut stays between the marker and the
                // next round's rows, like any message that arrived mid-turn.
                marks = reanchor_after_fold(chat, &live, &mut anchor, &self.take_mid());
                chat.meta.updated_at = now_ms();
            });
            *self
                .anchor
                .lock()
                .unwrap_or_else(|error| error.into_inner()) = anchor;
            self.round
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .marks = marks;
            self.content
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .clear();
            self.reasoning
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .clear();
            self.calls
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .clear();
            self.reseed_context_from_store();
            self.announce();
            return;
        }
        let anchor = self
            .anchor
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone();
        let old_live = book.live.clone();
        let ids = self.assign_rows(&mut book, row_count(messages));
        let converted = stored_from_engine(messages, &ids);
        let placeholder = StoredMessage::new("assistant", "", "streaming");
        book.live = placeholder.id.clone();
        book.owned.push(placeholder.id.clone());
        self.sync_owned(&book);
        let owned: HashSet<String> = book.owned.iter().cloned().collect();
        let mut marks = book.marks.clone();
        drop(book);
        let pending = self.take_mid();

        // The rows go back where the placeholder was, and every message that
        // arrived while the turn ran stays where the reader saw it: after the
        // rows produced before it and before the rows that came after it.
        let _ = self.state.store.update(&self.chat_id, |chat| {
            restore_turn(
                chat,
                &owned,
                converted,
                &mut marks,
                &pending,
                &old_live,
                Some(placeholder),
                anchor.as_deref(),
            );
            chat.meta.updated_at = now_ms();
        });
        self.round
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .marks = marks;
        // The placeholder is new, so what streams into it starts empty.
        self.content
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clear();
        self.reasoning
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clear();
        self.calls
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clear();
        self.announce();
    }

    /// Tell the window the chat as it now stands.
    ///
    /// A round's rows are written here, mid-turn, and the reply goes on
    /// streaming into a fresh placeholder after them. Without this the window
    /// would keep the rows it was streamed into and draw everything the turn
    /// went on to say above whatever arrived in between — a question card, a
    /// picture — instead of under the work that produced it.
    fn announce(&self) {
        if let Ok(chat) = self.state.store.load(&self.chat_id) {
            turn::emit(
                &self.state,
                &self.chat_id,
                StreamEvent::Done {
                    messages: chat.messages,
                    meta: chat.meta,
                },
            );
        }
    }

    /// Cut the round that is still running in two, the way a finished round
    /// cuts it, because the script it is running has asked the reader a
    /// question.
    ///
    /// The thoughts and the script that asked become the rows they would be at
    /// the end of the round, and a fresh streaming placeholder takes over after
    /// them: the card the ask writes then stands under the work that asked, and
    /// the reply that follows the answer streams below the card. The engine's
    /// own conversion at the end of the round writes the same rows again (the
    /// row is booked by the placeholder's id), so nothing is ever lost by
    /// cutting it early.
    fn cut_round(&self) -> Option<String> {
        let content = self.content();
        let reasoning = self.reasoning();
        let calls = std::mem::take(
            &mut *self.calls.lock().unwrap_or_else(|error| error.into_inner()),
        );
        // Nothing streamed and no script started since the last cut: the
        // round is already cut and the card the caller is writing stands in
        // the right place as it is.
        if content.trim().is_empty() && reasoning.trim().is_empty() && calls.is_empty() {
            return None;
        }
        let mut book = self.round.lock().unwrap_or_else(|error| error.into_inner());
        let live = book.live.clone();
        let mut written = false;
        let _ = self.state.store.update(&self.chat_id, |chat| {
            let Some(row) = chat.messages.iter_mut().find(|m| m.id == live) else {
                return;
            };
            row.content = content;
            row.reasoning = Some(reasoning).filter(|text| !text.trim().is_empty());
            if !calls.is_empty() {
                row.tool_calls = Some(calls.clone());
            }
            row.status = "complete".into();
            written = true;
        });
        if !written {
            return None;
        }
        // The row this round wrote is the one the placeholder stood for, so
        // the engine's next conversion reuses its id for the same message.
        book.rows.push(live.clone());
        let placeholder = StoredMessage::new("assistant", "", "streaming");
        book.live = placeholder.id.clone();
        book.owned.push(placeholder.id.clone());
        self.sync_owned(&book);
        let _ = self.state.store.update(&self.chat_id, |chat| {
            chat.messages.push(placeholder);
            chat.meta.updated_at = now_ms();
        });
        // What was streamed is in the row now; the text that follows the cut
        // belongs to the placeholder.
        self.content
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clear();
        self.reasoning
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clear();
        Some(live)
    }

    /// The ids of messages that arrived since the last round completed.
    fn take_mid(&self) -> Vec<String> {
        std::mem::take(
            &mut *self
                .mid_turn
                .lock()
                .unwrap_or_else(|error| error.into_inner()),
        )
    }

    /// The save a finished or failed turn makes: its whole transcript replaces
    /// the rows the checkpoints left behind, back where those rows stood, with
    /// every message that arrived mid-turn left where it happened.
    fn restore(&self, chat: &mut Chat, rows: Vec<StoredMessage>, owned: &[String], live: String) {
        let owned: HashSet<String> = owned.iter().cloned().collect();
        let mut marks = {
            let book = self.round.lock().unwrap_or_else(|error| error.into_inner());
            book.marks.clone()
        };
        let pending = self.take_mid();
        let anchor = self
            .anchor
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone();
        restore_turn(
            chat,
            &owned,
            rows,
            &mut marks,
            &pending,
            &live,
            None,
            anchor.as_deref(),
        );
    }
}

impl EventSink for EngineSink {
    fn event(&self, event: EngineEvent) {
        match event {
            EngineEvent::TextDelta(text) => {
                self.content
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .push_str(&text);
                turn::emit(&self.state, &self.chat_id, StreamEvent::Delta { text: text.clone() });
                self.add_pending(text.chars().count() as u64);
                self.persist();
            }
            EngineEvent::ReasoningDelta(text) => {
                self.reasoning
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .push_str(&text);
                turn::emit(&self.state, &self.chat_id, StreamEvent::Reasoning { text: text.clone() });
                // Reasoning is echoed back to the model on the next round, so it
                // joins the context the meter counts.
                self.add_pending(text.chars().count() as u64);
                self.persist();
            }
            EngineEvent::ToolStarted {
                id,
                name,
                arguments,
                machine,
                title,
            } => {
                self.persist();
                self.calls
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .push(ToolCallRecord {
                        id: id.clone(),
                        name: name.clone(),
                        arguments: arguments_text(&arguments),
                    });
                turn::emit(
                    &self.state,
                    &self.chat_id,
                    StreamEvent::Tool {
                        id,
                        name,
                        arguments: arguments_text(&arguments),
                        machine,
                    },
                );
                // The script's own name is what the line under the conversation
                // says until the script names a step of its own. It replaces
                // `Thinking` for the rest of the run, and survives the script
                // so the next round does not go blank either.
                turn::emit(
                    &self.state,
                    &self.chat_id,
                    StreamEvent::Note {
                        text: Some(title),
                    },
                );
            }
            EngineEvent::ToolFinished { id, output, ok, .. } => {
                // A script's result is the next model round's input too, and it
                // joins the base now so the next round's reported input does not
                // count it twice.
                self.fold_pending(output.chars().count() as u64);
                self.persist();
                turn::emit(
                    &self.state,
                    &self.chat_id,
                    StreamEvent::ToolDone {
                        id,
                        output,
                        is_error: !ok,
                    },
                );
                turn::emit(
                    &self.state,
                    &self.chat_id,
                    StreamEvent::Activity { label: None },
                );
            }
            EngineEvent::Usage(usage) => {
                // The provider's own count of this round's request is the true
                // size of the context so far: the estimate is replaced by it.
                self.settle_context(usage.input_tokens);
            }
            EngineEvent::Round { messages, fresh } => {
                self.checkpoint(&messages, fresh);
            }
        }
    }
}

/// What a running turn checks between model rounds: whether the context has
/// reached the automatic fold point (and, if so, compacting it before the next
/// request is built), and whether the near-threshold reminder should ride on
/// the next request.
struct AutoRound {
    state: Arc<AppState>,
    chat_id: String,
    sink: Arc<EngineSink>,
    cancel: CancelToken,
    reminder: Mutex<crate::compact::ReminderState>,
    /// How many requests this turn has already started. The first request was
    /// checked by the turn-start path before the placeholder existed.
    rounds: AtomicUsize,
}

impl AutoRound {
    async fn prepare(&self) -> RoundUpdate {
        let rules = self.state.compact_rules(&self.chat_id);
        self.sink.set_rules(rules);
        let round = self.rounds.fetch_add(1, Ordering::SeqCst);
        if round > 0 && rules.enabled && !self.cancel.is_cancelled() {
            let Ok(chat) = self.state.store.load(&self.chat_id) else {
                return RoundUpdate::default();
            };
            let used = self.sink.used_tokens();
            if crate::compact::wanted_at(&chat, &rules, used).is_some() {
                match self.compact(&chat, &rules, used).await {
                    Ok(true) => {
                        self.reminder
                            .lock()
                            .unwrap_or_else(|error| error.into_inner())
                            .reset();
                        return RoundUpdate {
                            reload: true,
                            trailing: None,
                        };
                    }
                    Ok(false) => {}
                    Err(error) => {
                        eprintln!("hook: automatic compaction failed: {error}");
                        turn::emit(
                            &self.state,
                            &self.chat_id,
                            StreamEvent::Note {
                                text: Some(one_line(
                                    &format!("Automatic compaction failed: {error}"),
                                    240,
                                )),
                            },
                        );
                    }
                }
            }
        }
        if self.cancel.is_cancelled() {
            return RoundUpdate::default();
        }
        let trailing = self.reminder_message(&rules);
        RoundUpdate {
            reload: false,
            trailing,
        }
    }

    async fn compact(
        &self,
        chat: &Chat,
        rules: &crate::compact::Rules,
        used: u64,
    ) -> Result<bool, String> {
        let target = self
            .state
            .target_for(&self.chat_id)
            .ok_or_else(|| "No model endpoint is available for this conversation.".to_string())?;
        let message_id = chat
            .messages
            .iter()
            .rev()
            .find(|message| message.role == "user")
            .map(|message| message.id.clone());
        crate::compact::run(
            &self.state,
            &self.chat_id,
            &target.cfg,
            rules,
            &target.token,
            target.byok,
            message_id,
            None,
            false,
            Some(used),
            false,
            self.cancel.clone(),
        )
        .await
    }

    fn reminder_message(&self, rules: &crate::compact::Rules) -> Option<EngineMessage> {
        let used = self.sink.used_tokens();
        let text = {
            let mut reminder = self
                .reminder
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            reminder.check(rules, used)?
        };
        let role = turn::trailing_role(&self.state, &self.state.cfg);
        Some(if role == "user" {
            EngineMessage::user(text)
        } else {
            EngineMessage::system(text)
        })
    }
}

struct EngineHost {
    state: Arc<AppState>,
    chat_id: String,
    user_initiated: bool,
    /// True when this process is driving the chat the script was started for.
    /// A relayed `code.run` on another machine is not; see `subagents::finish`.
    parent_owned: bool,
    /// The turn's own Stop token: the legacy tool dispatcher (`ask`) follows
    /// it, and it ends the turn's model stream.
    cancel: CancelToken,
    /// The stop signal of this execution: local calls follow it, and it is what
    /// a job's stop cancels. A fresh one per script, made in `for_execution`.
    stop: Cancellation,
    context: HostContext,
    images: Mutex<Vec<HostImage>>,
    deadline: Mutex<Option<Instant>>,
    /// Set when a call folded this conversation. The engine reads it after each
    /// execution and rebuilds its history; see `Host::take_rewrite`.
    ///
    /// Shared with every per-execution host, because a script's calls run
    /// through that host while the engine reads the flag from this one.
    rewritten: Arc<std::sync::atomic::AtomicBool>,
    /// The sink the turn this host serves writes through, when it has one: a
    /// question the reader is asked cuts the round in two, and only the sink
    /// knows what the round has produced so far.
    sink: Option<Arc<EngineSink>>,
    /// Ids of messages this turn wrote between its rows while it ran — a
    /// picture it showed, a question it asked — shared with the sink so the
    /// next checkpoint puts them after the rows completed by then.
    mid_turn: Arc<Mutex<Vec<String>>>,
    /// Where this host's `cleanup.*` calls go: the local board for a script on
    /// the machine running the turn, the relay to that machine for a script on
    /// another one, or a refusal for cleanup code itself.
    cleanup: crate::cleanup::Route,
}

impl EngineHost {
    fn new(
        state: Arc<AppState>,
        chat_id: String,
        user_initiated: bool,
        cancel: CancelToken,
        parent_owned: bool,
        mid_turn: Arc<Mutex<Vec<String>>>,
        cleanup: crate::cleanup::Route,
    ) -> Self {
        let machine = local_machine_name(&state);
        Self {
            state,
            chat_id,
            user_initiated,
            parent_owned,
            cancel,
            stop: Cancellation::new(),
            context: HostContext {
                machine,
                platform: std::env::consts::OS.into(),
                directory: None,
            },
            images: Mutex::new(Vec::new()),
            deadline: Mutex::new(None),
            rewritten: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            mid_turn,
            sink: None,
            cleanup,
        }
    }

    /// Give the host the sink of the turn it serves, so an ask can cut the
    /// round that is running before the card is written.
    fn with_sink(mut self, sink: Arc<EngineSink>) -> Self {
        self.sink = Some(sink);
        self
    }

    /// Runs one filesystem, shell or cwd call on the Hook app on this computer.
    ///
    /// Hook Browser's host keeps no project folder of its own
    /// (`Capabilities::browser`), so `fs`, `shell` and `cwd` belong to the Hook
    /// app on the same machine. Only the one call is sent there — as a one-line
    /// script over the relay's `code.run`, the transport a script for another
    /// machine already takes, which an older Hook app on this computer answers
    /// too. The script itself stays here: its chat-level calls (`set_title`,
    /// `progress.note`) and the browser's tools are this process's, and the
    /// conversation this turn is answering exists in this process's store. With
    /// no app running the call is refused the way it always was.
    fn forward_local_tool(&self, path: &str, args: &Value) -> Result<Value, HostError> {
        let no_folder = || {
            HostError::unavailable(
                "This machine has no project folder. Run this script on a computer.",
            )
            .at(path)
        };
        let view = self.state.relay.view();
        let host_online = view.devices.iter().any(|device| {
            device.id == view.self_id
                && device.can_host
                && device.host_online
                && device.remote_allowed
        });
        if !host_online {
            return Err(no_folder());
        }
        if let Some(label) = crate::local_tools::activity(path, args) {
            turn::emit(
                &self.state,
                &self.chat_id,
                StreamEvent::Activity {
                    label: Some(label),
                },
            );
        }
        let request = RunRequest {
            code: forward_script(path, args),
            functions: crate::api::paths(),
            limits: hook_code::Limits {
                // The relay's RPC budget, not the model's timeout: this is one
                // call inside a script that still has the rest of its time.
                timeout: Duration::from_millis(50_000),
                max_output_bytes: self.state.cfg.engine.max_output_bytes,
                max_output_lines: self.state.cfg.engine.max_output_lines,
                memory_bytes: self.state.cfg.engine.memory_bytes,
                stack_bytes: self.state.cfg.engine.stack_bytes,
                max_host_calls: 8,
            },
            cancel: hook_code::Cancellation::new(),
        };
        // The forwarded call follows this execution's own stop, not the turn's:
        // a script that became a background job keeps running after Stop.
        let execution_stop = self.stop.clone();
        let stop = request.cancel.clone();
        let watcher = crate::rt::spawn(async move {
            loop {
                if execution_stop.is_cancelled() {
                    stop.cancel();
                    return;
                }
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        });
        // A forwarded single call is not part of a turn's origin: no cleanup
        // can be registered through it.
        let (params, wait) = machines::code_run_params(
            &self.chat_id,
            self.user_initiated,
            &request,
            &machines::CodeRunRoute::default(),
        );
        let answer = crate::rt::handle()
            .block_on(self.state.relay.rpc(&view.self_id, "code.run", params, wait))
            .map_err(|failure| RelayFailure {
                code: failure.code,
                message: failure.message,
            });
        watcher.abort();
        forward_reply(path, machines::execution_from_reply(answer))
    }
}

impl Host for EngineHost {
    fn call(&self, path: &str, args: &Value) -> Result<Value, HostError> {
        // The turn's status line belongs to the conversation, not to any
        // machine: it needs no capability, and a phone answers it as a desktop
        // does. A script says what it is doing in its own words and the line
        // keeps them until the next note or the end of the turn.
        if path == "progress.note" {
            let text = args.get("text").and_then(Value::as_str).unwrap_or_default();
            let note = one_line(text, 160);
            if note.is_empty() {
                return Err(HostError::failed(
                    "`text` is required: one short line saying what the script is doing, e.g. \"Reading the failing test\".",
                )
                .at(path));
            }
            turn::emit(
                &self.state,
                &self.chat_id,
                StreamEvent::Note {
                    text: Some(note.clone()),
                },
            );
            return Ok(json!({ "note": note }));
        }

        // The conversation's own context, not any machine's. `context.compact` is
        // the agent folding itself: it writes the same hidden marker a turn-boundary
        // compaction writes, using the summary the agent wrote, and tells the
        // engine to rebuild its history from what is now stored.
        if path == "context.compact" {
            let Some(summary) = args.get("summary").and_then(Value::as_str) else {
                return Err(HostError::invalid(
                    "`summary` is required: what this conversation must keep after the fold.",
                )
                .at(path));
            };
            if !self.state.compact_preferences().self_compact.unwrap_or(true) {
                return Err(HostError::denied(
                    "Folding the conversation from inside it is turned off in Settings. Carry on; the conversation is folded between turns when it gets long.",
                )
                .at(path));
            }
            // The round that asked for the fold is cut into its own row first:
            // the thought that decided to compact and the work before it stay
            // in the chat as the history the summary replaces, and the marker
            // goes right after that row.
            let asked = self.sink.as_ref().and_then(|sink| sink.cut_round());
            crate::compact::apply(&self.state, &self.chat_id, summary, asked.as_deref())
                .map_err(|error| HostError::invalid(error).at(path))?;
            self.rewritten
                .store(true, std::sync::atomic::Ordering::SeqCst);
            return Ok(json!({
                "compacted": true,
                "note": "The conversation is folded into your summary, and this run continues from it. What you folded is still stored: `chats.read` on this conversation returns it."
            }));
        }

        // Background jobs of this conversation are the conversation's own, not a
        // machine's: a script running anywhere reaches its chat's jobs.
        if path.starts_with("jobs.") {
            return crate::jobs::call(&self.state, &self.chat_id, path, args, &self.stop)
                .map_err(|error| error.at(path));
        }

        // Cleanup steps are the conversation's own too: a script on another
        // machine has them recorded on the machine running the turn, over the
        // relay, and cleanup code itself may not register more cleanup.
        if path.starts_with("cleanup.") {
            return crate::cleanup::host_call(
                &self.state,
                &self.chat_id,
                &self.cleanup,
                &self.context.machine,
                self.user_initiated,
                path,
                args,
            );
        }

        // Extension tools and API documentation are model-level functions.
        if path == "api.search" {
            return crate::extensions::api_search(&self.state, args)
                .map_err(|error| HostError::failed(error).at(path));
        }
        if path == "api.read" {
            return crate::extensions::api_read(&self.state, args)
                .map_err(|error| HostError::failed(error).at(path));
        }
        if path == "extensions.list" {
            return Ok(json!({ "extensions": self.state.extensions.list() }));
        }
        if path == "extensions.install" {
            if !self.user_initiated {
                return Err(HostError::denied(
                    "Extensions can only be installed in response to something the user asked. Report this update, or wait for their next message.",
                )
                .at(path));
            }
            let raw = args.get("path").and_then(Value::as_str).unwrap_or_default().trim();
            if raw.is_empty() {
                return Err(HostError::invalid(
                    "extensions.install needs a path to an extension folder or .zip.",
                )
                .at(path));
            }
            let source = std::path::Path::new(raw);
            let source = if source.is_absolute() {
                source.to_path_buf()
            } else {
                self.state.settings.default_cwd(&self.chat_id).join(source)
            };
            let mut view = self
                .state
                .extensions
                .install(&source.to_string_lossy())
                .map_err(|error| HostError::failed(error).at(path))?;
            let enable = args.get("enable").and_then(Value::as_bool).unwrap_or(false);
            let mut load_error = None;
            if enable {
                if let Err(error) = self.state.extensions.set_enabled(&view.id, true) {
                    load_error = Some(error);
                }
                if let Some(updated) = self
                    .state
                    .extensions
                    .list()
                    .into_iter()
                    .find(|extension| extension.id == view.id)
                {
                    view = updated;
                }
            }
            let enabled = view.enabled;
            let note = if load_error.is_some() {
                "Installed, but it did not load cleanly. Read error, fix the extension, then call extensions.set_enabled({ id, enabled: true }) to reload."
            } else if enabled {
                "Installed and enabled. Its tools are searchable with api.search and callable through extensions.call."
            } else {
                "Installed but disabled. Review permissions and warnings, then call extensions.set_enabled({ id, enabled: true }) to load it."
            };
            return Ok(json!({
                "extension": view,
                "enabled": enabled,
                "error": load_error,
                "note": note,
            }));
        }
        if path == "extensions.set_enabled" {
            if !self.user_initiated {
                return Err(HostError::denied(
                    "Extensions can only be enabled, disabled or reloaded in response to something the user asked. Report this update, or wait for their next message.",
                )
                .at(path));
            }
            let id = args.get("id").and_then(Value::as_str).unwrap_or_default().trim();
            if id.is_empty() {
                return Err(HostError::invalid("extensions.set_enabled needs an id.").at(path));
            }
            let Some(enabled) = args.get("enabled").and_then(Value::as_bool) else {
                return Err(HostError::invalid(
                    "extensions.set_enabled needs enabled: true or false.",
                )
                .at(path));
            };
            self.state
                .extensions
                .set_enabled(id, enabled)
                .map_err(|error| HostError::failed(error).at(path))?;
            let view = self
                .state
                .extensions
                .list()
                .into_iter()
                .find(|extension| extension.id == id)
                .ok_or_else(|| HostError::failed("The extension disappeared after the update.").at(path))?;
            return Ok(json!({
                "extension": view,
                "note": if enabled {
                    "Enabled and loaded. Its tools are searchable with api.search and callable through extensions.call."
                } else {
                    "Disabled. Its tools, commands and hooks are stopped; its files and settings are kept."
                }
            }));
        }
        if path == "extensions.remove" {
            if !self.user_initiated {
                return Err(HostError::denied(
                    "Extensions can only be removed in response to something the user asked. Report this update, or wait for their next message.",
                )
                .at(path));
            }
            let id = args.get("id").and_then(Value::as_str).unwrap_or_default().trim();
            if id.is_empty() {
                return Err(HostError::invalid("extensions.remove needs an id.").at(path));
            }
            self.state
                .extensions
                .remove(id)
                .map_err(|error| HostError::failed(error).at(path))?;
            return Ok(json!({
                "removed": id,
                "note": "The extension, its installed files, saved settings and storage are gone."
            }));
        }
        if path == "extensions.call" {
            let extension = args.get("extension").and_then(Value::as_str).unwrap_or_default();
            let tool = args.get("tool").and_then(Value::as_str).unwrap_or_default();
            let input = args.get("input").cloned().unwrap_or_else(|| json!({}));
            if extension.is_empty() || tool.is_empty() {
                return Err(HostError::invalid(
                    "extensions.call needs { \"extension\": \"...\", \"tool\": \"...\", \"input\": {...} }.",
                )
                .at(path));
            }
            return self
                .state
                .extensions
                .call_tool(extension, tool, &input, &self.chat_id, self.user_initiated)
                .map_err(|error| HostError::failed(error).at(path));
        }

        // tool.before sees the named function and its arguments before any
        // filesystem, shell or Hook tool runs. A hook may block or replace the
        // arguments; hooks belong to installed extensions and run in their own
        // sandbox with their own permissions.
        let hooked_args = if matches!(path, "progress.note" | "context.compact" | "ask" | "no_update") {
            args.clone()
        } else {
            match self
                .state
                .extensions
                .run_tool_before(path, args, &self.chat_id, self.user_initiated)
            {
                Ok(next) => next,
                Err(reason) => {
                    return Err(HostError::denied(reason)
                        .with_code("blocked_by_extension")
                        .at(path))
                }
            }
        };
        let args = &hooked_args;

        // The filesystem, the shell and the working directory are this
        // machine's. They are checked before the tool dispatcher because they
        // have no entry in it: the code runtime is what replaced it.
        if crate::local_tools::handles(path) {
            let result = if self.state.capabilities.projects {
                if let Some(label) = crate::local_tools::activity(path, args) {
                    turn::emit(
                        &self.state,
                        &self.chat_id,
                        StreamEvent::Activity {
                            label: Some(label),
                        },
                    );
                }
                let deadline = *self
                    .deadline
                    .lock()
                    .unwrap_or_else(|error| error.into_inner());
                crate::local_tools::execute(
                    &self.state,
                    &self.chat_id,
                    path,
                    args,
                    &self.stop,
                    deadline,
                )
                .map_err(|error| HostError::failed(error).at(path))
            } else {
                // Hook Browser's host has no project folder of its own: the
                // call goes to the Hook app on the same computer, one call at a
                // time, and is refused when no app is running there.
                self.forward_local_tool(path, args)
            };
            let after = self.state.extensions.run_tool_after(
                path,
                args,
                result.as_ref().map(|value| value.clone()).map_err(|error| error.message.clone()),
                &self.chat_id,
                self.user_initiated,
            );
            return match result {
                Ok(_) => after.map_err(|error| HostError::failed(error).at(path)),
                Err(error) => Err(error),
            };
        }

        // Sub-agents are conversations, not tools of the old dispatcher. The
        // parent is the chat this sandbox was started for; the child is a new
        // chat with its own engine turn.
        if path.starts_with("agents.") {
            return crate::subagents::call(
                &self.state,
                &self.chat_id,
                path,
                args,
                self.user_initiated,
                self.parent_owned,
            )
            .map_err(|error| error.at(path));
        }

        let Some(tool) = crate::api::tool_for_path(path) else {
            return Err(HostError::unavailable(format!(
                "`{path}` is not part of this build's API. Call a function from the declaration."
            )));
        };

        if tool == "remember" || tool == "forget" {
            if !turn::memory_on(&self.state.settings, &self.state.cfg) {
                return Err(HostError::denied(
                    "Memory is turned off in Settings, so nothing can be remembered or forgotten.",
                ));
            }
            if !self.user_initiated {
                return Err(HostError::denied(
                    "Memory is only written from something the user said. Answer this update, or wait for their next message.",
                ));
            }
        }
        if !self.user_initiated && (tool == "start_coding_agent" || tool == "steer_agent") {
            return Err(HostError::denied(
                "Coding work can only start or change because the user asked for it. Report this update, or wait for their next message.",
            ));
        }

        // The API does not give a function a `machine` of its own: the whole
        // script runs on the one named on `execute_code`. The dispatcher still
        // speaks the old per-tool shape, so the execution's machine is put back
        // here, where the caller cannot see it and cannot disagree with it.
        let mut local_args = args.clone();
        if let Some(object) = local_args.as_object_mut() {
            object.insert(
                "machine".into(),
                Value::String(self.context.machine.clone()),
            );
        }
        let arguments = serde_json::to_string(&local_args).unwrap_or_else(|_| "{}".into());

        // A rename is a change to the stored chat, not a tool the dispatcher
        // knows: it is applied through the store so a turn that later writes
        // the chat back cannot undo it.
        if tool == "set_title" {
            let answer = turn::title_tool_in_store(&self.state, &self.chat_id, &arguments);
            let value = serde_json::from_str::<Value>(&answer)
                .unwrap_or_else(|_| Value::String(answer));
            if let Some(error) = value.get("error").and_then(Value::as_str) {
                return Err(HostError::failed(error.to_string()).at(path));
            }
            return Ok(value);
        }

        if let Some(label) = turn::activity_label(&tool, &arguments) {
            turn::emit(
                &self.state,
                &self.chat_id,
                StreamEvent::Activity {
                    label: Some(label),
                },
            );
        }

        // The reader is about to be asked something. Cut the round here: the
        // thoughts and the script that asked become the rows they will be, so
        // the card stands under them and the reply that follows the answer
        // streams below the card.
        if tool == crate::question::TOOL {
            if let Some(sink) = &self.sink {
                sink.cut_round();
            }
        }

        let state = self.state.clone();
        let chat_id = self.chat_id.clone();
        let cancel = self.cancel.clone();
        let user_initiated = self.user_initiated;
        // The script's deadline, so a question the script is waiting on ends
        // with the script instead of outliving it.
        let deadline = *self
            .deadline
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let record = ToolCallRecord {
            id: "code".into(),
            name: tool,
            arguments,
        };

        // The sandbox runs on its own thread, so blocking here does not block
        // the runtime that answers the call. `run_tool` is the one dispatcher
        // the old loop uses, so a function keeps exactly its current behaviour.
        let outcome = crate::rt::handle().block_on(async move {
            turn::run_tool(
                &state,
                &chat_id,
                &record,
                user_initiated,
                &cancel,
                deadline,
            )
            .await
        });

        // A question the turn asked is a message the reader saw while the turn
        // ran: it belongs between the rows of the round that asked and the
        // rows of the round that follows the answer.
        if path == "ask" {
            if let Ok(chat) = self.state.store.load(&self.chat_id) {
                if let Some(asked) = chat
                    .messages
                    .iter()
                    .rev()
                    .find(|message| message.role == crate::question::ROLE)
                {
                    let mut mid = self
                        .mid_turn
                        .lock()
                        .unwrap_or_else(|error| error.into_inner());
                    if !mid.contains(&asked.id) {
                        mid.push(asked.id.clone());
                    }
                }
            }
        }

        for attachment in outcome.images {
            if let Ok(data_url) = self.state.store.read_image(&self.chat_id, &attachment.id) {
                self.images
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .push(HostImage {
                        data_url,
                        caption: String::new(),
                    });
            }
        }
        if let Some((caption, attachments)) = &outcome.picture {
            // The user sees the picture, not just the model: it becomes an
            // ordinary `picture` message in the transcript, the same one the
            // old loop writes. The engine still gets a user frame for the
            // current turn, so the model sees it right after the tool result.
            // It goes before the placeholder the turn is answering into, and
            // the sink puts it after the rows produced by that moment.
            let mut message = StoredMessage::new("picture", caption, "complete");
            message.attachments = attachments.clone();
            let id = message.id.clone();
            let shown = self.state.store.update(&self.chat_id, |chat| {
                turn::push_mid_turn(chat, message, true);
                chat.meta.updated_at = now_ms();
            });
            if shown.is_ok() {
                self.mid_turn
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .push(id);
            }
        }
        if let Some((caption, attachments)) = outcome.picture {
            for attachment in attachments {
                if let Ok(data_url) = self.state.store.read_image(&self.chat_id, &attachment.id) {
                    self.images
                        .lock()
                        .unwrap_or_else(|error| error.into_inner())
                        .push(HostImage {
                            data_url,
                            caption: caption.clone(),
                        });
                }
            }
        }

        let value = serde_json::from_str::<Value>(&outcome.text)
            .unwrap_or_else(|_| Value::String(outcome.text));
        // A host call that ended because the script's deadline passed carries
        // `code: "timeout"`: the sandbox needs it to keep the call's own words
        // (a question left unanswered) in the timeout it reports.
        let timed_out = value.get("code").and_then(Value::as_str) == Some("timeout");
        let result = if let Some(error) = value.get("error").and_then(Value::as_str) {
            Err(error.to_string())
        } else {
            Ok(value)
        };
        let after = self
            .state
            .extensions
            .run_tool_after(path, args, result, &self.chat_id, self.user_initiated);
        match after {
            Ok(value) => Ok(value),
            Err(error) => {
                let failure = HostError::failed(error).at(path);
                Err(if timed_out {
                    failure.with_code("timeout")
                } else {
                    failure
                })
            }
        }
    }

    fn context(&self) -> HostContext {
        // The directory can change during a turn (`cwd.set`), so it is read
        // when the tag is written, not when the turn starts. The machine does
        // not change.
        let mut context = self.context.clone();
        context.directory = Some(
            self.state
                .settings
                .default_cwd(&self.chat_id)
                .to_string_lossy()
                .to_string(),
        );
        context
    }

    fn take_images(&self) -> Vec<HostImage> {
        std::mem::take(
            &mut *self
                .images
                .lock()
                .unwrap_or_else(|error| error.into_inner()),
        )
    }

    fn take_rewrite(&self) -> bool {
        self.rewritten
            .swap(false, std::sync::atomic::Ordering::SeqCst)
    }

    fn set_deadline(&self, deadline: Instant) {
        *self
            .deadline
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(deadline);
    }

    fn supports_background(&self) -> bool {
        true
    }

    /// A host for one script: its own stop signal, pictures and deadline.
    ///
    /// The rewrite flag is shared with this host rather than fresh: the script
    /// calls `context.compact` through the per-execution host, and the engine
    /// reads the flag on the host it was handed. A flag of its own would let a
    /// fold write its marker and still leave the engine holding the context it
    /// replaced.
    fn for_execution(&self, stop: &Cancellation) -> Option<Arc<dyn Host>> {
        Some(Arc::new(EngineHost {
            state: self.state.clone(),
            chat_id: self.chat_id.clone(),
            user_initiated: self.user_initiated,
            parent_owned: self.parent_owned,
            cancel: self.cancel.clone(),
            stop: stop.clone(),
            context: self.context.clone(),
            images: Mutex::new(Vec::new()),
            deadline: Mutex::new(None),
            rewritten: self.rewritten.clone(),
            sink: self.sink.clone(),
            mid_turn: self.mid_turn.clone(),
            cleanup: self.cleanup.clone(),
        }))
    }

    fn background(
        &self,
        spec: hook_code::BackgroundSpec,
        run: hook_code::ExecutionFuture,
        stop: Cancellation,
    ) -> Result<String, HostError> {
        let context = self.context();
        Ok(crate::jobs::start(
            &self.state,
            self.chat_id.clone(),
            spec,
            run,
            stop,
            context,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_tool_pair_and_a_reasoning_field_survive_the_conversion() {
        let mut call = StoredMessage::new("assistant", "Looking.", "complete");
        call.tool_calls = Some(vec![ToolCallRecord {
            id: "call_1".into(),
            name: "projects.list".into(),
            arguments: "{}".into(),
        }]);
        call.reasoning = Some("because".into());
        call.reasoning_field = Some("reasoning_content".into());
        let mut tool = StoredMessage::new("tool", "{\"projects\":[]}", "complete");
        tool.tool_call_id = Some("call_1".into());

        let engine_messages = vec![
            EngineMessage::user("hi"),
            assistant_message(&call, vec![ToolCall {
                id: "call_1".into(),
                name: "projects.list".into(),
                arguments: json!({}),
            }])
            .unwrap(),
            EngineMessage::tool_result("call_1", "{\"projects\":[]}", false),
        ];

        let history = provider_history("SYSTEM", &engine_messages, &ReasoningEcho::Auto, true);
        assert_eq!(history[0]["role"], "system");
        assert_eq!(history[1]["content"], "hi");
        assert_eq!(history[2]["tool_calls"][0]["id"], "call_1");
        assert_eq!(history[2]["reasoning_content"], "because");
        assert_eq!(history[3]["tool_call_id"], "call_1");
    }

    #[test]
    fn a_checkpoint_keeps_the_rows_it_showed_and_takes_over_the_placeholder() {
        let mut book = RoundBook {
            rows: Vec::new(),
            owned: vec!["placeholder".into()],
            live: "placeholder".into(),
            marks: Vec::new(),
        };
        // The first round's two messages: the streamed placeholder becomes the
        // message the model wrote, and the tool result gets a row of its own.
        let first = assign_rows(&mut book, 2);
        assert_eq!(first[0], "placeholder");
        assert_ne!(first[1], "placeholder");
        assert_eq!(book.owned.len(), 2, "the placeholder and the new result row");
        // The checkpoint then puts a fresh streaming placeholder after the rows.
        book.live = "placeholder-2".into();
        book.owned.push(book.live.clone());
        // The second round reuses the ids already handed out — the message it
        // streamed into, and the round before it — and adds its own after.
        let second = assign_rows(&mut book, 4);
        assert_eq!(&second[..2], &first[..]);
        assert_eq!(second[0], "placeholder");
        assert_eq!(second[1], first[1]);
        assert_eq!(second[2], "placeholder-2");
        assert_ne!(second[3], "placeholder-2");
        assert_eq!(book.owned.len(), 4);
    }

    #[test]
    fn a_user_message_says_which_device_sent_it() {
        let mut chat = Chat::new();
        let mut user = StoredMessage::new("user", "hello", "complete");
        user.origin = Some("Hook on Ben's laptop".into());
        chat.messages.push(user);

        let messages = engine_history(&chat, "", false, &HashSet::new(), &|_| None);
        assert_eq!(messages.len(), 1);
        assert!(
            messages[0]
                .content
                .contains("[Sent from Hook on Ben's laptop]"),
            "{}",
            messages[0].content
        );
    }

    #[test]
    fn a_pointed_at_path_travels_with_the_message_that_has_it() {
        let mut chat = Chat::new();
        let mut user = StoredMessage::new("user", "look here", "complete");
        user.paths = vec![
            crate::store::MessagePath {
                path: r"C:\Hook\AGENTS.md".into(),
                kind: crate::store::PathKind::File,
            },
            crate::store::MessagePath {
                path: r"C:\Hook\apps\chat".into(),
                kind: crate::store::PathKind::Folder,
            },
        ];
        chat.messages.push(user);

        let messages = engine_history(&chat, "", false, &HashSet::new(), &|_| None);
        let content = &messages[0].content;
        assert!(content.starts_with("look here"), "{content}");
        assert!(content.contains("[Pointed at]"), "{content}");
        assert!(content.contains(r"- file: C:\Hook\AGENTS.md"), "{content}");
        assert!(content.contains(r"- folder: C:\Hook\apps\chat"), "{content}");
        // The stored message is what the person typed: the thread and Edit see
        // the words, never the block the model was handed.
        assert_eq!(chat.messages[0].content, "look here");
    }

    #[test]
    fn a_tool_payload_is_json_not_a_quoted_string() {
        assert_eq!(arguments_text(&json!({"path": "x"})), "{\"path\":\"x\"}");
    }

    #[test]
    fn a_status_note_is_one_bounded_line() {
        assert_eq!(one_line("  Reading\n the   test ", 160), "Reading the test");
        let long = "a".repeat(400);
        let clipped = one_line(&long, 160);
        assert_eq!(clipped.chars().count(), 160);
        assert!(clipped.ends_with('…'));
    }

    /// A message written under a chosen id, for the ordering tests below: the
    /// id is what the turn wrote the row under.
    fn row(id: &str, role: &str) -> StoredMessage {
        let mut message = StoredMessage::new(role, id, "complete");
        message.id = id.into();
        message
    }

    fn ids(chat: &Chat) -> Vec<&str> {
        chat.messages
            .iter()
            .map(|message| message.id.as_str())
            .collect()
    }

    fn owned(ids: &[&str]) -> HashSet<String> {
        ids.iter().map(|id| id.to_string()).collect()
    }

    #[test]
    fn a_picture_shown_mid_turn_stays_between_the_rounds_it_fell_between() {
        let mut chat = Chat::new();
        chat.messages.push(row("user", "user"));
        let mut placeholder = row("placeholder", "assistant");
        placeholder.status = "streaming".into();
        chat.messages.push(placeholder);
        // The round showed a picture: it stands after the placeholder (which
        // still holds the round's own rows), where the reader saw it.
        turn::push_mid_turn(&mut chat, row("picture", "picture"), true);
        assert_eq!(ids(&chat), vec!["user", "placeholder", "picture"]);

        // The checkpoint after that round puts the picture after the rows the
        // round produced.
        let mut marks = Vec::new();
        let set = owned(&["placeholder", "row-1", "row-2", "placeholder-2"]);
        restore_turn(
            &mut chat,
            &set,
            vec![row("row-1", "assistant"), row("row-2", "tool")],
            &mut marks,
            &["picture".into()],
            "placeholder",
            Some(row("placeholder-2", "assistant")),
            Some("user"),
        );
        assert_eq!(
            ids(&chat),
            vec!["user", "row-1", "row-2", "picture", "placeholder-2"]
        );
        assert_eq!(marks, vec![(2usize, "picture".to_string())]);

        // The next round asked a question and waited on the answer: the card
        // and the picture both keep their place as more rows arrive.
        chat.messages.last_mut().expect("the placeholder").status = "streaming".into();
        // A question cuts its round before the card is written, so the
        // placeholder it sees is the fresh slot the reply streams into and the
        // card goes before it.
        turn::push_mid_turn(&mut chat, row("question", "question"), false);
        assert_eq!(
            ids(&chat),
            vec![
                "user",
                "row-1",
                "row-2",
                "picture",
                "question",
                "placeholder-2"
            ]
        );
        let set = owned(&[
            "placeholder",
            "row-1",
            "row-2",
            "row-3",
            "placeholder-2",
            "placeholder-3",
        ]);
        restore_turn(
            &mut chat,
            &set,
            vec![
                row("row-1", "assistant"),
                row("row-2", "tool"),
                row("row-3", "tool"),
            ],
            &mut marks,
            &["question".into()],
            "placeholder-2",
            Some(row("placeholder-3", "assistant")),
            Some("user"),
        );
        assert_eq!(
            ids(&chat),
            vec![
                "user",
                "row-1",
                "row-2",
                "picture",
                "row-3",
                "question",
                "placeholder-3"
            ]
        );

        // The finished turn keeps the same order, with the answer under the
        // question.
        let set = owned(&[
            "row-1",
            "row-2",
            "row-3",
            "row-4",
            "placeholder-3",
        ]);
        restore_turn(
            &mut chat,
            &set,
            vec![
                row("row-1", "assistant"),
                row("row-2", "tool"),
                row("row-3", "tool"),
                row("row-4", "assistant"),
            ],
            &mut marks,
            &[],
            "placeholder-3",
            None,
            Some("user"),
        );
        assert_eq!(
            ids(&chat),
            vec![
                "user",
                "row-1",
                "row-2",
                "picture",
                "row-3",
                "question",
                "row-4"
            ]
        );
    }

    #[test]
    fn a_fold_keeps_what_arrived_between_the_rows_it_took_back() {
        let mut chat = Chat::new();
        chat.messages.push(row("earlier", "user"));
        chat.messages.push(row("summary", "system"));
        chat.messages.push(row("user", "user"));
        chat.messages.push(row("picture", "picture"));
        chat.messages.push(row("question", "question"));
        chat.messages.push(row("placeholder", "assistant"));
        assert_eq!(
            inside_turn(&chat.messages, Some("user"), "placeholder"),
            vec!["picture".to_string(), "question".to_string()]
        );

        // After the fold nothing of the turn is left before them, so they
        // stand at the start of the next round's rows.
        let mut marks = vec![
            (0usize, "picture".to_string()),
            (0usize, "question".to_string()),
        ];
        restore_turn(
            &mut chat,
            &owned(&["placeholder", "row-1", "placeholder-2"]),
            vec![row("row-1", "assistant")],
            &mut marks,
            &[],
            "placeholder",
            Some(row("placeholder-2", "assistant")),
            Some("user"),
        );
        assert_eq!(
            ids(&chat),
            vec![
                "earlier",
                "summary",
                "user",
                "picture",
                "question",
                "row-1",
                "placeholder-2"
            ]
        );
        assert_eq!(
            marks,
            vec![(0usize, "picture".to_string()), (0usize, "question".to_string())]
        );
    }

    /// A self-fold is anchored right after the row the round that asked was cut
    /// into, so everything the turn did before it stays in the chat as folded
    /// history and the next round's rows stand under the marker.
    #[test]
    fn a_fold_keeps_the_rows_it_folded_and_puts_the_next_round_after_the_marker() {
        let mut chat = Chat::new();
        chat.messages = vec![
            row("user-1", "user"),
            row("row-1", "assistant"),
            row("row-2", "tool"),
            row("asked", "assistant"),
            {
                let mut marker = row("marker", "compaction");
                marker.status = "complete".into();
                marker.content = "the summary".into();
                marker.compaction = Some(crate::store::Compaction {
                    messages: 4,
                    tokens_before: 200_000,
                    tokens_after: 1_000,
                    by: Some("agent".into()),
                });
                marker
            },
            row("picture", "picture"),
        ];
        let mut placeholder = row("placeholder", "assistant");
        placeholder.status = "streaming".into();
        placeholder.content = "wanting to compact before continuing".into();
        placeholder.reasoning = Some("the thought that asked".into());
        chat.messages.push(placeholder);

        let mut anchor = Some("user-1".to_string());
        let mut marks = reanchor_after_fold(&mut chat, "placeholder", &mut anchor, &[]);
        // Every row the turn wrote before the cut is still in the chat, in its
        // order; the placeholder is the same row, emptied for the next round.
        assert_eq!(
            ids(&chat),
            vec![
                "user-1",
                "row-1",
                "row-2",
                "asked",
                "marker",
                "picture",
                "placeholder"
            ]
        );
        assert_eq!(anchor.as_deref(), Some("marker"));
        assert_eq!(marks, vec![(0usize, "picture".to_string())]);
        let live = chat.messages.last().expect("the placeholder");
        assert!(live.content.is_empty());
        assert!(live.reasoning.is_none());
        assert_eq!(live.status, "streaming");

        // The next round's rows are written after the marker, beside what
        // arrived after the cut, and nothing folded is moved or dropped.
        let set = owned(&["placeholder", "row-3", "placeholder-2"]);
        restore_turn(
            &mut chat,
            &set,
            vec![row("row-3", "assistant")],
            &mut marks,
            &[],
            "placeholder",
            Some(row("placeholder-2", "assistant")),
            anchor.as_deref(),
        );
        assert_eq!(
            ids(&chat),
            vec![
                "user-1",
                "row-1",
                "row-2",
                "asked",
                "marker",
                "picture",
                "row-3",
                "placeholder-2"
            ]
        );
    }

    /// An automatic fold can cut before the current turn and keep its rounds
    /// after the marker: re-anchoring must keep those rows in order and put the
    /// next round's rows after them, not drop them as if the agent had folded
    /// the whole turn itself.
    #[test]
    fn an_automatic_fold_keeps_the_turns_kept_rounds_after_the_marker() {
        let mut chat = Chat::new();
        chat.messages = vec![
            row("older", "user"),
            {
                let mut marker = row("marker", "compaction");
                marker.status = "complete".into();
                marker.content = "the summary".into();
                marker
            },
            row("current", "user"),
            row("row-1", "assistant"),
            row("row-2", "tool"),
        ];
        let mut placeholder = row("placeholder", "assistant");
        placeholder.status = "streaming".into();
        chat.messages.push(placeholder);

        let mut anchor = Some("older".to_string());
        let mut marks = reanchor_after_fold(&mut chat, "placeholder", &mut anchor, &[]);
        assert_eq!(anchor.as_deref(), Some("marker"));
        assert_eq!(
            ids(&chat),
            vec!["older", "marker", "current", "row-1", "row-2", "placeholder"]
        );
        assert_eq!(
            marks,
            vec![
                (0usize, "current".to_string()),
                (0usize, "row-1".to_string()),
                (0usize, "row-2".to_string())
            ]
        );

        let set = owned(&["placeholder", "row-3", "placeholder-2"]);
        restore_turn(
            &mut chat,
            &set,
            vec![row("row-3", "assistant")],
            &mut marks,
            &[],
            "placeholder",
            Some(row("placeholder-2", "assistant")),
            anchor.as_deref(),
        );
        assert_eq!(
            ids(&chat),
            vec!["older", "marker", "current", "row-1", "row-2", "row-3", "placeholder-2"]
        );
    }

    #[test]
    fn a_message_that_arrived_without_a_mark_keeps_its_place() {
        let mut chat = Chat::new();
        chat.messages.push(row("user", "user"));
        chat.messages.push(row("row-1", "assistant"));
        // A memory frame another device wrote while the turn ran: nobody told
        // the turn about it, so its place is read from where it stands.
        chat.messages.push(row("frame", "system"));
        chat.messages.push(row("placeholder", "assistant"));
        chat.messages.push(row("queued", "user"));
        let mut marks = Vec::new();
        restore_turn(
            &mut chat,
            &owned(&["row-1", "placeholder", "row-2", "placeholder-2"]),
            vec![row("row-1", "assistant"), row("row-2", "tool")],
            &mut marks,
            &[],
            "placeholder",
            Some(row("placeholder-2", "assistant")),
            Some("user"),
        );
        assert_eq!(
            ids(&chat),
            vec!["user", "row-1", "frame", "row-2", "placeholder-2", "queued"]
        );
        assert_eq!(marks, vec![(1usize, "frame".to_string())]);
    }
}

/// The machine this process is running on, by the same name `machines.list`
/// gives it.
fn local_machine_name(state: &AppState) -> String {
    crate::subagents::local_machine_name(state)
}

/// The hosts a script can be sent to over the relay, as (lowercased machine
/// name, device id): every other machine that is online and accepts work.
///
/// This computer is never in the list, whatever the product: a script named for
/// it runs here, in this process's own runtime, where the conversation's store
/// and the browser's tools are. Hook Browser's host once sent this computer's
/// scripts to the Hook app beside it — and so ran the dock's browser tools on
/// the app's build and looked `set_title` up in the app's store. What the app
/// has that the browser's host does not (its files and its shell) is reached a
/// call at a time instead, by `EngineHost::forward_local_tool`.
fn remote_hosts(view: &crate::relay::RelayView) -> Vec<(String, String)> {
    let mut hosts = Vec::new();
    for device in &view.devices {
        if device.id == view.self_id || !device.can_host || !device.host_online {
            continue;
        }
        hosts.push((device.name.to_ascii_lowercase(), device.id.clone()));
    }
    hosts
}

/// The one-call script a forwarded filesystem or shell call becomes: it calls
/// the same API function on the host that runs it and returns the envelope the
/// host-call boundary reads. JSON in, JSON out — the host's own error, kind
/// included, travels back intact.
fn forward_script(path: &str, args: &Value) -> String {
    let arg_text = serde_json::to_string(args).unwrap_or_else(|_| "{}".into());
    // The arguments travel as a JSON string literal, so no character in them can
    // become script source.
    let quoted = serde_json::to_string(&arg_text).unwrap_or_else(|_| "\"{}\"".into());
    format!(
        "try {{\n  const __args = JSON.parse({quoted});\n  const __value = await {path}(__args);\n  return JSON.stringify({{ ok: true, value: __value === undefined ? null : __value }});\n}} catch (error) {{\n  const __host = error && error.hook ? error.hook : {{ kind: 'failed', message: error && error.message ? error.message : String(error) }};\n  return JSON.stringify({{ ok: false, error: __host }});\n}}"
    )
}

/// What a forwarded call's execution means back at the host-call boundary: the
/// API call's value, or the same error the call would have raised here.
fn forward_reply(path: &str, execution: hook_code::Execution) -> Result<Value, HostError> {
    if let Some(error) = execution.error {
        // The wrapper script itself failed — stopped, timed out at the relay, or
        // the sandbox broke. The API call's own refusal is the envelope below.
        return Err(match error.kind {
            hook_code::ScriptErrorKind::Cancelled => {
                HostError::new(hook_code::HostErrorKind::Cancelled, "the turn was stopped").at(path)
            }
            _ => HostError::unavailable(format!(
                "Hook on this computer did not finish the call: {}",
                error.message
            ))
            .at(path),
        });
    }
    let Some(text) = execution.value.as_ref().and_then(Value::as_str) else {
        return Err(HostError::failed("Hook on this computer sent no answer for the call.").at(path));
    };
    let Ok(envelope) = serde_json::from_str::<Value>(text) else {
        return Err(HostError::failed(
            "Hook on this computer sent an answer the call could not read.",
        )
        .at(path));
    };
    if envelope.get("ok").and_then(Value::as_bool) == Some(true) {
        return Ok(envelope.get("value").cloned().unwrap_or(Value::Null));
    }
    let error = envelope.get("error").cloned().unwrap_or(Value::Null);
    let kind = match error.get("kind").and_then(Value::as_str) {
        Some("invalid") => hook_code::HostErrorKind::Invalid,
        Some("denied") => hook_code::HostErrorKind::Denied,
        Some("unavailable") => hook_code::HostErrorKind::Unavailable,
        Some("cancelled") => hook_code::HostErrorKind::Cancelled,
        _ => hook_code::HostErrorKind::Failed,
    };
    let message = error
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("Hook on this computer refused the call.")
        .to_string();
    let mut out = HostError::new(kind, message).at(path);
    if let Some(code) = error.get("code").and_then(Value::as_str).filter(|code| !code.is_empty()) {
        out = out.with_code(code);
    }
    Err(out)
}

/// The name on `execute_code` chooses the sandbox. The local one is here; a
/// named host is reached over the relay; anything else says so.
struct MachineBook {
    local: String,
    local_runtime: Arc<dyn CodeRuntime>,
    remote: HashMap<String, RemoteCodeRuntime>,
}

impl RuntimeBook for MachineBook {
    fn runtime_for(&self, machine: &str) -> Arc<dyn CodeRuntime> {
        if machine.eq_ignore_ascii_case(&self.local) {
            return self.local_runtime.clone();
        }
        if let Some(runtime) = self.remote.get(&machine.to_ascii_lowercase()) {
            return Arc::new(runtime.clone());
        }
        Arc::new(UnavailableRuntime::new(machines::unavailable_message(machine)))
    }
}

/// This computer's relay, as the shared machine layer asks for it. The request
/// and the mapping back to an execution live in `hook_engine::machines`; only
/// the socket and the clock are here.
struct StateRelay(Arc<AppState>);

#[async_trait]
impl Relay for StateRelay {
    async fn rpc(
        &self,
        host_id: &str,
        method: &str,
        params: Value,
        wait: Duration,
    ) -> Result<Value, RelayFailure> {
        self.0
            .relay
            .rpc(host_id, method, params, wait)
            .await
            .map_err(|failure| RelayFailure {
                code: failure.code,
                message: failure.message,
            })
    }

    async fn stopped(&self, cancel: &Cancellation) {
        loop {
            if cancel.is_cancelled() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
}

/// The host a remote `code.run` uses: this machine, this chat. `cleanup` says
/// where the script's `cleanup.*` calls go — back over the relay to the machine
/// running the turn, or a refusal when there is no turn (an older controller,
/// or a cleanup step itself).
pub(crate) fn remote_host(
    state: Arc<AppState>,
    chat_id: String,
    user_initiated: bool,
    cleanup: crate::cleanup::Route,
) -> Arc<dyn Host> {
    Arc::new(EngineHost::new(
        state,
        chat_id,
        user_initiated,
        CancelToken::new(),
        false,
        Arc::new(Mutex::new(Vec::new())),
        cleanup,
    ))
}

/// The sandbox a script runs in when it runs in this process: the browser's
/// own page on Hook Browser's host (`browser_run.rs`, the same
/// `@hook/sandbox` Hook Web runs, with every API call answered back here), and
/// QuickJS everywhere else. Shared with the cleanup runner so a cleanup step
/// runs in the same sandbox the script that registered it did.
pub(crate) fn local_runtime(state: &AppState) -> Arc<dyn CodeRuntime> {
    if state.capabilities.browser {
        Arc::new(crate::browser_run::BrowserRuntime::new(
            state.browser.clone(),
            Arc::new(hook_code::QuickJsRuntime),
        ))
    } else {
        Arc::new(hook_code::QuickJsRuntime)
    }
}

/// A conversation's turn host on this process, for the cleanup tests: the
/// same host `engine_turn::run` gives a script, with `cleanup.*` landing on
/// this machine's board.
#[cfg(test)]
pub(crate) fn test_turn_host(state: Arc<AppState>, chat_id: &str) -> Arc<dyn Host> {
    Arc::new(EngineHost::new(
        state,
        chat_id.to_string(),
        true,
        CancelToken::new(),
        true,
        Arc::new(Mutex::new(Vec::new())),
        crate::cleanup::Route::Local,
    ))
}

/// The host a cleanup step runs with: this machine, the step's conversation and
/// the same permissions the turn's script had. `cleanup.*` is refused here — a
/// step runs after the turn and cannot register more cleanup.
pub(crate) fn cleanup_host(state: Arc<AppState>, step: &crate::cleanup::Step) -> Arc<dyn Host> {
    Arc::new(EngineHost::new(
        state,
        step.chat_id.clone(),
        step.user_initiated,
        CancelToken::new(),
        true,
        Arc::new(Mutex::new(Vec::new())),
        crate::cleanup::Route::Running,
    ))
}

#[cfg(test)]
mod integration_tests {
    use super::*;
    use hook_code::mock::MockRuntime;
    use hook_code::Execution;
    use hook_engine::{Engine, NoopSink, TurnInput};
    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn config(base_url: &str) -> HarnessConfig {
        HarnessConfig {
            engine: crate::config::EngineSettings::default(),
            provider: crate::config::ProviderConfig {
                base_url: base_url.to_string(),
                api_key: "test-key".into(),
                path: Some("/chat/completions".into()),
                reasoning_param: None,
                stream_usage: false,
                tools: true,
                max_images: 3,
                reasoning_echo: Some("off".into()),
                headers: Default::default(),
                extra: Default::default(),
            },
            model: crate::config::ModelConfig {
                name: "test-model".into(),
                thinking: None,
                temperature: None,
                max_tokens: None,
            },
            auth: Default::default(),
            coding: Default::default(),
            agent: Default::default(),
            compact: Default::default(),
            memory: Default::default(),
            update: Default::default(),
            image: Default::default(),
        }
    }

    fn serve(responses: Vec<String>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").expect("a test listener");
        let address = listener.local_addr().expect("an address");
        std::thread::spawn(move || {
            for response in responses {
                let Ok((mut stream, _)) = listener.accept() else {
                    return;
                };
                let mut request = Vec::new();
                let mut buffer = [0u8; 32 * 1024];
                loop {
                    let read = stream.read(&mut buffer).unwrap_or(0);
                    if read == 0 {
                        break;
                    }
                    request.extend_from_slice(&buffer[..read]);
                    if let Some(head_end) = request.windows(4).position(|w| w == b"\r\n\r\n") {
                        let headers = String::from_utf8_lossy(&request[..head_end]);
                        let length = headers
                            .lines()
                            .find_map(|line| {
                                line.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .map(|value| value.trim().parse::<usize>().unwrap_or(0))
                            })
                            .unwrap_or(0);
                        if request.len() >= head_end + 4 + length {
                            break;
                        }
                    }
                }
                let http = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    response.len(),
                    response
                );
                let _ = stream.write_all(http.as_bytes());
            }
        });
        format!("http://{address}")
    }

    fn sse(payload: &str) -> String {
        format!("data: {payload}\n\ndata: [DONE]\n\n")
    }

    fn text_response(text: &str) -> String {
        sse(&json!({
            "choices": [{ "delta": { "content": text } }]
        })
        .to_string())
    }

    fn tool_response() -> String {
        sse(&json!({
            "choices": [{
                "delta": {
                    "tool_calls": [{
                        "index": 0,
                        "id": "call_1",
                        "type": "function",
                        "function": {
                            "name": "execute_code",
                            "arguments": "{\"machine\":\"test\",\"title\":\"Checking it\",\"code\":\"return 1\",\"timeout\":30}"
                        }
                    }]
                }
            }]
        })
        .to_string())
    }

    struct TestHost;

    impl Host for TestHost {
        fn call(&self, _path: &str, _args: &Value) -> Result<Value, HostError> {
            Ok(Value::Null)
        }
    }

    #[test]
    fn the_provider_adapter_runs_a_real_engine_round_trip() {
        let base = serve(vec![tool_response(), text_response("Done.")]);
        let model = Arc::new(ProviderModel {
            cfg: config(&base),
            token: "test-token".into(),
            context: provider::RequestContext::chat("chat".to_string()),
            echo: ReasoningEcho::Off,
            require_reasoning: false,
            cancel: CancelToken::new(),
        });
        let code_runtime = Arc::new(MockRuntime::new(vec![Execution::ok(
            Some(json!(42)),
            "hello\n".into(),
            String::new(),
        )]));
        let engine = Engine::new(
            model,
            Arc::new(hook_engine::FixedRuntime(code_runtime)),
            RunConfig::default(),
            "SYSTEM".into(),
            vec!["fs.read".into()],
        );

        let executor = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("a test runtime");
        let outcome = executor
            .block_on(engine.run(
                TurnInput {
                    messages: vec![EngineMessage::user("hi")],
                    cancel: Cancellation::new(),
                    reload: None,
                    steer: None,
                    before_round: None,
                },
                Arc::new(TestHost),
                &NoopSink,
            ))
            .expect("a completed turn");

        assert_eq!(outcome.messages.len(), 3);
        assert_eq!(outcome.messages[0].tool_calls[0].name, "execute_code");
        assert_eq!(
            outcome.messages[0].tool_calls[0].arguments["machine"],
            "test"
        );
        assert!(outcome.messages[1].content.contains("hello"));
        assert_eq!(outcome.messages[2].content, "Done.");
        assert_eq!(outcome.usage.input_tokens, 0);
    }

    #[test]
    fn only_other_machines_are_reached_over_the_relay() {
        let device = |id: &str, name: &str, host_online: bool| -> hook_engine::machines::DeviceView {
            serde_json::from_value(json!({
                "id": id,
                "name": name,
                "kind": "desktop",
                "online": true,
                "canHost": true,
                "hostOnline": host_online,
                "browserOnline": false,
                "role": if host_online { "host" } else { "controller" },
                "remoteAllowed": true,
            }))
            .unwrap()
        };
        let view = crate::relay::RelayView {
            state: "online".into(),
            message: None,
            error: None,
            self_id: "dev_bmo".into(),
            self_name: "BMO".into(),
            devices: vec![
                device("dev_bmo", "BMO", true),
                device("dev_mac", "Mac", true),
                device("dev_off", "Off", false),
            ],
        };
        // This computer is the local runtime, whatever product is asking: a
        // script named for it must find the conversation in this store and the
        // browser's tools in this process — Hook Browser's host used to send it
        // to the Hook app beside it, whose build and store are its own.
        assert_eq!(
            remote_hosts(&view),
            vec![("mac".to_string(), "dev_mac".to_string())]
        );
    }

    #[test]
    fn a_forwarded_call_is_one_api_call_and_its_answer_comes_back_whole() {
        // The script is the one call, with the arguments as data: nothing a
        // model or a file name holds can become script source.
        let script = forward_script("shell.run", &json!({ "command": "hostname" }));
        assert!(script.contains("await shell.run(__args)"), "{script}");
        assert!(script.contains("hostname"), "{script}");
        assert!(script.contains("ok: true"), "{script}");
        let odd = forward_script("fs.read", &json!({ "path": "a\"); ' quit() //.txt" }));
        assert!(odd.contains("await fs.read(__args)"), "{odd}");

        // The API call's answer is the host's value, verbatim.
        let ok = hook_code::Execution::ok(
            Some(Value::String(
                r#"{"ok":true,"value":{"ok":true,"stdout":"bmo\r\n"}}"#.into(),
            )),
            String::new(),
            String::new(),
        );
        assert_eq!(
            forward_reply("shell.run", ok).unwrap()["stdout"],
            "bmo\r\n"
        );

        // Its refusal keeps its kind, its code and the call it names.
        let refused = hook_code::Execution::ok(
            Some(Value::String(
                r#"{"ok":false,"error":{"kind":"denied","message":"not this folder","code":"outside","call":"fs.read"}}"#.into(),
            )),
            String::new(),
            String::new(),
        );
        let error = forward_reply("fs.read", refused).unwrap_err();
        assert_eq!(error.kind, hook_code::HostErrorKind::Denied);
        assert_eq!(error.message, "not this folder");
        assert_eq!(error.code.as_deref(), Some("outside"));
        assert_eq!(error.call.as_deref(), Some("fs.read"));

        // A script that never came back is the machine's refusal, not the call's.
        let failed = hook_code::Execution::failed(
            hook_code::ScriptErrorKind::Unavailable,
            "The machine is not running Hook right now.",
        );
        let error = forward_reply("fs.read", failed).unwrap_err();
        assert_eq!(error.kind, hook_code::HostErrorKind::Unavailable);
        assert!(error.message.contains("not running Hook"));
    }

    #[test]
    fn steering_a_message_already_in_the_chat_adds_no_second_row_and_reaches_the_inbox() {
        fn row(id: &str, role: &str) -> StoredMessage {
            let mut message = StoredMessage::new(role, id, "complete");
            message.id = id.into();
            message
        }
        fn ids(chat: &Chat) -> Vec<&str> {
            chat.messages.iter().map(|message| message.id.as_str()).collect()
        }
        let state = crate::state::test_state("steer-duplicate");
        let mut chat = Chat::new();
        let id = chat.meta.id.clone();
        chat.messages.push(row("u1", "user"));
        let mut placeholder = row("placeholder", "assistant");
        placeholder.status = "streaming".into();
        chat.messages.push(placeholder);
        // The message arrived by sync while the turn ran: the row is already in
        // this copy, after the placeholder that was streaming at the time.
        let mut synced = row("u2", "user");
        synced.content = "second question".into();
        chat.messages.push(synced.clone());
        state.store.save(&mut chat).unwrap();

        let inbox = hook_engine::Steer::new();
        let mid = Arc::new(Mutex::new(Vec::new()));
        crate::state::lock(&state.steers).insert(
            id.clone(),
            crate::state::TurnSteer {
                steer: inbox.clone(),
                mid: mid.clone(),
            },
        );

        assert!(steer(&state, &id, synced).unwrap());

        let stored = state.store.load(&id).unwrap();
        assert_eq!(
            stored.messages.iter().filter(|message| message.id == "u2").count(),
            1,
            "the row already there is not inserted a second time"
        );
        assert_eq!(
            ids(&stored),
            vec!["u1", "placeholder", "u2"],
            "the row stays where sync put it"
        );
        assert!(inbox.has_items(), "the engine's inbox got the message");
        let taken = inbox.take();
        assert_eq!(taken.len(), 1);
        assert!(taken[0].content.contains("second question"));
        assert_eq!(
            mid.lock().unwrap().clone(),
            vec!["u2".to_string()],
            "the id is named to the turn's pending rows for the next checkpoint"
        );

        // A message that is not in the chat yet is inserted as before — once.
        let mut fresh = row("u3", "user");
        fresh.content = "typed in the window".into();
        assert!(steer(&state, &id, fresh).unwrap());
        let stored = state.store.load(&id).unwrap();
        assert_eq!(
            ids(&stored),
            vec!["u1", "placeholder", "u3", "u2"],
            "a new message stands after the streaming placeholder"
        );
        assert_eq!(
            stored.messages.iter().filter(|message| message.id == "u3").count(),
            1
        );
        assert_eq!(inbox.take().len(), 1);
        assert_eq!(
            mid.lock().unwrap().clone(),
            vec!["u2".to_string(), "u3".to_string()]
        );
    }
}
