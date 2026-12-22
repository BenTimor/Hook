//! The agent asking the user a question, and waiting for the answer.
//!
//! A tool call is the wrong shape for this: the answer exists only in the
//! person's head, and the turn has to stop until they give it. So the question
//! is a message in the chat (`role: "question"`) — the card the thread draws —
//! and the tool that asked it is parked on a channel until the window sends the
//! answers back.
//!
//! Several questions arrive in one call: the reader answers them together and
//! submits once, because five interruptions are five times the cost of one.
//! Every option list also takes free text ("Something else"), and every question
//! takes a note — a decision is rarely just the label that was picked.
//!
//! The wait is deliberately in this process and nowhere else. A question whose
//! turn died (the app was closed, the run stopped) can never reach the model
//! again, so it is marked `expired` rather than left looking answerable.

use std::collections::HashMap;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::provider::CancelToken;
use crate::state::{lock, AppState};
use crate::store::{now_ms, Chat, Message};
use crate::turn::{self, StreamEvent};

/// The role of the message a question is drawn from.
pub const ROLE: &str = "question";
/// Asked, and waiting for the reader.
pub const STATUS_WAITING: &str = "waiting";
pub const STATUS_ANSWERED: &str = "answered";
/// The reader skipped it.
pub const STATUS_DECLINED: &str = "declined";
/// The turn that asked it is gone; it can never be answered.
pub const STATUS_EXPIRED: &str = "expired";

pub const TOOL: &str = "ask_user_question";

/// One call asks at most this many questions. More than a handful is a survey,
/// not a decision, and the card stops being readable.
const MAX_QUESTIONS: usize = 6;
const MIN_OPTIONS: usize = 2;
const MAX_OPTIONS: usize = 8;
const MAX_QUESTION_CHARS: usize = 400;
const MAX_HEADER_CHARS: usize = 24;
const MAX_LABEL_CHARS: usize = 80;
const MAX_DESCRIPTION_CHARS: usize = 240;
const MAX_FREE_TEXT_CHARS: usize = 4000;

/// One written choice, with what it means.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuestionOption {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// One question: a radio list, a checkbox list, or a free-text box when it has
/// no options at all.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Question {
    pub question: String,
    /// A chip above the question: "Database", "Scope". Optional.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub header: Option<String>,
    #[serde(default)]
    pub options: Vec<QuestionOption>,
    /// Checkboxes instead of a radio list. Meaningless without options.
    #[serde(default)]
    pub multi: bool,
}

impl Question {
    /// A question with no options is a free-text box.
    pub fn free_text(&self) -> bool {
        self.options.is_empty()
    }
}

/// What the reader gave for one question.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionAnswer {
    /// The labels they chose: one for a radio question, any for checkboxes.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub selected: Vec<String>,
    /// What they typed instead of, or as well as, an option.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// A note beside the answer: the part a label cannot carry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

impl QuestionAnswer {
    fn answer(&self) -> bool {
        !self.selected.is_empty() || self.text.as_deref().is_some_and(|text| !text.is_empty())
    }
}

/// Everything one questionnaire came back with.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Answers {
    /// One per question, in the order they were asked.
    pub answers: Vec<QuestionAnswer>,
    /// The note that belongs to the whole questionnaire, not to one question.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub at: i64,
}

/// The questionnaire stored on the message that draws it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Questionnaire {
    pub questions: Vec<Question>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answers: Option<Answers>,
}

/// What the window sends back. Smaller than [`Answers`] on purpose: the labels
/// are checked against the questions here, and the time is this process's.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingAnswer {
    #[serde(default)]
    pub selected: Vec<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingAnswers {
    #[serde(default)]
    pub answers: Vec<IncomingAnswer>,
    #[serde(default)]
    pub note: Option<String>,
}

/// What the parked tool call is released with.
pub enum Reply {
    Answered(Answers),
    /// The reader pressed Skip. The questions were seen and not answered.
    Declined,
    /// The turn was stopped, the app closed, or the run died.
    Cancelled,
}

struct Open {
    chat_id: String,
    sender: tokio::sync::oneshot::Sender<Reply>,
}

/// The questions waiting for an answer right now, by message id.
///
/// One per process: only the turn that asked can use the answer, so anything
/// that outlives it (a restart, a sync pull) must not look answerable.
#[derive(Default)]
pub struct QuestionDesk {
    open: Mutex<HashMap<String, Open>>,
}

impl QuestionDesk {
    pub fn new() -> Self {
        Self::default()
    }

    fn register(&self, id: &str, chat_id: &str) -> tokio::sync::oneshot::Receiver<Reply> {
        let (sender, receiver) = tokio::sync::oneshot::channel();
        lock(&self.open).insert(
            id.to_string(),
            Open {
                chat_id: chat_id.to_string(),
                sender,
            },
        );
        receiver
    }

    fn forget(&self, id: &str) {
        lock(&self.open).remove(id);
    }

    fn deliver(&self, id: &str, reply: Reply) -> Result<(), String> {
        let Some(open) = lock(&self.open).remove(id) else {
            return Err(CLOSED.into());
        };
        open.sender
            .send(reply)
            .map_err(|_| CLOSED.to_string())
    }

    /// Every question one chat is waiting on, released as cancelled. Returns
    /// the message ids so the caller can mark their cards.
    fn close_chat(&self, chat_id: &str) -> Vec<String> {
        let mut open = lock(&self.open);
        let ids: Vec<String> = open
            .iter()
            .filter(|(_, entry)| entry.chat_id == chat_id)
            .map(|(id, _)| id.clone())
            .collect();
        for id in &ids {
            if let Some(entry) = open.remove(id) {
                let _ = entry.sender.send(Reply::Cancelled);
            }
        }
        ids
    }
}

const CLOSED: &str = "This question is no longer waiting for an answer: the turn that asked it is over.";

/// The call's arguments, checked. The model reads the refusal and tries again,
/// which is why every one of them says what to do instead.
pub fn parse(args: &Value) -> Result<Vec<Question>, String> {
    let list = args
        .get("questions")
        .and_then(Value::as_array)
        .ok_or("`questions` must be a list of questions.")?;
    if list.is_empty() {
        return Err("Ask at least one question.".into());
    }
    if list.len() > MAX_QUESTIONS {
        return Err(format!(
            "One call asks at most {MAX_QUESTIONS} questions. Combine the ones that belong together, or ask the rest in a second call."
        ));
    }

    let mut questions = Vec::with_capacity(list.len());
    for (index, entry) in list.iter().enumerate() {
        let n = index + 1;
        let text = entry
            .get("question")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or_default();
        if text.is_empty() {
            return Err(format!("Question {n} has no `question` text."));
        }
        let header = entry
            .get("header")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|header| !header.is_empty())
            .map(|header| header.chars().take(MAX_HEADER_CHARS).collect::<String>());

        let mut options = Vec::new();
        if let Some(raw) = entry.get("options").filter(|value| !value.is_null()) {
            let items = raw.as_array().ok_or_else(|| {
                format!("Question {n}'s `options` must be a list of choices.")
            })?;
            if !items.is_empty() && items.len() < MIN_OPTIONS {
                return Err(format!(
                    "Question {n} offers {} option(s). Offer at least {MIN_OPTIONS}, or none at all for a free-text answer.",
                    items.len()
                ));
            }
            if items.len() > MAX_OPTIONS {
                return Err(format!(
                    "Question {n} offers {} options; at most {MAX_OPTIONS} fit in the card.",
                    items.len()
                ));
            }
            for item in items {
                let (label, description) = match item {
                    Value::String(label) => (label.trim().to_string(), None),
                    other => (
                        other
                            .get("label")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .unwrap_or_default()
                            .to_string(),
                        other
                            .get("description")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|text| !text.is_empty())
                            .map(|text| text.chars().take(MAX_DESCRIPTION_CHARS).collect::<String>()),
                    ),
                };
                if label.is_empty() {
                    return Err(format!("Question {n} has an option with no `label`."));
                }
                let plain = label.to_ascii_lowercase();
                if plain == "other" || plain.starts_with("type something") {
                    return Err(format!(
                        "Question {n} offers \"{label}\". The card adds its own free-text choice, so do not write one as an option."
                    ));
                }
                options.push(QuestionOption {
                    label: label.chars().take(MAX_LABEL_CHARS).collect(),
                    description,
                });
            }
        }

        // A multi-select with nothing to select is a free-text question; saying
        // so once here keeps the card from drawing a checkbox list of nothing.
        let multi = entry
            .get("multiSelect")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            && !options.is_empty();

        questions.push(Question {
            question: text.chars().take(MAX_QUESTION_CHARS).collect(),
            header,
            options,
            multi,
        });
    }
    Ok(questions)
}

/// The tool call end to end: check the arguments, then ask and wait.
///
/// The one door for both drivers — the chat agent's turn and a directly-driven
/// coding agent over `bridge.rs` — so the card, the limits and the envelope the
/// model reads are the same in both conversations.
pub async fn ask_tool(
    state: &AppState,
    chat_id: &str,
    args: &Value,
    cancel: Option<&CancelToken>,
) -> String {
    match parse(args) {
        Ok(questions) => ask(state, chat_id, questions, cancel).await,
        Err(message) => error(&message),
    }
}

/// Ask, and wait. Answers the tool result the model reads.
///
/// `cancel` is the turn's own token: Stop while the card is up releases the
/// wait, because a stopped turn must not hold a chat hostage.
pub async fn ask(
    state: &AppState,
    chat_id: &str,
    questions: Vec<Question>,
    cancel: Option<&CancelToken>,
) -> String {
    let mut message = Message::new(ROLE, "", STATUS_WAITING);
    message.question = Some(Questionnaire {
        questions: questions.clone(),
        answers: None,
    });
    let id = message.id.clone();
    let mask = Questionnaire {
        questions,
        answers: None,
    };
    let receiver = state.questions.register(&id, chat_id);

    // Shown before the wait, not after: the card is the question, and a turn
    // that painted nothing until answered would look like it had hung.
    let stored = state.store.update(chat_id, |chat| {
        // The card stands where the question was asked: the ask has cut its
        // round, so before the fresh placeholder the answer will stream into.
        turn::push_mid_turn(chat, message, false);
        chat.meta.updated_at = now_ms();
    });
    let Ok(chat) = stored else {
        state.questions.forget(&id);
        return error("This conversation could not be written, so the question was never shown. Ask it as plain text instead.");
    };
    // The card goes out on its own, before the whole conversation does: it is
    // the one thing the reader has to see, and a window that is pinned to the
    // bottom of the thread sees it under the work that asked instead of above
    // it. A window that reads only this row still gets a card that shows the
    // moment the question is asked.
    if let Some(row) = chat.messages.iter().find(|entry| entry.id == id) {
        turn::emit(
            state,
            chat_id,
            StreamEvent::Question {
                message: row.clone(),
            },
        );
    }
    turn::emit(
        state,
        chat_id,
        StreamEvent::Done {
            messages: chat.messages.clone(),
            meta: chat.meta.clone(),
        },
    );

    let reply = match cancel {
        Some(token) => tokio::select! {
            reply = receiver => reply.unwrap_or(Reply::Cancelled),
            _ = token.wait() => Reply::Cancelled,
        },
        None => receiver.await.unwrap_or(Reply::Cancelled),
    };
    state.questions.forget(&id);

    match reply {
        Reply::Answered(answers) => envelope(&mask, &answers),
        Reply::Declined => "The user skipped the questions without answering them. Do not ask the same things again: decide with what you have, or carry on and tell them what you assumed.".into(),
        Reply::Cancelled => {
            // Stopped, closed or lost: the turn cannot use an answer any more,
            // so the card stops asking for one.
            expire_waiting(state, chat_id, &id);
            "The user stopped the turn before answering; nobody saw these answers. Ask again only if the work still needs it.".into()
        }
    }
}

/// The reader's answer, from the card: release the parked turn and record it
/// on the message, so the thread draws the answer where the question was.
pub fn answer(
    state: &AppState,
    chat_id: &str,
    message_id: &str,
    incoming: IncomingAnswers,
) -> Result<Message, String> {
    let chat = state.store.load(chat_id)?;
    let questionnaire = open_questionnaire(&chat, message_id)?;
    let answers = collect(&questionnaire, incoming);

    // Release first: a delivered answer is applied by the turn, and a question
    // that could not be delivered must not be drawn as answered.
    state
        .questions
        .deliver(message_id, Reply::Answered(answers.clone()))
        .or_else(|error| {
            // The turn is gone. Say so, and leave a card that says the same.
            expire(state, chat_id, message_id);
            Err(error)
        })?;
    let saved = settle(state, chat_id, message_id, STATUS_ANSWERED, Some(answers))?;
    Ok(saved)
}

/// The reader pressed Skip: the questions were seen, and not answered.
pub fn decline(state: &AppState, chat_id: &str, message_id: &str) -> Result<Message, String> {
    let chat = state.store.load(chat_id)?;
    open_questionnaire(&chat, message_id)?;
    state
        .questions
        .deliver(message_id, Reply::Declined)
        .or_else(|error| {
            expire(state, chat_id, message_id);
            Err(error)
        })?;
    settle(state, chat_id, message_id, STATUS_DECLINED, None)
}

/// Release every question one chat is waiting on, because its run is over.
/// Called from the stop paths: a card that can never be answered must stop
/// looking answerable.
pub fn close_chat(state: &AppState, chat_id: &str) {
    for id in state.questions.close_chat(chat_id) {
        expire_waiting(state, chat_id, &id);
    }
}

/// Mark a card as no longer answerable, when its turn is already gone.
pub fn expire(state: &AppState, chat_id: &str, message_id: &str) {
    expire_waiting(state, chat_id, message_id);
}

/// Expire one card, unless it is already settled: a stopped ask and the end of
/// its turn can both reach the same question, and the window should not be
/// told twice about one card.
fn expire_waiting(state: &AppState, chat_id: &str, message_id: &str) {
    let waiting = state
        .store
        .load(chat_id)
        .ok()
        .and_then(|chat| {
            chat.messages
                .into_iter()
                .find(|message| message.id == message_id)
        })
        .is_some_and(|message| message.status == STATUS_WAITING);
    if waiting {
        let _ = settle(state, chat_id, message_id, STATUS_EXPIRED, None);
    }
}

fn open_questionnaire(chat: &Chat, message_id: &str) -> Result<Questionnaire, String> {
    let message = chat
        .messages
        .iter()
        .find(|message| message.id == message_id)
        .ok_or("That question is no longer in this conversation.")?;
    if message.role != ROLE {
        return Err("That message is not a question.".into());
    }
    let questionnaire = message
        .question
        .clone()
        .ok_or("That question is no longer in this conversation.")?;
    if message.status != STATUS_WAITING {
        return Err("That question has already been answered.".into());
    }
    Ok(questionnaire)
}

fn settle(
    state: &AppState,
    chat_id: &str,
    message_id: &str,
    status: &str,
    answers: Option<Answers>,
) -> Result<Message, String> {
    let saved = state.store.update(chat_id, |chat| {
        if let Some(message) = chat.messages.iter_mut().find(|m| m.id == message_id) {
            message.status = status.to_string();
            if let (Some(question), Some(answers)) = (message.question.as_mut(), answers) {
                question.answers = Some(answers);
            }
        }
        chat.meta.updated_at = now_ms();
    })?;
    state.sync.wake();
    // The card itself first: answered, skipped or expired is a change the
    // reader is looking at, and it must not depend on the conversation being
    // sent whole.
    if let Some(row) = saved.messages.iter().find(|entry| entry.id == message_id) {
        turn::emit(
            state,
            chat_id,
            StreamEvent::Question {
                message: row.clone(),
            },
        );
    }
    turn::emit(
        state,
        chat_id,
        StreamEvent::Done {
            messages: saved.messages.clone(),
            meta: saved.meta.clone(),
        },
    );
    saved
        .messages
        .into_iter()
        .find(|message| message.id == message_id)
        .ok_or_else(|| "That question is no longer in this conversation.".to_string())
}

/// What the window sent, checked against what was asked: an option the card
/// never offered is dropped rather than handed to the model as a real choice.
fn collect(questionnaire: &Questionnaire, incoming: IncomingAnswers) -> Answers {
    let mut answers = Vec::with_capacity(questionnaire.questions.len());
    for (index, question) in questionnaire.questions.iter().enumerate() {
        let raw = incoming.answers.get(index).cloned().unwrap_or_default();
        let mut selected = Vec::new();
        for label in raw.selected {
            let wanted = label.trim();
            if let Some(option) = question
                .options
                .iter()
                .find(|option| option.label.eq_ignore_ascii_case(wanted))
            {
                if !selected.contains(&option.label) {
                    selected.push(option.label.clone());
                }
            }
        }
        if !question.multi {
            selected.truncate(1);
        }
        let text = clean(raw.text, MAX_FREE_TEXT_CHARS);
        let note = clean(raw.note, MAX_FREE_TEXT_CHARS);
        answers.push(QuestionAnswer {
            selected,
            text,
            note,
        });
    }
    Answers {
        answers,
        note: clean(incoming.note, MAX_FREE_TEXT_CHARS),
        at: now_ms(),
    }
}

fn clean(value: Option<String>, max: usize) -> Option<String> {
    value
        .map(|text| text.trim().chars().take(max).collect::<String>())
        .filter(|text| !text.is_empty())
}

/// What the model reads back. One canonical sentence per fact, because a model
/// reads this, not a person: the answers, the notes, what is still blank, and
/// the one note that belongs to all of it.
fn envelope(questionnaire: &Questionnaire, answers: &Answers) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut unanswered: Vec<String> = Vec::new();

    for (index, question) in questionnaire.questions.iter().enumerate() {
        let answer = answers.answers.get(index);
        let Some(answer) = answer.filter(|answer| answer.answer()) else {
            unanswered.push(format!("\"{}\"", question.question));
            continue;
        };
        let mut value = answer.selected.join(", ");
        if let Some(text) = &answer.text {
            if value.is_empty() {
                value = text.clone();
            } else {
                value = format!("{value} (their words: {text})");
            }
        }
        let mut segment = format!("\"{}\"=\"{}\"", question.question, value);
        if let Some(note) = &answer.note {
            segment.push_str(&format!(" (note: {note})"));
        }
        parts.push(segment);
    }

    let mut text = String::new();
    if parts.is_empty() {
        text.push_str("The user answered none of the questions.");
    } else {
        text.push_str(&format!(
            "The user has answered your questions: {}. You can now continue with the user's answers in mind.",
            parts.join(". ")
        ));
    }
    if !unanswered.is_empty() {
        text.push_str(&format!(
            " They left {} unanswered; decide those yourself and say what you assumed.",
            unanswered.join(", ")
        ));
    }
    if let Some(note) = &answers.note {
        text.push_str(&format!(" Note on all of it: {note}"));
    }
    text
}

fn error(message: &str) -> String {
    serde_json::json!({ "error": message }).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn asked() -> Vec<Question> {
        parse(&json!({
            "questions": [
                {
                    "question": "Which database?",
                    "header": "Storage",
                    "options": [
                        { "label": "Postgres", "description": "one server, one file per project" },
                        { "label": "SQLite", "description": "no server at all" }
                    ]
                },
                {
                    "question": "Anything the card must do?",
                }
            ]
        }))
        .expect("valid")
    }

    #[test]
    fn a_question_without_options_is_a_free_text_box() {
        let questions = asked();
        assert_eq!(questions.len(), 2);
        assert_eq!(questions[0].options.len(), 2);
        assert!(questions[1].free_text());
        assert!(!questions[0].multi);
    }

    #[test]
    fn an_option_list_of_one_is_refused_with_what_to_do_instead() {
        let error = parse(&json!({"questions":[{"question":"Pick","options":["only"]}]}))
            .expect_err("refused");
        assert!(error.contains("at least 2"), "{error}");
    }

    #[test]
    fn the_card_adds_its_own_free_text_row_so_the_model_may_not_write_one() {
        let error = parse(&json!({
            "questions": [{
                "question": "Pick",
                "options": [{ "label": "Other" }, { "label": "Postgres" }]
            }]
        }))
        .expect_err("refused");
        assert!(error.contains("free-text"), "{error}");
    }

    #[test]
    fn a_label_the_card_never_offered_is_not_an_answer() {
        let questions = asked();
        let questionnaire = Questionnaire {
            questions,
            answers: None,
        };
        let answers = collect(
            &questionnaire,
            IncomingAnswers {
                answers: vec![
                    IncomingAnswer {
                        selected: vec!["postgres".into(), "MySQL".into()],
                        text: Some("  as long as it is boring  ".into()),
                        note: Some("  ".into()),
                    },
                    IncomingAnswer::default(),
                ],
                note: Some("ship it".into()),
            },
        );
        // Case-insensitive, canonicalised, and only one on a radio question.
        assert_eq!(answers.answers[0].selected, vec!["Postgres".to_string()]);
        assert_eq!(answers.answers[0].text.as_deref(), Some("as long as it is boring"));
        assert!(answers.answers[0].note.is_none(), "a blank note is not a note");
        assert_eq!(answers.note.as_deref(), Some("ship it"));
    }

    #[test]
    fn the_envelope_names_the_answers_the_notes_and_what_is_still_blank() {
        let questionnaire = Questionnaire {
            questions: asked(),
            answers: None,
        };
        let answers = Answers {
            answers: vec![
                QuestionAnswer {
                    selected: vec!["SQLite".into()],
                    text: Some("zero setup".into()),
                    note: Some("no Docker here".into()),
                },
                QuestionAnswer::default(),
            ],
            note: Some("both machines".into()),
            at: 0,
        };
        let text = envelope(&questionnaire, &answers);
        assert!(text.contains("\"Which database?\"=\"SQLite (their words: zero setup)\""), "{text}");
        assert!(text.contains("note: no Docker here"), "{text}");
        assert!(text.contains("left \"Anything the card must do?\" unanswered"), "{text}");
        assert!(text.contains("Note on all of it: both machines"), "{text}");
    }

    #[test]
    fn a_question_nobody_answered_says_so_instead_of_inventing_one() {
        let questionnaire = Questionnaire {
            questions: asked(),
            answers: None,
        };
        let answers = Answers {
            answers: vec![QuestionAnswer::default(), QuestionAnswer::default()],
            note: None,
            at: 0,
        };
        let text = envelope(&questionnaire, &answers);
        assert!(text.starts_with("The user answered none of the questions."), "{text}");
        assert!(!text.contains("You can now continue"), "{text}");
    }
}
