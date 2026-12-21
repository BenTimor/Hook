import { useEffect, useRef, useState } from "react";
import { ArrowUp, CodeXml, Lightbulb, ListChecks } from "lucide-react";
import { HookMark } from "@hook/ui";
import { googleCallbackError, startGoogleOnboarding } from "./GoogleSignIn";
import { developmentPreview } from "./devMode";
import { chatWeb } from "./publicContent";

const draftKey = "hook.landing.chat";
const resumePath = "/?chat=continue";
const maxLength = 4000;
const examples = [
  { label: "Brainstorm", icon: Lightbulb, text: "Help me brainstorm ideas for " },
  { label: "Make a plan", icon: ListChecks, text: "Help me make a step-by-step plan for " },
  { label: "Explain code", icon: CodeXml, text: "Help me understand what this code does:\n" },
];

export function LandingChat() {
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const sending = useRef(false);
  const resumed = useRef(false);
  const input = useRef<HTMLTextAreaElement>(null);

  async function send(text: string, allowSignIn = true) {
    if (!text || sending.current) return;
    if (developmentPreview) {
      setMessage("This preview keeps your message here.");
      return;
    }

    sending.current = true;
    setBusy(true);
    setMessage("");
    let navigating = false;
    try {
      const response = await fetch("/api/waitlist/web/prompt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(8000),
      });
      if (response.status === 401 && allowSignIn) {
        sessionStorage.setItem(draftKey, text);
        const result = await startGoogleOnboarding(resumePath);
        if ("error" in result) {
          setMessage(result.error);
          return;
        }
        location.assign("url" in result ? result.url : resumePath);
        navigating = true;
        return;
      }
      if (!response.ok) {
        const reason = response.status === 401 ? "Sign in with Google to send your message."
          : response.status === 403 ? "Chat isn’t available for this Hook account."
          : "We couldn’t open Chat. Your message is still here. Try again.";
        setMessage(reason);
        return;
      }
      const { id } = await response.json();
      const chat = new URL(chatWeb);
      chat.hash = `start=${id}`;
      try { sessionStorage.removeItem(draftKey); } catch { /* Sending does not require storage. */ }
      location.assign(chat);
      navigating = true;
    } catch {
      setMessage("We couldn’t open Chat. Your message is still here. Try again.");
    } finally {
      if (!navigating) {
        setBusy(false);
        sending.current = false;
      }
    }
  }

  useEffect(() => {
    const url = new URL(location.href);
    if (resumed.current || url.searchParams.get("chat") !== "continue") return;
    resumed.current = true;
    url.searchParams.delete("chat");
    history.replaceState(history.state, "", url);
    let stored = "";
    try { stored = sessionStorage.getItem(draftKey) ?? ""; } catch { /* The editor is still usable. */ }
    if (!stored) return;
    setDraft(stored);
    if (googleCallbackError(url.searchParams.get("signup"))) input.current?.focus();
    else void send(stored, false);
  }, []);

  useEffect(() => {
    function restore(event: PageTransitionEvent) {
      if (!event.persisted) return;
      sending.current = false;
      setBusy(false);
    }
    window.addEventListener("pageshow", restore);
    return () => window.removeEventListener("pageshow", restore);
  }, []);

  return (
    <div className="landing-chat">
      <div className="landing-chat-header">
        <HookMark size={23} />
        <h2>Start a chat</h2>
      </div>
      <form aria-label="Start a new Hook chat" aria-busy={busy} onSubmit={(event) => {
        event.preventDefault();
        void send(draft.trim());
      }}>
        <textarea
          ref={input}
          aria-label="Message Hook"
          placeholder="Ask Hook anything…"
          rows={2}
          maxLength={maxLength}
          value={draft}
          readOnly={busy}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }}
        />
        <div className="landing-chat-controls">
          <span aria-live="polite">{busy ? "Opening Hook Chat…" : ""}</span>
          <button type="submit" aria-label="Send message" disabled={busy || !draft.trim()}>
            <ArrowUp size={20} aria-hidden="true" />
          </button>
        </div>
      </form>
      <div className="landing-chat-examples" aria-label="Prompt starters">
        {examples.map(({ icon: Icon, label, text }) => (
          <button type="button" key={label} disabled={busy} onClick={() => {
            setDraft(text);
            setMessage("");
            input.current?.focus();
          }}><Icon size={14} aria-hidden="true" /> {label}</button>
        ))}
      </div>
      {message && <p className="signup-error" role="status">{message}</p>}
    </div>
  );
}
