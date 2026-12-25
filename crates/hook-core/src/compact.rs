//! Folding a long conversation into a summary.
//!
//! The chat agent replays its whole conversation in every request, which is
//! what keeps the provider's prefix cache hit. That also means a chat only ever
//! grows: after a few hundred turns every reply pays for the entire history.
//! Compaction bounds it. Once a request would spend a share of the context
//! window ([`Rules::at`]) the older turns are summarized into one hidden
//! message, and every later request starts from that summary plus the recent
//! turns.
//!
//! This is the one operation that rewrites the request prefix on purpose, so it
//! happens rarely and once: the summary is stored in the chat as a
//! `role: "compaction"` message parked exactly where the cut happened, and
//! [`turn::build_history`] replays from there. A compaction is a model call of
//! its own, part of the turn it belongs to (it repeats the user message id, so
//! the free plan still counts that message once) — except when the agent writes
//! the summary itself ([`apply`]), which costs no call at all.
//!
//! The message is hidden: it never counts as a message, never becomes a preview,
//! and the simple view never draws it. Advanced mode shows it as the fold it is.

use std::sync::Arc;

use serde_json::json;

use crate::state::AppState;
use crate::config::HarnessConfig;
use crate::provider::{self, CancelToken, Chunk, Outcome, RequestContext};
use crate::store::{now_ms, Chat, Compaction, Message, Usage};
use crate::turn::{self, StreamEvent};

/// Roughly four characters per token, the same rule the memory caps use.
const CHARS_PER_TOKEN: u64 = 4;

/// What one picture costs in characters when the count is only an estimate.
/// A picture is not text: it is billed in tiles, around a thousand tokens.
const IMAGE_CHARS: u64 = 4_000;

/// Longest single message handed to the summarizer. Tool output is already
/// truncated when it is written; this keeps one runaway result from filling the
/// request on its own.
const MAX_MESSAGE_CHARS: usize = 6_000;

/// A window no larger than this is treated as a window: a provider that
/// advertises less than a small chat cannot have any use for compaction.
const MIN_WINDOW: u64 = 8_192;

/// The share of the window above which a new turn opens with a line telling
/// the agent how full the conversation is and suggesting it consider folding
/// itself. A turn below it starts quietly; the decision stays the agent's.
pub const CONSIDER_PERCENT: u8 = 30;

/// How many percentage points before the automatic fold the near-threshold
/// reminder begins. Ten points before 70% is 60%.
pub const REMIND_BEFORE_POINTS: u8 = 10;

/// What the Settings slider offers. A narrower range is not a preference, and a
/// wider one would let a chat compact itself into uselessness (or never).
pub const MIN_AT_PERCENT: u8 = 40;
pub const MAX_AT_PERCENT: u8 = 95;

const SUMMARY_SYSTEM: &str = "You compress a conversation so it can continue with less context. Write a summary that another assistant can continue from without seeing the messages it replaces.

Keep, in the language of the conversation:
- what the user wants, and every requirement, preference and constraint they gave
- decisions made and why
- facts worth remembering: names, numbers, paths, identifiers, results
- what was tried and did not work
- what is still open, and the next step

Do not address the user. Do not offer help. Do not invent anything that is not in the conversation. Answer with the summary only, at most 400 words.";

/// Where the model's view of this chat begins: right after the last compaction.
/// Everything before it is either folded into that summary or older than it.
pub fn context_start(chat: &Chat) -> usize {
    chat.messages
        .iter()
        .rposition(|message| message.role == "compaction" && message.status != "streaming")
        .map(|index| index + 1)
        .unwrap_or(0)
}

/// The summary every request starts from, when the chat has been compacted.
pub fn summary(chat: &Chat) -> Option<&str> {
    let start = context_start(chat);
    if start == 0 {
        return None;
    }
    let message = &chat.messages[start - 1];
    let text = message.content.trim();
    (!text.is_empty()).then_some(text)
}

/// The window the share is measured against when the model's card did not say.
///
/// A card's own number wins over this — see [`Rules::resolve`] — because a build
/// knows what it was compiled with and a chat can be switched to another model.
/// So this is only the fallback: `[compact] window`, else `[coding]
/// context_window` (1,048,576 by default, the number Hook's own service
/// publishes).
///
/// There is no smaller ceiling for a personal endpoint any more. A build cannot
/// know a window it never asked about, and assuming 128k folded a model with a
/// million tokens of room at a fifth of it; an endpoint that publishes nothing and
/// has less is caught by the overflow path, which folds the chat once the turn is
/// over instead of guessing low forever.
pub fn window(cfg: &HarnessConfig) -> u64 {
    cfg.compact.window(&cfg.coding).max(MIN_WINDOW)
}

/// What one product on this machine believes about compaction, before the
/// account's answer is applied. `None` in a field is "no opinion": the build's
/// default answers, which is what every installation that predates the settings
/// says.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Preference {
    /// Fold long conversations automatically.
    pub auto: Option<bool>,
    /// Whole percentage of the window, 40–95.
    pub at_percent: Option<u8>,
    /// Let the agent fold its own context with `context.compact`.
    pub self_compact: Option<bool>,
}

impl Preference {
    /// Whether this device has an opinion about anything at all. Used by the
    /// account check: a device that never touched a switch must not overwrite an
    /// answer someone gave on another one.
    pub fn any(&self) -> bool {
        self.auto.is_some() || self.at_percent.is_some() || self.self_compact.is_some()
    }

    /// The share, from the percentage the slider offers. Clamped so a hand-edited
    /// settings file can never make compaction fire at 2% or at 400%.
    fn share(&self) -> Option<f32> {
        self.at_percent.map(|percent| {
            (percent.clamp(MIN_AT_PERCENT, MAX_AT_PERCENT) as f32 / 100.0).clamp(0.05, 0.95)
        })
    }
}

/// The rules one turn obeys, resolved once from the account, this product's
/// settings and the build.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rules {
    /// Fold automatically at all. The person's switch, and the build's kill
    /// switch, both have to be on.
    pub enabled: bool,
    /// Share of the window at which a chat is folded.
    pub at: f32,
    pub keep_turns: usize,
    /// Whether the agent may fold its own context during a turn.
    pub self_compact: bool,
    /// What the share is measured against.
    pub window: u64,
}

impl Rules {
    /// Resolve the rules one conversation obeys.
    ///
    /// `card` is the window the model's `/models` card published, when the endpoint
    /// published one. It wins over the build's numbers because it is the only one
    /// that belongs to *this* model: a conversation can be switched to a model with
    /// a different window, and the compiled config has never heard of it. Absent,
    /// the config answers — 1,048,576 unless a build set something else.
    pub fn resolve(cfg: &HarnessConfig, preference: Preference, card: Option<u64>) -> Self {
        Self {
            enabled: cfg.compact.enabled && preference.auto.unwrap_or(true),
            at: preference.share().unwrap_or_else(|| cfg.compact.share()),
            keep_turns: cfg.compact.keep_turns.max(1),
            self_compact: preference.self_compact.unwrap_or(true),
            window: card.filter(|window| *window > 0).unwrap_or_else(|| window(cfg)),
        }
    }

    /// The number of tokens at which a turn folds the older turns first. It is
    /// the displayed whole percentage of the window, so the mark in Settings
    /// and the meter and the trigger are the same number.
    pub fn threshold(&self) -> u64 {
        (self.window as u128 * self.threshold_percent() as u128 / 100) as u64
    }

    /// The fold mark as the whole percentage the Settings sheet and the
    /// context meter show.
    pub fn threshold_percent(&self) -> u8 {
        (self.at * 100.0).round().clamp(0.0, 100.0) as u8
    }

    /// The whole percentage where the near-threshold reminder begins.
    pub fn reminder_percent(&self) -> u8 {
        self.threshold_percent().saturating_sub(REMIND_BEFORE_POINTS)
    }
}

/// Tokens the next request would carry: the size of the last request the
/// provider answered from (`contextTokens` on the last assistant message's
/// usage; `promptTokens` on messages saved before that field existed), plus
/// everything written since. Before any reply has reported usage this is a
/// character estimate.
pub fn estimate(chat: &Chat) -> u64 {
    estimate_from(chat, context_start(chat))
}

fn estimate_from(chat: &Chat, start: usize) -> u64 {
    let messages = &chat.messages[start.min(chat.messages.len())..];
    if let Some(index) = messages
        .iter()
        .rposition(|message| message.role == "assistant" && message.usage.is_some())
    {
        // `contextTokens` is the size of the last request the model answered
        // from, which is what the next one grows from. The turn's spend is not:
        // see `request_size`.
        let reported = match messages[index].usage.as_ref() {
            Some(usage) if usage.context_tokens > 0 => usage.context_tokens as u64,
            Some(usage) => {
                let carried: u64 = messages[..index].iter().map(estimate_message).sum();
                request_size(usage, carried)
            }
            None => 0,
        };
        // The answer the last request produced is sent back with the next one,
        // so the reply itself counts: the provider's reported input is the size
        // of the request *before* those tokens were generated. A streaming
        // placeholder is empty here, which is what its absence should count as.
        let replied = estimate_message(&messages[index]);
        let since: u64 = messages[index + 1..].iter().map(estimate_message).sum();
        return reported + replied + since;
    }
    messages.iter().map(estimate_message).sum()
}

/// The request size a saved answer reported when it has no `contextTokens`:
/// only the turn's spend, `promptTokens`, which is summed over its rounds and
/// so is tens of millions on a long turn — far more than the window it was
/// answering inside. A request cannot have carried more than the conversation
/// before that answer, so the estimate of those messages is the bound the old
/// number is cut to. The first turn to run afterwards stores the provider's own
/// count and this path is no longer taken.
fn request_size(usage: &Usage, carried: u64) -> u64 {
    let spend = usage.prompt_tokens as u64;
    if carried == 0 {
        spend
    } else {
        spend.min(carried)
    }
}

fn estimate_message(message: &Message) -> u64 {
    let mut chars = message.content.chars().count() as u64;
    if let Some(reasoning) = &message.reasoning {
        chars += reasoning.chars().count() as u64;
    }
    if let Some(calls) = &message.tool_calls {
        for call in calls {
            chars += (call.name.chars().count() + call.arguments.chars().count()) as u64 + 12;
        }
    }
    chars += message.attachments.len() as u64 * IMAGE_CHARS;
    chars / CHARS_PER_TOKEN + 4
}

/// Remembers whether the near-threshold reminder has already been delivered
/// for the crossing the live context is in. It fires once per crossing: a
/// compaction (or usage dropping below the band) starts it again, and a
/// changed threshold in Settings is a new band.
#[derive(Debug, Default)]
pub struct ReminderState {
    sent: bool,
    band: Option<u8>,
}

impl ReminderState {
    /// Forget a warning already delivered, so the next crossing reminds again.
    pub fn reset(&mut self) {
        self.sent = false;
    }

    /// The reminder for this reading, when the context has just entered the
    /// warning band and self-compaction can still help. `None` when it is too
    /// early, already sent for this crossing, or when either automatic folding
    /// or the agent's own fold is turned off.
    pub fn check(&mut self, rules: &Rules, used: u64) -> Option<String> {
        if !rules.enabled || !rules.self_compact {
            self.sent = false;
            return None;
        }
        let warn = rules.reminder_percent();
        if self.band != Some(warn) {
            self.sent = false;
            self.band = Some(warn);
        }
        let percent = percent_of(used, rules);
        if percent < warn {
            self.sent = false;
            return None;
        }
        if self.sent {
            return None;
        }
        self.sent = true;
        Some(reminder_text(rules, percent, used))
    }
}

/// The trailing line a running turn gets once when it enters the warning band
/// before automatic compaction. It names the reading, the threshold and what
/// the agent can do; the decision is the agent's, not a forced fold.
pub fn reminder_text(rules: &Rules, percent: u8, used: u64) -> String {
    let threshold = rules.threshold_percent();
    let remaining = threshold.saturating_sub(percent);
    format!(
        "## Reminder: automatic compaction is coming\nThis conversation is at {percent}% of the window (~{} of {} tokens). This is a reminder to compact: Hook enforces an automatic compaction at {threshold}% ({} tokens) — in about {remaining} percentage points. If a good moment comes — after a finished step, never between a script and the result it is waiting for — wrap up the current step, write your own summary and call `context.compact` with it. This is your call and nothing forces you to fold now; if you do not, Hook folds the older turns automatically at the threshold.",
        thousands(used),
        thousands(rules.window),
        thousands(rules.threshold())
    )
}

/// What a compaction would fold: everything before the cut, which always lands
/// where a request can start — on a user turn, or on an assistant round — so
/// the cut never separates a tool call from its result.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Plan {
    /// Index in `chat.messages` of the first message kept.
    pub cut: usize,
    /// How many of the chat's messages the summary folds.
    pub messages: usize,
    pub tokens_before: u64,
}

/// Whether a message is somewhere a request can begin: a user turn or an
/// assistant round. A tool result only means something beside the call it
/// answers, so it is never a boundary.
fn starts_round(message: &Message) -> bool {
    message.role == "user" || message.role == "assistant"
}

/// The cut for one conversation. The rule is the newest `keep_turns` user turns
/// kept verbatim; compaction is allowed at any point, so a conversation with
/// fewer turns than that keeps what it has to spare — always at least the newest
/// one — and a conversation that is one long turn folds its own older rounds.
/// `None` only when there is nothing before the cut to fold.
pub fn plan(chat: &Chat, keep_turns: usize) -> Option<Plan> {
    let start = context_start(chat);
    let keep = keep_turns.max(1);
    let users: Vec<usize> = (start..chat.messages.len())
        .filter(|&index| chat.messages[index].role == "user")
        .collect();
    let cut = if users.len() > 1 {
        let kept = keep.min(users.len() - 1);
        users[users.len() - kept]
    } else {
        // One turn, or none: the cut falls on the `keep`-th newest round of the
        // conversation, so a long run keeps its recent rounds and folds the rest.
        let rounds: Vec<usize> = (start..chat.messages.len())
            .filter(|&index| starts_round(&chat.messages[index]))
            .collect();
        if rounds.len() <= keep {
            return None;
        }
        rounds[rounds.len() - keep]
    };
    if cut <= start {
        return None;
    }
    Some(Plan {
        cut,
        messages: cut - start,
        tokens_before: estimate(chat),
    })
}

/// The cut for a fold the agent makes from inside a turn (`context.compact`).
///
/// The summary the agent wrote describes everything that had happened when it
/// called: older turns and the rounds this turn has already written. So the
/// marker goes right after the row the round that asked for the fold was cut
/// into (`after`), before anything that arrived while it ran and before the
/// placeholder the next round streams into. Nothing before the marker is kept
/// verbatim — the summary replaces it — and nothing of it is removed from the
/// store: it stays in the conversation as the history the summary folded.
///
/// Without `after` (a host with no sink to cut the round), the marker goes
/// before the live placeholder, or at the end of a chat with no reply running.
pub fn plan_self(chat: &Chat, after: Option<&str>) -> Option<Plan> {
    let start = context_start(chat);
    let cut = after
        .and_then(|id| chat.messages.iter().position(|message| message.id == id))
        .map(|index| index + 1)
        .or_else(|| {
            chat.messages
                .iter()
                .rposition(|message| message.role == "assistant" && message.status == "streaming")
        })
        .unwrap_or(chat.messages.len());
    if cut <= start {
        return None;
    }
    Some(Plan {
        cut,
        messages: cut - start,
        tokens_before: estimate(chat),
    })
}

/// Whether this turn should compact before it asks the model, and what it would
/// fold. `None` when the chat is small enough, has nothing to fold, or the build
/// or the person turned compaction off.
pub fn wanted(chat: &Chat, rules: &Rules) -> Option<Plan> {
    wanted_at(chat, rules, estimate(chat))
}

/// Whether a conversation at `tokens` should compact now, and what it would
/// fold. The caller that already knows the live request size (a running turn's
/// meter) passes it so the threshold is measured by the same count the meter
/// shows, instead of a store estimate that lags behind the turn.
pub fn wanted_at(chat: &Chat, rules: &Rules, tokens: u64) -> Option<Plan> {
    if !rules.enabled {
        return None;
    }
    if percent_of(tokens, rules) < rules.threshold_percent() {
        return None;
    }
    let mut plan = plan(chat, rules.keep_turns)?;
    plan.tokens_before = tokens;
    Some(plan)
}

/// How full a request is, as a whole percentage of the window. Rounded the
/// same way the meter rounds it, so "70%" on screen and the fold mark are the
/// same reading.
pub fn percent_of(tokens: u64, rules: &Rules) -> u8 {
    let window = rules.window.max(1) as u128;
    let percent = (tokens as u128).saturating_mul(100).saturating_add(window / 2) / window;
    percent.min(100) as u8
}

/// How full this conversation is, as a whole percentage of the window.
pub fn percent(chat: &Chat, rules: &Rules) -> u8 {
    percent_of(estimate(chat), rules)
}

/// The trailing line a new turn opens with when the conversation is above
/// [`CONSIDER_PERCENT`]: how full it is, and that the agent may consider
/// folding itself before it carries on. `None` below it or when the person
/// turned self-compaction off, so a small conversation pays nothing for it.
///
/// It is a frame rather than a rule in the instructions on purpose: it changes
/// with the conversation, and the instructions are the cached prefix. It is
/// added once at the start of the turn, not on every round: the agent decides
/// whether to fold, and nothing forces it.
pub fn consider_hint(chat: &Chat, rules: &Rules) -> Option<String> {
    if !rules.self_compact {
        return None;
    }
    let percent = percent(chat, rules);
    // Once the conversation is in the near-threshold band, the stronger
    // reminder takes over from this general suggestion.
    if rules.enabled && percent >= rules.reminder_percent() {
        return None;
    }
    (percent > CONSIDER_PERCENT).then(|| consider_text(rules, percent))
}

/// The trailing frame that tells the agent how full it is and what it may do.
pub fn consider_text(rules: &Rules, percent: u8) -> String {
    let used = (rules.window as u128 * percent as u128 / 100) as u64;
    format!(
        "## Room left in this conversation\nThis request carries about {percent}% of the window (~{} of {} tokens). If a good moment comes — after a finished step, never between a script and the result it is waiting for — consider calling `context.compact` with a summary of this conversation before you continue. It is your call and nothing forces a fold; everything you fold is still stored, and `chats.read` on this conversation gets it back.",
        thousands(used),
        thousands(rules.window)
    )
}

fn thousands(value: u64) -> String {
    let digits = value.to_string();
    let mut out = String::with_capacity(digits.len() + digits.len() / 3);
    for (index, ch) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index) % 3 == 0 {
            out.push(' ');
        }
        out.push(ch);
    }
    out
}

/// Drop a compaction that never finished.
///
/// A window that closed while a summary was being written leaves a marker with
/// status `streaming` and no text, and a message in that state keeps the chat
/// out of sync for good. The summary never arrived, so the conversation is
/// exactly what it was before the attempt: the marker is removed, not repaired.
pub fn recover(store: &crate::store::Store) {
    let Ok(metas) = store.list() else {
        return;
    };
    for meta in metas {
        let Ok(chat) = store.load(&meta.id) else {
            continue;
        };
        // Only a chat with an unfinished marker is written again: rewriting
        // every chat here would queue them all for upload.
        if !chat
            .messages
            .iter()
            .any(|message| message.role == "compaction" && message.status == "streaming")
        {
            continue;
        }
        let result = store.update(&meta.id, |chat| {
            chat.messages
                .retain(|message| !(message.role == "compaction" && message.status == "streaming"));
            chat.meta.updated_at = now_ms();
        });
        if let Err(error) = result {
            eprintln!("hook: could not drop an unfinished compaction: {error}");
        }
    }
}

/// Whether a provider's refusal means the request did not fit its window.
/// The share is an estimate; this is the endpoint saying so, and the only
/// trigger left when the configured window is larger than the model's.
pub fn looks_like_overflow(error: &str) -> bool {
    let error = error.to_ascii_lowercase();
    [
        "context_length_exceeded",
        "context length",
        "context window",
        "maximum context",
        "too many tokens",
        "prompt is too long",
        "reduce the length",
        "input is too long",
        "exceeds the maximum",
    ]
    .iter()
    .any(|needle| error.contains(needle))
}

/// Fold the older turns of `chat` into one hidden summary message.
///
/// Writes the summary at the cut, so it lands where the conversation was cut
/// and [`context_start`] sees it from then on. A failure removes the marker and
/// leaves the chat exactly as it was: an automatic compaction that could not
/// run must not damage the conversation it was trying to shrink.
///
/// `Ok(false)` is a stop, not a failure: the chat is unchanged and the caller
/// should not report anything.
///
/// `requested` is a fold the person asked for with `/compact` rather than one a
/// long turn triggered: it is marked `by: user` so the thread can show the
/// reader where the context was cut, and its activity line says what it is
/// doing — the person who typed the command already knows the mechanism.
///
/// `tokens_before` overrides the request size recorded in the marker when the
/// caller measured a running turn's live meter. `announce` is false for silent
/// automatic folds (mid-turn or right after a turn): the caller's own turn
/// events show the result, and no "Thinking…" activity is pushed.
pub async fn run(
    state: &Arc<AppState>,
    chat_id: &str,
    cfg: &HarnessConfig,
    rules: &Rules,
    token: &str,
    byok: bool,
    message_id: Option<String>,
    instructions: Option<&str>,
    requested: bool,
    tokens_before: Option<u64>,
    announce: bool,
    cancel: CancelToken,
) -> Result<bool, String> {
    let chat = state
        .store
        .load(chat_id)
        .map_err(|_| "This chat could not be read.".to_string())?;
    let mut plan = plan(&chat, rules.keep_turns)
        .ok_or("There is nothing to fold yet: this conversation is one exchange.")?;
    if let Some(tokens) = tokens_before {
        plan.tokens_before = tokens;
    }

    let mut marker = Message::compaction("");
    marker.status = "streaming".into();
    marker.compaction = Some(Compaction {
        messages: plan.messages,
        tokens_before: plan.tokens_before,
        tokens_after: 0,
        by: requested.then(|| "user".to_string()),
    });
    let marker_id = marker.id.clone();
    // The marker goes in where the plan said to cut, on the chat as it is now:
    // another writer may have added a message since the plan was made.
    let cut = plan.cut;
    let chat = state.store.update(chat_id, |stored| {
        let cut = cut.min(stored.messages.len());
        stored.messages.insert(cut, marker);
        stored.meta.updated_at = now_ms();
    })?;
    if announce {
        turn::emit(
            state,
            chat_id,
            StreamEvent::Started {
                messages: chat.messages.clone(),
                meta: chat.meta.clone(),
            },
        );
        // The simple view draws the activity line while there is no reply to
        // show; an automatic fold must not say "compacting" or the user would
        // see the mechanism. A fold they asked for says what it is.
        turn::emit(
            state,
            chat_id,
            StreamEvent::Activity {
                label: Some(if requested {
                    "Compacting the conversation…".into()
                } else {
                    "Thinking…".into()
                }),
            },
        );
    }

    let context = RequestContext::chat(chat_id.to_string())
        .for_message(message_id)
        .byok(byok);
    let mut text = String::new();
    let outcome = provider::stream_chat(
        cfg,
        token,
        &context,
        &summary_request(&chat, &plan, instructions),
        None,
        cancel,
        |chunk| {
            if let Chunk::Text(delta) = chunk {
                text.push_str(&delta);
            }
        },
    )
    .await;

    let mut chat = state
        .store
        .load(chat_id)
        .map_err(|_| "This chat could not be read.".to_string())?;
    if !chat.messages.iter().any(|m| m.id == marker_id) {
        return Err("The conversation changed while it was being compacted.".into());
    }
    let summary = text.trim().to_string();
    let cancelled = matches!(outcome, Ok(Outcome::Cancelled(_)));
    let failure = match &outcome {
        _ if cancelled => None,
        Ok(Outcome::Completed(_)) if !summary.is_empty() => None,
        Ok(Outcome::Completed(_)) => Some("The summary came back empty.".to_string()),
        _ => outcome.err(),
    };
    if cancelled || failure.is_some() {
        // The marker goes back where it came from; the conversation is exactly
        // what it was before the attempt.
        let _ = state.store.update(chat_id, |stored| {
            stored.messages.retain(|message| message.id != marker_id);
            stored.meta.updated_at = now_ms();
        });
        if let Some(error) = failure {
            return Err(error);
        }
        return Ok(false);
    }

    let mut head = Message::compaction(&summary);
    head.status = "complete".into();
    chat = state.store.update(chat_id, |stored| {
        let Some(index) = stored.messages.iter().position(|m| m.id == marker_id) else {
            return;
        };
        let mut tokens_after = estimate_message(&head);
        for message in &stored.messages[index + 1..] {
            tokens_after += estimate_message(message);
        }
        let entry = &mut stored.messages[index];
        entry.content = summary.clone();
        entry.status = "complete".into();
        if let Some(info) = entry.compaction.as_mut() {
            info.tokens_after = tokens_after;
        }
        stored.meta.updated_at = now_ms();
    })?;
    if announce {
        turn::emit(
            state,
            chat_id,
            StreamEvent::Started {
                messages: chat.messages.clone(),
                meta: chat.meta.clone(),
            },
        );
    }
    Ok(true)
}

/// Fold this conversation with a summary the agent wrote itself.
///
/// This is the agent's own `context.compact`, not Hook's automatic path: no
/// model call is made, because the conversation's own model is the one that just
/// decided what mattered. The marker is the same one, so the thread draws the
/// same line, sync merges it the same way, and [`context_start`] finds it from
/// then on. `by: agent` is the only difference the reader sees.
///
/// The cut is [`plan_self`]: everything that happened before the call — older
/// turns and the rounds this turn has already written — is what the summary
/// replaces, and those rows stay in the chat as the history it folded.
/// `after` is the row the round that asked for the fold was cut into, when the
/// host cut it first; the marker goes right after it.
///
/// A refusal leaves the chat untouched: a summary that is empty, or that would
/// fold nothing, is a mistake in the call, not a reason to lose the conversation
/// the call was trying to keep.
pub fn apply(
    state: &Arc<AppState>,
    chat_id: &str,
    summary: &str,
    after: Option<&str>,
) -> Result<Chat, String> {
    let summary = summary.trim();
    if summary.is_empty() {
        return Err("The summary is empty: say what the conversation must keep.".into());
    }
    let chat = state
        .store
        .load(chat_id)
        .map_err(|_| "This chat could not be read.".to_string())?;
    let plan = plan_self(&chat, after)
        .ok_or("There is nothing to fold yet: this conversation is one exchange.")?;

    let mut marker = Message::compaction(summary);
    marker.status = "complete".into();
    marker.compaction = Some(Compaction {
        messages: plan.messages,
        tokens_before: plan.tokens_before,
        tokens_after: 0,
        by: Some("agent".into()),
    });
    let head = marker.clone();
    // The marker goes in where the plan said to cut, on the chat as it is now.
    let cut = plan.cut;
    let chat = state.store.update(chat_id, |stored| {
        let cut = cut.min(stored.messages.len());
        stored.messages.insert(cut, marker);
        // The counts describe the chat as it now stands: what is after the
        // marker (the next round's placeholder, anything that arrived since)
        // is what the rebuilt context starts from.
        let mut tokens_after = estimate_message(&head);
        for message in &stored.messages[cut + 1..] {
            tokens_after += estimate_message(message);
        }
        if let Some(info) = stored.messages[cut].compaction.as_mut() {
            info.tokens_after = tokens_after;
        }
        stored.meta.updated_at = now_ms();
    })?;
    turn::emit(
        state,
        chat_id,
        StreamEvent::Started {
            messages: chat.messages.clone(),
            meta: chat.meta.clone(),
        },
    );
    Ok(chat)
}

/// The request that writes the summary: the running summary (when this chat was
/// compacted before), then the turns being folded away. `/compact` may add what
/// the reader wants kept.
fn summary_request(chat: &Chat, plan: &Plan, instructions: Option<&str>) -> Vec<serde_json::Value> {
    let start = context_start(chat);
    let mut body = String::new();
    if let Some(previous) = summary(chat) {
        body.push_str("Summary of the conversation up to now:\n");
        body.push_str(previous);
        body.push_str("\n\nIt continues:\n");
    } else {
        body.push_str("The conversation so far:\n");
    }
    for message in &chat.messages[start..plan.cut] {
        let label = match message.role.as_str() {
            "user" => "User",
            "assistant" => "Assistant",
            "tool" => "Tool result",
            "system" => "Context",
            _ => continue,
        };
        body.push_str(&format!("\n{label}:\n{}\n", clip(&message.content, MAX_MESSAGE_CHARS)));
        if let Some(calls) = &message.tool_calls {
            if !calls.is_empty() {
                let names: Vec<&str> = calls.iter().map(|call| call.name.as_str()).collect();
                body.push_str(&format!("(called: {})\n", names.join(", ")));
            }
        }
    }
    if let Some(instructions) = instructions.map(str::trim).filter(|text| !text.is_empty()) {
        body.push_str("\nWhat the user wants the summary to keep:\n");
        body.push_str(instructions);
        body.push('\n');
    }
    vec![
        json!({ "role": "system", "content": SUMMARY_SYSTEM }),
        json!({ "role": "user", "content": body }),
    ]
}
fn clip(text: &str, max: usize) -> String {
    let flat = text.trim();
    if flat.chars().count() <= max {
        return flat.to_string();
    }
    let mut cut: String = flat.chars().take(max).collect();
    cut.push('…');
    cut
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(role: &str, content: &str) -> Message {
        Message::new(role, content, "complete")
    }

    fn chat(roles: &[(&str, &str)]) -> Chat {
        let mut chat = Chat::new();
        chat.messages = roles
            .iter()
            .map(|(role, content)| message(role, content))
            .collect();
        chat
    }

    #[test]
    fn a_plan_cuts_on_a_user_turn() {
        let chat = chat(&[
            ("user", "one"),
            ("assistant", "answer one"),
            ("user", "two"),
            ("assistant", "answer two"),
            ("user", "three"),
            ("assistant", "answer three"),
            ("user", "four"),
            ("assistant", "answer four"),
        ]);
        let plan = plan(&chat, 2).expect("four user turns leave two to fold");
        assert_eq!(plan.cut, 4);
        assert_eq!(plan.messages, 4);
        // The kept block starts with a user message, never a tool result.
        assert_eq!(chat.messages[plan.cut].role, "user");
    }

    #[test]
    fn a_short_chat_is_not_compacted() {
        let chat = chat(&[("user", "one"), ("assistant", "answer")]);
        assert!(plan(&chat, 3).is_none());
        assert!(wanted(&chat, &rules()).is_none());
    }

    /// Compaction is allowed at any point: a conversation with fewer turns than
    /// the rule keeps still folds what it has, and never refuses for being early.
    #[test]
    fn an_early_chat_folds_what_it_has() {
        // Two turns: the newest stays, the first folds.
        let two = chat(&[
            ("user", "one"),
            ("assistant", "answer one"),
            ("user", "two"),
            ("assistant", "answer two"),
        ]);
        let first = plan(&two, 3).expect("two turns leave one to fold");
        assert_eq!(first.cut, 2);
        assert_eq!(first.messages, 2);
        assert_eq!(two.messages[first.cut].role, "user");

        // Three turns against a rule that keeps three: the newest two stay.
        let three = chat(&[
            ("user", "one"),
            ("assistant", "answer one"),
            ("user", "two"),
            ("assistant", "answer two"),
            ("user", "three"),
            ("assistant", "answer three"),
        ]);
        let second = plan(&three, 3).expect("three turns leave two to fold");
        assert_eq!(second.cut, 2);
    }

    /// One long turn — the run the agent's own fold exists for — folds its
    /// older rounds instead of being refused, and the cut is never a tool result.
    #[test]
    fn a_single_long_turn_folds_its_older_rounds() {
        let mut long = chat(&[
            ("user", "the task"),
            ("assistant", "round one"),
            ("tool", "a tool result"),
            ("assistant", "round two"),
            ("tool", "another tool result"),
            ("assistant", "round three"),
        ]);
        long.messages[1].tool_calls = Some(vec![crate::store::ToolCallRecord {
            id: "call_1".into(),
            name: "execute_code".into(),
            arguments: "{}".into(),
        }]);
        long.messages[3].tool_calls = Some(vec![crate::store::ToolCallRecord {
            id: "call_2".into(),
            name: "execute_code".into(),
            arguments: "{}".into(),
        }]);
        let folded = plan(&long, 2).expect("three rounds leave one to fold");
        // Rounds start at the user message and at each assistant message.
        assert_eq!(folded.cut, 3);
        assert_eq!(long.messages[folded.cut].role, "assistant");
        assert_eq!(folded.messages, 3);

        // A conversation with nothing before the cut has nothing to fold.
        let tiny = chat(&[("user", "one"), ("assistant", "answer")]);
        assert!(plan(&tiny, 2).is_none());
    }

    /// The agent's own fold covers everything that happened before it called:
    /// older turns and the rounds the running turn already wrote. The marker
    /// lands after the row the asking round was cut into, before what arrived
    /// while it ran and before the live placeholder — never at the newest user
    /// message, which would leave the whole long turn unfolded.
    #[test]
    fn a_self_fold_cuts_after_the_row_that_asked_and_before_the_placeholder() {
        let mut chat = chat(&[
            ("user", "first turn"),
            ("assistant", "done"),
            ("user", "the long task"),
            ("assistant", "round one"),
            ("tool", "a result"),
            ("assistant", "round two"),
        ]);
        // The round that called context.compact was cut into its own row, with
        // a fresh placeholder after it; a picture arrived after the call.
        let mut asked = Message::new("assistant", "wanting to compact", "complete");
        asked.id = "asked".into();
        chat.messages.push(asked);
        let mut picture = Message::new("picture", "", "complete");
        picture.id = "picture".into();
        chat.messages.push(picture);
        let mut placeholder = Message::new("assistant", "", "streaming");
        placeholder.id = "placeholder".into();
        chat.messages.push(placeholder);

        let folded = plan_self(&chat, Some("asked")).expect("something to fold");
        assert_eq!(folded.cut, 7, "right after the row that asked");
        assert_eq!(folded.messages, 7, "both turns and the earlier rounds");
        assert_eq!(chat.messages[folded.cut].id, "picture");

        // Any user turn and the rounds after it are inside the fold: the cut
        // is not the newest user message the between-turns rule would pick.
        assert_eq!(plan(&chat, 3).map(|plan| plan.cut), Some(2));

        // Without a cut row the marker goes before the live placeholder.
        let fallback = plan_self(&chat, None).expect("something to fold");
        assert_eq!(chat.messages[fallback.cut].id, "placeholder");

        // A chat with only the placeholder left has nothing to fold.
        let mut fresh = Chat::new();
        let mut placeholder = Message::new("assistant", "", "streaming");
        placeholder.id = "placeholder".into();
        fresh.messages.push(placeholder);
        assert!(plan_self(&fresh, None).is_none());
    }

    #[test]
    fn a_compacted_chat_is_bounded_by_its_summary() {
        let mut chat = chat(&[
            ("user", "one"),
            ("assistant", "answer one"),
            ("user", "two"),
            ("assistant", "answer two"),
        ]);
        let mut marker = Message::compaction("the summary");
        marker.status = "complete".into();
        chat.messages.insert(0, marker);
        assert_eq!(context_start(&chat), 1);
        assert_eq!(summary(&chat), Some("the summary"));
        // The turns before the marker are no longer part of the budget.
        let kept: u64 = chat.messages[1..].iter().map(estimate_message).sum();
        assert_eq!(estimate(&chat), kept);
    }

    /// The context a saved chat reports is the last reported request size plus
    /// what has been written since — including the reply that request produced,
    /// which the next request replays. That is what the meter reads back.
    #[test]
    fn the_last_reported_context_grows_by_the_reply_and_everything_after() {
        let mut chat = chat(&[("user", "hello"), ("assistant", "here is the answer")]);
        chat.messages[1].usage = Some(crate::store::Usage {
            prompt_tokens: 900,
            completion_tokens: 120,
            context_tokens: 700,
            stream_ms: 4_000,
        });
        // 700 tokens of request + the reply it wrote (not the turn's spend of
        // 900 across rounds) + a short instruction after it.
        let before = estimate(&chat);
        let reply = estimate_message(&chat.messages[1]);
        assert_eq!(before, 700 + reply);
        chat.messages.push(message("user", "and one more"));
        assert_eq!(estimate(&chat), 700 + reply + estimate_message(&chat.messages[2]));
    }

    /// A chat saved before `contextTokens` existed keeps only the turn's spend,
    /// `promptTokens`, which is the sum over the turn's model rounds. Read as a
    /// request's size it reports a real chat as twelve million tokens against a
    /// one-million window. The estimate of the messages before the answer is
    /// the bound it falls back to.
    #[test]
    fn an_old_usage_block_does_not_report_the_turns_whole_spend() {
        let mut chat = chat(&[
            ("user", "hello"),
            ("assistant", ""),
            ("tool", "a tool result"),
            ("assistant", "here is the answer"),
        ]);
        chat.messages[1].tool_calls = Some(vec![crate::store::ToolCallRecord {
            id: "call_1".into(),
            name: "execute_code".into(),
            arguments: "{\"code\":\"1\"}".into(),
        }]);
        chat.messages[3].usage = Some(crate::store::Usage {
            prompt_tokens: 12_414_993,
            completion_tokens: 16_935,
            context_tokens: 0,
            stream_ms: 9_000,
        });
        let conversation: u64 = chat.messages.iter().map(estimate_message).sum();
        assert_eq!(estimate(&chat), conversation);
    }

    #[test]
    fn the_summary_request_carries_the_running_summary() {
        let mut chat = chat(&[
            ("user", "one"),
            ("assistant", "answer one"),
            ("user", "two"),
            ("assistant", "answer two"),
            ("user", "three"),
        ]);
        let mut marker = Message::compaction("folded earlier");
        marker.status = "complete".into();
        chat.messages.insert(0, marker);
        let plan = plan(&chat, 1).expect("two turns after the marker");
        let request = summary_request(&chat, &plan, Some("keep the numbers"));
        let body = request[1]["content"].as_str().unwrap();
        assert!(body.contains("folded earlier"));
        assert!(body.contains("answer one"));
        assert!(body.contains("answer two"));
        // The turn that is being kept verbatim is not part of the summary.
        assert!(!body.contains("three"));
    }

    #[test]
    fn a_too_long_refusal_is_recognized() {
        assert!(looks_like_overflow(
            "400 · {\"error\":{\"code\":\"context_length_exceeded\",\"message\":\"This model's maximum context length is 131072 tokens.\"}}"
        ));
        assert!(looks_like_overflow("The prompt is too long for this model."));
        assert!(!looks_like_overflow("401 · invalid api key"));
        assert!(!looks_like_overflow("400 · tool_calls must be followed by tool messages"));
    }

    #[test]
    fn the_threshold_is_a_share_of_the_window() {
        let mut cfg = cfg();
        cfg.compact.at = 0.30;
        cfg.compact.keep_turns = 2;
        cfg.coding.context_window = 10_000;
        let rules = Rules::resolve(&cfg, Preference::default(), None);
        let mut chat = chat(&[
            ("user", "one"),
            ("assistant", &"x".repeat(2_400)),
            ("user", "two"),
            ("assistant", "a"),
            ("user", "three"),
        ]);
        // ~600 tokens of history: under the 3000-token share.
        assert!(wanted(&chat, &rules).is_none());
        chat.messages[1].content = "x".repeat(24_000);
        // ~6000 tokens: over the share, and there are turns to fold.
        assert!(wanted(&chat, &rules).is_some());
    }

    /// The window is the model's when its endpoint publishes one. It is the only
    /// number that belongs to the model the conversation is actually on: a build's
    /// `[coding] context_window` is a copy of one model's, and a chat can be
    /// switched to another. Absent, the fallback is the 1M Hook advertises — there
    /// is no smaller ceiling for a personal endpoint any more.
    #[test]
    fn the_card_decides_the_window_and_the_build_is_the_fallback() {
        let mut cfg = cfg();
        cfg.compact.window = 0;
        cfg.coding.context_window = 1_048_576;
        assert_eq!(
            Rules::resolve(&cfg, Preference::default(), None).window,
            1_048_576,
            "the 1M default, not a conservative fraction of it"
        );

        let small = Rules::resolve(&cfg, Preference::default(), Some(131_072));
        assert_eq!(small.window, 131_072);
        assert_eq!(small.threshold(), 131_072 * 70 / 100);

        // An explicit `[compact] window` is still the admin's number, and the card
        // still wins over it when the endpoint has one.
        cfg.compact.window = 32_768;
        assert_eq!(
            Rules::resolve(&cfg, Preference::default(), Some(1_000_000)).window,
            1_000_000
        );
        assert_eq!(Rules::resolve(&cfg, Preference::default(), None).window, 32_768);
        // Zero is not a window.
        assert_eq!(
            Rules::resolve(&cfg, Preference::default(), Some(0)).window,
            32_768
        );
    }

    /// The person's switch answers, and only when they have not chosen does the
    /// build's `[compact]` section. A deployment that turns compaction off never
    /// compacts, whatever a settings file says.
    #[test]
    fn the_person_chooses_the_share_and_the_switches() {
        let mut cfg = cfg();
        cfg.compact.at = 0.30;
        cfg.coding.context_window = 131_072;

        let defaults = Rules::resolve(&cfg, Preference::default(), None);
        assert!(defaults.enabled);
        assert!(defaults.self_compact);
        // No choice yet: the build's own number is the answer.
        assert!((defaults.at - 0.30).abs() < 1e-6);

        let chosen = Preference {
            auto: Some(true),
            at_percent: Some(70),
            self_compact: Some(false),
        };
        let rules = Rules::resolve(&cfg, chosen, None);
        assert!((rules.at - 0.70).abs() < 1e-6);
        assert_eq!(rules.threshold(), 131_072 * 70 / 100);
        assert!(!rules.self_compact);

        let off = Preference {
            auto: Some(false),
            ..Preference::default()
        };
        assert!(!Rules::resolve(&cfg, off, None).enabled);
        cfg.compact.enabled = false;
        assert!(!Rules::resolve(&cfg, Preference::default(), None).enabled);
    }

    /// A new turn above 30% carries the line; a small conversation is quiet,
    /// and the person's self-compaction switch silences it.
    #[test]
    fn the_consider_hint_starts_above_thirty_percent() {
        let mut cfg = cfg();
        cfg.compact.at = 0.70;
        cfg.coding.context_window = 10_000;
        let rules = Rules::resolve(&cfg, Preference::default(), None);
        // 10 000 tokens of window, and each message estimates at four characters
        // per token: 400 characters is one point of it.
        let mut chat = chat(&[("user", "one"), ("assistant", &"x".repeat(1_600))]);
        // ~400 tokens is 4%: below the hint.
        assert_eq!(percent(&chat, &rules), 4);
        assert!(consider_hint(&chat, &rules).is_none());

        chat.messages[1].content = "x".repeat(12_000);
        // ~3 000 tokens is 30%: not above it yet.
        assert_eq!(percent(&chat, &rules), 30);
        assert!(consider_hint(&chat, &rules).is_none());

        chat.messages[1].content = "x".repeat(14_000);
        // ~3 500 tokens is 35%: a new turn suggests folding.
        assert_eq!(percent(&chat, &rules), 35);
        assert!(consider_hint(&chat, &rules).is_some());

        let off = Rules {
            self_compact: false,
            ..rules
        };
        assert!(consider_hint(&chat, &off).is_none());
    }

    #[test]
    fn the_consider_hint_says_how_full_it_is_and_what_to_do() {
        let mut cfg = cfg();
        cfg.compact.at = 0.70;
        cfg.coding.context_window = 100_000;
        let rules = Rules::resolve(&cfg, Preference::default(), None);
        let hint = consider_text(&rules, 40);
        assert!(hint.contains("40%"), "{hint}");
        assert!(hint.contains("context.compact"));
        assert!(hint.contains("chats.read"));
        assert!(hint.contains("consider"));
        // The numbers are readable, not a wall of digits.
        assert!(hint.contains("100 000"), "{hint}");
    }

    /// A turn that started below the fold mark and grew past it inside the
    /// same turn: the live meter crosses the mark even when the stored chat's
    /// character estimate is still below it.
    #[test]
    fn a_turn_that_crosses_the_threshold_mid_run_wants_compaction() {
        let mut cfg = cfg();
        cfg.compact.at = 0.70;
        cfg.coding.context_window = 10_000;
        let rules = Rules::resolve(&cfg, Preference::default(), None);
        let mut chat = chat(&[
            ("user", "one"),
            ("assistant", "answer one"),
            ("user", "two"),
            ("assistant", "answer two"),
        ]);
        let small = estimate(&chat);
        assert!(wanted_at(&chat, &rules, small).is_none(), "below the mark");
        let live = rules.threshold() + 1;
        let plan = wanted_at(&chat, &rules, live).expect("the live meter crosses the mark");
        assert_eq!(plan.tokens_before, live);
        assert_eq!(plan.cut, 2);
        // The same chat once its own stored size is over the mark wants the
        // fold as well, so the turn-start path and the in-turn check agree.
        chat.messages[1].content = "x".repeat(32_000);
        assert!(wanted(&chat, &rules).is_some());
    }

    /// The near-threshold reminder fires once when the reading enters the
    /// band, stops nagging, and starts again after a fold or a drop below it.
    #[test]
    fn the_near_threshold_reminder_fires_once_per_crossing_then_resets() {
        let mut cfg = cfg();
        cfg.compact.at = 0.70;
        cfg.coding.context_window = 10_000;
        let rules = Rules::resolve(&cfg, Preference::default(), None);
        let mut reminder = ReminderState::default();
        assert!(reminder.check(&rules, 5_900).is_none(), "below the band");
        let text = reminder.check(&rules, 6_000).expect("the band starts at 60%");
        assert!(text.contains("60%"), "{text}");
        assert!(text.contains("70%"), "{text}");
        assert!(text.contains("10 percentage points"), "{text}");
        assert!(text.contains("context.compact"), "{text}");
        assert!(text.contains("enforces"), "{text}");
        assert!(reminder.check(&rules, 6_500).is_none(), "no nagging in the band");
        assert!(reminder.check(&rules, 4_000).is_none(), "a fold drops it below");
        assert!(reminder.check(&rules, 6_100).is_some(), "the next crossing reminds");
        reminder.reset();
        assert!(reminder.check(&rules, 6_100).is_some(), "reset remembers again");
    }

    /// A reminder cannot help when self-compaction is off or automatic folding
    /// is off; a changed threshold in Settings is a new band.
    #[test]
    fn the_near_threshold_reminder_stays_quiet_when_it_cannot_help() {
        let mut cfg = cfg();
        cfg.compact.at = 0.70;
        cfg.coding.context_window = 10_000;
        let rules = Rules::resolve(&cfg, Preference::default(), None);
        let no_self = Rules {
            self_compact: false,
            ..rules
        };
        assert!(ReminderState::default().check(&no_self, 7_000).is_none());
        let no_auto = Rules {
            enabled: false,
            ..rules
        };
        assert!(ReminderState::default().check(&no_auto, 7_000).is_none());

        let mut reminder = ReminderState::default();
        assert!(reminder.check(&rules, 6_100).is_some());
        let later = Rules {
            at: 0.80,
            ..rules
        };
        // 61% is below the new 70% band: the old crossing is forgotten, and
        // entering the new band reminds again.
        assert!(reminder.check(&later, 6_100).is_none());
        assert!(reminder.check(&later, 7_000).is_some());
    }

    fn rules() -> Rules {
        Rules::resolve(&cfg(), Preference::default(), None)
    }

    fn cfg() -> HarnessConfig {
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
}
