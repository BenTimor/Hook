import { useState, type KeyboardEvent } from "react";
import { ArrowLeft, ArrowRight, Check } from "lucide-react";

import type {
  ChatMessage,
  ChatQuestion,
  ChatQuestionAnswer,
  ChatQuestionAnswers,
} from "./types";
import "./chat.css";

/** What the card is holding for one question, before it is submitted. */
interface Draft {
  selected: string[];
  text: string;
  note: string;
  /** The note field is open. A note with words in it is never closed. */
  noteOpen: boolean;
  /** The reader is answering in their own words instead of picking an option. */
  writing: boolean;
}

function draftOf(answer?: ChatQuestionAnswer): Draft {
  return {
    selected: answer?.selected ?? [],
    text: answer?.text ?? "",
    note: answer?.note ?? "",
    noteOpen: Boolean(answer?.note),
    writing: Boolean(answer?.text) && !(answer?.selected?.length ?? 0),
  };
}

function answered(question: ChatQuestion, draft: Draft): boolean {
  const typed = draft.text.trim() !== "";
  // A chosen option is an answer; on a single-choice question it is the answer,
  // because typing in "Something else" is the other way to give one.
  const picked = question.multi ? draft.selected.length > 0 : !draft.writing && draft.selected.length > 0;
  return typed || picked;
}

function submittedAnswer(question: ChatQuestion, draft: Draft): ChatQuestionAnswer {
  const multi = Boolean(question.multi) && question.options.length > 0;
  const selected = multi ? draft.selected : draft.writing ? [] : draft.selected;
  // A single-choice question answers in one voice: the picked option, or the
  // words typed in "Something else". The text kept from an earlier attempt is
  // not submitted behind the reader's back once an option is chosen again.
  const keepText = multi || question.options.length === 0 || draft.writing;
  const text = keepText ? draft.text.trim() : "";
  const note = draft.note.trim();
  return {
    ...(selected.length ? { selected } : {}),
    ...(text ? { text } : {}),
    ...(note ? { note } : {}),
  };
}

/** One answer on one line, for the review step and the record after it. */
function summaryOf(answer: ChatQuestionAnswer): string {
  const parts: string[] = [];
  if (answer.selected?.length) parts.push(answer.selected.join(", "));
  if (answer.text) parts.push(answer.selected?.length ? `“${answer.text}”` : answer.text);
  return parts.join(" · ");
}

/** One answer, as the thread reads it back after it was submitted. */
function AnswerLine({ answer }: { answer?: ChatQuestionAnswer }) {
  if (!answer || !summaryOf(answer)) return <p className="q-none">No answer</p>;
  return (
    <>
      <p className="q-reply" dir="auto">
        {summaryOf(answer)}
      </p>
      {answer.note ? (
        <p className="q-note-line" dir="auto">
          <span>Note</span> {answer.note}
        </p>
      ) : null}
    </>
  );
}

export interface QuestionItemProps<M extends ChatMessage> {
  message: M;
  /** Send the answers back. Without it the card is read-only, and says so. */
  onAnswer?: (message: M, answers: ChatQuestionAnswers) => void;
  /** Skip the whole questionnaire: the agent is told nobody answered. */
  onDecline?: (message: M) => void;
}

/**
 * The agent's question.
 *
 * One question at a time, the way a survey works: arrows to move between them,
 * and a review step at the end that lists every answer, takes one note for all
 * of it, and submits once. The turn is parked while the card is up, so this is
 * also the place the conversation is waiting on.
 *
 * A questionnaire with a single question has no review step: the one question
 * carries the Submit itself.
 */
export function QuestionItem<M extends ChatMessage>({
  message,
  onAnswer,
  onDecline,
}: QuestionItemProps<M>) {
  const questionnaire = message.question;
  const [drafts, setDrafts] = useState<Draft[]>(() =>
    (questionnaire?.questions ?? []).map((_question, index) =>
      draftOf(questionnaire?.answers?.answers[index]),
    ),
  );
  const [note, setNote] = useState(questionnaire?.answers?.note ?? "");
  // Which question is on screen. `count` is the review step, which only exists
  // when there is more than one question.
  const [step, setStep] = useState(0);
  // The reader came back to a question from the review step: the forward arrow
  // returns them there instead of walking through the rest again.
  const [fromReview, setFromReview] = useState(false);

  if (!questionnaire) return null;

  const questions = questionnaire.questions;
  const count = questions.length;
  const many = count > 1;
  const status = message.status ?? "waiting";
  const waiting = status === "waiting";
  const answers = questionnaire.answers;
  const reviewing = many && step >= count;
  const current = Math.min(step, count - 1);

  const change = (index: number, patch: Partial<Draft>) => {
    setDrafts((list) => list.map((draft, at) => (at === index ? { ...draft, ...patch } : draft)));
  };

  const toggle = (index: number, question: ChatQuestion, label: string) => {
    const draft = drafts[index];
    if (question.multi) {
      const selected = draft.selected.includes(label)
        ? draft.selected.filter((item) => item !== label)
        : [...draft.selected, label];
      change(index, { selected });
      return;
    }
    // One choice at a time, and picking one is choosing not to write your own.
    change(index, { selected: [label], writing: false });
  };

  const blanks = questions.filter((question, index) => !answered(question, drafts[index])).length;
  const any = questions.some(
    (question, index) => answered(question, drafts[index]) || drafts[index].note.trim(),
  );
  const canSubmit = Boolean(onAnswer) && (any || note.trim() !== "");

  const submit = () => {
    if (!onAnswer || !canSubmit) return;
    onAnswer(message, {
      answers: questions.map((question, index) => submittedAnswer(question, drafts[index])),
      ...(note.trim() ? { note: note.trim() } : {}),
    });
  };

  const forward = () => {
    if (!many) {
      submit();
      return;
    }
    if (reviewing) {
      submit();
      return;
    }
    if (fromReview) {
      setFromReview(false);
      setStep(count);
      return;
    }
    setStep(step + 1);
  };

  const back = () => {
    setFromReview(false);
    setStep(reviewing ? count - 1 : Math.max(0, step - 1));
  };

  const submitOnChord = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      forward();
    }
  };

  // Asked and answered: the conversation keeps the record, as a short summary.
  if (!waiting) {
    return (
      <div className="msg q-msg" data-role="question" data-status={status}>
        <div className="q-card" data-settled="true">
          <div className="q-head">
            <span className="q-stamp">
              {status === "answered"
                ? "You answered"
                : status === "declined"
                  ? "You skipped this"
                  : "No longer waiting for an answer"}
            </span>
            {count > 1 ? <span className="q-count">{count} questions</span> : null}
          </div>
          <ol className="q-settled">
            {questions.map((question, index) => (
              <li key={index}>
                {question.header ? <span className="q-chip">{question.header}</span> : null}
                <p className="q-text" dir="auto">
                  {question.question}
                </p>
                <AnswerLine answer={answers?.answers[index]} />
              </li>
            ))}
          </ol>
          {answers?.note ? (
            <p className="q-note-line" dir="auto">
              <span>Note</span> {answers.note}
            </p>
          ) : null}
        </div>
      </div>
    );
  }

  const question = questions[current];
  const draft = drafts[current];
  const multi = Boolean(question.multi) && question.options.length > 0;
  const freeText = question.options.length === 0;
  const progress = reviewing ? 1 : (current + 1) / count;

  const forwardLabel = reviewing
    ? "Submit"
    : !many
      ? "Submit"
      : fromReview
        ? "Back to answers"
        : current === count - 1
          ? "Review answers"
          : "Next";

  return (
    <div className="msg q-msg" data-role="question" data-status="waiting">
      <div className="q-card">
        <div className="q-head">
          <span className="q-stamp">{onAnswer ? "The agent is asking" : "The agent asked"}</span>
          {many ? (
            <span className="q-count">
              {reviewing ? "Your answers" : `${current + 1} of ${count}`}
            </span>
          ) : null}
        </div>

        {many ? (
          <div
            className="q-progress"
            role="progressbar"
            aria-valuemin={1}
            aria-valuemax={count}
            aria-valuenow={reviewing ? count : current + 1}
            aria-label={`Question ${reviewing ? count : current + 1} of ${count}`}
          >
            <i style={{ inlineSize: `${progress * 100}%` }} />
          </div>
        ) : null}

        {reviewing ? (
          <div className="q-review">
            <ul className="q-review-list">
              {questions.map((asked, index) => {
                const answer = submittedAnswer(asked, drafts[index]);
                const given = answered(asked, drafts[index]) && summaryOf(answer) !== "";
                return (
                  <li key={index}>
                    <button
                      type="button"
                      className="q-review-row"
                      onClick={() => {
                        setFromReview(true);
                        setStep(index);
                      }}
                    >
                      <span className="q-review-text">
                        <span className="q-review-q" dir="auto">
                          {asked.question}
                        </span>
                        <span
                          className={given ? "q-review-a" : "q-review-none"}
                          dir="auto"
                        >
                          {given ? summaryOf(answer) : "No answer — the agent will decide"}
                        </span>
                      </span>
                      <span className="q-review-change">Change</span>
                    </button>
                  </li>
                );
              })}
            </ul>
            <textarea
              className="q-note-input q-global-note"
              rows={2}
              placeholder="Anything else for the agent? (optional)…"
              value={note}
              dir="auto"
              onChange={(event) => setNote(event.target.value)}
              onKeyDown={submitOnChord}
              aria-label="A note for all of the questions"
            />
          </div>
        ) : (
          <div className="q-item">
            <div className="q-item-head">
              {question.header ? <span className="q-chip">{question.header}</span> : null}
            </div>
            <p className="q-text" dir="auto">
              {question.question}
            </p>

            {question.options.length > 0 ? (
              <div
                className="q-options"
                role={multi ? "group" : "radiogroup"}
                aria-label={question.question}
              >
                {question.options.map((option) => {
                  const picked = (multi || !draft.writing) && draft.selected.includes(option.label);
                  return (
                    <button
                      type="button"
                      key={option.label}
                      className="q-opt"
                      role={multi ? "checkbox" : "radio"}
                      aria-checked={picked}
                      data-selected={picked || undefined}
                      disabled={!onAnswer}
                      onClick={() => toggle(current, question, option.label)}
                    >
                      <span className="q-mark" data-multi={multi || undefined} aria-hidden="true">
                        {picked ? <Check strokeWidth={3} /> : null}
                      </span>
                      <span className="q-opt-text">
                        <span className="q-label" dir="auto">
                          {option.label}
                        </span>
                        {option.description ? (
                          <span className="q-desc" dir="auto">
                            {option.description}
                          </span>
                        ) : null}
                      </span>
                    </button>
                  );
                })}

                {!multi ? (
                  <button
                    type="button"
                    className="q-opt q-opt-other"
                    role="radio"
                    aria-checked={draft.writing}
                    data-selected={draft.writing || undefined}
                    disabled={!onAnswer}
                    onClick={() =>
                      change(current, {
                        writing: !draft.writing,
                        selected: draft.writing ? draft.selected : [],
                      })
                    }
                  >
                    <span className="q-mark" aria-hidden="true">
                      {draft.writing ? <Check strokeWidth={3} /> : null}
                    </span>
                    <span className="q-opt-text">
                      <span className="q-label">Something else</span>
                      <span className="q-desc">Answer in your own words.</span>
                    </span>
                  </button>
                ) : null}
              </div>
            ) : null}

            {/* The box a chosen "Something else" opens, and the only field a
                free-text question has. Kept out of the layout until it is
                needed, so an option list does not sit above an empty box. */}
            {freeText || draft.writing || (multi && draft.text) ? (
              <textarea
                className="q-input"
                rows={freeText ? 3 : 2}
                placeholder={freeText ? "Your answer…" : "In your own words…"}
                value={draft.text}
                disabled={!onAnswer}
                dir="auto"
                onChange={(event) => change(current, { text: event.target.value })}
                onKeyDown={submitOnChord}
                aria-label={freeText ? question.question : `${question.question} — something else`}
              />
            ) : null}

            {draft.noteOpen || draft.note ? (
              <textarea
                className="q-note-input"
                rows={2}
                placeholder="A note for this answer (optional)…"
                value={draft.note}
                disabled={!onAnswer}
                dir="auto"
                onChange={(event) => change(current, { note: event.target.value })}
                onKeyDown={submitOnChord}
                aria-label={`A note for: ${question.question}`}
              />
            ) : (
              <button
                type="button"
                className="q-add-note"
                disabled={!onAnswer}
                onClick={() => change(current, { noteOpen: true })}
              >
                Add a note
              </button>
            )}
          </div>
        )}

        {onAnswer ? (
          <div className="q-foot">
            {reviewing ? (
              <p className="q-hint">
                {blanks > 0
                  ? `${blanks} unanswered — the agent will decide ${blanks === 1 ? "it" : "those"} itself`
                  : "Ready when you are"}
              </p>
            ) : null}
            <div className="q-actions">
              {onDecline ? (
                <button type="button" className="q-link" onClick={() => onDecline(message)}>
                  Skip
                </button>
              ) : (
                <span />
              )}
              <div className="q-nav">
                {many && (reviewing || current > 0) ? (
                  <button type="button" className="pill-btn" onClick={back}>
                    <ArrowLeft strokeWidth={2} />
                    Back
                  </button>
                ) : null}
                <button
                  type="button"
                  className="pill-btn"
                  data-primary="true"
                  disabled={(reviewing || !many) && !canSubmit}
                  onClick={forward}
                >
                  {forwardLabel}
                  {reviewing || !many ? null : <ArrowRight strokeWidth={2} />}
                </button>
              </div>
            </div>
          </div>
        ) : (
          <p className="q-hint q-hint-only">Answer this in Hook on the computer that is running it.</p>
        )}
      </div>
    </div>
  );
}
