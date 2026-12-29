import { useId, useState } from "react";
import { ArrowRight, Check, ChevronDown, KeyRound, MessageCircle } from "lucide-react";
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from "motion/react";
import "./chat-setup.css";

function SetupMeter({ canChat }: { canChat: boolean }) {
  const completed = canChat ? 2 : 1;
  return (
    <div
      className="chat-setup-meter"
      role="progressbar"
      aria-label="Setup progress"
      aria-valuemin={0}
      aria-valuemax={3}
      aria-valuenow={completed}
      aria-valuetext={`${completed} of 3 completed`}
    >
      <span data-status="done" />
      <span data-status={canChat ? "done" : "current"} />
      <span />
    </div>
  );
}

export function ProviderSetupProgress() {
  return (
    <section className="chat-setup-progress" aria-label="Getting started with Hook">
      <div className="chat-setup-progress-label"><span>Setup progress</span><span>Step 2 of 3</span></div>
      <SetupMeter canChat={false} />
      <ol className="chat-setup-progress-steps">
        <li><Check size={14} aria-hidden="true" /> Welcome</li>
        <li aria-current="step"><KeyRound size={14} aria-hidden="true" /> Connect provider</li>
        <li><MessageCircle size={14} aria-hidden="true" /> First chat</li>
      </ol>
    </section>
  );
}

export function AnimatedChatSetup({ show, onExitComplete, ...checklist }: Parameters<typeof ChatSetupChecklist>[0] & {
  show: boolean;
  onExitComplete?: () => void;
}) {
  return (
    <AnimatePresence initial={false} onExitComplete={onExitComplete}>
      {show && <ChatSetupChecklist key="setup" {...checklist} />}
    </AnimatePresence>
  );
}

function ChatSetupChecklist({ canChat, hasProvider, local, onConnect, onContinue }: {
  canChat: boolean;
  hasProvider: boolean;
  local: boolean;
  onConnect: () => void;
  onContinue: () => void;
}) {
  const [expanded, setExpanded] = useState(true);
  const bodyId = useId();
  const present = useIsPresent();
  const reduced = useReducedMotion();
  const steps = [
    { label: "Open Hook", status: "done", Icon: Check },
    {
      label: canChat && !hasProvider ? "Choose a model" : "Connect a provider",
      status: canChat ? "done" : "current",
      Icon: canChat ? Check : KeyRound,
    },
    { label: "Start your first chat", status: canChat ? "current" : "pending", Icon: MessageCircle },
  ];

  return (
    <motion.div
      className="chat-setup-slot"
      inert={!present}
      initial={false}
      animate={{ opacity: 1, height: "auto", y: 0 }}
      exit={{ opacity: 0, height: 0, y: reduced ? 0 : -6 }}
      transition={{ duration: reduced ? 0 : 0.26, ease: [0.22, 1, 0.36, 1] }}
    >
      <section className="chat-setup-card" aria-label="Get started with Hook">
        <header className="chat-setup-card-head">
          <div>
            <h2>Get started with Hook</h2>
            <div className="chat-setup-count" aria-live="polite">{canChat ? 2 : 1} of 3 completed</div>
          </div>
          <button
            className="icon-btn chat-setup-toggle"
            type="button"
            aria-label={expanded ? "Minimize setup checklist" : "Expand setup checklist"}
            aria-expanded={expanded}
            aria-controls={bodyId}
            onClick={() => setExpanded(!expanded)}
          >
            <ChevronDown size={16} aria-hidden="true" />
          </button>
        </header>
        <SetupMeter canChat={canChat} />
        <div id={bodyId} hidden={!expanded}>
          <ol className="chat-setup-list">
            {steps.map(({ label, status, Icon }) => (
              <li key={label} data-status={status} aria-current={status === "current" ? "step" : undefined}>
                <span className="chat-setup-step-mark"><Icon size={14} aria-hidden="true" /></span>
                <span>{label}</span>
                {status !== "pending" && <small>{status === "done" ? "Done" : "Next"}</small>}
              </li>
            ))}
          </ol>
          <button type="button" className="btn btn-primary chat-setup-action" onClick={canChat ? onContinue : onConnect}>
            {canChat ? "Continue to chat" : "Connect a provider"} <ArrowRight size={16} aria-hidden="true" />
          </button>
          {local && <div className="chat-setup-note">No account needed. Your chats stay on this device.</div>}
        </div>
      </section>
    </motion.div>
  );
}
