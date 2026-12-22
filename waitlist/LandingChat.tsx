import { useEffect, useRef, useState } from "react";
import { animate, useMotionValue } from "motion/react";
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
// The empty field suggests what you could ask. It is the field's own
// placeholder, so the browser draws the text like any other.
const hints = [
  "Ask Hook anything…",
  "Help me brainstorm ideas for…",
  "Help me make a step-by-step plan for…",
  "Help me understand what this code does:",
];

// A hand is not a metronome, so the typing rhythm is not either: a word starts
// slowly, a long word settles into a roll, punctuation takes a breath and an
// unusual pair of keys costs a little more. `typewriter` from Motion UI does
// this out of the box, but it belongs to Motion+, so the same behaviour is
// built here on the free `animate` that ships with motion.
const commonPairs = /^(th|he|in|er|an|re|on|at|en|nd|ti|es|or|te|of|ed|is|it|al|ar|st|to|nt|ng|se|ha|as|ou|io|le|ve|co|me|de|hi|ri|ro|ic|ne|ea|ra|ce|li|ch|ll|be|ma|si|om|ur)/i;

type Rhythm = { moments: number[]; total: number };

function typingRhythm(text: string): Rhythm {
  const moments: number[] = [];
  let clock = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    const previous = text[index - 1] ?? "";
    const start = text.lastIndexOf(" ", index) + 1;
    const space = text.indexOf(" ", index);
    const wordLength = (space === -1 ? text.length : space) - start;
    const position = index - start;
    let delay = 50 + Math.random() * 46;
    if (position === 0) delay += 46 + Math.random() * 38;
    else if (wordLength > 5 && position > 2) delay *= .86;
    if (commonPairs.test(char + (text[index + 1] ?? ""))) delay *= .9;
    else if (/[A-Z0-9]/.test(char)) delay += 26;
    if (",;:".includes(previous)) delay += 130 + Math.random() * 70;
    if (".?!".includes(previous)) delay += 200 + Math.random() * 110;
    clock += delay;
    moments.push(clock);
  }
  return { moments, total: clock };
}

/** How many characters the rhythm has reached at a point in the tween. */
function typedBy(rhythm: Rhythm, progress: number) {
  const time = progress * rhythm.total;
  let typed = 0;
  while (typed < rhythm.moments.length && rhythm.moments[typed] <= time) typed++;
  return typed;
}

export function LandingChat() {
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [placeholder, setPlaceholder] = useState(hints[0]);
  const typed = useMotionValue(0);
  const phrase = useRef(hints[0]);
  const playing = useRef<{ stop: () => void } | undefined>(undefined);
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

  // The placeholder is typed out a character at a time like a person would
  // type it, then backspaced away for the next suggestion.
  useEffect(
    () => typed.on("change", (value) => setPlaceholder(phrase.current.slice(0, Math.round(value)))),
    [typed],
  );

  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let alive = true;
    let paused = false;
    let release: (() => void) | undefined;
    const timers: number[] = [];
    const waiters: Array<() => void> = [];
    const hold = (ms: number) =>
      new Promise<void>((resolve) => { timers.push(window.setTimeout(resolve, ms)); });
    const tween = (to: number, duration: number, ease: (progress: number) => number) =>
      new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (release === finish) release = undefined;
          resolve();
        };
        release = finish;
        playing.current = animate(typed, to, { duration, ease, onComplete: finish });
      });
    const waitForTheReader = async () => {
      while (alive && paused) await new Promise<void>((resolve) => waiters.push(resolve));
    };

    async function loop() {
      await hold(1600);
      let index = 0;
      while (alive) {
        phrase.current = hints[index];
        await tween(0, Math.max(.26, phrase.current.length * .016), (progress) => progress * progress);
        if (!alive) return;
        await waitForTheReader();
        if (!alive) return;
        index = (index + 1) % hints.length;
        const arriving = hints[index];
        phrase.current = arriving;
        const rhythm = typingRhythm(arriving);
        await tween(arriving.length, rhythm.total / 1000, (progress) => typedBy(rhythm, progress) / arriving.length);
        if (!alive) return;
        await hold(1700 + Math.random() * 700);
        await waitForTheReader();
      }
    }
    void loop();

    // Picking the field up (or hiding the tab) rests the suggestion on its
    // whole text; putting it back down lets the typing carry on.
    const field = input.current;
    const sync = () => {
      const next = document.hidden || document.activeElement === field;
      if (next === paused) return;
      paused = next;
      if (paused) {
        playing.current?.stop();
        release?.();
        typed.set(phrase.current.length);
      } else {
        typed.set(0);
        for (const wake of waiters.splice(0)) wake();
      }
    };
    field?.addEventListener("focus", sync);
    field?.addEventListener("blur", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      alive = false;
      playing.current?.stop();
      release?.();
      for (const timer of timers) window.clearTimeout(timer);
      for (const wake of waiters.splice(0)) wake();
      field?.removeEventListener("focus", sync);
      field?.removeEventListener("blur", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [typed]);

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
          placeholder={placeholder}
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
