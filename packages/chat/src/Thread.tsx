import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type UIEvent,
} from "react";
import { ArrowDown } from "lucide-react";

import { CompactionItem } from "./CompactionItem";
import { MessageItem } from "./MessageItem";
import { QuestionItem } from "./QuestionItem";
import { TurnActivity } from "./TurnActivity";
import { WorkGroup } from "./WorkSteps";
import { buildBlocks, type AnswerTextPart } from "./turns";
import type { ChatMessage, ChatQuestionAnswers, StreamStep } from "./types";
import { questionBlocksOf } from "./chatQuestions";
import { draftAnsweredCount, pruneDraft } from "./questionDrafts";
import { useQuestionDraft } from "./useQuestionDraft";
import "./chat.css";

export interface ThreadProps<M extends ChatMessage> {
  messages: M[];
  /** The text of the reply that is still arriving, if there is one. */
  streamText?: string;
  /** The reasoning of the reply that is still arriving, when the provider sends it. */
  streamReasoning?: string;
  /** Finished pieces of the running turn, in order, before its message exists. */
  streamSteps?: StreamStep[];
  /**
   * What the running turn is doing, oldest label first. Undefined means no
   * turn is running here; an empty array means the turn started and has not
   * picked a tool yet, which reads as "Thinking".
   */
  activity?: string[];
  /**
   * The agent's standing description of the running turn: the script's title,
   * then whatever `progress.note` said last. It replaces "Thinking…" until the
   * next note or the end of the turn.
   */
  note?: string;
  /**
   * Another of the account's machines holds this chat's turn right now, so the
   * reply on screen is being written there and arrives here as a checkpoint
   * marked `interrupted`. It is a reply in progress: it is drawn as running
   * and never offered as one to continue.
   */
  runningElsewhere?: boolean;
  /**
   * Advanced mode: show the model's thinking and tool calls, and the coding
   * agents' work, instead of only the answers.
   */
  showDetails?: boolean;
  /**
   * The simple view draws only the turn's last message. A direct coding chat
   * turns this off, because its engine was not told the rule; every visible
   * message is drawn instead.
   */
  finalOnly?: boolean;
  onRegenerate?: () => void;
  regenerateLabel?: string;
  /** Continue a reply that was cut off: only an interrupted last answer offers it. */
  onContinue?: () => void;
  onEdit?: (id: string, text: string) => void;
  onReport?: (message: M) => void;
  /**
   * The reader answered a question the agent asked. Without it the card is
   * read-only: a product that cannot reach the host says where to answer
   * instead of drawing inputs whose answers would go nowhere.
   */
  onAnswer?: (message: M, answers: ChatQuestionAnswers) => void;
  /** The reader skipped the questions. */
  onDecline?: (message: M) => void;
  /**
   * The conversation the thread belongs to: the answers picked on the last
   * turn's questions live under this key in the chat client store.
   */
  conversationId?: string | null;
  /**
   * Send the answers picked on the last turn's questions and wake the agent,
   * with no typing needed. Without it those questions are drawn static.
   */
  onSendAnswers?: () => void;
  renderExtras?: (message: M) => ReactNode;
  /**
   * The reader scrolled the conversation down with their own finger. A phone
   * uses it to give the screen back to the conversation and drop its keyboard;
   * our own pinning to the bottom is not this, or a reply would close it.
   */
  onScrollDown?: () => void;
  /** Extra classes for the scroller, so a dock can restyle it. */
  className?: string;
  /**
   * There are older messages than the ones given: what the store holds is the
   * newest page of the conversation. Scrolling near the top asks for the page
   * before it, with `onLoadBefore`.
   */
  hasMoreBefore?: boolean;
  /** The older page is on its way right now. */
  loadingBefore?: boolean;
  /**
   * Read the page of history before the first message. Without it the thread
   * offers no paging at all, whatever `hasMoreBefore` says.
   */
  onLoadBefore?: () => void;
  /**
   * Show the per-turn speed line under a reply. Products pass the account's
   * advanced-mode switch: with it off the line is not drawn at all.
   */
  showStats?: boolean;
}

/**
 * The conversation. It owns the scroller and the one hard part of a chat UI:
 * staying pinned to the bottom while tokens arrive and code highlights land,
 * but getting out of the way as soon as you scroll up.
 */
export function Thread<M extends ChatMessage>({
  messages,
  streamText,
  streamReasoning,
  streamSteps,
  activity,
  note,
  runningElsewhere,
  showDetails,
  finalOnly = true,
  onRegenerate,
  regenerateLabel,
  onContinue,
  onEdit,
  onReport,
  onAnswer,
  onDecline,
  conversationId,
  onSendAnswers,
  renderExtras,
  onScrollDown,
  className,
  hasMoreBefore = false,
  loadingBefore = false,
  onLoadBefore,
  showStats = false,
}: ThreadProps<M>) {
  const ref = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const prevCount = useRef(0);
  // The last scroll position we wrote ourselves. A container clamps the value
  // it is given, so it is read back rather than assumed.
  const selfTop = useRef(-1);
  const lastTop = useRef(0);
  const jumping = useRef(false);
  // A jump we wrote is in flight until this frame ends. Its scroll event is
  // delivered after the render that produced it, and a busy turn can grow the
  // thread in between — so that event has to be read as ours, never as the
  // reader leaving the bottom. See `onScroll`.
  const pinning = useRef(false);
  const pinFrame = useRef(0);
  const knownUsers = useRef<Set<string>>(new Set());
  const [atBottom, setAtBottom] = useState(true);
  // The thread as it stood when it was last drawn — its first and last row and
  // its height — so a page of older history can be measured against it. And
  // the request in flight, so a fast scroll does not send it twice.
  const older = useRef<{
    first: string | null;
    last: string | null;
    height: number;
    start: boolean;
  }>({ first: null, last: null, height: 0, start: false });
  const asking = useRef(false);
  const justPrepended = useRef(false);
  // A page of older history was read into this thread: the quiet line at its
  // top says the conversation begins here instead of leaving the reader
  // guessing after an hour of scrolling.
  const [startReached, setStartReached] = useState(false);

  /** Stay at the last message. */
  const pin = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    selfTop.current = el.scrollTop;
    lastTop.current = el.scrollTop;
    pinning.current = true;
    window.cancelAnimationFrame(pinFrame.current);
    pinFrame.current = window.requestAnimationFrame(() => {
      pinning.current = false;
    });
    setAtBottom(true);
  }, []);

  // A turn keeps the order it happened in: a message, the work it set off,
  // then the next message. Without advanced mode the builder drops everything
  // but the turn's last message, so this is also the place that guarantees no
  // tool result or earlier message is drawn by accident. A direct coding chat
  // opts out of "last message only" because its engine was not told the rule.
  //
  // A turn is running for this thread when its own store says so (the labels
  // or the note of a turn streaming here), or when the account's lease says
  // another machine is writing this chat's reply right now.
  const turnRunning = activity !== undefined || Boolean(runningElsewhere);
  const blocks = useMemo(
    () =>
      buildBlocks(messages, {
        showDetails: Boolean(showDetails),
        finalOnly: finalOnly !== false,
        streamText,
        streamReasoning,
        streamSteps,
        turnRunning,
      }),
    [
      messages,
      showDetails,
      finalOnly,
      streamText,
      streamReasoning,
      streamSteps,
      turnRunning,
    ],
  );

  // The last turn's questions are the only interactive ones: a question block
  // inside an older message is a static record, and so is the last turn's once
  // another message (or a running turn) has taken its place. The turn must be
  // finished and the message complete - a reply still streaming draws its fence
  // as the code block it still is.
  const interactiveMessageId = useMemo(() => {
    if (turnRunning || !onSendAnswers) return null;
    const tail = blocks[blocks.length - 1];
    if (!tail || tail.type !== "answer" || tail.live) return null;
    const message = tail.message;
    if (!message || message.status === "streaming" || message.status === "interrupted") {
      return null;
    }
    return questionBlocksOf(message.content).length > 0 ? message.id : null;
  }, [blocks, turnRunning, onSendAnswers]);

  const interactiveTotal = useMemo(() => {
    if (!interactiveMessageId) return 0;
    const message = messages.find((entry) => entry.id === interactiveMessageId);
    return message
      ? questionBlocksOf(message.content).reduce((total, questions) => total + questions.length, 0)
      : 0;
  }, [messages, interactiveMessageId]);

  const questionDraft = useQuestionDraft(conversationId);
  const activeDraft =
    interactiveMessageId && questionDraft?.messageId === interactiveMessageId
      ? questionDraft
      : undefined;
  const answeredCount = draftAnsweredCount(activeDraft);

  useEffect(() => {
    pruneDraft(conversationId, interactiveMessageId);
  }, [conversationId, interactiveMessageId]);

  const last = blocks[blocks.length - 1];
  // "Text arriving" means the reply that is streaming right now has words the
  // user can read. A reply spends its first seconds empty, and a thinking model
  // can spend many, so the activity line fills that gap. Text already on screen
  // from an earlier message does not hide what the current step is doing.
  const lastPart =
    last?.type === "answer" ? last.parts[last.parts.length - 1] : undefined;
  const textArriving =
    lastPart?.kind === "text" &&
    lastPart.message.status === "streaming" &&
    lastPart.text.trim() !== "";
  // While a compaction is written, advanced mode already draws the fold itself;
  // a second "Thinking" line under it would say the same thing twice.
  const compacting =
    last?.type === "compaction" && last.message.status === "streaming";
  const showActivity = activity !== undefined && !textArriving && !compacting;

  // A fold the reader asked for with /compact: the cut lands where the context
  // now starts, which in a long conversation can be far above where they are
  // reading. Bringing the fold into view is the answer to the command — the
  // line saying what was folded, and the summary behind it.
  const foldedTo = useRef<string | null>(null);
  useEffect(() => {
    const inner = innerRef.current;
    if (!inner) return;
    const fold = [...blocks]
      .reverse()
      .find(
        (block) =>
          block.type === "compaction" && block.message.compaction?.by === "user",
      );
    if (!fold || fold.type !== "compaction" || foldedTo.current === fold.key) return;
    foldedTo.current = fold.key;
    const node = inner.querySelector(`[data-compaction="${fold.key}"]`);
    if (node instanceof HTMLElement) node.scrollIntoView({ block: "center" });
  }, [blocks]);

  const lastAnswerKey = useMemo(() => {
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      const block = blocks[i];
      if (block.type === "answer") return block.key;
    }
    return null;
  }, [blocks]);

  useEffect(() => {
    const inner = innerRef.current;
    const el = ref.current;
    if (!inner || !el) return;
    // Async code highlighting changes the content height after render; keep the
    // viewport pinned when the user is at the bottom.
    const observer = new ResizeObserver(() => {
      if (stick.current) pin();
    });
    observer.observe(inner);
    // The container changes height when the window resizes or the phone's
    // keyboard opens. A reader who was at the bottom should stay there; one
    // who had scrolled up must not be dragged down.
    observer.observe(el);
    return () => {
      observer.disconnect();
      window.cancelAnimationFrame(pinFrame.current);
    };
  }, [pin]);

  // Older history read into the thread grows it above the reader, and what
  // they are reading must not move. The new height is measured before the
  // browser paints, and the scroll is pushed down by exactly what the page
  // added above them — the loading row going away is part of that, because the
  // thread's height is the whole of it. A thread the reader is pinned to the
  // bottom of is left to its pinning: there is nothing to hold still.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const first = messages[0]?.id ?? null;
    const last = messages[messages.length - 1]?.id ?? null;
    const height = el.scrollHeight;
    const prev = older.current;
    // Another conversation in the same thread element: nothing to keep still,
    // and no beginning to announce.
    if (prev.first !== null && first !== prev.first && last !== prev.last) {
      setStartReached(false);
    }
    const prepended =
      prev.first !== null && first !== prev.first && last === prev.last;
    // The line saying the history starts here is drawn above the first row:
    // it moves what is under it, so it is held still like a page is.
    const began =
      startReached && !prev.start && first === prev.first && last === prev.last;
    if ((prepended || began) && !stick.current) {
      const added = height - prev.height;
      if (added > 0) {
        el.scrollTop += added;
        lastTop.current = el.scrollTop;
        selfTop.current = el.scrollTop;
      }
    }
    if (prepended) setStartReached(!hasMoreBefore);
    justPrepended.current = prepended;
    // The answer is in (a page, or a failure that left the page where it was):
    // the next scroll to the top may ask again.
    if (!loadingBefore) asking.current = false;
    // The browser's own anchoring is off while the page is on its way (see
    // onScroll); it goes back on the moment the answer has landed.
    if (el.style.overflowAnchor === "none" && !asking.current) {
      el.style.overflowAnchor = "";
    }
    older.current = { first, last, height, start: startReached };
  });

  useEffect(() => {
    // A message the reader wrote is the one thing that always comes back into
    // view: they sent it, so it is what they are looking at. Waiting for the
    // last block to be that message is not enough — a reply's placeholder can
    // land in the same breath, and then the view never moved at all.
    const users = new Set<string>();
    let sent = false;
    for (const block of blocks) {
      // A question is the one thing the reader must not miss: the turn is
      // waiting on it, so a new card comes into view like a sent message does.
      if (block.type === "question" && !knownUsers.current.has(block.key)) sent = true;
      if (block.type !== "message") continue;
      const role = block.message.role;
      if (role !== "user" && role !== "picture") continue;
      users.add(block.key);
      if (!knownUsers.current.has(block.key)) sent = true;
    }
    knownUsers.current = users;
    // History read above the reader is not a message they sent: it must not
    // pull the view down to the bottom of the thread.
    const fromHistory = justPrepended.current;
    justPrepended.current = false;
    if (blocks.length > prevCount.current && sent && !fromHistory) stick.current = true;
    prevCount.current = blocks.length;
    if (stick.current) pin();
  }, [blocks, streamText, streamReasoning, pin]);

  /**
   * Back to the last message, from the arrow a reader uses instead of dragging
   * the scrollbar. The jump is smooth, so the scroll events it produces are not
   * read as the reader leaving the bottom: the arrow would otherwise blink out
   * and back while it travels.
   */
  const jump = () => {
    const el = ref.current;
    if (!el) return;
    stick.current = true;
    jumping.current = true;
    setAtBottom(true);
    const reduced =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollTo({ top: el.scrollHeight, behavior: reduced ? "auto" : "smooth" });
    // A fallback stop for a window that never fires the last scroll event.
    window.setTimeout(() => {
      jumping.current = false;
      if (stick.current) pin();
    }, 600);
  };

  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    const el = event.currentTarget;
    const top = el.scrollTop;
    const previous = lastTop.current;
    lastTop.current = top;
    const bottom = el.scrollHeight - top - el.clientHeight < 72;
    if (!jumping.current && top < 160 && hasMoreBefore && onLoadBefore && !asking.current) {
      // Near the top of the history and the store holds only the newest page:
      // ask for the one before it. `asking` keeps a fast scroll from sending
      // the same request twice before the store has drawn its answer, and the
      // browser's own scroll anchoring is stood down for the two frames the
      // page takes to land — the measurement above is the only thing that may
      // move the reader, or it would be moved twice.
      if (!loadingBefore) {
        asking.current = true;
        el.style.overflowAnchor = "none";
        onLoadBefore();
      }
    }
    // Our own pinning lands here too, and a reply has usually grown underneath
    // it by the time this event arrives: the position is the one we wrote, but
    // the bottom is further down than it was, so `bottom` is false. Reading
    // that as the reader scrolling up would unpin the thread — the rest of the
    // reply then streams in off screen until they scroll down by hand. Our own
    // jump teaches nothing, except that we are still at the end when we are.
    const ours = pinning.current && Math.abs(top - selfTop.current) < 4;
    if (jumping.current) return;
    if (ours) {
      if (bottom) setAtBottom(true);
      return;
    }
    stick.current = bottom;
    setAtBottom(bottom);
    if (onScrollDown && top > previous + 12) onScrollDown();
  };

  return (
    <div
      className={className ? `thread ${className}` : "thread"}
      ref={ref}
      onScroll={onScroll}
    >
      <div className="thread-inner" ref={innerRef}>
        {loadingBefore ? (
          <div className="thread-earlier" role="status">
            <span className="thread-earlier-dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <span>Loading earlier messages</span>
          </div>
        ) : startReached && !hasMoreBefore && messages.length > 0 ? (
          <div className="thread-start">Start of conversation</div>
        ) : null}
        {blocks.map((block) => {
          if (block.type === "compaction") {
            return <CompactionItem key={block.key} message={block.message} />;
          }

          if (block.type === "question") {
            return (
              <QuestionItem
                key={block.key}
                message={block.message}
                onAnswer={onAnswer}
                onDecline={onDecline}
              />
            );
          }

          if (block.type === "message") {
            const standalone = block.message.role === "picture";
            return (
              <MessageItem
                key={block.key}
                message={block.message}
                showActions={standalone ? false : undefined}
                isLastAssistant={false}
                onEdit={block.message.role === "user" ? onEdit : undefined}
                renderExtras={renderExtras}
              />
            );
          }

          // An empty streaming reply belongs to the activity line. Drawing it
          // here as well is the duplicate "Thinking" the simple view showed.
          const parts = block.parts.filter(
            (part) =>
              part.kind === "work" ||
              part.message.status !== "streaming" ||
              part.text.trim() !== "",
          );
          // A message with an error or a stop note that has no text of its own
          // still needs somewhere to say so, after the text the turn did write.
          const message = block.message;
          const lastText = [...parts]
            .reverse()
            .find((part): part is AnswerTextPart<M> => part.kind === "text");
          const tailStatus =
            message !== undefined &&
            (message.status === "error" ||
              message.status === "aborted" ||
              message.status === "interrupted") &&
            lastText?.message.id !== message.id;

          if (parts.length === 0 && !tailStatus) return null;

          return (
            <div className="answer-turn" key={block.key}>
              {parts.map((part) => {
                if (part.kind === "work") {
                  return (
                    <div
                      className="msg"
                      data-role="assistant"
                      data-actions="false"
                      key={part.key}
                    >
                      <WorkGroup
                        steps={part.steps}
                        live={part.live}
                      />
                    </div>
                  );
                }
                const last = part === lastText;
                const lastPart = part === parts[parts.length - 1];
                return (
                  <MessageItem
                    key={part.key}
                    message={part.message}
                    text={part.text}
                    conversationId={conversationId}
                    questionsInteractive={part.message.id === interactiveMessageId}
                    showStats={showStats}
                    showActions={last && lastPart && !tailStatus}
                    isLastAssistant={
                      last && lastPart && block.key === lastAnswerKey && !block.live
                    }
                    onRegenerate={last && lastPart && !tailStatus ? onRegenerate : undefined}
                    regenerateLabel={regenerateLabel}
                    onContinue={
                      last && lastPart && block.key === lastAnswerKey && !block.live
                        ? onContinue
                        : undefined
                    }
                    onReport={last ? onReport : undefined}
                    live={block.live}
                    renderExtras={renderExtras}
                  />
                );
              })}
              {tailStatus && message ? (
                <MessageItem
                  key={`${block.key}-status`}
                  message={message}
                  conversationId={conversationId}
                  questionsInteractive={message.id === interactiveMessageId}
                  text=""
                  live={block.live}
                  showActions={false}
                  isLastAssistant={block.key === lastAnswerKey && !block.live}
                  onRegenerate={onRegenerate}
                  regenerateLabel={regenerateLabel}
                  onContinue={
                    block.key === lastAnswerKey && !block.live
                      ? onContinue
                      : undefined
                  }
                  renderExtras={renderExtras}
                />
              ) : null}
            </div>
          );
        })}
        {interactiveMessageId && onSendAnswers ? (
          <div className="send-answers">
            <button
              type="button"
              className="pill-btn send-answers-btn"
              data-primary="true"
              disabled={answeredCount === 0}
              onClick={() => onSendAnswers()}
            >
              Send answers
            </button>
            <span className="q-hint">
              {answeredCount > 0
                ? `${answeredCount} of ${interactiveTotal} answered · they ride with your next message`
                : "Answer at least one question to send"}
            </span>
          </div>
        ) : null}
        {showActivity ? <TurnActivity labels={activity} note={note} /> : null}
      </div>
      <div className="thread-jump" data-hidden={atBottom || undefined}>
        <button
          type="button"
          className="thread-jump-btn"
          title="Scroll to the last message"
          aria-label="Scroll to the last message"
          tabIndex={atBottom ? -1 : 0}
          onClick={jump}
        >
          <ArrowDown strokeWidth={2.2} />
        </button>
      </div>
    </div>
  );
}
