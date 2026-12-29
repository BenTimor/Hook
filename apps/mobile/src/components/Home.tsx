import { useState } from "react";
import { Cloud, Code2, Lightbulb } from "lucide-react";

import { AnimatedChatSetup, greeting } from "@hook/chat";
import { chatAvailable, connectedProvider } from "@hook/chat/onboarding";
import { HookMark } from "@hook/ui";

import { useMobileChat } from "../store/useMobileChat";
import { ChatComposer } from "./ChatComposer";

const SUGGESTIONS = [
  {
    Icon: Lightbulb,
    label: "Explain something to me",
    prompt: "Explain something to me: ",
  },
  {
    Icon: Code2,
    label: "Help me with code",
    prompt: "Help me with code: ",
  },
] as const;

/**
 * The welcome screen: a conversation with no id yet.
 *
 * The setup checklist takes the place of suggestions until it is dismissed.
 * A suggestion stages its prompt so the person can edit it before sending.
 */
export function Home({
  onWorkspace,
  onSettings,
  onOpenSettings,
}: {
  onWorkspace: () => void;
  onSettings: () => void;
  onOpenSettings?: () => void;
}) {
  const auth = useMobileChat((s) => s.auth);
  const setDraft = useMobileChat((s) => s.setDraft);
  const focusComposer = useMobileChat((s) => s.focusComposer);
  const showSetup = useMobileChat((s) => s.showSetupChecklist);
  const canChat = useMobileChat((s) => chatAvailable(s.settings, s.catalogue));
  const hasProvider = useMobileChat((s) => Boolean(connectedProvider(s.settings)));
  const openProvider = useMobileChat((s) => s.openProviderOnboarding);
  const continueToChat = useMobileChat((s) => s.continueToChat);
  const sync = useMobileChat((s) => s.sync);
  const [composerFocused, setComposerFocused] = useState(false);

  const stage = (prompt: string) => {
    setDraft(prompt);
    focusComposer();
  };

  const syncOn = Boolean(sync?.enabled);
  const syncStatus = syncOn
    ? sync?.state === "syncing"
      ? "Cloud sync is on · syncing"
      : "Cloud sync is on"
    : "Chats saved on this device";

  return (
    <section
      className="screen home"
      data-focused={composerFocused || undefined}
      aria-label="New chat"
    >
      <div className="home-scroll">
        <div className="home-body">
          <div className="home-empty">
            <h1>{greeting(auth?.name)}</h1>
            <p>What can I help you with today?</p>
            <AnimatedChatSetup
              show={showSetup}
              canChat={canChat}
              hasProvider={hasProvider}
              local={Boolean(auth?.local)}
              onConnect={openProvider}
              onContinue={continueToChat}
            />
          </div>
        </div>

        {!showSetup && (
          <div className="home-suggestions">
            {SUGGESTIONS.map(({ Icon, label, prompt }) => (
              <button
                key={label}
                className="home-suggestion"
                onClick={() => stage(prompt)}
              >
                <Icon
                  className="home-suggestion-icon"
                  strokeWidth={1.7}
                  aria-hidden="true"
                />
                <span>{label}</span>
              </button>
            ))}
            <button className="home-suggestion" onClick={onWorkspace}>
              <HookMark className="home-suggestion-icon home-suggestion-mark" />
              <span>Show my tasks</span>
            </button>
          </div>
        )}

        <div className="home-sync">
          <span className="home-sync-line">
            <Cloud strokeWidth={1.7} />
            {syncStatus}
          </span>
          <button className="home-sync-action" onClick={onSettings}>
            {syncOn ? "Manage" : "Enable Cloud Sync"}
          </button>
        </div>
      </div>

      <div className="home-composer">
        <ChatComposer
          className="mobile-composer"
          onFocusChange={setComposerFocused}
          onOpenSettings={onOpenSettings}
          hideProviderBanner={showSetup}
        />
      </div>

    </section>
  );
}
