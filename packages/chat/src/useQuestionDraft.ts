import { useSyncExternalStore } from "react";

import { questionDraftOf, subscribeQuestionDrafts, type QuestionDraft } from "./questionDrafts";

/** The unsent answers of a conversation, re-rendering when they change. */
export function useQuestionDraft(conversationId?: string | null): QuestionDraft | undefined {
  return useSyncExternalStore(
    subscribeQuestionDrafts,
    () => questionDraftOf(conversationId),
    () => undefined,
  );
}
