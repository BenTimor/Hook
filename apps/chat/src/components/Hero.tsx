/**
 * The desktop window's empty conversation: the shared hero, wired to this
 * product's store.
 *
 * The greeting, the mark, the chips and the composer's place are `@hook/chat`'s
 * `Hero`; what is here is the composer (the store adapter) and what a suggestion
 * does in this window.
 */

import { Code2, FileText, Lightbulb, Sparkles } from "lucide-react";
import { AnimatePresence } from "motion/react";

import { Hero as ShellHero } from "@hook/chat";
import { useChatStore } from "../store/useChatStore";
import { chatAvailable, connectedProvider } from "../lib/onboarding";
import { ChatSetupChecklist } from "./ChatSetup";
import { Composer } from "./Composer";

const SUGGESTIONS = [
  { icon: Lightbulb, label: "Explain a tricky concept simply" },
  { icon: Code2, label: "Debug this snippet with me" },
  { icon: FileText, label: "Draft release notes for v2" },
  { icon: Sparkles, label: "Compare two approaches" },
];

export function Hero() {
  const setDraft = useChatStore((s) => s.setDraft);
  const focusComposer = useChatStore((s) => s.focusComposer);
  const name = useChatStore((s) => s.auth?.name);
  const local = useChatStore((s) => Boolean(s.auth?.local));
  const showSetup = useChatStore((s) => s.showSetupChecklist);
  const canChat = useChatStore((s) => chatAvailable(s.settings, s.catalogue));
  const hasProvider = useChatStore((s) => Boolean(connectedProvider(s.settings)));
  const connectProvider = useChatStore((s) => s.openProviderOnboarding);
  const continueToChat = useChatStore((s) => s.continueToChat);

  return (
    <ShellHero
      name={name}
      composer={
        <>
          <AnimatePresence initial={false}>
            {showSetup && (
              <ChatSetupChecklist
                key="setup"
                canChat={canChat}
                hasProvider={hasProvider}
                local={local}
                onConnect={connectProvider}
                onContinue={continueToChat}
              />
            )}
          </AnimatePresence>
          <Composer hideProviderBanner={showSetup} />
        </>
      }
      suggestions={showSetup ? undefined : SUGGESTIONS}
      onSuggestion={(label) => {
        setDraft(label);
        focusComposer();
      }}
    />
  );
}
