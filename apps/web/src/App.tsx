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
import { claimLandingPrompt, endWebSession, type AccountUser } from "@hook/account";

import {
  ChatList,
  Composer,
  Hero,
  composeOutgoing,
  restorePendingAnswers,
  ModelPicker,
  Thread,
  groupChats,
  modelGroupsFrom,
  modelPrice,
  type ShellSuggestion,
} from "@hook/chat";
import type {
  ChatMessage,
  ContextUsage,
  CreditBalanceInfo,
  MemoryApi,
  MemoryViewInfo,
  ShellChat,
  ShellHit,
  StreamStep,
} from "@hook/chat";
import { Dialog, HookMark, InstallCta } from "@hook/ui";
import {
  Code2,
  FileText,
  Lightbulb,
  Plus,
  Search,
  Settings2,
  Sparkles,
  X,
} from "lucide-react";

import {
  parse,
  type Catalogue,
  type ChatHistory,
  type ChatHit,
  type ChatRow,
  type Endpoint,
  type EngineEvent,
  type Settings,
  type SyncReport,
  type TurnSummary,
} from "./lib/engine";
import { boot, readOpen, rememberOpen } from "./lib/session";
import { byokRoot, token } from "./lib/api";
import {
  forgetAnalyticsId,
  rememberAnalyticsEnabled,
  setAnalyticsEnabled,
  storedAnalyticsEnabled,
  track,
  trackAppOpened,
} from "./lib/analytics";
import { erase } from "./lib/storage";
import { applyTheme } from "@hook/ui";

import { SettingsPage, type SettingsHandlers } from "./components/SettingsPage";
import { SignInButton } from "./components/SignInButton";
import { SyncLoop, syncNote, type SyncStatus } from "./lib/sync";

type Engine = Awaited<ReturnType<typeof boot>>["engine"];

/** The device's analytics answer wins over the per-account settings document. */
function withAnalyticsPreference(stored: Settings): Settings {
  const preference = storedAnalyticsEnabled();
  return preference === null ? stored : { ...stored, analytics_enabled: preference };
}

interface State {
  chatId: string | null;
  messages: ChatMessage[];
  streamText: string;
  streamReasoning: string;
  /**
   * Finished pieces of the running turn, in order: the thinking and narration
   * that led to a script, then the script's own card.
   *
   * The desktop gets these from its store, which freezes the live reasoning into
   * a step whenever a script starts; a tab has no store in between, so the page
   * does it as the events arrive. Without them the thread has nothing to draw
   * while a script runs, and the code the model wrote appears only once the turn
   * is stored.
   */
  streamSteps: StreamStep[];
  activity: string[];
  note: string | null;
  busy: boolean;
  error: string | null;
  /** How many tokens this conversation's next request would carry. */
  contextUsed: number | null;
}

const EMPTY: State = {
  chatId: null,
  messages: [],
  streamText: "",
  streamReasoning: "",
  streamSteps: [],
  activity: [],
  note: null,
  busy: false,
  error: null,
  contextUsed: null,
};

// The shortcut marks in the sidebar are the person's own keyboard: the desktop
// window writes the same two, and a tab on a Mac should say ⌘.
const MOD = /mac/i.test(navigator.platform) ? "⌘" : "Ctrl+";

const SUGGESTIONS: ShellSuggestion[] = [
  { icon: Lightbulb, label: "Explain a tricky concept simply" },
  { icon: Code2, label: "Debug this snippet with me" },
  { icon: FileText, label: "Draft release notes for v2" },
  { icon: Sparkles, label: "Compare two approaches" },
];

const landingStartKey = "hook.web.landing-start";

function landingStart(): string | null {
  const id = new URLSearchParams(location.hash.slice(1)).get("start");
  if (id && /^[\w-]{32}$/.test(id)) return id;
  try { return sessionStorage.getItem(landingStartKey); } catch { return null; }
}

function clearLandingStart() {
  try { sessionStorage.removeItem(landingStartKey); } catch { /* The id can only be claimed once. */ }
  const url = new URL(location.href);
  if (url.hash.startsWith("#start=")) {
    url.hash = "";
    history.replaceState(history.state, "", url);
  }
}

export function App({ account, authError }: { account: AccountUser | null; authError: string | null }) {
  const [engine, setEngine] = useState<Engine | null>(null);
  const [chats, setChats] = useState<ChatRow[]>([]);
  const [state, setState] = useState<State>(EMPTY);
  const [draft, setDraft] = useState("");
  const [startId] = useState(landingStart);
  const [openingChat, setOpeningChat] = useState(Boolean(startId && account));
  const claimed = useRef(false);
  const [settings, setSettings] = useState<Settings | null>(null);
  const settingsRef = useRef<Settings | null>(settings);
  settingsRef.current = settings;
  const [panel, setPanel] = useState<"none" | "settings">("none");
  const [fatal, setFatal] = useState<string | null>(null);
  // Why signing in did not happen: a refused callback, or a Google sheet that
  // would not open. It is said where the page says everything else — the
  // composer's error line — instead of inside a card the page no longer draws.
  const [authNote, setAuthNote] = useState<string | null>(authError);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<ChatHit[] | null>(null);
  const [focusKey, setFocusKey] = useState(0);
  const [catalogue, setCatalogue] = useState<Catalogue | null>(null);
  /// The model the open conversation is answered by; `null` means the device's.
  const [chatModel, setChatModel] = useState<string | null>(null);
  const [credits, setCredits] = useState<CreditBalanceInfo | null>(null);
  const [creditsLoading, setCreditsLoading] = useState(false);
  const [creditsError, setCreditsError] = useState<string | null>(null);
  const [footprint, setFootprint] = useState<SettingsHandlers["footprint"]>(null);
  const [sync, setSync] = useState<SyncStatus>({ phase: token() ? "idle" : "off", at: 0 });
  const searchRef = useRef<HTMLInputElement>(null);
  const signedIn = Boolean(token());

  // Settings carries the device-local analytics choice; app_opened waits for
  // it so an opt-out sends nothing, not even the launch.
  useEffect(() => {
    if (!settings) return;
    setAnalyticsEnabled(settings.analytics_enabled !== false);
    trackAppOpened();
  }, [settings]);

  // The turn's deltas arrive as window events, because Rust calls one function
  // and has no idea React exists. A ref keeps the handler from re-subscribing
  // on every keystroke.
  const engineRef = useRef<Engine | null>(null);
  engineRef.current = engine;
  // The open conversation, for callbacks that must not be re-created when the
  // selection changes — the sync loop is one of them.
  const chatIdRef = useRef<string | null>(state.chatId);
  chatIdRef.current = state.chatId;

  /** What this browser holds, for Settings › Data. */
  const refreshFootprint = useCallback(async (current: Engine) => {
    try {
      setFootprint(parse<SettingsHandlers["footprint"]>(await current.footprint()));
    } catch {
      setFootprint(null);
    }
  }, []);

  /** Hook's catalogue: the account's models, and what each one costs. */
  const refreshCatalogue = useCallback(async (current: Engine) => {
    try {
      const json = await current.catalogue();
      setCatalogue(json && json !== "null" ? parse<Catalogue>(json) : null);
    } catch {
      setCatalogue(null);
    }
  }, []);

  /** What the account can spend on Hook's own models. */
  const refreshCredits = useCallback(async (current: Engine) => {
    if (!token()) {
      setCredits(null);
      return;
    }
    setCreditsLoading(true);
    setCreditsError(null);
    try {
      setCredits(parse<CreditBalanceInfo>(await current.credits()));
    } catch (error: unknown) {
      setCreditsError(
        error instanceof Error ? error.message : "Could not read your balance.",
      );
    } finally {
      setCreditsLoading(false);
    }
  }, []);

  /** Settings › Memory talks to the same document the agent remembers into. */
  const memoryApi = useMemo<MemoryApi>(
    () => ({
      list: async () => parse<MemoryViewInfo>(await engineRef.current!.memoryList()),
      save: async (text, pinned) =>
        parse<MemoryViewInfo>(await engineRef.current!.memorySave(text, pinned)),
      update: async (id, text, pinned) =>
        parse<MemoryViewInfo>(await engineRef.current!.memoryUpdate(id, text, pinned)),
      delete: async (id) =>
        parse<MemoryViewInfo>(await engineRef.current!.memoryDelete(id)),
      clear: async () => parse<MemoryViewInfo>(await engineRef.current!.memoryClear()),
      setEnabled: async (enabled) =>
        parse<MemoryViewInfo>(await engineRef.current!.memorySetEnabled(enabled)),
    }),
    [],
  );

  /** One sync cycle, asked for by the loop below. */
  const syncNow = useCallback(async () => {
    const current = engineRef.current;
    if (!current) return { pulled: 0, pushed: 0, deleted: 0, cursor: 0, changed: false };
    setSync((now: SyncStatus) => ({ ...now, phase: "syncing" }));
    const report = parse<SyncReport>(await current.syncNow());
    setSync({ phase: "synced", at: Date.now() });
    return report;
  }, []);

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
          if (cancelled) return;
          const stored = withAnalyticsPreference(parse<Settings>(json));
          setSettings(stored);
          applyTheme(stored.theme);
        });
        // The first cycle is what brings the account's conversations in. It runs
        // after the first paint, so a tab with nothing local still draws at once.
        void refreshFootprint(engine);
        if (token()) {
          void refreshCatalogue(engine);
          void refreshCredits(engine);
        }
        // A reload lands where the person was: the conversation they had open,
        // or the new-chat screen they were on. Nothing is opened by default —
        // refreshing from home must not drop you into the newest chat.
        const remembered = startId ? null : readOpen();
        if (remembered && session.chats.some((chat) => chat.id === remembered)) {
          void open(remembered);
        } else if (!startId) {
          void engine.draft("").then((json) => { if (!cancelled) setDraft(parse<string>(json)); });
        }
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
    if (event.kind === "chat") {
      // The conversation exists now. Its row is drawn while the first turn runs
      // — `Untitled` until the agent names it — the way the desktop's
      // `started` event upserts the chat's meta. Without it the row only
      // appeared when the turn ended and returned the list.
      const row = event.chat;
      setChats((current) => {
        const next = current.some((chat) => chat.id === row.id)
          ? current.map((chat) => (chat.id === row.id ? { ...chat, ...row } : chat))
          : [row, ...current];
        return [...next].sort((a, b) => b.updated_at - a.updated_at);
      });
      // The heading and the active row follow the turn into the new chat.
      setState((current) => (current.chatId ? current : { ...current, chatId: row.id }));
      return;
    }
    if (event.kind === "title") {
      // The agent named the conversation mid-turn: the list row and the heading
      // show it now instead of after the turn returns its chat list. The row
      // normally exists already; add one if the event beats it here.
      setChats((current) =>
        current.some((chat) => chat.id === event.chatId)
          ? current.map((chat) =>
              chat.id === event.chatId ? { ...chat, title: event.title } : chat,
            )
          : [
              ...current,
              {
                id: event.chatId,
                title: event.title,
                preview: "",
                updated_at: Date.now(),
                pinned: false,
              },
            ],
      );
      return;
    }
    setState((current) => {
      switch (event.kind) {
        case "text":
          return {
            ...current,
            streamText: current.streamText + event.text,
            // The meter fills while the model writes: streamed text joins the
            // context the next request will carry, at the backend's own
            // four-characters-a-token rule. A round's reported usage replaces
            // the estimate when it arrives.
            contextUsed: (current.contextUsed ?? 0) + Math.ceil(event.text.length / 4),
          };
        case "reasoning":
          return {
            ...current,
            streamReasoning: current.streamReasoning + event.text,
            contextUsed: (current.contextUsed ?? 0) + Math.ceil(event.text.length / 4),
          };
        case "tool_started": {
          // The round's thinking ends here, and the script is the next finished
          // step. Freezing them in this order is what keeps a second round's
          // reasoning *below* the first code card instead of growing the block
          // above it — the same rule the desktop store follows.
          const reasoning = current.streamReasoning.trim();
          const text = current.streamText.trim();
          return {
            ...current,
            streamText: "",
            streamReasoning: "",
            streamSteps: [
              ...current.streamSteps,
              ...(reasoning
                ? [{ kind: "reasoning" as const, text: current.streamReasoning }]
                : []),
              ...(text ? [{ kind: "text" as const, text: current.streamText }] : []),
              {
                kind: "tool" as const,
                id: event.id,
                name: event.name,
                // The shared thread parses the arguments as a JSON string, which
                // is what the desktop's event carries; `hook-web` hands over the
                // engine's value, so it is stringified here once.
                arguments:
                  typeof event.arguments === "string"
                    ? event.arguments
                    : JSON.stringify(event.arguments ?? {}),
                machine: event.machine,
                running: true,
              },
            ],
            note: event.title || current.note,
            activity: [...current.activity, `Running code on ${event.machine}`],
          };
        }
        case "tool_finished":
          return {
            ...current,
            activity: [],
            // The script's output joins the context the next round will carry.
            contextUsed:
              (current.contextUsed ?? 0) + Math.ceil((event.output ?? "").length / 4),
            streamSteps: current.streamSteps.map((step) =>
              step.kind === "tool" && step.id === event.id
                ? { ...step, output: event.output, isError: !event.ok, running: false }
                : step,
            ),
          };
        case "usage":
          // The round's own count is the truest size of the context so far;
          // the tokens it just generated join it for the next request.
          return { ...current, contextUsed: event.input + event.output };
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
    const rest = parse<string>(await current.draft(chatId));
    setDraft(rest);
    setChatModel(history.model ?? null);
    rememberOpen(chatId);
    let used: number | null = null;
    try {
      used = parse<{ usedTokens: number }>(await current.contextUsed(chatId)).usedTokens;
    } catch {
      // No meter without a measurement.
    }
    setState({
      ...EMPTY,
      chatId,
      messages: history.messages.map(toChatMessage),
      contextUsed: used,
    });
  }, []);

  const send = useCallback(async (text = draft.trim(), startNew = false) => {
    const current = engineRef.current;
    if (!current || state.busy) return;
    const chatId = startNew ? null : state.chatId;
    // Answers picked on the last turn's questions ride with this message, or
    // are the message when nothing was typed.
    const questionKey = chatId ?? "new";
    const { text: composed, taken } = composeOutgoing(questionKey, text);
    const message = composed.trim();
    if (!message) {
      restorePendingAnswers(questionKey, taken);
      return;
    }

    // A placeholder assistant message, `streaming`, is what makes this a live
    // turn: `turns.ts` draws the work fold — the reasoning now, and each code
    // card as a script starts — into the turn that is still arriving. The
    // desktop gets the same placeholder from its store, which the engine writes
    // before the first token. Without it the thread has no turn to attach the
    // live text or the live steps to, and everything appears only at the end.
    const live = `live-${Date.now()}`;
    setState((now) => ({
      ...(startNew ? EMPTY : now),
      busy: true,
      error: null,
      activity: [],
      streamText: "",
      streamReasoning: "",
      streamSteps: [],
      messages: [
        ...(startNew ? [] : now.messages),
        // The question is drawn immediately; the reply fills in below it.
        { id: `${live}-user`, role: "user", content: message },
        { id: `${live}-reply`, role: "assistant", content: "", status: "streaming" },
      ],
    }));
    setDraft("");
    if (chatId) void current.setDraft(chatId, "");

    // The desktop sends `byok_turn` as its message commits; a tab has only
    // the endpoint path, so say so when one will answer this message.
    const endpoint = settingsRef.current?.endpoint;
    if (
      endpoint &&
      endpoint.base_url.trim() &&
      endpoint.models.some((model) => model.trim())
    ) {
      track("byok_turn");
    }

    let sent = false;
    try {
      const summary = parse<TurnSummary>(await current.send(chatId, message));
      sent = true;
      rememberOpen(summary.chat_id);
      if (!chatId) void current.setDraft("", "");
      const history = parse<ChatHistory>(await current.history(summary.chat_id));
      setChatModel(history.model ?? null);
      let used: number | null = null;
      try {
        used = parse<{ usedTokens: number }>(await current.contextUsed(summary.chat_id)).usedTokens;
      } catch {
        // No meter without a measurement.
      }
      setState({
        ...EMPTY,
        chatId: summary.chat_id,
        messages: history.messages.map(toChatMessage),
        error: summary.error,
        contextUsed: used,
      });
      setChats(parse<ChatRow[]>(await current.chatList()));
      kick();
      void refreshFootprint(current);
    } catch (error: unknown) {
      if (!sent) {
        restorePendingAnswers(questionKey, taken);
        setDraft(text);
        void current.setDraft(chatId ?? "", text);
      }
      setState((now) => ({
        ...now,
        busy: false,
        // The placeholder is not a message: a turn that never started must not
        // leave a spinner behind.
        messages: now.messages.filter((message) => !message.id.startsWith("live-")),
        streamText: "",
        streamReasoning: "",
        streamSteps: [],
        activity: [],
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  }, [draft, state.busy, state.chatId]);

  const stop = useCallback(() => {
    engineRef.current?.stop();
  }, []);

  /** Continue an interrupted reply in the open chat, from its last checkpoint. */
  const continueTurn = useCallback(async () => {
    const current = engineRef.current;
    const chatId = state.chatId;
    if (!current || !chatId || state.busy) return;
    setState((now) => ({ ...now, busy: true, error: null }));
    try {
      const summary = parse<TurnSummary>(await current.continueTurn(chatId));
      const history = parse<ChatHistory>(await current.history(summary.chat_id));
      let used: number | null = null;
      try {
        used = parse<{ usedTokens: number }>(await current.contextUsed(summary.chat_id)).usedTokens;
      } catch {
        // No meter without a measurement.
      }
      setState({
        ...EMPTY,
        chatId: summary.chat_id,
        messages: history.messages.map(toChatMessage),
        error: summary.error,
        contextUsed: used,
      });
      setChats(parse<ChatRow[]>(await current.chatList()));
      kick();
      void refreshFootprint(current);
    } catch (error: unknown) {
      setState((now) => ({
        ...now,
        busy: false,
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  }, []);

  /**
   * Pick the model a reply is answered by.
   *
   * In a conversation it is that conversation's (`setChatModel`, which syncs);
   * on the new-chat screen it is this device's default (`Settings.model`), the
   * same pair the desktop keeps. The engine resolves it: a ref from Hook's
   * catalogue goes to the proxy, `<provider>/<model>` from an own endpoint goes
   * straight there with that key.
   */
  const chooseModel = useCallback(
    async (ref: string | null) => {
      const current = engineRef.current;
      if (!current) return;
      if (state.chatId) {
        await current.setChatModel(state.chatId, ref);
        setChatModel(ref);
        kick();
        track("model_chosen");
        return;
      }
      const next = { ...(settings ?? {}), model: ref };
      await current.saveSettings(JSON.stringify(next));
      setSettings(next);
      track("model_chosen");
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [state.chatId, settings],
  );

  const changeDraft = useCallback(
    (value: string) => {
      setDraft(value);
      void engineRef.current?.setDraft(state.chatId ?? "", value);
    },
    [state.chatId],
  );

  // The same 130 ms the desktop waits: a search per keystroke would be a query a
  // word, and this one reads every stored conversation.
  useEffect(() => {
    const needle = query.trim();
    if (!needle) {
      setFound(null);
      return;
    }
    let live = true;
    const timer = window.setTimeout(() => {
      void engineRef.current
        ?.searchChats(needle)
        .then((json) => {
          if (live) setFound(parse<ChatHit[]>(json));
        })
        .catch(() => {
          if (live) setFound([]);
        });
    }, 130);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [query]);

  // The desktop's shortcuts, because this is the same product: New chat, search,
  // and Escape to stop a running turn.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (panel === "settings" || event.defaultPrevented) return;
      const mod = event.metaKey || event.ctrlKey;
      if (!mod) {
        if (event.key === "Escape" && state.busy) {
          event.preventDefault();
          engineRef.current?.stop();
        }
        return;
      }
      const key = event.key.toLowerCase();
      if (key === "n") {
        event.preventDefault();
        setPanel("none");
        setState(EMPTY);
        setDraft("");
        void engineRef.current?.setDraft("", "");
        setChatModel(null);
        rememberOpen(null);
      } else if (key === "k") {
        event.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [state.busy, panel]);

  const remove = useCallback(
    async (chatId: string) => {
      await engineRef.current?.deleteChat(chatId);
      setChats(parse<ChatRow[]>(await engineRef.current!.chatList()));
      if (state.chatId === chatId) {
        setState(EMPTY);
        setChatModel(null);
        rememberOpen(null);
      }
      kick();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [state.chatId],
  );

  const pin = useCallback(
    async (chatId: string, pinned: boolean) => {
      await engineRef.current?.setPinned(chatId, pinned);
      setChats(parse<ChatRow[]>(await engineRef.current!.chatList()));
      kick();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  /** One cycle, then the list the account's answer may have changed. */
  const cycle = useCallback(async () => {
    const current = engineRef.current;
    if (!current) return;
    try {
      const report = await syncNow();
      setChats(parse<ChatRow[]>(await current.chatList()));
      // A cycle adopts the account's own answers — advanced mode, the endpoint —
      // so what Settings draws is re-read here. Without it a theme change saved
      // over a stale copy of advanced mode, and told the account so.
      if (report.changed) void refreshFootprint(current);
      if (report.changed) void refreshCredits(current);
      const stored = withAnalyticsPreference(parse<Settings>(await current.settings()));
      setSettings((now) => (JSON.stringify(now) === JSON.stringify(stored) ? now : stored));
      applyTheme(stored.theme);
      if (report.changed) {
        // An open conversation may have gained a message from another device.
        const open = chatIdRef.current;
        if (open) {
          const history = parse<ChatHistory>(await current.history(open));
          setState((now: State) => ({
            ...now,
            messages: history.messages.map(toChatMessage),
          }));
        }
      }
    } catch (error) {
      setSync((now: SyncStatus) => ({ ...now, phase: "failed" }));
      throw error;
    }
  }, [syncNow, refreshFootprint, refreshCredits]);

  const loopRef = useRef<SyncLoop | null>(null);

  const kick = useCallback(() => {
    loopRef.current?.kick();
  }, []);

  useEffect(() => {
    if (!startId || !engine || claimed.current) return;
    claimed.current = true;
    if (!signedIn) {
      try { sessionStorage.setItem(landingStartKey, startId); } catch { /* The URL still carries the id. */ }
      setState((now) => ({ ...now, error: "Sign in with Google to open your message." }));
      return;
    }

    async function openLandingChat(current: Engine, id: string) {
      try {
        let text: string;
        try {
          text = await claimLandingPrompt(id);
          setDraft(text);
          rememberOpen(null);
          await current.setDraft("", text);
        } finally {
          clearLandingStart();
        }
        let stored = withAnalyticsPreference(parse<Settings>(await current.settings()));
        // Look for a synced provider before choosing a model for a fresh browser.
        if (!stored.endpoint && !stored.model) {
          await cycle().catch(() => {});
          stored = parse<Settings>(await current.settings());
        }
        if (!stored.endpoint && !stored.model) {
          const available = await current.catalogue();
          const catalogue = available ? parse<Catalogue | null>(available) : null;
          if (!catalogue?.default) {
            setState((now) => ({ ...now, error: "Your message is ready. Connect a model provider or add Hook credits to send it." }));
            return;
          }
          const next = { ...stored, model: catalogue.default };
          await current.saveSettings(JSON.stringify(next));
          setSettings(next);
        }
        setChatModel(null);
        await send(text, true);
      } catch (error) {
        setState((now) => ({ ...now, error: error instanceof Error ? error.message : String(error) }));
      } finally {
        setOpeningChat(false);
      }
    }
    void openLandingChat(engine, startId);
  }, [cycle, engine, send, signedIn, startId]);

  useEffect(() => {
    if (!signedIn || !engine || openingChat) return;
    const loop = new SyncLoop(cycle, () => {});
    loopRef.current = loop;
    const wake = () => {
      if (document.visibilityState === "visible") loop.kick();
    };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    loop.kick();
    return () => {
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
      loop.stop();
      loopRef.current = null;
    };
  }, [signedIn, engine, cycle, openingChat]);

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

  const title = chats.find((chat) => chat.id === state.chatId)?.title ?? "New chat";
  // The one line above the composer: this conversation's failure, or the
  // account's.
  const notice = state.error ?? authNote;

  // One list for both composers: this device's endpoint first, then Hook's
  // catalogue — the order `modelGroupsFrom` gives the desktop's picker too.
  const modelGroups = groupsFrom(catalogue, settings?.endpoint ?? null);
  // What will actually answer: the conversation's own ref, or — for a chat that
  // has none — this device's default, which is what the engine falls back to.
  const chosenModel = chatModel ?? settings?.model ?? null;
  // The context meter under the thread: the tokens the next request would carry
  // against the window of the model answering it — the catalogue card's for a
  // ref the account serves, or the endpoint's own when it publishes one (a
  // personal endpoint has no catalogue card here, so its window is unknown and
  // the meter waits until a number exists).
  const contextWindow = (() => {
    const ref = chosenModel;
    if (!ref) return 0;
    for (const provider of catalogue?.providers ?? []) {
      const model = provider.models.find((entry) => entry.ref === ref);
      if (model?.context) return model.context;
    }
    return 0;
  })();
  const context: ContextUsage | null =
    state.contextUsed !== null && contextWindow > 0
      ? {
          usedTokens: state.contextUsed,
          windowTokens: contextWindow,
          // A tab keeps the whole conversation in the page and never folds it
          // automatically, so the meter carries no fold mark here.
          auto: false,
        }
      : null;

  // A personal endpoint that is https is called through Hook's relay, because
  // the provider's CORS policy refuses a page on our origin. The picker says so
  // beside the models it belongs to: the key leaves this browser either way.
  const relayed = Boolean(
    settings?.endpoint && /^https:\/\//i.test(settings.endpoint.base_url.trim()),
  );
  const relayHost = (() => {
    try {
      return new URL(byokRoot(), window.location.origin).host;
    } catch {
      return byokRoot();
    }
  })();

  const modelControl =
    modelGroups.length > 0 ? (
      <ModelPicker
        value={chosenModel}
        fallbackLabel={pickerFallback(modelGroups, catalogue)}
        groups={modelGroups}
        onPick={(ref) => void chooseModel(ref)}
        footer={
          <>
            {relayed ? (
              <span className="model-relay-note">
                Your own endpoint is called through Hook&apos;s relay ({relayHost})
                so the browser&apos;s CORS rules do not block it: your key leaves
                this browser and is sent to your provider with each request.
              </span>
            ) : null}
            {signedIn
              ? "Paid from credits, or free with your own key."
              : relayed
                ? "Signed out, the conversation stays in this browser."
                : "Your own endpoint — conversations stay in this browser."}
          </>
        }
      />
    ) : null;

  // The list draws `@hook/chat`'s rows: the same shape the desktop sidebar and
  // the dock use, so a row here cannot look different from a row there.
  const shellChats: ShellChat[] = chats.map((chat) => ({
    id: chat.id,
    title: chat.title,
    updatedAt: chat.updated_at,
    busy: state.busy && state.chatId === chat.id,
  }));
  const hits: ShellHit[] | null =
    found === null
      ? null
      : found.map((hit) => ({
          chat: { id: hit.id, title: hit.title, updatedAt: hit.updated_at },
          snippet: hit.snippet,
        }));

  return (
    <div className="shell" data-maximized={false}>
      <aside className="sidebar">
        <div className="sidebar-head">
          <div className="wordmark">
            <HookMark />
            Hook
          </div>
        </div>

        <div className="sidebar-actions">
          <div className="new-chat-row">
            <button
              className="nav-btn"
              onClick={() => {
                setPanel("none");
                setState(EMPTY);
                setDraft("");
                void engineRef.current?.setDraft("", "");
                setChatModel(null);
                rememberOpen(null);
                setFocusKey((key) => key + 1);
              }}
            >
              <Plus strokeWidth={2} />
              New chat
              <span className="kbd">{MOD}N</span>
            </button>
          </div>
          <div className="search-field">
            <Search strokeWidth={1.9} />
            <input
              ref={searchRef}
              value={query}
              placeholder="Search chats"
              spellCheck={false}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  setQuery("");
                  event.currentTarget.blur();
                }
              }}
            />
            {query ? (
              <button
                className="icon-btn"
                style={{ width: 18, height: 18 }}
                onClick={() => {
                  setQuery("");
                  searchRef.current?.focus();
                }}
              >
                <X strokeWidth={2} />
              </button>
            ) : (
              <span className="kbd">{MOD}K</span>
            )}
          </div>
        </div>

        <div className="sidebar-scroll">
          <ChatList
            groups={groupChats(shellChats)}
            activeId={state.chatId}
            onSelect={(id) => void open(id)}
            hits={hits}
            actions={(chat) => ({
              onDelete: () => void remove(chat.id),
              onTogglePin: () => void pin(chat.id, !chat.pinned),
            })}
          />
        </div>

        <div className="sidebar-foot">
          <button
            className="foot-btn"
            title="Settings"
            aria-haspopup="dialog"
            onClick={() => {
              const next = panel === "settings" ? "none" : "settings";
              setPanel(next);
              if (next === "settings" && engineRef.current) {
                void refreshFootprint(engineRef.current);
                void refreshCredits(engineRef.current);
              }
            }}
          >
            <Settings2 strokeWidth={1.9} />
            Settings
          </button>
          <span className="grow" />
          <span className="sidebar-sync" title={syncNote(sync, signedIn)}>
            {signedIn ? (sync.phase === "syncing" ? "Syncing…" : "Synced") : "Local only"}
          </span>
        </div>

        {/* A tab is the whole product except being on the computer. The way
            there is the product's own page, in the new tab a link opens. */}
        <div className="sidebar-install">
          <InstallCta product="chat" label="Get Hook for desktop" />
        </div>
      </aside>

      <main className="pane">
        <div className="pane-head">
          <h1 className="pane-title">{title}</h1>
          {/* A guest's way in, in the corner the products keep the account.
              Settings draws its own sign-in card on its Account page, so the
              corner button stands down while the panel is open rather than
              offering the same click twice. */}
          {!signedIn && panel !== "settings" ? <SignInButton onError={setAuthNote} /> : null}
        </div>

        <div className="pane-body">
          {state.messages.length ? (
            <>
              <Thread
                messages={state.messages}
                conversationId={state.chatId ?? "new"}
                onSendAnswers={() => void send()}
                streamText={state.streamText || undefined}
                streamReasoning={state.streamReasoning || undefined}
                streamSteps={state.streamSteps}
                activity={state.busy ? state.activity : undefined}
                note={state.busy ? (state.note ?? undefined) : undefined}
                showDetails={settings?.advanced ?? false}
                finalOnly
                showStats={settings?.advanced ?? false}
                onContinue={continueTurn}
              />
              <div className="composer-dock">
                {notice ? <p className="hook-web-error">{notice}</p> : null}
                <Composer
                  layout="stacked"
                  focusKey={focusKey}
                  value={draft}
                  onChange={changeDraft}
                  conversationId={state.chatId ?? "new"}
                  onSend={() => void send()}
                  onStop={stop}
                  busy={state.busy}
                  steer={false}
                  ready={engine !== null}
                  placeholder="Ask anything."
                  hint={null}
                  context={settings?.advanced ? context : null}
                  modelControl={modelControl}
                />
              </div>
            </>
          ) : (
            <Hero
              blurb={signedIn ? "Start a conversation with Hook." : "Sign in for your Hook account, or use your own model provider."}
              composer={
                <>
                  {notice && <p className="hook-web-error" role="status">{notice}</p>}
                  <Composer
                    layout="stacked"
                    focusKey={focusKey}
                    value={draft}
                    onChange={changeDraft}
                    conversationId={state.chatId ?? "new"}
                    onSend={() => void send()}
                    onStop={stop}
                    busy={state.busy}
                    steer={false}
                    ready={engine !== null && !openingChat}
                    placeholder={openingChat ? "Opening your new chat…" : "Ask anything."}
                    hint={null}
                    modelControl={modelControl}
                  />
                </>
              }
              suggestions={SUGGESTIONS}
              onSuggestion={(label) => {
                changeDraft(label);
                setFocusKey((key) => key + 1);
              }}
            />
          )}
        </div>
      </main>
      <Dialog
        open={panel === "settings"}
        title="Settings"
        description={signedIn ? account?.email ?? "Signed in" : "This browser only"}
        onClose={() => setPanel("none")}
        width={920}
        className="settings-dialog"
        bodyClassName="settings-dialog-body"
      >
        <SettingsPage
          settings={settings}
          account={{
            signedIn,
            name: account?.name ?? null,
            email: account?.email ?? null,
          }}
          credits={credits}
          creditsLoading={creditsLoading}
          creditsError={creditsError}
          onRefreshCredits={() => {
            const current = engineRef.current;
            if (current) void refreshCredits(current);
          }}
          memory={memoryApi}
          onMemoryChanged={() => kick()}
          onOpenChat={(chatId) => {
            setPanel("none");
            void open(chatId);
          }}
          onSave={async (next) => {
            await engineRef.current?.saveSettings(JSON.stringify(next));
            rememberAnalyticsEnabled(next.analytics_enabled !== false);
            // The palette is this window's, so it changes now; the rest of
            // the document is what the next read sees.
            applyTheme(next.theme);
            setSettings(next);
          }}
          onEndpoint={async (endpoint) => {
            await engineRef.current?.setEndpoint(endpoint ? JSON.stringify(endpoint) : "null");
            setSettings(
              withAnalyticsPreference(
                parse<Settings>(await engineRef.current!.settings()),
              ),
            );
            track(endpoint ? "byok_saved" : "byok_removed");
          }}
          authError={authError}
          onSignOut={async () => {
            await endWebSession();
            location.reload();
          }}
          footprint={footprint}
          onWipe={() => {
            void (async () => {
              await engineRef.current?.wipe();
              await erase();
              forgetAnalyticsId();
              location.reload();
            })();
          }}
          sync={{ phase: sync.phase, note: syncNote(sync, signedIn) }}
          onSync={() => kick()}
        />
      </Dialog>
    </div>
  );
}

/** The names, prices and vision flags, in the two groups a tab has. */
function groupsFrom(catalogue: Catalogue | null, endpoint: Endpoint | null) {
  return modelGroupsFrom({
    catalogue: catalogue
      ? { providers: catalogue.providers }
      : null,
    providers: endpoint
      ? [
          {
            id: "endpoint",
            name: endpointName(endpoint.base_url),
            model: endpoint.models[0] ?? "",
            models: endpoint.models,
          },
        ]
      : [],
    price: modelPrice,
    ownHint: "your endpoint",
  });
}

/** `https://api.groq.com/openai/v1` → `api.groq.com`. */
function endpointName(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return "Your endpoint";
  }
}

/** What the button says before anything is chosen: the catalogue's default. */
function pickerFallback(
  groups: ReturnType<typeof modelGroupsFrom>,
  catalogue: Catalogue | null,
): string {
  const fallback = catalogue?.default ?? null;
  for (const group of groups) {
    const found = group.models.find((model) => model.ref === fallback);
    if (found) return found.name;
  }
  return "Choose a model";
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
  status?: string;
  error?: string | null;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    contextTokens?: number;
    streamMs?: number;
  } | null;
}): ChatMessage {
  return {
    id: message.id,
    role: message.role as ChatMessage["role"],
    content: message.content,
    reasoning: message.reasoning ?? undefined,
    // A saved reply that was cut off keeps the status the store gave it, so the
    // thread draws the same Interrupted · Continue the desktop and phone do.
    status: message.status ?? "complete",
    error: message.error ?? undefined,
    // The turn's speed line reads the same usage block the desktop stores.
    usage: message.usage
      ? {
          promptTokens: message.usage.promptTokens ?? 0,
          completionTokens: message.usage.completionTokens ?? 0,
          contextTokens: message.usage.contextTokens,
          streamMs: message.usage.streamMs,
        }
      : undefined,
  };
}
