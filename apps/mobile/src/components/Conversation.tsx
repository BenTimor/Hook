import { useState } from "react";
import { PanelTop } from "lucide-react";

import { MessageImages, ReportDialog, Thread, TurnStatus } from "@hook/chat";

import { mobile } from "../lib/api";
import { BACK_LAYER, useBackHandler } from "../lib/back";
import type { Message } from "../lib/types";
import { useMobileChat } from "../store/useMobileChat";
import { ChatComposer } from "./ChatComposer";

/**
 * One conversation. Store wiring only, exactly like `apps/chat`'s adapters: the
 * thread, the messages, the composer and the report dialog are the shared ones,
 * so the phone cannot drift from the window.
 *
 * The top bar is `AppHeader`; this screen owns only the thread and the bottom
 * composer, which is what keeps the conversation reading edge to edge even when
 * the keyboard is open.
 */
export function Conversation() {
  const activeId = useMobileChat((s) => s.activeId);
  const messages = useMobileChat((s) => s.messages);
  const chats = useMobileChat((s) => s.chats);
  const streams = useMobileChat((s) => s.streams);
  const activity = useMobileChat((s) => s.activity);
  const notes = useMobileChat((s) => s.notes);
  const preview = useMobileChat((s) => s.preview);
  const setPreviewOpen = useMobileChat((s) => s.setPreviewOpen);
  const back = useMobileChat((s) => s.back);
  const answerQuestion = useMobileChat((s) => s.answerQuestion);
  const declineQuestion = useMobileChat((s) => s.declineQuestion);
  const continueTurn = useMobileChat((s) => s.continueTurn);
  const showDetails = useMobileChat((s) => Boolean(s.settings?.advancedMode));
  // Who is running this conversation's turn when it is another machine: the
  // line above the composer says so, and says when that machine went away.
  const turn = useMobileChat((s) => (s.activeId ? s.turns[s.activeId] : undefined));
  const devices = useMobileChat((s) => s.devices);

  const [reporting, setReporting] = useState<Message | null>(null);

  // The gesture is the phone's back button: leave the conversation, or close
  // the report dialog when one is open over it.
  useBackHandler(BACK_LAYER.screen, true, back);
  useBackHandler(BACK_LAYER.dialog, Boolean(reporting), () => setReporting(null));

  const stream = activeId ? streams[activeId] : undefined;
  const labels = activeId ? activity[activeId] : undefined;
  const note = activeId ? notes[activeId] : undefined;
  const activeChat = chats.find((chat) => chat.id === activeId);
  const coding = activeChat?.kind === "coding";
  const hasPreview = Boolean(preview?.active && preview.chatId === activeId);

  return (
    <section className="screen conversation" aria-label={activeChat?.title ?? "Conversation"}>
      {hasPreview ? (
        <div className="conversation-tools">
          <button
            className="conversation-preview"
            onClick={() => setPreviewOpen(true)}
          >
            <PanelTop strokeWidth={1.9} />
            Preview
          </button>
        </div>
      ) : null}

      <Thread
        messages={messages}
        streamText={stream?.text}
        streamReasoning={stream?.reasoning}
        activity={labels}
        note={note}
        showDetails={showDetails}
        finalOnly={!coding}
        onReport={setReporting}
        onAnswer={(message, answers) => void answerQuestion(message.id, answers)}
        onDecline={(message) => void declineQuestion(message.id)}
        onContinue={coding ? undefined : () => void continueTurn()}
        renderExtras={(message) => (
          <MessageImages
            chatId={activeId}
            attachments={message.attachments ?? []}
            load={mobile.readImage}
          />
        )}
        className="mobile-thread"
        showStats={showDetails}
        // Scrolling down with a finger gives the screen back to the
        // conversation and drops the keyboard, the way every phone list does.
        onScrollDown={() => {
          const active = document.activeElement;
          if (active instanceof HTMLElement && active.closest(".mobile-composer")) {
            active.blur();
          }
        }}
      />

      <TurnStatus
        ownerName={turn?.ownerName ?? turn?.ownerDevice ?? null}
        live={turn?.live}
        mine={turn?.mine ?? true}
        canAdopt={devices?.state === "online"}
      />

      <ChatComposer className="mobile-composer" />

      {reporting && activeId ? (
        <ReportDialog
          messages={messages}
          onClose={() => setReporting(null)}
          submit={(input) =>
            mobile.reportMessage({
              chatId: activeId,
              messageId: reporting.id,
              reason: input.reason,
              note: input.note,
              content: reporting.content,
              transcript: input.transcript,
            })
          }
        />
      ) : null}
    </section>
  );
}