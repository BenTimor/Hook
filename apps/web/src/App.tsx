/**
 * Hook in a tab.
 *
 * A conversation and a settings panel, drawn with the same `Thread` and
 * `Composer` every other Hook product uses, over the engine that runs here.
 * There is no second renderer and no second turn: a delta arrives from Rust as
 * an event and goes straight into the thread.
 *
 * The app is deliberately small. Everything that decides what happens — the
 * prompt, the API, the sandbox, the history, the tools — is in `crates/hook-web`
 * and tested without a browser. What is here is the frame around it.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Composer, Thread } from "@hook/chat";
import type { ChatMessage } from "@hook/chat";

import { parse, type ChatHistory, type ChatRow, type EngineEvent, type Settings, type TurnSummary } from "./lib/engine";
import { boot, signIn } from "./lib/session";
import { pollDeviceFlow, startDeviceFlow, type DeviceFlow } from "./lib/signin";
import { token } from "./lib/api";
import { erase } from "./lib/storage";

type Engine = Awaited<ReturnType<typeof boot>>["engine"];

interface State {
  chatId: string | null;
  messages: ChatMessage[];
  streamText: string;
  streamReasoning: string;
  activity: string[];
  note: string | null;
  busy: boolean;
  error: string | null;
}

const EMPTY: State = {
  chatId: null,
  messages: [],
  streamText: "",
  streamReasoning: "",
  activity: [],
  note: null,
  busy: false,
  error: null,
};

export function App() {
  const [engine, setEngine] = useState<Engine | null>(null);
  const [chats, setChats] = useState<ChatRow[]>([]);
  const [state, setState] = useState<State>(EMPTY);
  const [draft, setDraft] = useState("");
  const [settings, setSettings] = useState<Settings | null>(null);
  const [panel, setPanel] = useState<"none" | "settings">("none");
  const [fatal, setFatal] = useState<string | null>(null);

  // The turn's deltas arrive as window events, because Rust calls one function
  // and has no idea React exists. A ref keeps the handler from re-subscribing
  // on every keystroke.
  const engineRef = useRef<Engine | null>(null);
  engineRef.current = engine;

  useEffect(() => {
    let cancelled = false;
    boot()
      .then(({ session, engine }) => {
        if (cancelled) return;
        // Before `open` below: a ref is updated on the next render, and the
        // first conversation has to load in this one.
        engineRef.current = engine;
        setEngine(engine);
        setChats(session.chats);
        void engine.settings().then((json) => {
          if (!cancelled) setSettings(parse<Settings>(json));
        });
        const last = session.chats[0];
        if (last) void open(last.id);
      })
      .catch((error: unknown) => {
        if (!cancelled) setFatal(error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
    };
    // `open` is stable enough: it reads the engine through a ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onEvent = useCallback((json: string) => {
    let event: EngineEvent;
    try {
      event = JSON.parse(json) as EngineEvent;
    } catch {
      return;
    }
    setState((current) => {
      switch (event.kind) {
        case "text":
          return { ...current, streamText: current.streamText + event.text };
        case "reasoning":
          return { ...current, streamReasoning: current.streamReasoning + event.text };
        case "tool_started":
          return {
            ...current,
            note: event.title || current.note,
            activity: [...current.activity, `Running code on ${event.machine}`],
          };
        case "tool_finished":
          return { ...current, activity: [] };
        case "usage":
          return current;
      }
    });
  }, []);

  const onNote = useCallback((text: string) => {
    setState((current) => ({ ...current, note: text }));
  }, []);

  useEffect(() => {
    const event = (message: Event) => onEvent((message as CustomEvent<string>).detail);
    const note = (message: Event) => onNote((message as CustomEvent<string>).detail);
    window.addEventListener("hook:event", event);
    window.addEventListener("hook:note", note);
    return () => {
      window.removeEventListener("hook:event", event);
      window.removeEventListener("hook:note", note);
    };
  }, [onEvent, onNote]);

  const open = useCallback(async (chatId: string) => {
    const current = engineRef.current;
    if (!current) return;
    const history = parse<ChatHistory>(await current.history(chatId));
    const rest = await current.draft(chatId);
    setDraft(rest);
    setState({
      ...EMPTY,
      chatId,
      messages: history.messages.map(toChatMessage),
    });
  }, []);

  const send = useCallback(async () => {
    const current = engineRef.current;
    const text = draft.trim();
    if (!current || !text || state.busy) return;

    setState((now) => ({
      ...now,
      busy: true,
      error: null,
      activity: [],
      streamText: "",
      streamReasoning: "",
      messages: [
        ...now.messages,
        // The question is drawn immediately; the reply fills in below it.
        { id: `local-${Date.now()}`, role: "user", content: text },
      ],
    }));
    setDraft("");
    void current.setDraft(state.chatId ?? "", "");

    try {
      const summary = parse<TurnSummary>(await current.send(state.chatId, text));
      const history = parse<ChatHistory>(await current.history(summary.chat_id));
      setState({
        ...EMPTY,
        chatId: summary.chat_id,
        messages: history.messages.map(toChatMessage),
        error: summary.error,
      });
      setChats(parse<ChatRow[]>(await current.chatList()));
    } catch (error: unknown) {
      setState((now) => ({
        ...now,
        busy: false,
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  }, [draft, state.busy, state.chatId]);

  const stop = useCallback(() => {
    engineRef.current?.stop();
  }, []);

  const changeDraft = useCallback(
    (value: string) => {
      setDraft(value);
      const chatId = state.chatId;
      if (chatId) void engineRef.current?.setDraft(chatId, value);
    },
    [state.chatId],
  );

  const remove = useCallback(
    async (chatId: string) => {
      await engineRef.current?.deleteChat(chatId);
      setChats(parse<ChatRow[]>(await engineRef.current!.chatList()));
      if (state.chatId === chatId) setState(EMPTY);
    },
    [state.chatId],
  );

  if (fatal) {
    return (
      <main className="hook-web fatal">
        <h1>Hook could not start</h1>
        <p>{fatal}</p>
        <p className="muted">
          The engine runs in this tab, so the page needs WebAssembly and IndexedDB. A private
          window with storage disabled cannot run a conversation.
        </p>
      </main>
    );
  }

  return (
    <div className="hook-web">
      <aside className="hook-web-rail">
        <button
          className="hook-web-new"
          onClick={() => {
            setState(EMPTY);
            setDraft("");
          }}
        >
          New chat
        </button>
        <ul className="hook-web-list">
          {chats.map((chat) => (
            <li key={chat.id} className={chat.id === state.chatId ? "active" : undefined}>
              <button onClick={() => void open(chat.id)}>
                <span className="hook-web-title">{chat.title}</span>
                <span className="hook-web-preview">{chat.preview}</span>
              </button>
              <button
                className="hook-web-delete"
                title="Delete this conversation"
                onClick={() => void remove(chat.id)}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
        <div className="hook-web-foot">
          <button onClick={() => setPanel(panel === "settings" ? "none" : "settings")}>
            {panel === "settings" ? "Close settings" : "Settings"}
          </button>
        </div>
      </aside>

      <main className="hook-web-main">
        {panel === "settings" ? (
          <SettingsPanel
            key={settings ? "loaded" : "empty"}
            settings={settings}
            onSave={async (next) => {
              await engineRef.current?.saveSettings(JSON.stringify(next));
              setSettings(next);
            }}
            onEndpoint={async (text) => {
              await engineRef.current?.setEndpoint(text);
              setSettings(parse<Settings>(await engineRef.current!.settings()));
            }}
            onWipe={async () => {
              await engineRef.current?.wipe();
              await erase();
              location.reload();
            }}
          />
        ) : (
          <>
            <Thread
              messages={state.messages}
              streamText={state.streamText || undefined}
              streamReasoning={state.streamReasoning || undefined}
              activity={state.busy ? state.activity : undefined}
              note={state.busy ? (state.note ?? undefined) : undefined}
              showDetails={settings?.advanced ?? false}
              finalOnly
            />
            {state.error ? <p className="hook-web-error">{state.error}</p> : null}
            <Composer
              layout="stacked"
              value={draft}
              onChange={changeDraft}
              onSend={() => void send()}
              onStop={stop}
              busy={state.busy}
              steer={false}
              ready={engine !== null}
              placeholder={
                engine === null
                  ? "Starting the engine…"
                  : "Ask anything. The model runs in this tab."
              }
              hint={null}
            />
          </>
        )}
      </main>
    </div>
  );
}

/**
 * The engine's stored message, as the shared thread draws it.
 *
 * A tool result is not drawn in the simple view, and a hidden frame is never
 * drawn at all; both are dropped here rather than being re-fetched filtered,
 * because the thread's own rules decide what a turn shows.
 */
function toChatMessage(message: {
  id: string;
  role: string;
  content: string;
  reasoning?: string | null;
  images?: string[];
  created_at: number;
}): ChatMessage {
  return {
    id: message.id,
    role: message.role as ChatMessage["role"],
    content: message.content,
    reasoning: message.reasoning ?? undefined,
    status: "complete",
  };
}

/**
 * Signing in, without leaving the page.
 *
 * `apps/web/src/lib/signin.ts` is the flow; this is the three states a person
 * sees — a code to approve, a wait, and a session. Signing in reloads, because
 * the engine reads the token once at boot: a session is decided once, exactly as
 * the account file is on a desktop.
 */
function Account() {
  const [flow, setFlow] = useState<DeviceFlow | null>(null);
  const [state, setState] = useState<"idle" | "waiting" | "expired" | "failed">("idle");
  const [message, setMessage] = useState("");
  const signedIn = Boolean(token());

  // One timer, owned by the effect, so leaving the panel stops asking. The
  // service's own `interval` is what the wait follows: it is the server's rate
  // limit expressed as a number, and a faster loop would be told to slow down.
  useEffect(() => {
    if (!flow || state !== "waiting") return;
    let live = true;
    let timer = 0;
    const ask = async () => {
      try {
        const answer = await pollDeviceFlow(flow.deviceCode);
        if (!live) return;
        if (answer.status === "approved" && answer.token) {
          signIn(answer.token);
          return;
        }
        if (answer.status === "expired" || answer.status === "claimed") {
          setState("expired");
          return;
        }
        timer = window.setTimeout(ask, flow.interval * 1000);
      } catch (failure) {
        if (!live) return;
        setState("failed");
        setMessage(String(failure));
      }
    };
    timer = window.setTimeout(ask, flow.interval * 1000);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [flow, state]);

  const start = async () => {
    setState("idle");
    setMessage("");
    try {
      setFlow(await startDeviceFlow());
      setState("waiting");
    } catch (failure) {
      setState("failed");
      setMessage(String(failure));
    }
  };

  if (signedIn) {
    return (
      <>
        <p className="muted">This tab is signed in.</p>
        <button onClick={() => signIn(null)}>Sign out</button>
      </>
    );
  }

  return (
    <div className="hook-web-account">
      {state === "idle" ? <button onClick={() => void start()}>Sign in</button> : null}

      {state === "waiting" && flow ? (
        <>
          <p className="muted">
            Enter this code where you approve devices, or open the link. This page is
            waiting &mdash; nothing is sent until you approve.
          </p>
          <p className="hook-web-code" aria-label="Your sign-in code">
            {flow.userCode}
          </p>
          {flow.verificationUrl ? (
            <p>
              <a href={flow.verificationUrl} target="_blank" rel="noreferrer">
                Open the approval page
              </a>
            </p>
          ) : null}
          <p className="muted" aria-live="polite">
            Waiting for approval&hellip;
          </p>
          <button
            onClick={() => {
              setState("idle");
              setFlow(null);
            }}
          >
            Cancel
          </button>
        </>
      ) : null}

      {state === "expired" ? (
        <>
          <p className="muted">That code expired before it was approved.</p>
          <button onClick={() => void start()}>Try again</button>
        </>
      ) : null}

      {state === "failed" ? (
        <>
          <p className="hook-web-error">Sign-in failed. {message}</p>
          <button onClick={() => void start()}>Try again</button>
        </>
      ) : null}
    </div>
  );
}

function SettingsPanel({
  settings,
  onSave,
  onEndpoint,
  onWipe,
}: {
  settings: Settings | null;
  onSave: (settings: Settings) => Promise<void>;
  onEndpoint: (json: string) => Promise<void>;
  onWipe: () => Promise<void>;
}) {
  const [base, setBase] = useState(settings?.endpoint?.base_url ?? "");
  const [models, setModels] = useState((settings?.endpoint?.models ?? []).join(", "));
  const [key, setKey] = useState(settings?.endpoint?.key ?? "");
  const [advanced, setAdvanced] = useState(settings?.advanced ?? false);
  const [busy, setBusy] = useState(false);

  const endpointJson = useMemo(() => {
    const list = models
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean);
    if (!base.trim() || list.length === 0) return "";
    return JSON.stringify({ base_url: base.trim(), models: list, key: key.trim() });
  }, [base, models, key]);

  return (
    <section className="hook-web-settings">
      <h2>Model</h2>
      <p className="muted">
        Without an account, Hook serves no model: a tab asks the endpoint you name here and
        nothing else. The key is kept in this browser and sent only to that endpoint.
      </p>
      <label>
        Endpoint
        <input
          value={base}
          onChange={(event) => setBase(event.target.value)}
          placeholder="https://api.example.com/v1"
          spellCheck={false}
        />
      </label>
      <label>
        Models
        <input
          value={models}
          onChange={(event) => setModels(event.target.value)}
          placeholder="model-a, model-b"
          spellCheck={false}
        />
      </label>
      <label>
        Key
        <input
          value={key}
          onChange={(event) => setKey(event.target.value)}
          placeholder="kept in this browser"
          type="password"
          spellCheck={false}
        />
      </label>
      <button
        disabled={busy || endpointJson === ""}
        onClick={() => {
          setBusy(true);
          void onEndpoint(endpointJson).finally(() => setBusy(false));
        }}
      >
        Save endpoint
      </button>
      {endpointJson === "" ? (
        <p className="muted">
          An endpoint needs a URL and at least one model. Until then this tab can open
          conversations but cannot answer in one.
        </p>
      ) : null}

      <h2>Conversation</h2>
      <label className="hook-web-check">
        <input
          type="checkbox"
          checked={advanced}
          onChange={(event) => {
            setAdvanced(event.target.checked);
            void onSave({ ...(settings ?? {}), advanced: event.target.checked });
          }}
        />
        Show thinking and tool calls
      </label>

      <h2>Account</h2>
      <p className="muted">
        Signed out, this tab keeps everything here and sends nothing to hookcode.io. Signing
        in adds Hook&rsquo;s own models, Workspace and the machines on your account.
      </p>
      <Account />

      <h2>Data</h2>
      <p className="muted">
        Conversations, drafts and memories live in this browser's IndexedDB. Deleting them
        here deletes them for good.
      </p>
      <button
        className="danger"
        onClick={() => {
          if (window.confirm("Delete every conversation, draft and memory in this browser?")) {
            void onWipe();
          }
        }}
      >
        Delete everything
      </button>
    </section>
  );
}
