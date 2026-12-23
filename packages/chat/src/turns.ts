import type { ChatMessage, StreamStep } from "./types";
import type { ToolStep, WorkStep } from "./WorkSteps";

/** A user message drawn on its own. */
export interface MessageBlock<M extends ChatMessage> {
  type: "message";
  key: string;
  message: M;
}

/** One message the model wrote, in the turn's own order. */
export interface AnswerTextPart<M extends ChatMessage> {
  kind: "text";
  key: string;
  message: M;
  text: string;
}

/** One fold of thinking and tool calls between two messages. */
export interface AnswerWorkPart {
  kind: "work";
  key: string;
  steps: WorkStep[];
  live: boolean;
}

export type AnswerPart<M extends ChatMessage> =
  | AnswerTextPart<M>
  | AnswerWorkPart;

/**
 * One assistant turn. `parts` is what the reader sees, in the order it
 * happened: a message, the work it set off, the next message. `message` is the
 * message the turn's actions belong to.
 */
export interface AnswerBlock<M extends ChatMessage> {
  type: "answer";
  key: string;
  message?: M;
  parts: AnswerPart<M>[];
  live: boolean;
}

/** A compaction: the hidden summary the turns above it were folded into. */
export interface CompactionBlock<M extends ChatMessage> {
  type: "compaction";
  key: string;
  message: M;
}

/**
 * A question the agent asked. It stands on its own in the conversation, in
 * both views: the turn is parked on it, so hiding it behind the simple view
 * would leave the reader with nothing to answer.
 */
export interface QuestionBlock<M extends ChatMessage> {
  type: "question";
  key: string;
  message: M;
}

export type ThreadBlock<M extends ChatMessage> =
  | MessageBlock<M>
  | AnswerBlock<M>
  | CompactionBlock<M>
  | QuestionBlock<M>;

/**
 * The error sentence to draw under a reply. An `error` row always shows it;
 * an `interrupted` row shows the reason it stopped (a failed model call) —
 * unless a turn is still running elsewhere, in which case the row is only a
 * checkpoint of a reply in progress.
 */
export function visibleError<M extends ChatMessage>(
  message: M,
  live = false,
): string | undefined {
  if (!message.error) return undefined;
  if (message.status === "error") return message.error;
  if (message.status === "interrupted" && !live) return message.error;
  return undefined;
}

interface BuildOptions {
  /** Advanced mode: hidden tool traffic and intermediate messages are shown. */
  showDetails: boolean;
  /**
   * The simple view draws only the turn's last message. A product turns this
   * off for a conversation whose agent was not told that rule (a direct coding
   * chat), keeping the simple view Hook always had: one bubble per message.
   */
  finalOnly: boolean;
  /** The text of the streaming reply, before the message has been saved. */
  streamText?: string;
  /** The reasoning of the streaming reply, before the message has been saved. */
  streamReasoning?: string;
  /** Finished pieces of the running turn, in order, before its message exists. */
  streamSteps?: StreamStep[];
  /**
   * The chat has a turn running right now: on this device, or on another of
   * the account's machines (whose reply this one is watching over the relay).
   */
  turnRunning: boolean;
}

/**
 * Turn the flat message list into what the thread draws. A turn starts after a
 * user message (or a previous answer) and ends when the assistant replies
 * without calling a tool.
 *
 * Advanced mode keeps the turn in reading order: every message the model
 * wrote, with one fold of thinking and tool calls between the messages.
 *
 * The simple view draws only the turn's last message. The agent is told that
 * this is all the user sees, so the answer has to be complete there; everything
 * before it — earlier messages, thinking, tool calls — belongs to advanced mode.
 */
export function buildBlocks<M extends ChatMessage>(
  messages: M[],
  options: BuildOptions,
): ThreadBlock<M>[] {
  const results = new Map<string, string>();
  for (const message of messages) {
    if (message.role === "tool" && message.toolCallId) {
      results.set(message.toolCallId, message.content);
    }
  }

  // A direct coding chat is the engine's own conversation: Hook cannot tell it
  // that only the last message is read, so its simple view keeps every message.
  if (!options.showDetails && !options.finalOnly) {
    return messages
      .filter(
        (message) =>
          !message.hidden &&
          message.role !== "system" &&
          message.role !== "tool" &&
          message.role !== "compaction",
      )
      .map((message): ThreadBlock<M> => {
        // A question waits for the reader: it is its own block, and the card is
        // the only thing that can answer it.
        if (message.role === "question") {
          return { type: "question", key: message.id, message };
        }
        // A picture stands on its own, like something the user said: it is the
        // whole message, and the caption is the line under it.
        if (message.role === "user" || message.role === "picture") {
          return { type: "message", key: message.id, message };
        }
        const text =
          message.status === "streaming" && options.streamText !== undefined
            ? options.streamText
            : message.content;
        return {
          type: "answer",
          key: message.id,
          message,
          parts: [{ kind: "text", key: message.id, message, text }],
          live: message.status === "streaming",
        };
      });
  }

  // The simple view drops hidden traffic before grouping; the advanced one
  // keeps it and never draws a system message or a hidden user message. A
  // compaction is hidden either way: the simple view must not show that the
  // context was summarized, advanced mode draws it as its own block.
  const shown = messages.filter((message) =>
    options.showDetails
      ? message.role !== "system" && (message.role !== "user" || !message.hidden)
      : !message.hidden &&
        message.role !== "system" &&
        message.role !== "tool" &&
        message.role !== "compaction",
  );

  const blocks: ThreadBlock<M>[] = [];
  let turn: M[] = [];

  const flush = (isLast: boolean) => {
    if (turn.length === 0) return;
    const block = buildTurn(turn, results, options, isLast);
    if (block) blocks.push(block);
    turn = [];
  };

  for (const message of shown) {
    if (message.role === "compaction") {
      flush(false);
      blocks.push({ type: "compaction", key: message.id, message });
      continue;
    }
    // A question neither belongs to the turn above it nor ends one: the turn is
    // parked on it, and both views draw it where it was asked.
    if (message.role === "question") {
      flush(false);
      blocks.push({ type: "question", key: message.id, message });
      continue;
    }
    if (message.role === "user" || message.role === "picture") {
      flush(false);
      blocks.push({ type: "message", key: message.id, message });
      continue;
    }

    turn.push(message);
    // A complete reply with no tool calls is the end of its turn. Another
    // assistant message can follow it without a new user message (a wake from
    // a coding agent), and that one belongs to its own, separate block —
    // otherwise folding the later turn would hide the earlier answer.
    //
    // An `interrupted` reply does not end its turn: it is a reply that stopped
    // between two rounds and may be picked up again — by a continue, or by the
    // machine still writing it — so what comes after it belongs to the same
    // reply. Only a message after it (or the end of the list) closes the turn.
    if (
      message.role === "assistant" &&
      message.status !== "streaming" &&
      message.status !== "interrupted" &&
      (message.toolCalls?.length ?? 0) === 0
    ) {
      flush(false);
    }
  }
  flush(true);

  return blocks;
}

function buildTurn<M extends ChatMessage>(
  turn: M[],
  results: Map<string, string>,
  options: BuildOptions,
  isLast: boolean,
): AnswerBlock<M> | null {
  const assistants = turn.filter((message) => message.role === "assistant");
  if (assistants.length === 0) return null;

  const last = assistants[assistants.length - 1];
  const streaming = last.status === "streaming";
  const final = (last.toolCalls?.length ?? 0) === 0 ? last : undefined;
  // The last turn is still going while the model narrates (streaming), has
  // handed over to a tool that has not produced the next model call yet, or is
  // being run by another of the account's machines: that machine pushes the
  // reply it is writing as `interrupted` (so a host could adopt it if it went
  // away), so an interrupted last reply while a turn runs is a reply in
  // progress, not one that stopped. Older turns are history even when they
  // ended on a tool call (an abandoned run).
  const live =
    streaming ||
    (isLast &&
      options.turnRunning &&
      ((last.toolCalls?.length ?? 0) > 0 || last.status === "interrupted"));
  const answerText = (message: M) => {
    const streamText =
      message.id === last.id && streaming ? options.streamText : undefined;
    return streamText !== undefined ? streamText : message.content;
  };

  if (!options.showDetails) {
    // The simple view has no work block to fall back on: draw the turn's last
    // message and nothing before it. A blank message is still drawn while it
    // streams (the thinking dots) or when it carries an error or a stop note;
    // otherwise fall back to the last message that actually said something, so
    // a silent follow-up can never blank out the answer above it.
    const fallback =
      !live &&
      answerText(last).trim() === "" &&
      last.status !== "error" &&
      last.status !== "aborted" &&
      last.status !== "interrupted"
        ? [...assistants]
            .reverse()
            .find((message) => answerText(message).trim() !== "")
        : undefined;
    const shown = fallback ?? last;
    const text = answerText(shown);
    const keep =
      text.trim() !== "" ||
      (shown === last && streaming) ||
      shown.status === "error" ||
      shown.status === "aborted" ||
      shown.status === "interrupted";
    return {
      type: "answer",
      key: shown.id,
      message: shown,
      parts: keep
        ? [{ kind: "text", key: shown.id, message: shown, text }]
        : [],
      live,
    };
  }

  // One turn has one work block. Every round's thinking, narration and scripts
  // go into it in the order they happened; the final message sits below it, so
  // the reader sees one fold to open or close instead of a stack of them.
  const work: WorkStep[] = [];
  let answer: AnswerTextPart<M> | undefined;

  for (const message of assistants) {
    if (message.role !== "assistant") continue;
    const current = streaming && message.id === last.id;
    // The live reasoning is appended once, after the steps that already
    // ended. Reading it here would put the next round's thinking above the
    // script that came before it.
    const reasoning = current ? "" : message.reasoning?.trim() ?? "";
    const text = answerText(message).trim();
    const calls = message.toolCalls ?? [];

    if (reasoning) {
      work.push({
        kind: "reasoning",
        id: `${message.id}-reasoning`,
        text: reasoning,
        streaming: streaming && message.id === last.id,
      });
    }
    const isAnswer = final?.id === message.id;
    if (text && !isAnswer) {
      work.push({ kind: "text", id: `${message.id}-text`, text });
    }
    for (const call of calls) {
      const hasResult = results.has(call.id);
      work.push({
        kind: "tool",
        id: call.id,
        name: call.name,
        args: parseArguments(call.arguments),
        output: hasResult ? results.get(call.id) : undefined,
        running: !hasResult && isLast && options.turnRunning,
      });
    }
    if (text && isAnswer) {
      answer = { kind: "text", key: message.id, message, text };
    }
  }

  // The live turn is a sequence of finished steps and one current thought.
  // The UI freezes a thought or a narration into `streamSteps` when a script
  // starts, so a second round's thinking lands after the first code card. They
  // belong to the turn that is running and never to the turns above it, or
  // every historical fold would grow a copy of the live run.
  if (live) {
    for (const [index, step] of (options.streamSteps ?? []).entries()) {
      if (step.kind === "tool") {
        work.push({
          kind: "tool",
          id: step.id,
          name: step.name,
          args: parseArguments(step.arguments),
          output: step.output,
          isError: step.isError,
          running: step.running !== false,
        });
        continue;
      }
      work.push({
        kind: step.kind,
        id: `${last.id}-live-${index}`,
        text: step.text,
        ...(step.kind === "reasoning"
          ? { streaming: streaming && step.text === options.streamReasoning }
          : {}),
      });
    }
  }
  const currentReasoning = streaming
    ? (options.streamReasoning ?? "").trim()
    : "";
  if (currentReasoning) {
    work.push({
      kind: "reasoning",
      id: `${last.id}-live`,
      text: currentReasoning,
      streaming: true,
    });
  }

  const parts: AnswerPart<M>[] = [];
  if (work.length > 0) {
    parts.push({
      kind: "work",
      key: `${last.id}-work`,
      steps: work,
      live,
    });
  }
  if (answer) parts.push(answer);

  const message = answer?.message ?? final;

  return {
    type: "answer",
    key: final?.id ?? last.id,
    message,
    parts,
    live,
  };
}

function parseArguments(raw: string): unknown {
  if (!raw.trim()) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** Exported for the agent inspector, which builds the same tool steps. */
export function toolStepFromTranscript(item: {
  id: string;
  name?: string;
  args?: unknown;
  output?: string;
  isError?: boolean;
  status?: string;
}): ToolStep {
  return {
    kind: "tool",
    id: item.id,
    name: item.name || "tool",
    args: item.args,
    output: item.output,
    isError: item.isError,
    running: item.status === "running",
  };
}