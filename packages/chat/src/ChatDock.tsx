import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { CloudOff, List, Search, SquarePen, X } from "lucide-react";
import { HookMark } from "@hook/ui";

import { ProviderNeeded } from "./ProviderNeeded";
import { Composer } from "./Composer";
import { greeting } from "./greeting";
import { ReportDialog } from "./ReportDialog";
import { Thread } from "./Thread";
import { MessageImages } from "./images";
import { ModelPicker, type ModelGroup } from "./ModelPicker";
import { ThinkingPicker } from "./ThinkingPicker";
import { composeOutgoing, restorePendingAnswers } from "./questionDrafts";
import type { ChatMessage, ChatPath, ChatQuestionAnswers, ContextUsage, DraftImage, PathKind } from "./types";
import "./dock.css";

export interface DockChat {
  id: string;
  title: string;
  updatedAt: number;
  model?: string | null;
  /** The thinking level it asks for, or absent for the model's own default. */
  thinking?: string | null;
  /**
   * The account's cloud sync is off, so this conversation is only on this
   * computer. A product that can answer sets it; the dock only draws it.
   */
  unsynced?: boolean;
}

export interface DockMessage extends ChatMessage {
  role:
    | "user"
    | "assistant"
    | "system"
    | "tool"
    | "compaction"
    | "picture"
    | "question";
}

/** The fields of a chat's meta that a rows event carries and the dock draws. */
export interface DockMeta {
  id: string;
  title?: string;
  updatedAt?: number;
  model?: string | null;
  thinking?: string | null;
  kind?: string;
}

/**
 * What changed in a chat's rows (`hook://chat-rows`): the rows written or
 * updated, the ids removed, the chat's whole order when it moved, and its meta.
 */
export interface DockRowsEvent {
  chatId: string;
  rows?: DockMessage[];
  removed?: string[];
  order?: string[];
  meta?: DockMeta | null;
  /** Where the history stands, when the host counts it (a rows stream's snapshot). */
  hasMoreBefore?: boolean;
}

export interface DockEvent {
  kind:
    | "started"
    | "delta"
    | "reasoning"
    | "done"
    | "error"
    | "activity"
    | "note"
    | "context"
    | "title";
  /** A delta's text, a note's standing description (null ends it), or a start's nothing. */
  text?: string | null;
  message?: string;
  messages?: DockMessage[];
  /** The chat's meta as the host now holds it (a rows host sends it, not the list). */
  meta?: DockMeta | null;
  /** For `done`: whether a reply is still streaming into the chat after this step. */
  running?: boolean;
  /** For `title`: the conversation's new name, and its stamp for the list. */
  title?: string;
  updatedAt?: number;
  /** For `activity`: the next label, or `null` to end the batch. */
  label?: string | null;
  /** For `context`: the live reading of how full the context window is. */
  usedTokens?: number;
  windowTokens?: number;
  thresholdPercent?: number;
  auto?: boolean;
}

/**
 * Everything the dock needs from the product it lives in.
 *
 * The dock is the same chat as the chat app: it lists the same conversations
 * and talks to the same backend commands. The product supplies the transport,
 * so nothing here knows whether it is running inside Hook or Hook Workspace.
 */
export interface DockReport {
  chatId: string;
  messageId: string;
  reason: string;
  note: string | null;
  content: string;
  transcript: { role: "user" | "assistant"; content: string }[] | null;
}

/**
 * What a Stop got. `stopped: true` means an engine was told to stop — the
 * dock's stop button then keeps spinning until the turn settles. `stopped:
 * false` is the honest "nothing was stopped": `error` is the reason (the host's
 * sentence) and `owner` the machine or process the turn is running on, so the
 * dock can clear the spinner and say where the turn went instead of spinning
 * for good.
 */
export interface DockStopOutcome {
  stopped: boolean;
  /** The machine or process the stop was handed to, when it runs elsewhere. */
  owner?: string;
  /** Why nothing stopped, when nothing did. */
  error?: string;
}

export interface ChatTransport {
  listChats(): Promise<DockChat[]>;
  /**
   * The conversation as the host holds it. `busy` is the host's own answer to
   * "is a turn running in this chat now": the dock trusts it over a reply row
   * that still says `streaming`. A transport that predates the flag may leave
   * it out; the dock then falls back to the old reading of the last row.
   */
  getChat(id: string): Promise<{
    messages: DockMessage[];
    model?: string | null;
    busy?: boolean;
    /** There are older rows than the ones given (a rows host sends the newest page). */
    hasMoreBefore?: boolean;
  }>;
  /** The host supplies its catalogue, personal providers and device default. */
  models?(): Promise<DockModels>;
  /** Persists the conversation's choice and the default for the next chat. */
  chooseModel?(chatId: string | null, model: string | null): Promise<void>;
  /** Persists the conversation's thinking level, and the next chat's default. */
  chooseThinking?(chatId: string | null, thinking: string | null): Promise<void>;
  /** The levels that chat's model publishes, or null when its card is silent. */
  thinkingLevels?(chatId: string | null): Promise<string[] | null>;
  /**
   * Send a message. `messageId` is the row id the panel already drew for it:
   * a host that keeps rows stores the message under that id, so the drawn row
   * is the stored one. A host that predates this ignores it.
   */
  send(chatId: string | null, text: string, images?: DraftImage[], paths?: ChatPath[], messageId?: string): Promise<string>;
  /**
   * Read the page of older history before `beforeId` (`chat_before`). Given
   * with `subscribeRows`, the panel pages back as the reader scrolls up.
   */
  chatBefore?(chatId: string, beforeId: string, limit?: number): Promise<{ messages: DockMessage[]; hasMoreBefore: boolean }>;
  /**
   * Row changes as the host writes them (`hook://chat-rows`). A transport with
   * this keeps the conversation open by applying the rows it names — never by
   * reloading the whole chat — and started/done/error carry meta only.
   */
  subscribeRows?(listener: (event: DockRowsEvent) => void): () => void;
  /**
   * The dock left the open conversation (a new chat was started, the panel's
   * history was opened): a rows host may let go of its subscription, and asks
   * the sync engine to stop treating the chat as open.
   */
  closeChat?(): void;
  pickPaths?(kind: PathKind): Promise<ChatPath[]>;
  regenerate?(chatId: string): Promise<void>;
  /** Supplying the reader enables pictures in the shared composer and thread. */
  readImage?(chatId: string, attachmentId: string): Promise<string>;
  openImage?(chatId: string, attachmentId: string): Promise<void>;
  saveImage?(chatId: string, attachmentId: string): Promise<string>;
  saveImageAs?(chatId: string, attachmentId: string, suggestedName: string): Promise<boolean>;
  /** Stop the turn wherever it runs, and report what the Stop got. */
  stop(chatId: string): Promise<DockStopOutcome>;
  subscribe(listener: (chatId: string, event: DockEvent) => void): () => void;
  /**
   * Advanced mode, as the account holds it. The dock asks when it opens: with it
   * on, a turn draws its thinking and its tool calls in reading order, the same
   * way the chat window does; with it off, only the answers. A product that does
   * not answer gets the simple view.
   */
  advancedMode?(): Promise<boolean>;
  /** Optional: full-text search. Without it the list filters by title. */
  searchChats?(query: string): Promise<DockChat[]>;
  /**
   * Send a report about a reply (Store policy 11.16). A product that shows
   * generated text must provide it; without it the Report action is hidden
   * rather than shown and broken.
   */
  report?(input: DockReport): Promise<void>;
  /**
   * The conversation's context meter: tokens the next request would carry and
   * the window they are measured against. A product that cannot measure it
   * leaves it out, and the dock draws no meter rather than a made-up figure.
   */
  context?(chatId: string): Promise<ContextUsage>;
  /**
   * Answer a question the agent asked in this conversation. The turn is parked
   * on it, so this is what resumes it. A product that cannot reach the host a
   * conversation belongs to leaves it out, and the card says where to answer.
   */
  answerQuestion?(
    chatId: string,
    messageId: string,
    answers: ChatQuestionAnswers,
  ): Promise<void>;
  /** Skip the questions: the agent decides and carries on. */
  declineQuestion?(chatId: string, messageId: string): Promise<void>;
}

export interface DockModels {
  groups: ModelGroup[];
  model: string | null;
  defaultModel: string | null;
  /** The thinking level new chats start with, or null for the model's default. */
  thinking: string | null;
  credits?: { balance: number; enforced: boolean } | null;
}

/**
 * The window on screen after a rows event: only the rows that changed, merged
 * in by id. With `order` the chat's whole order is the truth: the rows the
 * panel has that it names stand in that order, whatever it does not name
 * follows at the end (an optimistic row the host has not stored yet), and the
 * first row differing from the order's first says there is history above.
 */
function applyRows(
  messages: DockMessage[],
  event: DockRowsEvent,
): { messages: DockMessage[]; hasMoreBefore?: boolean } {
  const byId = new Map(messages.map((message) => [message.id, message]));
  for (const id of event.removed ?? []) byId.delete(id);
  for (const row of event.rows ?? []) byId.set(row.id, row);
  if (event.order) {
    const order = event.order;
    const placed = new Set(order);
    const next = order
      .map((id) => byId.get(id))
      .filter((message): message is DockMessage => message !== undefined);
    for (const message of messages) {
      if (placed.has(message.id)) continue;
      const row = byId.get(message.id);
      if (row) next.push(row);
    }
    return { messages: next, hasMoreBefore: next.length > 0 && order[0] !== next[0].id };
  }
  const next: DockMessage[] = [];
  const seen = new Set<string>();
  for (const message of messages) {
    const row = byId.get(message.id);
    if (!row) continue;
    next.push(row);
    seen.add(row.id);
  }
  for (const row of event.rows ?? []) {
    if (seen.has(row.id)) continue;
    next.push(row);
    seen.add(row.id);
  }
  return { messages: next };
}

/** The list with one chat's meta brought up to date (a new chat is added). */
function upsertDockChat(chats: DockChat[], meta: DockMeta): DockChat[] {
  const index = chats.findIndex((chat) => chat.id === meta.id);
  // The dock is the quick panel: a coding chat belongs to the chat window.
  if (index < 0 && meta.kind === "coding") return chats;
  const base: DockChat =
    index >= 0
      ? chats[index]
      : { id: meta.id, title: meta.title ?? "Untitled", updatedAt: meta.updatedAt ?? Date.now() };
  const next: DockChat = {
    ...base,
    title: meta.title ?? base.title,
    updatedAt: meta.updatedAt ?? base.updatedAt,
    ...(meta.model !== undefined ? { model: meta.model } : {}),
    ...(meta.thinking !== undefined ? { thinking: meta.thinking } : {}),
  };
  const rest = index >= 0 ? [...chats.slice(0, index), ...chats.slice(index + 1)] : chats;
  return [next, ...rest].sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * The right-hand chat, collapsed by default.
 *
 * It is the chat window at 380px, not a reduced version of it: the same
 * greeting, the same conversation list behind one button, the same thread and
 * composer. The history covers the conversation while it is open — a panel
 * inside a panel has no room to show both, and picking a chat is a decision
 * that ends the moment you make it.
 */
export function ChatDock({
  transport,
  open,
  onClose,
  title = "Hook",
  userName,
  suggestions = [],
  blurb = "Ask anything. Hook can read what you are looking at.",
  notice,
  onAddProvider,
  onOpenSettings,
  className,
}: {
  transport: ChatTransport;
  open: boolean;
  /** Product layout on the dock itself, never on the conversation inside it. */
  className?: string;
  /**
   * What the header's X does. A surface with nothing to close (chrome://hook in
   * a tab) passes nothing and gets no button.
   */
  onClose?: () => void;
  /** Said to a screen reader only: the dock never prints the product's name. */
  title?: string;
  /** The account's display name; only the greeting's two named entries use it. */
  userName?: string | null;
  /** Three things worth asking here, offered on the empty screen. */
  suggestions?: string[];
  /** One line under the greeting, in the product's words. */
  blurb?: string;
  /**
   * A line above the composer: what this product wants said before every
   * message. The browser uses it to say what a read means, which is not
   * something the dock can decide for it.
   */
  notice?: ReactNode;
  /** Reopens the host's interactive provider setup, when it has one. */
  onAddProvider?: () => void;
  /** Opens the host's Settings on its Models page. */
  onOpenSettings?: () => void;
}) {
  const [chats, setChats] = useState<DockChat[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  // The window on screen and where it stands in the history: the rows the
  // panel holds and whether older ones wait above them.
  const [thread, setThread] = useState<{ messages: DockMessage[]; hasMoreBefore: boolean }>({
    messages: [],
    hasMoreBefore: false,
  });
  const messages = thread.messages;
  const hasMoreBefore = thread.hasMoreBefore;
  const setMessages = useCallback(
    (update: DockMessage[] | ((current: DockMessage[]) => DockMessage[])) => {
      setThread((current) => {
        const next = typeof update === "function" ? update(current.messages) : update;
        return next === current.messages ? current : { ...current, messages: next };
      });
    },
    [],
  );
  const [loadingBefore, setLoadingBefore] = useState(false);
  const loadingBeforeRef = useRef(false);
  // A transport that keeps a conversation as rows (the desktop window and
  // Workspace) sends hook://chat-rows, pages backwards with chat_before, and
  // names the turn's events by meta; the browser channel still sends whole
  // lists on started and done.
  const rowsMode = Boolean(transport.subscribeRows);
  const rowsModeRef = useRef(rowsMode);
  rowsModeRef.current = rowsMode;
  // The deltas of the reply arriving right now, drawn over its streaming row.
  const [streamText, setStreamText] = useState("");
  const streamRow = useRef<string | null>(null);
  // The user row an in-flight send drew optimistically: the rows event that
  // carries it is how a brand-new chat's id reaches the panel.
  const pendingRow = useRef<string | null>(null);
  // The text of that optimistic row. A host that cannot name the row's id
  // (Hook Browser's mojom SendMessage has no id parameter) stores it under an
  // id of its own: the stored row is matched by its words and the optimistic
  // one is dropped in its place.
  const pendingText = useRef<string | null>(null);
  // Rows events that land while a chat is being opened wait for its window.
  const openingRows = useRef<{ id: string; events: DockRowsEvent[] } | null>(null);
  const [draft, setDraft] = useState("");
  const [draftImages, setDraftImages] = useState<DraftImage[]>([]);
  const [draftPaths, setDraftPaths] = useState<ChatPath[]>([]);
  const [activity, setActivity] = useState<string[] | null>(null);
  // The agent's standing description of the running turn, drawn instead of
  // "Thinking…". It lives exactly as long as the turn.
  const [note, setNote] = useState<string | null>(null);
  // Stop was pressed and the turn has not settled yet: the Stop button spins
  // until a terminal event clears it instead of looking dead.
  const [stopping, setStopping] = useState(false);
  // A turn is running while the activity line exists, which outlives each
  // model call: the line is what keeps the panel honest during tools.
  const busy = activity !== null;
  // Advanced mode is account state, not this panel's: the chat window's Settings
  // writes it, and every product follows. It is re-read when the dock opens, so
  // a switch flipped in Hook arrives with the next look at the panel.
  const [showDetails, setShowDetails] = useState(false);
  // The thinking of the reply that is still arriving. The saved reasoning is on
  // the message; this is the part the provider has sent and the store has not
  // written yet.
  const [streamReasoning, setStreamReasoning] = useState("");
  // How full this conversation's context window is, for the meter above the
  // composer. Only a transport that can measure it fills this in.
  const [context, setContext] = useState<ContextUsage | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<DockChat[] | null>(null);
  const [reporting, setReporting] = useState<DockMessage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [focusTick, setFocusTick] = useState(0);
  const [models, setModels] = useState<DockModels | null>(null);
  const [choosingModel, setChoosingModel] = useState(false);
  const [choosingThinking, setChoosingThinking] = useState(false);
  const [thinkingLevels, setThinkingLevels] = useState<string[]>([]);
  // Nothing can answer when the picker has no group at all: no personal
  // provider and no Hook models for this account. The dock then reads as a
  // locked composer with the way forward above it.
  const locked = models !== null && models.groups.length === 0;
  const modelWrite = useRef(false);
  const thinkingWrite = useRef(false);
  const modelRevision = useRef(0);
  const openingChat = useRef(0);
  const [chatLoading, setChatLoading] = useState(false);
  const wasOpen = useRef(open);

  useEffect(() => {
    if (open && !wasOpen.current) setFocusTick((value) => value + 1);
    wasOpen.current = open;
  }, [open]);

  const pending = useRef("");
  const frame = useRef<number | null>(null);
  const activeRef = useRef<string | null>(null);
  const sending = useRef(false);
  const stoppingRef = useRef(false);
  const localPictures = useRef(new Map<string, string>());
  activeRef.current = activeId;

  const readImage = useCallback(async (chatId: string, attachmentId: string) => {
    const local = localPictures.current.get(attachmentId);
    if (local) return local;
    if (!transport.readImage) throw new Error("Pictures are unavailable in this chat.");
    return transport.readImage(chatId, attachmentId);
  }, [transport]);

  const refreshChats = useCallback(async () => {
    const revision = modelRevision.current;
    try {
      const next = await transport.listChats();
      setChats((current) => next.map((chat) => {
        // A list requested before the model save must not undo its label.
        if (revision === modelRevision.current && !modelWrite.current) return chat;
        const previous = current.find((item) => item.id === chat.id);
        return previous ? { ...chat, model: previous.model } : chat;
      }));
    } catch {
      // A list that cannot load is not worth an error banner; the next send
      // will surface the real problem.
    }
  }, [transport]);

  useEffect(() => {
    if (!open) return;
    void refreshChats();
  }, [open, refreshChats]);

  useEffect(() => {
    if (!open || !transport.models || !transport.chooseModel) return;
    let cancelled = false;
    const read = async () => {
      const revision = modelRevision.current;
      try {
        const next = await transport.models!();
        if (!cancelled && !modelWrite.current && revision === modelRevision.current) setModels(next);
      } catch (failure) {
        if (!cancelled) setError(String(failure));
      }
    };
    void read();
    // Providers may have changed in Settings while this panel was hidden.
    const onShown = () => {
      if (document.visibilityState === "visible") void read();
    };
    document.addEventListener("visibilitychange", onShown);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onShown);
    };
  }, [open, transport]);

  const chooseModel = async (model: string | null) => {
    if (!transport.chooseModel || modelWrite.current || chatLoading) return;
    const chatId = activeRef.current;
    modelWrite.current = true;
    modelRevision.current += 1;
    setChoosingModel(true);
    setError(null);
    try {
      await transport.chooseModel(chatId, model);
      setChats((current) => current.map((chat) => chat.id === chatId ? { ...chat, model } : chat));
      setModels((current) => current ? { ...current, model } : current);
    } catch (failure) {
      setError(String(failure));
    } finally {
      modelWrite.current = false;
      setChoosingModel(false);
    }
  };

  const chooseThinking = async (thinking: string | null) => {
    if (!transport.chooseThinking || thinkingWrite.current || chatLoading) return;
    const chatId = activeRef.current;
    thinkingWrite.current = true;
    setChoosingThinking(true);
    setError(null);
    try {
      await transport.chooseThinking(chatId, thinking);
      setChats((current) =>
        current.map((chat) => (chat.id === chatId ? { ...chat, thinking } : chat)),
      );
      setModels((current) => (current ? { ...current, thinking } : current));
    } catch (failure) {
      setError(String(failure));
    } finally {
      thinkingWrite.current = false;
      setChoosingThinking(false);
    }
  };

  const readAdvanced = useCallback(async () => {
    if (!transport.advancedMode) return;
    try {
      setShowDetails(Boolean(await transport.advancedMode()));
    } catch {
      // Keep whichever view is already drawn: a failed read must not reshape a
      // conversation the reader is in the middle of.
    }
  }, [transport]);

  useEffect(() => {
    if (!open) return;
    void readAdvanced();
    // A panel that stays mounted — the browser's side panel — is not closed and
    // reopened the way the workspace's dock is, so showing it again is also a
    // moment to ask. Deliberately not `focus`: the read is a whole settings view,
    // and alt-tabbing should not keep listing the projects folder.
    const onShown = () => {
      if (document.visibilityState === "visible") void readAdvanced();
    };
    document.addEventListener("visibilitychange", onShown);
    return () => document.removeEventListener("visibilitychange", onShown);
  }, [open, readAdvanced]);

  /** Ask the transport how full the open chat's context is. */
  const readContext = useCallback(async (chatId: string | null) => {
    if (!chatId || !transport.context) {
      setContext(null);
      return;
    }
    try {
      setContext(await transport.context(chatId));
    } catch {
      // A meter is an aid: a failed read leaves what was drawn.
    }
  }, [transport]);

  // Escape closes the conversation list, the way it closes a sheet.
  useEffect(() => {
    if (!historyOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setHistoryOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [historyOpen]);

  // Search: the backend's own search when the product offers one, the titles
  // otherwise. Debounced, because every keystroke is an IPC round-trip.
  useEffect(() => {
    if (!historyOpen) return;
    const needle = query.trim();
    if (!needle) {
      setHits(null);
      return;
    }
    let alive = true;
    const timer = window.setTimeout(() => {
      const fallback = chats.filter((chat) =>
        (chat.title || "New chat").toLowerCase().includes(needle.toLowerCase()),
      );
      if (!transport.searchChats) {
        setHits(fallback);
        return;
      }
      void transport
        .searchChats(needle)
        .then((results) => {
          if (alive) setHits(results);
        })
        .catch(() => {
          if (alive) setHits(fallback);
        });
    }, 140);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [query, historyOpen, chats, transport]);

  // Rows the host wrote: the open chat is updated in place as they arrive (the
  // user's own row, the reply's placeholder, the settled reply, a question
  // card, a rename) and any chat's meta keeps the list in step.
  useEffect(() => {
    if (!transport.subscribeRows) return;
    const apply = (event: DockRowsEvent) => {
      const chatId = event.chatId;
      if (event.meta) {
        const meta = event.meta;
        setChats((current) => upsertDockChat(current, meta));
      }
      // The stored copy of the user's own message: under the id the dock
      // drew it with (a host that takes messageId), or — for a host that names
      // its own ids — a user row carrying the same words.
      const pending = pendingRow.current;
      const pendingWords = pendingText.current;
      const storedPending =
        pending !== null
          ? (event.rows ?? []).find(
              (row) =>
                row.id === pending ||
                (row.role === "user" && pendingWords !== null && row.content === pendingWords),
            )
          : undefined;
      const dropOptimistic =
        pending !== null && storedPending !== undefined && storedPending.id !== pending
          ? pending
          : null;
      const adopting =
        activeRef.current === null &&
        sending.current &&
        pending !== null &&
        (storedPending !== undefined || Boolean(event.order?.includes(pending)));
      if (adopting) {
        activeRef.current = chatId;
        setActiveId(chatId);
      }
      if (storedPending !== undefined) {
        pendingRow.current = null;
        pendingText.current = null;
      }
      if (activeRef.current !== chatId) return;
      const fresh = (event.rows ?? []).find(
        (row) => row.role === "assistant" && row.status === "streaming" && row.id !== streamRow.current,
      );
      if (fresh) {
        // A round streams into a fresh placeholder: start from what that row
        // already carries rather than the end of the previous round's text.
        streamRow.current = fresh.id;
        setStreamText(fresh.content ?? "");
      }
      const touched =
        (event.rows?.length ?? 0) > 0 ||
        (event.removed?.length ?? 0) > 0 ||
        event.order !== undefined;
      if (!touched) return;
      setThread((current) => {
        const base = dropOptimistic
          ? current.messages.filter((message) => message.id !== dropOptimistic)
          : current.messages;
        const merged = applyRows(base, event);
        return {
          messages: merged.messages,
          hasMoreBefore:
            event.hasMoreBefore ?? merged.hasMoreBefore ?? current.hasMoreBefore,
        };
      });
    };
    return transport.subscribeRows((event) => {
      const opening = openingRows.current;
      if (opening && opening.id === event.chatId) {
        opening.events.push(event);
        return;
      }
      apply(event);
    });
  }, [transport]);

  // Older history, read backwards as the thread scrolls to its top. A rows
  // host answers from this computer when it holds the rows, else from the
  // account, and the page lands above what is on screen.
  const loadBefore = useCallback(async () => {
    const chatId = activeRef.current;
    if (!chatId || !transport.chatBefore || loadingBeforeRef.current) return;
    if (!thread.hasMoreBefore || thread.messages.length === 0) return;
    loadingBeforeRef.current = true;
    setLoadingBefore(true);
    try {
      const page = await transport.chatBefore(chatId, thread.messages[0].id, 40);
      if (activeRef.current !== chatId) return;
      setThread((current) => {
        if (activeRef.current !== chatId) return current;
        const known = new Set(current.messages.map((message) => message.id));
        return {
          messages: [
            ...page.messages.filter((message) => !known.has(message.id)),
            ...current.messages,
          ],
          hasMoreBefore: page.hasMoreBefore,
        };
      });
    } catch {
      // Offline, or the window went stale: the flag goes so the next scroll
      // to the top asks again instead of spinning for good.
    } finally {
      loadingBeforeRef.current = false;
      if (activeRef.current === chatId) setLoadingBefore(false);
    }
  }, [transport, thread.hasMoreBefore, thread.messages]);

  // Keep following the active reply while the dock is collapsed.
  useEffect(() => {
    const flush = () => {
      frame.current = null;
      const text = pending.current;
      pending.current = "";
      if (!text) return;
      if (rowsModeRef.current) {
        setStreamText((current) => current + text);
        return;
      }
      setMessages((current) => {
        if (current.length === 0) return current;
        const next = [...current];
        const last = next.length - 1;
        next[last] = { ...next[last], content: next[last].content + text };
        return next;
      });
    };
    const unsubscribe = transport.subscribe((chatId, event) => {
      const startingNew = activeRef.current === null && sending.current && event.kind === "started";
      if (chatId !== activeRef.current && !startingNew) {
        // Another conversation finished in the background: keep the list fresh.
        void refreshChats();
        return;
      }
      switch (event.kind) {
        case "started":
          if (chatId !== activeRef.current) {
            activeRef.current = chatId;
            setActiveId(chatId);
          }
          // An older host's stream sends the whole conversation here; a rows
          // transport already wrote the turn's rows through rows events, and
          // its started only announces the turn.
          if (event.messages) {
            setMessages(event.messages);
            pendingRow.current = null;
            pendingText.current = null;
          }
          if (event.meta) {
            const meta = event.meta;
            setChats((current) => upsertDockChat(current, meta));
          }
          setStreamReasoning("");
          setActivity((current) => current ?? []);
          break;
        case "title": {
          const title = event.title;
          if (!title) break;
          const updatedAt = event.updatedAt;
          setChats((current) =>
            current
              .map((chat) =>
                chat.id === chatId
                  ? { ...chat, title, updatedAt: updatedAt ?? chat.updatedAt }
                  : chat,
              )
              .sort((a, b) => b.updatedAt - a.updatedAt),
          );
          break;
        }
        case "activity": {
          const label = event.label ?? null;
          // `null` ends one batch of labels, not the turn: a finished script
          // hands the turn to the next model call.
          setActivity((current) =>
            label ? [...(current ?? []), label] : current === null ? null : [],
          );
          break;
        }
        case "note": {
          // The backend sends the note in `text`, the same field a delta uses.
          // `None` ends the turn's line (and a Stop that was waiting on it).
          const text = event.text ?? null;
          setNote(text);
          if (text === null) {
            stoppingRef.current = false;
            setStopping(false);
          }
          setActivity((current) => {
            if (text === null) return null;
            return current ?? [];
          });
          break;
        }
        case "context":
          // The live reading of how full the context window is: the backend
          // pushes it as the turn writes, so the meter fills while the model
          // works. Kept only in advanced mode, where the meter is drawn.
          if (event.windowTokens) {
            setContext({
              usedTokens: event.usedTokens ?? 0,
              windowTokens: event.windowTokens,
              thresholdPercent: event.thresholdPercent,
              auto: event.auto,
            });
          }
          break;
        case "delta":
          pending.current += event.text ?? "";
          if (frame.current === null) frame.current = requestAnimationFrame(flush);
          break;
        case "reasoning":
          setStreamReasoning((current) => current + (event.text ?? ""));
          break;
        case "done": {
          // A done is sent for more than the end of the reply: a question card
          // shown or answered and a picture made mid-turn each announce the
          // chat as it now stands. While a reply is still streaming the turn
          // goes on and what it has written stays.
          const rows = rowsModeRef.current;
          const running =
            event.running ??
            (event.messages ?? []).some(
              (message) =>
                message.role === "assistant" && message.status === "streaming",
            );
          if (event.messages) setMessages(event.messages);
          if (event.meta) {
            const meta = event.meta;
            setChats((current) => upsertDockChat(current, meta));
          }
          if (rows) {
            // The settled rows arrived before this as rows events, so a
            // finished turn only puts the live line, the streamed text and
            // the Stop spinner away.
            if (!running) {
              setStreamReasoning("");
              setStreamText("");
              streamRow.current = null;
              setActivity(null);
              setNote(null);
              stoppingRef.current = false;
              setStopping(false);
            }
          } else {
            if (!running) setStreamReasoning("");
            // A reply that ended in a tool call hands the turn to the next
            // model call; anything else is the end of it, and the line goes
            // with it rather than waiting for the turn's final event.
            const last = [...(event.messages ?? [])]
              .reverse()
              .find((message) => message.role === "assistant");
            if (!running && (!last || !last.toolCalls?.length)) {
              setActivity(null);
              setNote(null);
            }
          }
          if (chatId === activeRef.current) void readContext(chatId);
          void refreshChats();
          break;
        }
        case "error":
          if (event.messages) setMessages(event.messages);
          if (event.meta) {
            const meta = event.meta;
            setChats((current) => upsertDockChat(current, meta));
          }
          setStreamReasoning("");
          setStreamText("");
          streamRow.current = null;
          setError(event.message ?? "The reply failed.");
          setActivity(null);
          setNote(null);
          stoppingRef.current = false;
          setStopping(false);
          void refreshChats();
          break;
      }
    });
    return () => {
      unsubscribe();
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
      pending.current = "";
    };
  }, [transport, refreshChats, readContext]);

  const openChat = async (id: string) => {
    const request = ++openingChat.current;
    setChatLoading(true);
    setHistoryOpen(false);
    setQuery("");
    setError(null);
    stoppingRef.current = false;
    setStopping(false);
    // Rows that land while the window is on its way are newer than that
    // window: they wait here and go on top of it.
    const buffered: { id: string; events: DockRowsEvent[] } | null = transport.subscribeRows
      ? { id, events: [] }
      : null;
    openingRows.current = buffered;
    try {
      const chat = await transport.getChat(id);
      if (request !== openingChat.current) return;
      if (openingRows.current === buffered) openingRows.current = null;
      setChats((current) => current.map((item) => item.id === id ? { ...item, model: chat.model } : item));
      setActiveId(id);
      activeRef.current = id;
      // The host's busy flag says whether a turn runs here; a reply row that
      // still says `streaming` on a chat the host says is not busy is a
      // checkpoint the dock must not draw as live (see `settleStale`).
      const running = chat.busy ?? (chat.messages.at(-1)?.status === "streaming");
      let opened = running ? chat.messages : settleStale(chat.messages);
      let more = chat.hasMoreBefore ?? false;
      let streamed = "";
      let rowId: string | null = null;
      let bufferedMeta: DockMeta | null = null;
      for (const event of buffered?.events ?? []) {
        const merged = applyRows(opened, event);
        opened = merged.messages;
        if (merged.hasMoreBefore !== undefined) more = merged.hasMoreBefore;
        else if (event.hasMoreBefore !== undefined) more = event.hasMoreBefore;
        if (event.meta) bufferedMeta = event.meta;
        const fresh = (event.rows ?? []).find(
          (row) => row.role === "assistant" && row.status === "streaming",
        );
        if (fresh) {
          rowId = fresh.id;
          streamed = fresh.content ?? "";
        }
      }
      if (bufferedMeta) {
        const meta = bufferedMeta;
        setChats((current) => upsertDockChat(current, meta));
      }
      setThread({ messages: opened, hasMoreBefore: more });
      loadingBeforeRef.current = false;
      setLoadingBefore(false);
      streamRow.current = rowId;
      setStreamText(streamed);
      setDraft("");
      setDraftImages([]);
      setDraftPaths([]);
      setStreamReasoning("");
      setActivity(running ? [] : null);
      setNote(null);
      void readContext(id);
    } catch (failure) {
      if (openingRows.current === buffered) openingRows.current = null;
      if (request === openingChat.current) setError(String(failure));
    } finally {
      if (request === openingChat.current) setChatLoading(false);
    }
  };

  const startNew = () => {
    openingChat.current += 1;
    transport.closeChat?.();
    pendingRow.current = null;
    pendingText.current = null;
    setChatLoading(false);
    stoppingRef.current = false;
    setStopping(false);
    setDraft("");
    setDraftImages([]);
    setDraftPaths([]);
    setActiveId(null);
    activeRef.current = null;
    setThread({ messages: [], hasMoreBefore: false });
    loadingBeforeRef.current = false;
    setLoadingBefore(false);
    streamRow.current = null;
    setStreamText("");
    setStreamReasoning("");
    setContext(null);
    setActivity(null);
    setError(null);
    setHistoryOpen(false);
    setQuery("");
    setFocusTick((value) => value + 1);
  };

  const pickPaths = async (kind: PathKind) => {
    const request = openingChat.current;
    try {
      const picked = await transport.pickPaths?.(kind);
      if (!picked?.length || request !== openingChat.current) return;
      setDraftPaths((current) =>
        [...new Map([...current, ...picked].map((item) => [item.path, item])).values()],
      );
    } catch (failure) {
      if (request === openingChat.current) setError(String(failure));
    }
  };

  const send = async () => {
    const text = draft.trim();
    const images = transport.readImage ? draftImages : [];
    const paths = draftPaths;
    // A message typed while the agent works steers the running turn: the
    // backend cuts the step in flight short and answers it next.
    if (locked) return;
    if (sending.current || modelWrite.current || chatLoading) return;
    // Answers picked on the last turn's questions ride with this message, or
    // are the message when nothing was typed.
    const questionKey = activeRef.current ?? "new";
    const { text: composed, taken } = composeOutgoing(questionKey, text);
    const message = composed.trim();
    if (!message && !images.length && !paths.length) {
      restorePendingAnswers(questionKey, taken);
      return;
    }
    sending.current = true;
    stoppingRef.current = false;
    setStopping(false);
    const request = openingChat.current;
    const targetChatId = activeRef.current;
    const optimisticId = `local-${crypto.randomUUID()}`;
    localPictures.current = new Map(images.map((image) => [image.id, image.dataUrl]));
    setDraft("");
    setDraftImages([]);
    setDraftPaths([]);
    setError(null);
    setActivity([]);
    // Optimistic echo: the row is drawn at once under the id the backend will
    // store it with. A rows host announces that row — and a new chat's id —
    // as a rows event; the browser channel replaces the list on "started".
    pendingRow.current = optimisticId;
    pendingText.current = message;
    setMessages((current) => [
      ...current,
      { id: optimisticId, role: "user", content: message, paths,
        attachments: images.map((image) => ({ id: image.id, mime: image.dataUrl.split(";")[0].slice(5), width: image.width, height: image.height })) },
    ]);
    try {
      const chatId = await transport.send(targetChatId, message, images, paths, optimisticId);
      if (request === openingChat.current && activeRef.current === targetChatId && chatId !== targetChatId) {
        activeRef.current = chatId;
        setActiveId(chatId);
      }
      void refreshChats();
    } catch (failure) {
      restorePendingAnswers(questionKey, taken);
      if (pendingRow.current === optimisticId) {
        pendingRow.current = null;
        pendingText.current = null;
      }
      if (request !== openingChat.current) return;
      setActivity(null);
      setStreamText("");
      streamRow.current = null;
      setError(String(failure));
      setMessages((current) => current.filter((message) => message.id !== optimisticId));
      setDraft((current) => current ? `${text}${text ? "\n" : ""}${current}` : text);
      setDraftImages((current) => [...images, ...current.filter((image) => !images.some((sent) => sent.id === image.id))].slice(0, 6));
      setDraftPaths((current) => [...paths, ...current.filter((item) => !paths.some((sent) => sent.path === item.path))]);
    } finally {
      sending.current = false;
    }
  };

  const stop = async () => {
    const chatId = activeRef.current;
    if (!chatId || stoppingRef.current) return;
    stoppingRef.current = true;
    setStopping(true);
    try {
      const outcome = await transport.stop(chatId);
      if (outcome.stopped) return;
      // Nothing was stopped: the button stops spinning and the dock says where
      // the turn is (or what the host said) instead of looking alive.
      stoppingRef.current = false;
      setStopping(false);
      setError(
        outcome.error ||
          (outcome.owner
            ? `The turn is running on ${outcome.owner}, not here.`
            : "The turn is not running on this computer."),
      );
    } catch (failure) {
      stoppingRef.current = false;
      setStopping(false);
      setError(String(failure));
    }
  };

  const lastExchangeMessage = [...messages].reverse().find((message) =>
    message.role === "assistant" || message.role === "user",
  );
  const canRetry = Boolean(
    !locked && transport.regenerate && activeId && !busy && !chatLoading &&
    lastExchangeMessage?.role === "assistant" && messages.some((message) => message.role === "user"),
  );
  const retry = async () => {
    const chatId = activeRef.current;
    if (!canRetry || !chatId || !transport.regenerate || sending.current || modelWrite.current || thinkingWrite.current) return;
    sending.current = true;
    const request = openingChat.current;
    setError(null);
    setActivity([]);
    try {
      await transport.regenerate(chatId);
    } catch (failure) {
      if (request !== openingChat.current) return;
      setActivity(null);
      setError(String(failure));
    } finally {
      sending.current = false;
    }
  };

  // Kept mounted while hidden: a half-written message, the conversation's scroll
  // position, and the chat a reader was in are memory, not something closing
  // the panel should throw away. `hidden` is drawn by the dock's own stylesheet
  // so the product's layout cannot accidentally show it again.
  const activeChat = chats.find((chat) => chat.id === activeId) ?? null;
  const chosenModel = activeChat?.model ?? models?.model ?? null;
  const defaultChoice = models?.groups.flatMap((group) => group.models)
    .find((model) => model.ref === models.defaultModel);

  // The control's words belong to the model the next request would name, so a
  // new conversation, a chat switch or a model pick all re-read the card.
  useEffect(() => {
    if (!open || !showDetails || !transport.thinkingLevels) return;
    let cancelled = false;
    void transport
      .thinkingLevels(activeId)
      .then((levels) => {
        if (!cancelled) setThinkingLevels(levels ?? []);
      })
      .catch(() => {
        // An unreadable card leaves the standard names in place.
      });
    return () => {
      cancelled = true;
    };
  }, [open, showDetails, activeId, chosenModel, transport]);
  const listed = hits ?? chats;
  // Whether this conversation has anything a reader would see. The whole message
  // list is handed to the thread, tool traffic and hidden frames included, so the
  // builder can fold it in advanced mode; the empty screen is the lack of a
  // conversation, not the lack of messages in the list.
  const started = messages.some(
    (message) =>
      message.role === "user" ||
      message.role === "assistant" ||
      message.role === "picture",
  );

  return (
    <aside
      className={className ? `dock ${className}` : "dock"}
      aria-label={`${title} chat`}
      hidden={!open}
    >
      <header className="dock-head" data-tauri-drag-region>
        <button
          className="dock-heading"
          title="Conversations"
          aria-label="Conversations"
          aria-expanded={historyOpen}
          data-active={historyOpen}
          onClick={() => {
            setHistoryOpen((value) => !value);
            setQuery("");
            void refreshChats();
          }}
        >
          <List strokeWidth={1.9} />
          {activeChat ? <span className="dock-title">{activeChat.title}</span> : null}
        </button>
        {onClose ? (
          <div className="dock-actions">
            <button
              className="icon-btn"
              title="Hide Hook"
              aria-label="Hide Hook"
              onClick={onClose}
            >
              <X strokeWidth={1.9} />
            </button>
          </div>
        ) : null}
      </header>

      {historyOpen ? (
        <div className="dock-panel">
          <label className="dock-search">
            <Search strokeWidth={1.9} />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search chats"
              autoFocus
              spellCheck={false}
            />
            {query ? (
              <button className="dock-search-clear" onClick={() => setQuery("")} aria-label="Clear">
                <X strokeWidth={2} />
              </button>
            ) : null}
          </label>

          <button className="dock-panel-new" onClick={startNew}>
            <SquarePen strokeWidth={1.8} />
            New chat
          </button>

          <div className="dock-panel-list">
            {listed.length === 0 ? (
              <p className="dock-panel-empty">
                {query ? "Nothing matches that." : "No chats yet."}
              </p>
            ) : (
              groupChats(listed).map((group) => (
                <div className="dock-group" key={group.label}>
                  <div className="dock-group-label">{group.label}</div>
                  {group.items.map((chat) => (
                    <button
                      key={chat.id}
                      className="dock-history-row"
                      data-active={chat.id === activeId}
                      onClick={() => void openChat(chat.id)}
                    >
                      {chat.unsynced ? (
                        <span
                          className="dock-history-cloud"
                          role="img"
                          aria-label="Not synced to the cloud"
                          title="Not in the cloud — cloud sync is off for this account."
                        >
                          <CloudOff strokeWidth={2} aria-hidden="true" />
                        </span>
                      ) : null}
                      <span>{chat.title || "New chat"}</span>
                      <time>{recent(chat.updatedAt)}</time>
                    </button>
                  ))}
                </div>
              ))
            )}
          </div>
        </div>
      ) : !started && !busy ? (
        <div className="dock-hero">
          <HookMark className="dock-hero-mark" />
          <h1>{greeting(userName)}</h1>
          <p>{blurb}</p>
          {suggestions.length > 0 ? (
            <div className="dock-chips">
              {suggestions.map((suggestion) => (
                <button
                  key={suggestion}
                  className="dock-chip"
                  onClick={() => {
                    setDraft(suggestion);
                    setFocusTick((value) => value + 1);
                  }}
                >
                  {suggestion}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : (
        <Thread
          className="dock-thread"
          conversationId={activeId ?? "new"}
          onSendAnswers={() => void send()}
          messages={messages}
          streamText={rowsMode ? streamText : undefined}
          streamReasoning={streamReasoning}
          hasMoreBefore={rowsMode ? hasMoreBefore : false}
          loadingBefore={rowsMode ? loadingBefore : false}
          onLoadBefore={transport.chatBefore ? () => void loadBefore() : undefined}
          activity={activity ?? undefined}
          note={note ?? undefined}
          showDetails={showDetails}
          showStats={showDetails}
          onRegenerate={canRetry && !choosingModel && !choosingThinking ? retry : undefined}
          regenerateLabel="Retry"
          renderExtras={transport.readImage ? (message) => <MessageImages
            chatId={activeId ?? "pending"}
            attachments={(message.attachments ?? []).map((attachment) => ({ file: "", bytes: 0, ...attachment }))}
            load={readImage}
            onOpen={transport.openImage && activeId ? (attachment) => transport.openImage!(activeId, attachment.id) : undefined}
            onSave={transport.saveImage && activeId ? (attachment) => transport.saveImage!(activeId, attachment.id) : undefined}
            onSaveAs={transport.saveImageAs && activeId ? async (attachment, suggestedName) => (await transport.saveImageAs!(activeId, attachment.id, suggestedName)) ? suggestedName : null : undefined}
          /> : undefined}
          onAnswer={
            transport.answerQuestion
              ? (message, answers) => {
                  const chatId = activeRef.current;
                  if (!chatId) return;
                  void transport.answerQuestion?.(chatId, message.id, answers).catch((failure: unknown) => {
                    setError(
                      failure instanceof Error ? failure.message : String(failure),
                    );
                  });
                }
              : undefined
          }
          onDecline={
            transport.declineQuestion
              ? (message) => {
                  const chatId = activeRef.current;
                  if (!chatId) return;
                  void transport.declineQuestion?.(chatId, message.id).catch((failure: unknown) => {
                    setError(
                      failure instanceof Error ? failure.message : String(failure),
                    );
                  });
                }
              : undefined
          }
          onReport={
            transport.report
              ? (message) => {
                  if (activeRef.current) setReporting(message);
                }
              : undefined
          }
        />
      )}

      {error && (
        <div className="dock-error" role="alert">
          {error}
        </div>
      )}

      {reporting && transport.report && activeRef.current && (
        <ReportDialog
          messages={messages}
          onClose={() => setReporting(null)}
          submit={(input) =>
            transport.report!({
              chatId: activeRef.current!,
              messageId: reporting.id,
              reason: input.reason,
              note: input.note,
              content: reporting.content,
              transcript: input.transcript,
            })
          }
        />
      )}

      {historyOpen ? null : notice}

      {historyOpen ? null : (
        <div className="dock-composer">
          <Composer
            value={draft}
            onChange={setDraft}
            conversationId={activeId ?? "new"}
            images={draftImages}
            onAddImages={!locked && transport.readImage ? (images) => setDraftImages((current) => [...current, ...images].slice(0, 6)) : undefined}
            onRemoveImage={(id) => setDraftImages((current) => current.filter((image) => image.id !== id))}
            paths={draftPaths}
            onRemovePath={(path) => setDraftPaths((current) => current.filter((item) => item.path !== path))}
            onPickPath={!locked && open && transport.pickPaths ? pickPaths : undefined}
            onSend={() => void send()}
            onStop={() => void stop()}
            busy={busy}
            stopping={stopping}
            steer={busy}
            ready={!locked && !choosingModel && !choosingThinking && !chatLoading}
            disabled={locked}
            banner={locked ? <ProviderNeeded onSetUp={onAddProvider} onOpenSettings={onOpenSettings} /> : undefined}
            hint={locked ? null : undefined}
            layout={models && transport.chooseModel ? "stacked" : "inline"}
            modelControl={!locked && models && transport.chooseModel ? <>
              <ModelPicker
                value={chosenModel}
                fallbackLabel={
                  models.groups.length === 0
                    ? "Add a provider"
                    : chosenModel ?? defaultChoice?.name ?? "Choose a model"
                }
                groups={models.groups}
                disabled={choosingModel || chatLoading}
                onPick={(model) => void chooseModel(model)}
                emptyNote="No models available. Add a provider in Settings or sign in to use Hook's models."
                footer={models.credits?.enforced
                  ? `Credits: $${models.credits.balance.toFixed(2)}`
                  : "Paid from credits, or free with your own key."}
              />
              {showDetails && transport.chooseThinking ? <ThinkingPicker
                value={activeChat?.thinking ?? models.thinking ?? null}
                levels={thinkingLevels}
                disabled={choosingThinking || chatLoading}
                onPick={(level) => void chooseThinking(level)}
              /> : null}
            </> : undefined}
            placeholder="Ask anything…"
            focusKey={`${activeId ?? "new"}-${focusTick}`}
            context={showDetails && transport.context ? context : null}
          />
        </div>
      )}
    </aside>
  );
}

/**
 * A reply row the host still marks `streaming` on a chat it says is not busy
 * is a checkpoint whose owner went away. `interrupted` is how the thread draws
 * a reply cut off mid-round (not live, and Continue resumes it), so the dock's
 * own copy says that instead of drawing it as still running. The host's data
 * is never touched: this is display only.
 */
function settleStale(messages: DockMessage[]): DockMessage[] {
  return messages.some((message) => message.status === "streaming")
    ? messages.map((message) =>
        message.status === "streaming" ? { ...message, status: "interrupted" } : message,
      )
    : messages;
}

function recent(timestamp: number): string {
  if (!timestamp) return "";
  const minutes = Math.round((Date.now() - timestamp) / 60000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

/** Today / Yesterday / Earlier, the way the chat window groups them. */
function groupChats(chats: DockChat[]): Array<{ label: string; items: DockChat[] }> {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const buckets = [
    { label: "Today", items: [] as DockChat[] },
    { label: "Yesterday", items: [] as DockChat[] },
    { label: "Earlier", items: [] as DockChat[] },
  ];
  for (const chat of chats) {
    if (chat.updatedAt >= startOfToday) buckets[0].items.push(chat);
    else if (chat.updatedAt >= startOfToday - 86_400_000) buckets[1].items.push(chat);
    else buckets[2].items.push(chat);
  }
  return buckets.filter((bucket) => bucket.items.length > 0);
}
