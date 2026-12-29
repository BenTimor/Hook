import type { ChatQuestion, ChatQuestionOption } from "./types";

/**
 * End-of-turn questions: the fenced `question` block the agent writes inside
 * its message, and the compact `Answers:` message the person sends back.
 *
 * This is chat-only syntax, parsed here and never by the document dialect: a
 * Hook Workspace document or a user's own Markdown is not a place where a
 * question form appears. Older products that do not know the block draw it as
 * the code block it is, so the JSON stays readable instead of being lost.
 */

/** The info string of the fence that carries a questionnaire. */
export const QUESTION_FENCE = "question";

/** The limits `question::parse` enforces in hook-core, repeated for the card. */
const MAX_QUESTIONS = 6;
const MIN_OPTIONS = 2;
const MAX_OPTIONS = 8;
const MAX_QUESTION_CHARS = 400;
const MAX_HEADER_CHARS = 24;
const MAX_LABEL_CHARS = 80;
const MAX_DESCRIPTION_CHARS = 240;

/** One stretch of an assistant message: prose, or the questions in it. */
export type QuestionPart =
  | { kind: "text"; text: string }
  | { kind: "questions"; questions: ChatQuestion[]; raw: string };

/** What the reader gave one question, as the composer draft holds it. */
export interface DraftAnswerValue {
  selected?: string[];
  text?: string;
  note?: string;
}

/** One question of a message with what the person has given it so far. */
export interface AnswerItem {
  question: string;
  answer: DraftAnswerValue;
  skipped: boolean;
}

function clip(text: string, max: number): string {
  return Array.from(text).slice(0, max).join("");
}

const OTHER_LABEL = "other";

/**
 * The same questionnaire `ask` takes, checked against the same limits. A block
 * that does not pass is not a question form: it stays the code block it was,
 * so the person still sees what the agent wrote.
 */
export function parseQuestionnaire(raw: unknown): ChatQuestion[] | null {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { questions?: unknown }).questions)
      ? ((raw as { questions: unknown[] }).questions)
      : null;
  if (!list || list.length === 0 || list.length > MAX_QUESTIONS) return null;

  const questions: ChatQuestion[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") return null;
    const item = entry as Record<string, unknown>;
    const text = typeof item.question === "string" ? item.question.trim() : "";
    if (!text) return null;
    const headerRaw = typeof item.header === "string" ? item.header.trim() : "";
    const header = headerRaw ? clip(headerRaw, MAX_HEADER_CHARS) : undefined;

    const options: ChatQuestionOption[] = [];
    if (item.options !== undefined && item.options !== null) {
      if (!Array.isArray(item.options)) return null;
      if (item.options.length > 0 && item.options.length < MIN_OPTIONS) return null;
      if (item.options.length > MAX_OPTIONS) return null;
      for (const rawOption of item.options) {
        let label = "";
        let description: string | undefined;
        if (typeof rawOption === "string") {
          label = rawOption.trim();
        } else if (rawOption && typeof rawOption === "object") {
          const option = rawOption as Record<string, unknown>;
          label = typeof option.label === "string" ? option.label.trim() : "";
          const desc = typeof option.description === "string" ? option.description.trim() : "";
          description = desc ? clip(desc, MAX_DESCRIPTION_CHARS) : undefined;
        }
        if (!label) return null;
        const plain = label.toLowerCase();
        if (plain === OTHER_LABEL || plain.startsWith("type something")) return null;
        options.push({
          label: clip(label, MAX_LABEL_CHARS),
          ...(description ? { description } : {}),
        });
      }
    }

    const multi = item.multiSelect === true && options.length > 0;
    questions.push({
      question: clip(text, MAX_QUESTION_CHARS),
      ...(header ? { header } : {}),
      options,
      multi,
    });
  }
  return questions;
}

const OPEN_FENCE = /^\s*(`{3,})\s*question\s*$/;

/**
 * Split an assistant message into the prose around its `question` blocks and
 * the questionnaires themselves. A block that is still streaming, or whose
 * JSON does not pass `parseQuestionnaire`, stays prose: the Markdown renderer
 * draws it as the code block it is.
 */
export function splitQuestionBlocks(content: string): QuestionPart[] {
  if (!content) return [];
  if (!content.includes("```")) {
    return content.trim() ? [{ kind: "text", text: content }] : [];
  }
  const lines = content.split(/\r?\n/);
  const parts: QuestionPart[] = [];
  let buffer: string[] = [];
  const flush = () => {
    if (buffer.length === 0) return;
    const text = buffer.join("\n").replace(/^\n+|\n+$/g, "");
    buffer = [];
    if (text.trim()) parts.push({ kind: "text", text });
  };

  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    const open = OPEN_FENCE.exec(line);
    if (!open) {
      buffer.push(line);
      index += 1;
      continue;
    }
    const ticks = open[1].length;
    const close = new RegExp(`^\\s*` + "`" + `{${ticks},}\\s*$`);
    let end = index + 1;
    while (end < lines.length && !close.test(lines[end])) end += 1;
    if (end >= lines.length) {
      // No closing fence yet (still streaming): the rest is prose for now.
      buffer.push(...lines.slice(index));
      break;
    }
    const body = lines.slice(index + 1, end).join("\n");
    let questions: ChatQuestion[] | null = null;
    try {
      questions = parseQuestionnaire(JSON.parse(body.trim()));
    } catch {
      questions = null;
    }
    if (!questions) {
      buffer.push(...lines.slice(index, end + 1));
    } else {
      flush();
      parts.push({
        kind: "questions",
        questions,
        raw: lines.slice(index, end + 1).join("\n"),
      });
    }
    index = end + 1;
  }
  flush();
  return parts;
}

/** The questionnaires embedded in one assistant message, in reading order. */
export function questionBlocksOf(content: string): ChatQuestion[][] {
  return splitQuestionBlocks(content)
    .filter((part): part is Extract<QuestionPart, { kind: "questions" }> => part.kind === "questions")
    .map((part) => part.questions);
}

/** True when a question has a selection or words in it (a note alone is not one). */
export function isAnswerGiven(answer: DraftAnswerValue | undefined): boolean {
  if (!answer) return false;
  return Boolean(answer.selected?.length) || Boolean(answer.text?.trim());
}

/** One answer on one line, for the card and for the chip. */
export function answerSummary(answer: DraftAnswerValue | undefined): string {
  if (!answer) return "";
  const parts: string[] = [];
  if (answer.selected?.length) parts.push(answer.selected.join(", "));
  const text = answer.text?.trim();
  if (text) parts.push(answer.selected?.length ? `“${text}”` : text);
  return parts.join(" · ");
}

/**
 * The user message a sent answer becomes. One line that starts with
 * `Answers:`, the same `"Q"="A"` shape the mid-turn envelope uses, so the model
 * reads one format whichever way it asked. Every question of the interactive
 * message is named; an unanswered one is marked `skipped`. `null` when nothing
 * was answered.
 */
export function formatAnswersMessage(items: AnswerItem[]): string | null {
  let answered = false;
  const segments = items.map((item) => {
    const note = item.skipped ? "" : item.answer.note?.trim() ?? "";
    if (!item.skipped && isAnswerGiven(item.answer)) {
      answered = true;
      let value = (item.answer.selected ?? []).join(", ");
      const text = item.answer.text?.trim();
      if (text) value = value ? `${value} (their words: ${text})` : text;
      return `"${item.question}"="${value}"${note ? ` (note: ${note})` : ""}`;
    }
    return `"${item.question}"="skipped"`;
  });
  if (!answered) return null;
  return `Answers: ${segments.join(". ")}`;
}

/** True for the compact user message a sent `Answers:` line makes. */
export function isAnswersMessage(content: string): boolean {
  return /^Answers:\s/.test(content.trim());
}

/** `typed` and the answers as one message: the person's words first. */
export function withAnswers(typed: string, answers: string): string {
  const text = typed.trim();
  return text ? `${text}\n\n${answers}` : answers;
}
