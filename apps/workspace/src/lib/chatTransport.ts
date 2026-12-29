import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { isTauri } from "@hook/ui";
import { modelGroupsFrom, modelPrice } from "@hook/chat";
import { api } from "./bridge";
import type {
  ChatPath,
  ChatQuestionAnswers,
  ChatTransport,
  DockChat,
  DockEvent,
  DockMessage,
  DockModels,
  DockReport,
  DockRowsEvent,
  DockStopOutcome,
  DraftImage,
  PathKind,
} from "@hook/chat";

interface ChatMeta {
  id: string;
  title: string;
  updatedAt: number;
  /** "coding" for a conversation the user has with a coding agent directly. */
  kind?: string;
  model?: string | null;
  thinking?: string | null;
}

/** `open_chat`: the conversation's newest page and where its history stands. */
interface ChatWindow {
  meta: ChatMeta & { model?: string | null; thinking?: string | null };
  messages: DockMessage[];
  hasMoreBefore: boolean;
  rev: number;
  orderRev: number;
  ordered: boolean;
}

/** The chat the dock is showing, so its live relay subscription follows it. */
let liveChat: string | null = null;

/** Whether this account's conversations stay on this computer. */
async function cloudOff(): Promise<boolean> {
  try {
    const status = await invoke<{ enabled: boolean }>("sync_status");
    return !status.enabled;
  } catch {
    // A mark we cannot compute must not claim a chat is unsynced.
    return false;
  }
}

/**
 * The chat behind the dock.
 *
 * These are the same backend commands the chat app calls: the chats are the
 * same objects (synced through the account), so a conversation started here
 * shows up in Hook a few seconds later, and the other way round.
 */
export const chatTransport: ChatTransport = {
  async models(): Promise<DockModels> {
    if (!isTauri()) {
      const settings = await api.getSettings();
      return {
        model: demoModel,
        defaultModel: "deepseek/deepseek-flash",
        thinking: demoThinking,
        groups: modelGroupsFrom({ providers: [
          ...(settings.customProvider ? [{ id: "custom", name: "Your provider", model: settings.customProvider.model, models: [settings.customProvider.model] }] : []),
          { id: "deepseek", name: "DeepSeek", model: "deepseek-flash", models: ["deepseek-flash", "deepseek-pro"] },
        ], ownHint: "Browser preview" }),
      };
    }
    const [settings, catalogue, credits] = await Promise.all([
      invoke<{ model: string | null; thinking: string | null; providers: { id: string; name: string; model: string; models: string[] }[] }>("get_settings"),
      invoke<NonNullable<Parameters<typeof modelGroupsFrom>[0]["catalogue"]> & { default: string | null }>("model_catalogue").catch(() => null),
      api.creditsBalance().catch(() => null),
    ]);
    return {
      groups: modelGroupsFrom({ catalogue, providers: settings.providers, price: modelPrice }),
      model: settings.model,
      defaultModel: catalogue?.default ?? null,
      thinking: settings.thinking,
      credits,
    };
  },

  async chooseModel(chatId: string | null, model: string | null): Promise<void> {
    if (!isTauri()) {
      demoModel = model;
      const chat = demoList.find((item) => item.id === chatId);
      if (chat) chat.model = model;
      return;
    }
    if (chatId) await invoke("set_chat_model", { chatId, model });
    else await invoke("set_model", { model });
  },

  async chooseThinking(chatId: string | null, thinking: string | null): Promise<void> {
    if (!isTauri()) {
      demoThinking = thinking;
      const chat = demoList.find((item) => item.id === chatId);
      if (chat) chat.thinking = thinking;
      return;
    }
    await invoke("set_chat_thinking", { chatId, thinking });
  },

  async thinkingLevels(chatId: string | null): Promise<string[] | null> {
    if (!isTauri()) return null;
    return invoke<string[] | null>("thinking_levels", { chatId });
  },

  async listChats(): Promise<DockChat[]> {
    if (!isTauri()) return demoList;
    const [chats, unsynced] = await Promise.all([
      invoke<ChatMeta[]>("list_chats"),
      cloudOff(),
    ]);
    // The dock is the chat agent's quick panel. A conversation with a coding
    // agent belongs to the folder and the engine on this computer, and it is
    // part of the chat window's advanced view, not this one.
    return chats
      .filter((chat) => chat.kind !== "coding")
      .map((chat) => ({
        id: chat.id,
        title: chat.title,
        updatedAt: chat.updatedAt,
        model: chat.model,
        thinking: chat.thinking,
        unsynced,
      }));
  },

  async getChat(id: string): Promise<{ messages: DockMessage[]; model?: string | null; hasMoreBefore?: boolean }> {
    if (!isTauri()) {
      const messages = demoMessages.get(id) ?? [];
      return { messages, model: demoList.find((chat) => chat.id === id)?.model, hasMoreBefore: false };
    }
    if (liveChat && liveChat !== id) {
      void invoke("unsubscribe_chat", { chatId: liveChat });
    }
    liveChat = id;
    // A run on another machine publishes its reply on the relay; the dock is a
    // controller even though it never shows the agent board.
    void invoke("subscribe_chat", { chatId: id });
    // Opening is the local newest page (30 rows) at once; newer rows follow as
    // hook://chat-rows events and older history is read backwards on demand.
    const view = await invoke<ChatWindow>("open_chat", { chatId: id });
    return { messages: view.messages, model: view.meta.model ?? null, hasMoreBefore: view.hasMoreBefore };
  },

  async chatBefore(chatId: string, beforeId: string, limit?: number): Promise<{ messages: DockMessage[]; hasMoreBefore: boolean }> {
    if (!isTauri()) {
      const messages = demoMessages.get(chatId) ?? [];
      const at = messages.findIndex((message) => message.id === beforeId);
      const start = Math.max(0, (at < 0 ? 0 : at) - (limit ?? 40));
      return { messages: messages.slice(start, at < 0 ? 0 : at), hasMoreBefore: start > 0 };
    }
    return invoke<{ messages: DockMessage[]; hasMoreBefore: boolean }>("chat_before", {
      chatId,
      beforeId,
      limit: limit ?? null,
    });
  },

  subscribeRows(listener: (event: DockRowsEvent) => void): () => void {
    if (!isTauri()) return () => {};
    const pending = listen<DockRowsEvent>("hook://chat-rows", (event) => listener(event.payload));
    return () => {
      void pending.then((off) => off()).catch(() => {});
    };
  },

  closeChat(): void {
    if (!isTauri() || !liveChat) return;
    void invoke("unsubscribe_chat", { chatId: liveChat });
    liveChat = null;
  },

  async searchChats(query: string): Promise<DockChat[]> {
    if (!isTauri()) {
      const needle = query.trim().toLowerCase();
      return demoList.filter((chat) => chat.title.toLowerCase().includes(needle));
    }
    const [hits, unsynced] = await Promise.all([
      invoke<Array<{ chat: { id: string; title: string; updatedAt: number; kind?: string } }>>(
        "search_chats",
        { query },
      ),
      cloudOff(),
    ]);
    return hits
      .filter((hit) => hit.chat.kind !== "coding")
      .map((hit) => ({
        id: hit.chat.id,
        title: hit.chat.title,
        updatedAt: hit.chat.updatedAt,
        unsynced,
      }));
  },

  async send(
    chatId: string | null,
    text: string,
    images: DraftImage[] = [],
    paths: ChatPath[] = [],
    messageId?: string,
  ): Promise<string> {
    if (!isTauri()) return demoReply(chatId, text, images, paths);
    return invoke<string>("send_message", { chatId, text, paths,
      images: images.map(({ dataUrl, width, height }) => ({ dataUrl, width, height })),
      messageId: messageId ?? null });
  },

  async pickPaths(kind: PathKind): Promise<ChatPath[]> {
    if (!isTauri()) return [{ kind, path: kind === "file" ? "AGENTS.md" : "apps/workspace" }];
    return invoke<ChatPath[]>("pick_paths", { kind });
  },

  async regenerate(chatId: string): Promise<void> {
    if (isTauri()) {
      await invoke("regenerate", { chatId });
      return;
    }
    const history = demoMessages.get(chatId) ?? [];
    const last = history.at(-1);
    if (last?.role !== "assistant" || last.status === "streaming") {
      throw new Error("There is no finished reply to retry.");
    }
    demoTurn(chatId, history.slice(0, -1));
  },

  async readImage(chatId: string, attachmentId: string): Promise<string> {
    if (!isTauri()) {
      const url = demoImages.get(attachmentId);
      if (!url) throw new Error("This preview image is no longer available.");
      return url;
    }
    return invoke<string>("read_image", { chatId, attachmentId });
  },

  async openImage(chatId: string, attachmentId: string): Promise<void> {
    if (isTauri()) await invoke("open_image", { chatId, attachmentId });
  },

  async saveImage(chatId: string, attachmentId: string): Promise<string> {
    return isTauri() ? invoke<string>("save_image", { chatId, attachmentId }) : "Preview image";
  },

  async saveImageAs(chatId: string, attachmentId: string, suggestedName: string): Promise<boolean> {
    return isTauri() ? invoke<boolean>("save_image_as", { chatId, attachmentId, suggestedName }) : false;
  },

  /**
   * How full this conversation's context window is, for the meter above the
   * dock's composer. The same backend command the chat window reads; the demo
   * answers with an estimate over the messages it has.
   */
  async context(chatId: string) {
    if (!isTauri()) {
      const messages = demoMessages.get(chatId) ?? [];
      const chars = messages.reduce((sum, m) => sum + m.content.length + 4, 0);
      return {
        usedTokens: Math.max(1, Math.round(chars / 4)),
        windowTokens: 1_000_000,
        thresholdPercent: 70,
        auto: true,
      };
    }
    return invoke<{
      usedTokens: number;
      windowTokens: number;
      thresholdPercent: number;
      auto: boolean;
    }>("chat_context", { chatId });
  },

  async stop(chatId: string): Promise<DockStopOutcome> {
    if (!isTauri()) return { stopped: true };
    try {
      // The backend command answers whether an engine was told to stop, and
      // names the machine/process the stop was handed to when it ran elsewhere;
      // it rejects with a sentence (the owner is unreachable) when it could not.
      const outcome = await invoke<{ stopped?: boolean; owner?: string }>("stop_stream", { chatId });
      return {
        stopped: Boolean(outcome?.stopped),
        ...(outcome?.owner ? { owner: outcome.owner } : {}),
      };
    } catch (error) {
      return {
        stopped: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  },

  /**
   * Answer a question the chat agent asked. The turn is parked on it on
   * whichever machine owns the conversation, and the command routes there.
   */
  async answerQuestion(
    chatId: string,
    messageId: string,
    answers: ChatQuestionAnswers,
  ): Promise<void> {
    if (!isTauri()) return;
    await invoke("answer_question", { chatId, messageId, answers });
  },

  async declineQuestion(chatId: string, messageId: string): Promise<void> {
    if (!isTauri()) return;
    await invoke("decline_question", { chatId, messageId });
  },

  /**
   * Advanced mode is the account's, not this window's: the setting lives in
   * Hook's Settings sheet and reaches every product through `/api/auth/me`. The
   * dock asks when it opens, so a switch flipped there arrives with the next look
   * at the panel.
   */
  async advancedMode(): Promise<boolean> {
    if (!isTauri()) return false;
    try {
      const settings = await invoke<{ advancedMode: boolean }>("get_settings");
      return Boolean(settings.advancedMode);
    } catch {
      return false;
    }
  },

  async report(input: DockReport): Promise<void> {
    if (!isTauri()) {
      // Nothing to review in a browser preview, but the flow must be clickable.
      console.info("[preview] report", input.messageId, input.reason);
      return;
    }
    await invoke("report_message", {
      payload: {
        chatId: input.chatId,
        messageId: input.messageId,
        reason: input.reason,
        note: input.note,
        content: input.content,
        transcript: input.transcript,
      },
    });
  },

  subscribe(listener: (chatId: string, event: DockEvent) => void): () => void {
    if (!isTauri()) {
      demoListeners.add(listener);
      return () => demoListeners.delete(listener);
    }
    const pending = listen<{ chatId: string; event: DockEvent }>("hook://chat", (event) =>
      listener(event.payload.chatId, event.payload.event),
    );
    return () => {
      void pending.then((off) => off()).catch(() => {});
    };
  },
};

// A browser preview has no Rust behind it, so the dock answers with a canned
// reply. It is the same event shape the backend sends, so the panel is being
// exercised properly rather than faked at the last moment.
const demoListeners = new Set<(chatId: string, event: DockEvent) => void>();
const demoMessages = new Map<string, DockMessage[]>();
const demoImages = new Map<string, string>();
let demoSeq = 0;
let demoModel: string | null = null;
let demoThinking: string | null = null;

// Two conversations so the browser preview has a history worth opening.
const demoList: DockChat[] = [
  { id: "chat-demo-a", title: "Plan the Hook Roadmap board", updatedAt: Date.now() - 40 * 60_000 },
  { id: "chat-demo-b", title: "Summarise the brand brief", updatedAt: Date.now() - 26 * 3_600_000 },
];
demoMessages.set("chat-demo-a", [
  { id: "a1", role: "user", content: "Plan the Hook Roadmap board" },
  {
    id: "a2",
    role: "assistant",
    content:
      "A first pass: **To do** holds the browser and affiliate work, **In progress** holds ads, and design sits in review.",
  },
]);

function demoEmit(chatId: string, event: DockEvent): void {
  for (const listener of demoListeners) listener(chatId, event);
}

function demoReply(chatId: string | null, text: string, images: DraftImage[], paths: ChatPath[]): string {
  const id = chatId ?? `chat-demo-${(demoSeq += 1)}`;
  const history = demoMessages.get(id) ?? [];
  const user: DockMessage = {
    id: `m${(demoSeq += 1)}`,
    role: "user",
    content: text,
    paths,
    attachments: images.map((image) => {
      const id = `demo-picture-${crypto.randomUUID()}`;
      demoImages.set(id, image.dataUrl);
      return { id, mime: image.dataUrl.split(";")[0].slice(5), width: image.width, height: image.height };
    }),
  };
  if (!demoList.some((chat) => chat.id === id)) {
    demoList.unshift({
      id,
      title: text.slice(0, 40) || "New chat",
      updatedAt: Date.now(),
      model: demoModel,
    });
  }
  demoTurn(id, [...history, user]);
  return id;
}

function demoTurn(id: string, history: DockMessage[]): void {
  const reply: DockMessage = {
    id: `m${(demoSeq += 1)}`,
    role: "assistant",
    content: "",
    status: "streaming",
  };
  const next = [...history, reply];
  demoMessages.set(id, next);
  demoEmit(id, { kind: "started", messages: next.map((message) => ({ ...message })) });

  const words = "This is the browser preview — the real answer comes from Hook.".split(" ");
  words.forEach((word, index) => {
    setTimeout(
      () => demoEmit(id, { kind: "delta", text: index === 0 ? word : ` ${word}` }),
      120 + index * 40,
    );
  });
  setTimeout(() => {
    const done: DockMessage = { ...reply, content: words.join(" "), status: "done" };
    const settled = [...next];
    settled[settled.length - 1] = done;
    demoMessages.set(id, settled);
    demoEmit(id, { kind: "done", messages: settled });
    demoEmit(id, { kind: "activity", label: null });
  }, 160 + words.length * 40);
}

/**
 * Tell the backend what the window is showing. It rides on the next chat
 * request as context, so "summarise this board" means the board on screen.
 */
export async function setChatContext(context: string): Promise<void> {
  if (!isTauri()) return;
  try {
    await invoke("set_chat_context", { context });
  } catch {
    // Context is an enhancement; a failure must never interrupt typing.
  }
}
