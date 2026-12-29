import { useEffect, useRef, useState, type ReactNode } from "react";
import { AlertCircle, Check, Copy, Flag, Pencil, RefreshCw } from "lucide-react";

import { copyableMarkdown } from "@hook/markdown";

import { AnswerBody } from "./AnswerBody";
import { copyText } from "./clipboard";
import { isAnswersMessage } from "./chatQuestions";
import { MessagePaths } from "./Paths";
import { TurnStats } from "./usage-ui";
import { WorkGroup, type WorkStep } from "./WorkSteps";
import { visibleError } from "./turns";
import type { ChatMessage } from "./types";
import "./chat.css";

export interface MessageItemProps<M extends ChatMessage> {
  message: M;
  /**
   * The text to draw for this part. The turn builder composes it, so it can be
   * newer than `message.content` while a reply is still streaming.
   */
  text?: string;
  /** The text of a reply that is still arriving, if this is the one streaming. */
  streamText?: string;
  /** Thinking and tool calls that led to this reply, folded above it. */
  steps?: WorkStep[];
  /** The turn is still running, so the work block stays open for now. */
  workLive?: boolean;
  /**
   * The turn this message belongs to is still running — here, or on another of
   * the account's machines. An `interrupted` reply is then the checkpoint that
   * machine leaves on the others, not a reply that stopped: it is not labelled
   * and it has nothing to continue.
   */
  live?: boolean;
  /** The per-turn speed line under an assistant reply (advanced mode). */
  showStats?: boolean;
  /** Copy/Regenerate/Report belong to the turn's last message, not to every one. */
  showActions?: boolean;
  isLastAssistant?: boolean;
  onRegenerate?: () => void;
  regenerateLabel?: string;
  /**
   * Resume a reply that was cut off before it finished. Only a turn's last
   * message in the `interrupted` status has anything to continue.
   */
  onContinue?: () => void;
  onEdit?: (id: string, text: string) => void;
  onReport?: (message: M) => void;
  /**
   * Pictures and anything else a product renders around the text. It is called
   * once per message, in the place attachments belong for that role.
   */
  renderExtras?: (message: M) => ReactNode;
  /** The conversation this message is in, for the unsent-answers draft. */
  conversationId?: string | null;
  /**
   * True only for the last turn's message: the `question` blocks inside it are
   * a form, and every older one is a static record.
   */
  questionsInteractive?: boolean;
}

function ThinkingDots() {
  return (
    <div className="thinking">
      <span className="thinking-dot">
        <i />
        <i />
        <i />
      </span>
      Thinking
    </div>
  );
}

/**
 * One message: a bubble for what you said, Markdown for what Hook said, and the
 * actions that belong to each. It knows nothing about a store or a transport —
 * a product decides what Regenerate and Report mean, or omits them.
 */
export function MessageItem<M extends ChatMessage>({
  message,
  text,
  streamText,
  steps,
  workLive,
  live,
  showStats = false,
  showActions,
  isLastAssistant,
  onRegenerate,
  regenerateLabel = "Regenerate",
  onContinue,
  onEdit,
  onReport,
  renderExtras,
  conversationId,
  questionsInteractive,
}: MessageItemProps<M>) {
  const [copied, setCopied] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState(message.content);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  const streaming = message.status === "streaming";
  const body =
    text ??
    (streaming && streamText !== undefined ? streamText : message.content);
  const empty = streaming && !body;
  const failure = visibleError(message, live);

  const copy = async () => {
    // A reply's direction fences are structure, not text: the copy is the
    // message without them. What the user typed is already plain text.
    const text = message.role === "assistant" ? copyableMarkdown(body) : body;
    if (await copyText(text)) {
      setCopied(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1500);
    }
  };

  if (message.role === "user") {
    if (editing) {
      return (
        <div className="msg" data-role="user">
          <div className="edit-area">
            <textarea
              autoFocus
              value={editText}
              spellCheck={false}
              onChange={(event) => setEditText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  if (editText.trim()) {
                    setEditing(false);
                    onEdit?.(message.id, editText.trim());
                  }
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  setEditing(false);
                  setEditText(message.content);
                }
              }}
            />
            <div className="edit-actions">
              <button
                className="pill-btn"
                onClick={() => {
                  setEditing(false);
                  setEditText(message.content);
                }}
              >
                Cancel
              </button>
              <button
                className="pill-btn"
                data-primary="true"
                disabled={!editText.trim()}
                onClick={() => {
                  setEditing(false);
                  onEdit?.(message.id, editText.trim());
                }}
              >
                Send
              </button>
            </div>
          </div>
        </div>
      );
    }

    return (
      <div className="msg" data-role="user">
        {renderExtras?.(message)}
        <MessagePaths paths={message.paths} />
        {/* `dir="auto"` is the browser's first-strong-character rule: a message
            written in Hebrew or Arabic is laid out right to left, one that opens
            with a digit, a quote or an emoji still gets it right, and nothing
            here has to know which languages those are. */}
        {message.content.trim() && (
          <div
            className="bubble"
            dir="auto"
            data-answers={isAnswersMessage(message.content) || undefined}
          >
            {message.content}
          </div>
        )}
        <div className="msg-actions">
          <button className="mini-btn" onClick={() => void copy()}>
            {copied ? <Check strokeWidth={2.2} /> : <Copy strokeWidth={1.9} />}
            {copied ? "Copied" : "Copy"}
          </button>
          {onEdit && (
            <button
              className="mini-btn"
              onClick={() => {
                setEditText(message.content);
                setEditing(true);
              }}
            >
              <Pencil strokeWidth={1.8} />
              Edit
            </button>
          )}
        </div>
      </div>
    );
  }

  // A picture Hook made or the user attached: the pictures are the message,
  // and what the tool wrote above them is a caption, not something to copy,
  // edit or report.
  if (message.role === "picture") {
    const caption = message.content.trim();
    return (
      <div className="msg" data-role="picture">
        {renderExtras?.(message)}
        {caption && (
          <div className="msg-caption" dir="auto">
            {caption}
          </div>
        )}
      </div>
    );
  }

  const canRegenerate = isLastAssistant && !streaming && Boolean(onRegenerate);
  return (
    <div
      className="msg"
      data-role="assistant"
      data-actions={showActions === false && !canRegenerate ? "false" : undefined}
    >
      {steps && steps.length > 0 && <WorkGroup steps={steps} live={workLive} />}

      {empty ? (
        <ThinkingDots />
      ) : (
        <AnswerBody
          messageId={message.id}
          content={body}
          streaming={streaming}
          questionsInteractive={questionsInteractive}
          conversationId={conversationId}
        />
      )}

      {renderExtras?.(message)}

      {failure && (
        <div className="msg-error">
          <AlertCircle strokeWidth={1.9} />
          <span>{failure}</span>
        </div>
      )}
      {message.status === "aborted" && <div className="aborted-note">Stopped</div>}
      {message.status === "interrupted" && !live && (
        <div className="aborted-note">
          Interrupted
          {isLastAssistant && onContinue ? (
            <>
              {" · "}
              <button
                type="button"
                className="continue-link"
                onClick={() => void onContinue()}
              >
                Continue
              </button>
            </>
          ) : null}
        </div>
      )}

      {/* The turn's speed sits under its answer: the average tokens per second
          the model streamed, from the backend's own timing. Only in advanced
          mode, and a message without recorded usage (an older chat, a coding
          agent's reply) draws nothing even then. */}
      {showStats && !streaming && <TurnStats usage={message.usage} />}

      {(showActions !== false || canRegenerate) && (
        <div className="msg-actions">
          {showActions !== false && (
            <button className="mini-btn" onClick={() => void copy()}>
              {copied ? <Check strokeWidth={2.2} /> : <Copy strokeWidth={1.9} />}
              {copied ? "Copied" : "Copy"}
            </button>
          )}
          {canRegenerate && (
            <button type="button" className="mini-btn msg-regenerate" onClick={onRegenerate}>
              <RefreshCw strokeWidth={1.8} />
              {regenerateLabel}
            </button>
          )}
          {showActions !== false && !streaming && body.trim() && onReport && (
            <button className="mini-btn" onClick={() => onReport(message)}>
              <Flag strokeWidth={1.8} />
              Report
            </button>
          )}
        </div>
      )}
    </div>
  );
}
