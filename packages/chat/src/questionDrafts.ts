import type { ChatQuestion } from "./types";
import { formatAnswersMessage, withAnswers, type AnswerItem, type DraftAnswerValue } from "./chatQuestions.ts";

/**
 * The answers a person has picked on the last turn's questions but not sent
 * yet: the `Answers` chip above the composer and the `Send answers` button read
 * this, and a message the person types takes it along.
 *
 * Kept per conversation in this client process only: not persisted and not
 * synced. A reload, another device or a new turn starts with nothing picked, and
 * the questions of an older turn are static anyway.
 */

export interface DraftItem {
  /** Stable inside the conversation: message id, block and question index. */
  key: string;
  messageId: string;
  blockIndex: number;
  index: number;
  question: ChatQuestion;
  /** Strings, not optional fields, so an input can stay controlled. */
  answer: { selected: string[]; text: string; note: string };
  skipped: boolean;
}

export interface QuestionDraft {
  messageId: string;
  /** Every question of the interactive message, in reading order. */
  items: DraftItem[];
}

/** The questions of one message, as the card registers them. */
export interface DraftQuestion {
  blockIndex: number;
  index: number;
  question: ChatQuestion;
}

/** What `takePendingAnswers` removed, for putting back if the send failed. */
export interface TakenAnswers {
  draft: QuestionDraft;
  /** The `Answers: …` line, or null when nothing was answered. */
  text: string | null;
}

function conversationKey(conversationId: string | null | undefined): string {
  return conversationId ?? "default";
}

export function draftItemKey(messageId: string, blockIndex: number, index: number): string {
  return `${messageId}|${blockIndex}|${index}`;
}

let drafts = new Map<string, QuestionDraft>();
const listeners = new Set<() => void>();

function replace(next: Map<string, QuestionDraft>) {
  drafts = next;
  for (const listener of listeners) listener();
}

export function subscribeQuestionDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The stable snapshot for a conversation, for `useSyncExternalStore`. */
export function questionDraftOf(conversationId?: string | null): QuestionDraft | undefined {
  return drafts.get(conversationKey(conversationId));
}

const empty = () => ({ selected: [] as string[], text: "", note: "" });

/**
 * Register the interactive message's questions with the draft: the card calls
 * this so a sent answer can name a question the person left alone as skipped.
 * Answers already picked for the same message are kept.
 */
export function ensureQuestions(
  conversationId: string | null | undefined,
  messageId: string,
  questions: DraftQuestion[],
): void {
  if (questions.length === 0) return;
  const key = conversationKey(conversationId);
  const current = drafts.get(key);
  const wanted = questions.map((entry) => draftItemKey(messageId, entry.blockIndex, entry.index));
  const sameMessage = current?.messageId === messageId;
  if (
    sameMessage &&
    current.items.length === questions.length &&
    current.items.every((item, at) => item.key === wanted[at])
  ) {
    return;
  }
  const previous = new Map<string, DraftItem>();
  if (sameMessage && current) for (const item of current.items) previous.set(item.key, item);
  const items: DraftItem[] = questions.map((entry) => {
    const itemKey = draftItemKey(messageId, entry.blockIndex, entry.index);
    const kept = previous.get(itemKey);
    return {
      key: itemKey,
      messageId,
      blockIndex: entry.blockIndex,
      index: entry.index,
      question: entry.question,
      answer: kept ? { ...kept.answer } : empty(),
      skipped: kept?.skipped ?? false,
    };
  });
  const next = new Map(drafts);
  next.set(key, { messageId, items });
  replace(next);
}

/** Drop a draft that belongs to a message that is no longer the last turn. */
export function pruneDraft(conversationId: string | null | undefined, activeMessageId: string | null): void {
  const key = conversationKey(conversationId);
  const current = drafts.get(key);
  if (!current) return;
  if (activeMessageId && current.messageId === activeMessageId) return;
  const next = new Map(drafts);
  next.delete(key);
  replace(next);
}

export function clearQuestionDraft(conversationId: string | null | undefined): void {
  const key = conversationKey(conversationId);
  if (!drafts.has(key)) return;
  const next = new Map(drafts);
  next.delete(key);
  replace(next);
}

function updateItem(
  conversationId: string | null | undefined,
  itemKey: string,
  change: (item: DraftItem) => DraftItem,
): void {
  const key = conversationKey(conversationId);
  const current = drafts.get(key);
  if (!current) return;
  let changed = false;
  const items = current.items.map((item) => {
    if (item.key !== itemKey) return item;
    const next = change(item);
    if (next !== item) changed = true;
    return next;
  });
  if (!changed) return;
  const next = new Map(drafts);
  next.set(key, { ...current, items });
  replace(next);
}

/** Change one question's answer from the card. Any answer clears `skipped`. */
export function setDraftAnswer(
  conversationId: string | null | undefined,
  itemKey: string,
  patch: DraftAnswerValue,
): void {
  updateItem(conversationId, itemKey, (item) => {
    const answer = {
      selected: patch.selected ?? item.answer.selected,
      text: patch.text ?? item.answer.text,
      note: patch.note ?? item.answer.note,
    };
    const given = answer.selected.length > 0 || answer.text.trim() !== "";
    const skipped = given ? false : item.skipped;
    return { ...item, answer, skipped };
  });
}

/** Skip a question, or take the skip back. Skipping clears what was given. */
export function setDraftSkipped(
  conversationId: string | null | undefined,
  itemKey: string,
  skipped: boolean,
): void {
  updateItem(conversationId, itemKey, (item) => {
    if (skipped) {
      return { ...item, answer: empty(), skipped: true };
    }
    return item.skipped ? { ...item, skipped: false } : item;
  });
}

/** Whether at least one question has a real answer (notes alone do not count). */
export function draftAnsweredCount(draft: QuestionDraft | undefined): number {
  if (!draft) return 0;
  return draft.items.filter(
    (item) =>
      !item.skipped &&
      (item.answer.selected.length > 0 || item.answer.text.trim() !== ""),
  ).length;
}

function answerItems(draft: QuestionDraft): AnswerItem[] {
  return draft.items.map((item) => ({
    question: item.question.question,
    answer: {
      selected: item.answer.selected,
      text: item.answer.text,
      note: item.answer.note,
    },
    skipped: item.skipped,
  }));
}

/** The `Answers: …` line for a draft, or null when nothing is answered. */
export function draftAnswersText(draft: QuestionDraft | undefined): string | null {
  if (!draft) return null;
  return formatAnswersMessage(answerItems(draft));
}

/**
 * Remove the conversation's draft and hand back what was removed. A send
 * always takes the draft (even one with no answer in it): the message it
 * belonged to stops being the last turn.
 */
export function takePendingAnswers(
  conversationId: string | null | undefined,
): TakenAnswers | null {
  const key = conversationKey(conversationId);
  const draft = drafts.get(key);
  if (!draft) return null;
  const next = new Map(drafts);
  next.delete(key);
  replace(next);
  return { draft, text: draftAnswersText(draft) };
}

/** Put a taken draft back, when the send that took it failed. */
export function restorePendingAnswers(
  conversationId: string | null | undefined,
  taken: TakenAnswers | null,
): void {
  if (!taken) return;
  const key = conversationKey(conversationId);
  if (drafts.has(key)) return;
  const next = new Map(drafts);
  next.set(key, taken.draft);
  replace(next);
}

/**
 * The outgoing message text for a send: the typed words, with the picked
 * answers attached when there are any. Also takes the draft, so the chip clears
 * the moment the message is on its way.
 */
export function composeOutgoing(
  conversationId: string | null | undefined,
  typed: string,
): { text: string; taken: TakenAnswers | null } {
  const taken = takePendingAnswers(conversationId);
  const answers = taken?.text ?? null;
  if (!answers) return { text: typed.trim(), taken };
  return { text: withAnswers(typed, answers), taken };
}
