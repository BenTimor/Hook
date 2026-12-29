import { useEffect, useMemo } from "react";

import { InlineQuestions } from "./InlineQuestions";
import { Markdown } from "./Markdown";
import { splitQuestionBlocks } from "./chatQuestions";
import { ensureQuestions } from "./questionDrafts";

export interface AnswerBodyProps {
  messageId: string;
  content: string;
  streaming?: boolean;
  /** True only for the last turn's message: its questions are a form. */
  questionsInteractive?: boolean;
  conversationId?: string | null;
}

/**
 * An assistant message's body: the Markdown around any end-of-turn questions,
 * and the questions themselves drawn in place. One message can carry prose
 * above, between and below the blocks, so the explanation stays where the
 * agent put it.
 */
export function AnswerBody({
  messageId,
  content,
  streaming = false,
  questionsInteractive = false,
  conversationId,
}: AnswerBodyProps) {
  const parts = useMemo(() => splitQuestionBlocks(content), [content]);

  // Register every question of the message while it is the interactive one, so
  // the draft can name the ones left alone as skipped when the answers go out.
  useEffect(() => {
    if (!questionsInteractive) return;
    const registered = parts.flatMap((part, partIndex) => {
      if (part.kind !== "questions") return [];
      const blockIndex = parts
        .slice(0, partIndex)
        .filter((entry) => entry.kind === "questions").length;
      return part.questions.map((question, index) => ({ blockIndex, index, question }));
    });
    if (registered.length > 0) ensureQuestions(conversationId, messageId, registered);
  }, [conversationId, messageId, questionsInteractive, parts]);

  let block = 0;
  return (
    <>
      {parts.map((part, index) => {
        if (part.kind === "text") {
          return (
            <Markdown
              key={`text-${index}`}
              content={part.text}
              streaming={streaming}
            />
          );
        }
        const blockIndex = block;
        block += 1;
        return (
          <InlineQuestions
            key={`questions-${index}`}
            messageId={messageId}
            blockIndex={blockIndex}
            questions={part.questions}
            interactive={questionsInteractive && !streaming}
            conversationId={conversationId}
          />
        );
      })}
    </>
  );
}
