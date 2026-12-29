import { useState } from "react";

import { Thread as SharedThread } from "@hook/chat";

import { useChatStore } from "../store/useChatStore";
import type { Message } from "../lib/types";
import { isCodingChat } from "../lib/utils";
import { MessageImages } from "./MessageImages";
import { ReportDialog } from "./ReportDialog";

/**
 * The chat app's conversation: store wiring only.
 *
 * The thread, the messages and the composer live in `@hook/chat` so a docked
 * panel in another product renders exactly what this window renders. What is
 * left here is what only this app can answer — which store, which pictures and
 * where a report goes.
 */
export function Thread() {
  const messages = useChatStore((s) => s.messages);
  const activeId = useChatStore((s) => s.activeId);
  const streamText = useChatStore((s) =>
    s.activeId ? s.streams[s.activeId]?.text : undefined,
  );
  const streamReasoning = useChatStore((s) =>
    s.activeId ? s.streams[s.activeId]?.reasoning : undefined,
  );
  const showDetails = useChatStore((s) => Boolean(s.settings?.advancedMode));
  const activity = useChatStore((s) =>
    s.activeId ? s.activity[s.activeId] : undefined,
  );
  const note = useChatStore((s) =>
    s.activeId ? s.notes[s.activeId] : undefined,
  );
  const streamSteps = useChatStore((s) =>
    s.activeId ? s.streams[s.activeId]?.steps : undefined,
  );
  // The store holds the newest page of the conversation: the rest is read
  // backwards as the reader scrolls to the top.
  const hasMoreBefore = useChatStore((s) => s.hasMoreBefore);
  const loadingBefore = useChatStore((s) => s.loadingBefore);
  const loadBefore = useChatStore((s) => s.loadBefore);
  const regenerate = useChatStore((s) => s.regenerate);
  const continueTurn = useChatStore((s) => s.continueTurn);
  const edit = useChatStore((s) => s.edit);
  const answerQuestion = useChatStore((s) => s.answerQuestion);
  const declineQuestion = useChatStore((s) => s.declineQuestion);
  const send = useChatStore((s) => s.send);
  // A coding agent's replies come from the folder, and its conversation is the
  // engine's own session: there is nothing for Hook to regenerate or rewrite.
  const coding = useChatStore((s) =>
    isCodingChat(s.chats.find((chat) => chat.id === s.activeId)),
  );
  // Another of the account's machines is writing this chat's reply right now
  // (the relay's lease says so). What this window holds is then a checkpoint of
  // that turn, not a reply that stopped: there is nothing to continue here.
  const elsewhere = useChatStore((s) =>
    Boolean(s.activeId && s.turns[s.activeId]?.live),
  );

  // One dialog for the conversation, not one per message.
  const [reporting, setReporting] = useState<Message | null>(null);

  return (
    <>
      <SharedThread
        messages={messages}
        conversationId={activeId ?? "new"}
        onSendAnswers={() => void send(useChatStore.getState().draft.trim())}
        streamText={streamText}
        streamReasoning={streamReasoning}
        activity={activity}
        note={note}
        streamSteps={streamSteps}
        showDetails={showDetails}
        finalOnly={!coding}
        onRegenerate={coding ? undefined : () => void regenerate()}
        onContinue={coding || elsewhere ? undefined : () => void continueTurn()}
        runningElsewhere={elsewhere}
        onEdit={coding ? undefined : (id, text) => void edit(id, text)}
        onReport={setReporting}
        onAnswer={(message, answers) => void answerQuestion(message.id, answers)}
        onDecline={(message) => void declineQuestion(message.id)}
        renderExtras={(message) => <MessageImages message={message} />}
        hasMoreBefore={hasMoreBefore}
        loadingBefore={loadingBefore}
        onLoadBefore={() => void loadBefore()}
        showStats={showDetails}
      />
      {reporting && activeId ? (
        <ReportDialog
          chatId={activeId}
          message={reporting}
          onClose={() => setReporting(null)}
        />
      ) : null}
    </>
  );
}