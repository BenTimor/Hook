import { useState } from "react";
import { Check } from "lucide-react";

import type { ChatQuestion } from "./types";
import type { DraftAnswerValue } from "./chatQuestions";
import type { DraftItem } from "./questionDrafts";
import { setDraftAnswer, setDraftSkipped } from "./questionDrafts";
import { useQuestionDraft } from "./useQuestionDraft";
import "./chat.css";

export interface InlineQuestionsProps {
  messageId: string;
  /** Which `question` block of the message this is, in reading order. */
  blockIndex: number;
  questions: ChatQuestion[];
  /**
   * True only for the last turn's message: its questions are a form and the
   * answers collect in the composer. Older messages show the questions static.
   */
  interactive: boolean;
  conversationId?: string | null;
}

/** One question of a message, as a controlled card while it is interactive. */
function InlineQuestion({
  question,
  item,
  onAnswer,
  onSkip,
}: {
  question: ChatQuestion;
  item?: DraftItem;
  onAnswer: (patch: DraftAnswerValue) => void;
  onSkip: (skipped: boolean) => void;
}) {
  const answer = item?.answer ?? { selected: [], text: "", note: "" };
  const skipped = item?.skipped ?? false;
  const selected = answer.selected;
  const multi = Boolean(question.multi) && question.options.length > 0;
  const freeText = question.options.length === 0;
  // The reader opened the "Something else" row themselves; words already there
  // keep it open.
  const [writing, setWriting] = useState(Boolean(answer.text) && selected.length === 0);
  const [noteOpen, setNoteOpen] = useState(Boolean(answer.note));
  const disabled = skipped;
  const showText = freeText || writing || answer.text !== "";

  const toggle = (label: string) => {
    if (disabled) return;
    if (multi) {
      const next = selected.includes(label)
        ? selected.filter((item) => item !== label)
        : [...selected, label];
      onAnswer({ selected: next });
      return;
    }
    const picked = selected[0] === label;
    setWriting(false);
    onAnswer({ selected: picked ? [] : [label], text: picked ? answer.text : "" });
  };

  const openWriting = () => {
    if (disabled) return;
    setWriting(true);
  };

  return (
    <div className="q-card q-inline-card" data-skipped={skipped || undefined}>
      <div className="q-item-head">
        {question.header ? <span className="q-chip">{question.header}</span> : <span />}
        {skipped ? (
          <button
            type="button"
            className="q-link q-skip"
            onClick={() => onSkip(false)}
          >
            Answer instead
          </button>
        ) : (
          <button
            type="button"
            className="q-link q-skip"
            onClick={() => onSkip(true)}
          >
            Skip
          </button>
        )}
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
            const picked = selected.includes(option.label);
            return (
              <button
                type="button"
                key={option.label}
                className="q-opt"
                role={multi ? "checkbox" : "radio"}
                aria-checked={picked}
                data-selected={picked || undefined}
                disabled={disabled}
                onClick={() => toggle(option.label)}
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
          {!writing ? (
            <button
              type="button"
              className="q-opt q-opt-other"
              role={multi ? "checkbox" : "radio"}
              aria-checked={false}
              disabled={disabled}
              onClick={openWriting}
            >
              <span className="q-mark" data-multi={multi || undefined} aria-hidden="true" />
              <span className="q-opt-text">
                <span className="q-label">Something else</span>
                <span className="q-desc">Answer in your own words.</span>
              </span>
            </button>
          ) : null}
        </div>
      ) : null}

      {showText ? (
        <textarea
          className="q-input"
          rows={freeText ? 3 : 2}
          placeholder={freeText ? "Your answer…" : "In your own words…"}
          value={answer.text}
          disabled={disabled}
          dir="auto"
          onChange={(event) => onAnswer({ text: event.target.value })}
          aria-label={freeText ? question.question : `${question.question} — something else`}
        />
      ) : null}

      {noteOpen || answer.note ? (
        <textarea
          className="q-note-input"
          rows={2}
          placeholder="A note for this answer (optional)…"
          value={answer.note}
          disabled={disabled}
          dir="auto"
          onChange={(event) => onAnswer({ note: event.target.value })}
          aria-label={`A note for: ${question.question}`}
        />
      ) : (
        <button
          type="button"
          className="q-add-note"
          disabled={disabled}
          onClick={() => setNoteOpen(true)}
        >
          Add a note
        </button>
      )}

      {skipped ? <p className="q-hint">Skipped — the agent will be told you skipped it.</p> : null}
    </div>
  );
}

/** The questions of one message: a form on the last turn, a static record before it. */
export function InlineQuestions({
  messageId,
  blockIndex,
  questions,
  interactive,
  conversationId,
}: InlineQuestionsProps) {
  const draft = useQuestionDraft(conversationId);
  const items =
    interactive && draft?.messageId === messageId
      ? draft.items.filter((item) => item.blockIndex === blockIndex)
      : [];

  if (!interactive) {
    return (
      <div className="inline-questions" data-static="true">
        {questions.map((question, index) => (
          <div className="q-card q-inline-card" data-settled="true" key={index}>
            {question.header ? (
              <div className="q-item-head">
                <span className="q-chip">{question.header}</span>
              </div>
            ) : null}
            <p className="q-text" dir="auto">
              {question.question}
            </p>
            {question.options.length > 0 ? (
              <ul className="q-static-options">
                {question.options.map((option) => (
                  <li key={option.label}>
                    <span className="q-label" dir="auto">
                      {option.label}
                    </span>
                    {option.description ? (
                      <span className="q-desc" dir="auto">
                        {option.description}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="q-none">Free-text answer</p>
            )}
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="inline-questions" data-interactive="true">
      <div className="q-head">
        <span className="q-stamp">The agent is asking</span>
        {questions.length > 1 ? (
          <span className="q-count">{questions.length} questions</span>
        ) : null}
      </div>
      {questions.map((question, index) => {
        const item = items.find((entry) => entry.index === index);
        const itemKey = item?.key ?? null;
        return (
          <InlineQuestion
            key={itemKey ?? `${messageId}|${blockIndex}|${index}|empty`}
            question={question}
            item={item}
            onAnswer={(patch) => {
              if (itemKey) setDraftAnswer(conversationId, itemKey, patch);
            }}
            onSkip={(skipped) => {
              if (itemKey) setDraftSkipped(conversationId, itemKey, skipped);
            }}
          />
        );
      })}
    </div>
  );
}
