/** The parts of a chat message the surface needs. Both apps have richer ones. */
export interface ChatToolCall {
  id: string;
  name: string;
  /** Raw JSON arguments exactly as the model produced them. */
  arguments: string;
}

/**
 * What one turn spent, as the backend recorded it on the turn's final answer.
 * `streamMs` counts only time the provider's streams were live, so
 * `completionTokens / streamMs` is a generation speed and not a wall clock.
 */
export interface ChatUsage {
  /** Input tokens of the turn's rounds, summed. */
  promptTokens: number;
  /** Output tokens the turn generated, summed. */
  completionTokens: number;
  /** Input tokens of the turn's last round: how full the context was. */
  contextTokens?: number;
  /** Milliseconds the provider's streams were live during the turn. */
  streamMs?: number;
}

/**
 * How much of its context window a conversation is using right now, for the
 * meter under the thread. `usedTokens` is what the next request would carry;
 * `windowTokens` is the window it is measured against.
 */
export interface ContextUsage {
  usedTokens: number;
  windowTokens: number;
  /** Where Hook folds older turns when automatic compaction is on, in whole %. */
  thresholdPercent?: number;
  /** Whether automatic folding will happen at that mark at all. */
  auto?: boolean;
}

export interface ChatMessage {
  id: string;
  role:
    | "user"
    | "assistant"
    | "system"
    | "tool"
    | "compaction"
    | "picture"
    | "question";
  content: string;
  status?: string;
  error?: string | null;
  hidden?: boolean;
  /** What the model thought before it answered, when the provider sends it. */
  reasoning?: string;
  toolCalls?: ChatToolCall[];
  /** Set on `role: "tool"` results: the call they belong to. */
  toolCallId?: string;
  /** Set on `role: "compaction"`: what the summary folded away. */
  compaction?: ChatCompaction;
  /**
   * Pictures attached to this message. On a `picture` message they are the
   * message; the `content` above is the caption under them.
   */
  attachments?: ChatAttachmentLike[];
  /**
   * Files and folders the person pointed the agent at when they wrote this
   * message. They belong to the message, not the conversation: the thread
   * draws them above the text and the engine tells the model about them.
   */
  paths?: ChatPath[];
  /** Set on `role: "question"`: the card the agent asked, and its answer. */
  question?: ChatQuestionnaire;
  /** What the turn spent, on its final answer. */
  usage?: ChatUsage;
}

/** One written choice a question offers, with what it means. */
export interface ChatQuestionOption {
  label: string;
  description?: string;
}

/**
 * One question the agent asked. With `options` it is a radio list, or a
 * checkbox list when `multi` is set; without them it is a free-text box.
 */
export interface ChatQuestion {
  question: string;
  /** A chip above the question: `Database`, `Scope`. */
  header?: string;
  options: ChatQuestionOption[];
  multi?: boolean;
}

/** What the reader gave for one question. */
export interface ChatQuestionAnswer {
  /** Chosen option labels: one for a radio question, any for checkboxes. */
  selected?: string[];
  /** What they typed instead of, or as well as, an option. */
  text?: string;
  /** A note beside the answer. */
  note?: string;
}

/** Everything one questionnaire came back with. */
export interface ChatQuestionAnswers {
  /** One per question, in the order they were asked. */
  answers: ChatQuestionAnswer[];
  /** The note that belongs to the whole questionnaire. */
  note?: string;
}

/**
 * A `role: "question"` message: what the agent asked, and — once the reader
 * submitted — what they said. The message's `status` says which it is:
 * `waiting`, `answered`, `declined` or `expired`.
 */
export interface ChatQuestionnaire {
  questions: ChatQuestion[];
  answers?: ChatQuestionAnswers;
}

/**
 * One background job of a conversation: a script that keeps running after the
 * round that started it — asked for with `background: true`, moved aside when
 * a new message arrived, or left running by Stop. `status` is `running`,
 * `done`, `failed` or `stopped`; `output` is there once it settled.
 */
export interface JobView {
  id: string;
  chatId: string;
  title: string;
  /** The machine the script runs on, as `machines.list()` named it. */
  machine: string;
  status: string;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  ok: boolean;
  /** The script as it was run, for the inspector. */
  code?: string;
  output?: string;
  error?: string;
}

/** The bits of an attachment this surface reads; a product has the rest. */
export interface ChatAttachmentLike {
  id: string;
  width: number;
  height: number;
  mime: string;
}

/**
 * What one compaction folded. A compaction message is hidden: the simple view
 * never draws it, and advanced mode shows the fold it is.
 */
export interface ChatCompaction {
  /** Messages folded into the summary; `0` when the engine keeps the count. */
  messages: number;
  tokensBefore: number;
  tokensAfter: number;
  /** `agent` when the conversation folded itself; `user` when /compact asked. */
  by?: "agent" | "user";
}

/** One command the composer may offer, as the backend describes it. */
export interface SlashCommand {
  /** Without the slash: `compact`. */
  name: string;
  summary: string;
  /** How it is typed, argument hint included: `/compact [what to keep]`. */
  usage: string;
  /** `"any"` or `"coding"`. */
  scope?: string;
}

/** A picture staged in the composer, already downscaled. */
export interface DraftImage {
  id: string;
  dataUrl: string;
  width: number;
  height: number;
}

/** What an attached path points at. */
export type PathKind = "file" | "folder";

/**
 * One file or folder a message points the agent at. Only the path and its kind
 * travel with the message: the file stays where it is, because the agent
 * reaches it through its own tools.
 */
export interface ChatPath {
  path: string;
  kind: PathKind;
}


/**
 * A script the turn has started, before the turn's stored message exists.
 * Live tool events carry this so the code box can appear while the script is
 * running; the finished message arrives with the turn's `done` event.
 */
export interface StreamTool {
  id: string;
  name: string;
  /** Raw JSON arguments exactly as the model wrote them. */
  arguments: string;
  /** The machine the script runs on, as `machines.list()` named it. */
  machine: string;
  /** The shaped result, once the script ends. */
  output?: string;
  isError?: boolean;
  running?: boolean;
}

/**
 * One finished piece of a running turn, in order. The UI freezes the live
 * reasoning and narration into steps whenever a script starts, so the next
 * thinking appears after that script's card instead of piling onto the first.
 */
export type StreamStep =
  | { kind: "reasoning"; text: string }
  | { kind: "text"; text: string }
  | ({ kind: "tool" } & StreamTool);
