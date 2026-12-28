/**
 * The dock's two transports.
 *
 * `channelTransport` is the real one: it asks the browser process, over mojom, for
 * the conversations a **running** Hook app has (`hooks-core`'s `channel.rs`), and
 * sends into them. The turn is the app's own, so an answer written here is in the
 * window a second later, and the other way round.
 *
 * `localTransport` is what is left when there is no app: a self-contained
 * conversation, so the surface can still be looked at and demonstrated. It never
 * pretends to be a model — it says so in its own reply.
 *
 * Streaming is a stream: the browser process holds one response open on the host
 * (`/chats/<id>/events`, `stream_chat` in `hook-core`) and pushes every frame to
 * this page over mojom, so a reply arrives as it is written instead of being
 * asked for again three times a second. `poll` stays behind it as the fallback
 * for a host too old to know the route, and for a page whose bindings predate
 * the observer: the events it emits are the same either way, so the dock never
 * learns which one it is on.
 */
import type {
  ChatTransport,
  DockChat,
  DockEvent,
  DockMessage,
  DockModels,
  DockStopOutcome,
} from "@hook/chat";

import { modelGroupsFrom, modelPrice } from "../../packages/chat/src/ModelPicker";

import { streamChat } from "./mojom";
import type { ChatMessage, ChatSummary, HookPageHandler } from "./mojom";

const POLL_MS = 350;

function toMessage(message: ChatMessage): DockMessage {
  // A question keeps the turn parked until it is answered, and answering one
  // needs the host's own loopback route — which this dock does not have a
  // binding for. Rather than draw a form whose Submit goes nowhere, the row
  // says where the answer is, and the desktop window draws the real card.
  const asking = message.role === "question";
  return {
    id: message.id,
    role: (asking ? "assistant" : message.role) as DockMessage["role"],
    content: asking
      ? "The agent is waiting for an answer to a question. Answer it in Hook on the computer running this conversation."
      : message.content,
    status: message.status,
    hidden: message.hidden,
    error: message.error || null,
    // Advanced mode draws these; the simple view never asks the builder for
    // them. A host that predates them sends empty strings and no calls.
    reasoning: message.reasoning || undefined,
    toolCalls: message.toolCalls?.length ? message.toolCalls : undefined,
    toolCallId: message.toolCallId || undefined,
    // A picture message is its attachments: the dock draws each one through
    // readImage, and without them the message is an empty bubble.
    attachments: message.attachments?.length
      ? message.attachments.map((attachment) => ({
          id: attachment.id,
          mime: attachment.mime,
          width: attachment.width,
          height: attachment.height,
        }))
      : undefined,
    compaction: message.compaction ?? undefined,
    usage: message.usage
      ? {
          promptTokens: message.usage.promptTokens,
          completionTokens: message.usage.completionTokens,
          contextTokens: message.usage.contextTokens,
          streamMs: message.usage.streamMs,
        }
      : undefined,
  };
}

function toChat(summary: ChatSummary): DockChat {
  return {
    id: summary.id,
    title: summary.title,
    updatedAt: summary.updatedAt,
    unsynced: summary.unsynced,
    model: summary.model || null,
  };
}

export function channelTransport(handler: HookPageHandler): ChatTransport {
  const listeners = new Set<(chatId: string, event: DockEvent) => void>();
  const watches = new Map<string, () => void>();

  const emit = (chatId: string, event: DockEvent) => {
    for (const listener of listeners) listener(chatId, event);
  };

  const lastAnswer = (messages: DockMessage[]): DockMessage | undefined =>
    [...messages].reverse().find((message) => message.role === "assistant");

  /**
   * Ask one chat while its turn runs, and emit the text as it grows.
   *
   * `alreadyDrawn` is how much of the reply the dock has: the `started` snapshot,
   * or the transcript it just opened. A delta therefore only ever carries text
   * that is not on screen yet.
   *
   * A poll that finds the turn over emits `done` **instead of** a delta, never as
   * well: the dock coalesces deltas into an animation frame, so a delta queued in
   * the same tick as `done` flushes *after* the authoritative list replaced the
   * screen and re-appends text that is already there — the reply drawn twice,
   * which is exactly the bug this replaced.
   *
   * This is the fallback now rather than the path: `watch` streams the same
   * events when the browser can, and comes back to this when it cannot.
   */
  const poll = (chatId: string, drawnId: string | null, alreadyDrawn: number) => {
    if (watches.has(chatId)) return;
    let answerId = drawnId;
    let shown = alreadyDrawn;
    let timer: ReturnType<typeof setInterval> | null = null;

    const stopWatch = () => {
      if (timer) clearInterval(timer);
      timer = null;
      watches.delete(chatId);
    };

    timer = setInterval(async () => {
      try {
        const { chat, error } = await handler.getChat(chatId);
        if (error || !chat) {
          emit(chatId, { kind: "error", message: error || "The conversation went away." });
          stopWatch();
          return;
        }
        const messages = chat.messages.map(toMessage);
        if (!chat.chat.busy) {
          emit(chatId, { kind: "done", messages });
          // The channel has no turn line frames: say the same thing the window's
          // `turn::finish` says, so the dock clears a stopped turn even when it
          // ended right after a tool call.
          emit(chatId, { kind: "note", text: null });
          stopWatch();
          return;
        }
        const answer = lastAnswer(messages);
        if (!answer) return;
        if (answer.id !== answerId) {
          // The reply is drawn for the first time (the send's snapshot was taken
          // before the turn wrote it), or the thread was replaced: show the
          // store's list whole. A delta may only ever append to the reply itself,
          // never to whatever the dock happens to have last — that would glue
          // the answer onto the user's message.
          emit(chatId, { kind: "started", messages });
          answerId = answer.id;
          shown = answer.content.length;
          return;
        }
        if (answer.content.length > shown) {
          emit(chatId, { kind: "delta", text: answer.content.slice(shown) });
          shown = answer.content.length;
        }
      } catch (failure) {
        emit(chatId, { kind: "error", message: String(failure) });
        stopWatch();
      }
    }, POLL_MS);
    watches.set(chatId, stopWatch);
  };

  /**
   * Follow a running turn: pushed frames, with `poll` behind them.
   *
   * The stream ends when the turn does, and the page drops it otherwise — so a
   * chat left open on an idle turn holds nothing at all.
   */
  const watch = (chatId: string, drawnId: string | null, alreadyDrawn: number) => {
    if (watches.has(chatId)) return;
    let closed = false;
    let release: (() => void) | null = null;
    const stop = () => {
      closed = true;
      release?.();
      release = null;
      watches.delete(chatId);
    };
    watches.set(chatId, stop);

    let answerId = drawnId;
    let streamed = false;

    void streamChat(
      chatId,
      (frame) => {
        if (closed) return;
        streamed = true;
        if (frame.kind === "started" || frame.kind === "done") {
          if (!frame.messages) return;
          const messages = frame.messages.map(toMessage);
          emit(chatId, { kind: frame.kind, messages });
          answerId = lastAnswer(messages)?.id ?? null;
          if (frame.kind === "done") {
            // The host's `done` is terminal (the stream ends with it), but the
            // channel sends no note frames: end the turn line the way the window's
            // `turn::finish` does, or a turn that stopped after a tool call
            // leaves the dock looking busy.
            emit(chatId, { kind: "note", text: null });
            stop();
          }
          return;
        }
        if (frame.kind === "title") {
          // The agent named the conversation while the turn is still running:
          // the dock shows the new name as soon as the host has it.
          if (frame.chat?.title) {
            emit(chatId, {
              kind: "title",
              title: frame.chat.title,
              updatedAt: frame.chat.updatedAt,
            });
          }
          return;
        }
        if (frame.kind === "delta") {
          // A delta grows one reply; anything else is a frame for a turn that is
          // no longer on screen.
          if (frame.id && answerId && frame.id !== answerId) return;
          emit(chatId, { kind: "delta", text: frame.text });
          return;
        }
        if (frame.kind === "context") {
          // The live context reading: the meter under the composer fills while
          // the model writes. Nothing else in the page needs it.
          emit(chatId, {
            kind: "context",
            usedTokens: frame.context.usedTokens,
            windowTokens: frame.context.windowTokens,
            thresholdPercent: frame.context.thresholdPercent,
            auto: frame.context.autoFold,
          });
          return;
        }
        emit(chatId, { kind: "error", message: frame.error });
        stop();
      },
      (error) => {
        if (closed) return;
        stop();
        if (streamed) {
          emit(chatId, { kind: "error", message: error || "The turn stopped." });
          return;
        }
        // Not one frame: this host, or this build, does not stream. Ask instead.
        poll(chatId, drawnId, alreadyDrawn);
      },
    ).then((teardown) => {
      if (closed) teardown();
      else release = teardown;
    });
  };

  return {
    async listChats(): Promise<DockChat[]> {
      const { chats, error } = await handler.listChats();
      if (error) throw new Error(error);
      return chats.map(toChat);
    },

    /**
     * One picture attached to a conversation, as the data URL the img's src
     * is set to. The host checks the attachment belongs to that chat.
     */
    async readImage(chatId: string, attachmentId: string): Promise<string> {
      if (!handler.readImage) throw new Error("This host cannot show pictures.");
      const { url, error } = await handler.readImage(chatId, attachmentId);
      if (error || !url) throw new Error(error || "The picture could not be read.");
      return url;
    },

    async getChat(id: string): Promise<{ messages: DockMessage[]; model?: string | null; busy: boolean }> {
      const { chat, error } = await handler.getChat(id);
      if (error) throw new Error(error);
      const messages = (chat?.messages ?? []).map(toMessage);
      // The host's own answer to "is a turn running in this chat now": the dock
      // trusts it over a reply row that still says `streaming`.
      const busy = Boolean(chat?.chat.busy);
      // Reopened while its turn is still running: follow it, seeded with what the
      // thread is about to draw.
      if (busy) {
        const answer = lastAnswer(messages);
        watch(id, answer?.id ?? null, (answer?.content ?? "").length);
      }
      return { messages, model: chat?.chat.model || null, busy };
    },

    /**
     * The model picker's list, from the host: this product's own endpoints and
     * Hook's catalogue, folded into groups by the shared `ModelPicker` — the
     * same fold the chat window does. A host too old to know the route leaves
     * the list empty, never an error banner over the conversation.
     */
    async models(): Promise<DockModels> {
      const { json, error } = await handler.getModels();
      let raw: {
        model?: string | null;
        thinking?: string | null;
        providers?: { id: string; name: string; model: string; models: string[] }[];
        // Hook's catalogue carries the ref it answers when nothing is named;
        // `modelGroupsFrom` itself never reads it, so it is added here.
        catalogue?: (NonNullable<Parameters<typeof modelGroupsFrom>[0]["catalogue"]> & {
          default?: string | null;
        }) | null;
        credits?: { balance?: number; enforced?: boolean } | null;
      } | null = null;
      try {
        raw = !error && json ? JSON.parse(json) : null;
      } catch {
        raw = null;
      }
      if (!raw) {
        return { groups: [], model: null, defaultModel: null, thinking: null, credits: null };
      }
      return {
        groups: modelGroupsFrom({
          catalogue: raw.catalogue ?? null,
          providers: raw.providers ?? [],
          price: modelPrice,
        }),
        model: raw.model ?? null,
        defaultModel: raw.catalogue?.default ?? null,
        thinking: raw.thinking ?? null,
        credits: raw.credits
          ? { balance: raw.credits.balance ?? 0, enforced: Boolean(raw.credits.enforced) }
          : null,
      };
    },

    /**
     * Save a pick. `chatId` is the open conversation (the host also makes it
     * this product's default for the next one); `null` is a new conversation.
     */
    async chooseModel(chatId: string | null, model: string | null): Promise<void> {
      const reply = await handler.chooseModel(chatId ?? "", model ?? "");
      if (!reply.ok) throw new Error(reply.error || "The model could not be saved.");
    },

    async send(chatId: string | null, text: string): Promise<string> {
      let id = chatId;
      if (!id) {
        const created = await handler.createChat();
        if (created.error) throw new Error(created.error);
        id = created.id;
      }
      // The frame that says which page this is about (tab, title, address,
      // highlight) is built in the browser process, from the live strip: the
      // page never handles a tab handle, so it cannot point a read at a tab of
      // its choosing.
      const sent = await handler.sendMessage(id, text);
      if (!sent.ok) throw new Error(sent.error);
      const view = await handler.getChat(id);
      let drawnId: string | null = null;
      let drawn = 0;
      if (view.chat) {
        const messages = view.chat.messages.map(toMessage);
        emit(id, { kind: "started", messages });
        const answer = lastAnswer(messages);
        drawnId = answer?.id ?? null;
        drawn = (answer?.content ?? "").length;
      }
      watch(id, drawnId, drawn);
      return id;
    },

    async context(chatId: string) {
      if (!handler.getChatContext) return undefined;
      try {
        const { context } = await handler.getChatContext(chatId);
        if (!context) return undefined;
        return {
          usedTokens: context.usedTokens,
          windowTokens: context.windowTokens,
          thresholdPercent: context.thresholdPercent,
          auto: context.autoFold,
        };
      } catch {
        // An older host has no such route: no meter, not an error.
        return undefined;
      }
    },

    async stop(chatId: string): Promise<DockStopOutcome> {
      // Leave the stream open: the host's `done` is what confirms the turn
      // ended, and the dock's stop button spins until the note that follows it
      // clears the running state. The answer says whether an engine was really
      // told to stop — a stop that reached nobody, or a host that could not be
      // asked, is what makes the dock clear the spinner and say so.
      const reply = await handler.stopMessage(chatId);
      if (!reply.ok) {
        return {
          stopped: false,
          error: reply.error || "Hook could not stop the turn.",
        };
      }
      return {
        stopped: Boolean(reply.stopped),
        ...(reply.owner ? { owner: reply.owner } : {}),
        ...(reply.error ? { error: reply.error } : {}),
      };
    },

    /**
     * Advanced mode is the account's, and the account is the app's: the browser
     * asks the host that is answering, every time the dock opens, so a switch
     * flipped in Hook arrives with the next look at the panel. A host too old to
     * know the route ("/settings") answers nothing, which is the simple view.
     */
    async advancedMode(): Promise<boolean> {
      try {
        return Boolean((await handler.getSettings()).advancedMode);
      } catch {
        return false;
      }
    },

    subscribe(listener: (chatId: string, event: DockEvent) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/**
 * The self-contained conversation: no app, no model, no network.
 *
 * It exists so `chrome://hook` and `pnpm browser:ui:dev` can be looked at before
 * Hook is running, and it says what it is instead of inventing an answer.
 */
export function localTransport(why: string): ChatTransport {
  const listeners = new Set<(chatId: string, event: DockEvent) => void>();
  let conversation: DockChat | null = null;
  let messages: DockMessage[] = [];
  let nextId = 1;
  // The one scripted reply in flight, so Stop can end it like a real turn.
  let running: { id: string; cancelled: boolean } | null = null;

  const emit = (chatId: string, event: DockEvent) => {
    for (const listener of listeners) listener(chatId, event);
  };

  const answerFor = (text: string): string =>
    [
      why,
      "",
      `You said: “${text}”`,
      "",
      "This reply is drawn locally: start Hook on this computer and the panel",
      "talks to your real conversations instead.",
    ].join("\n");

  return {
    async listChats(): Promise<DockChat[]> {
      return conversation ? [conversation] : [];
    },

    async getChat(): Promise<{ messages: DockMessage[]; busy: boolean }> {
      return { messages: [...messages], busy: running !== null };
    },

    async send(chatId: string | null, text: string): Promise<string> {
      const id = chatId ?? "local";
      if (!conversation || conversation.id !== id) {
        conversation = { id, title: text.slice(0, 48) || "Hook", updatedAt: Date.now() };
        messages = [];
      }
      messages = [...messages, { id: `m${nextId++}`, role: "user", content: text }];
      emit(id, { kind: "started", messages: [...messages] });
      const run = { id, cancelled: false };
      running = run;
      await new Promise((resolve) => setTimeout(resolve, 200));
      if (run.cancelled) return id;

      const reply = answerFor(text);
      const answer: DockMessage = { id: `m${nextId++}`, role: "assistant", content: "" };
      messages = [...messages, answer];
      for (const chunk of reply.match(/[^\n]*\n?/g) ?? []) {
        if (!chunk) continue;
        if (run.cancelled) return id;
        await new Promise((resolve) => setTimeout(resolve, 12));
        if (run.cancelled) return id;
        answer.content += chunk;
        messages = [...messages.slice(0, -1), { ...answer }];
        emit(id, { kind: "delta", text: chunk });
      }
      if (run.cancelled) return id;
      running = null;
      conversation = { ...conversation, updatedAt: Date.now() };
      emit(id, { kind: "done", messages: [...messages] });
      emit(id, { kind: "note", text: null });
      return id;
    },

    async stop(): Promise<DockStopOutcome> {
      const run = running;
      if (!run) {
        return { stopped: false, error: "The turn is not running on this computer." };
      }
      running = null;
      run.cancelled = true;
      const last = messages.length - 1;
      if (last >= 0 && messages[last].role === "assistant") {
        messages = [
          ...messages.slice(0, last),
          { ...messages[last], status: "aborted" },
        ];
      }
      emit(run.id, { kind: "done", messages: [...messages] });
      emit(run.id, { kind: "note", text: null });
      return { stopped: true };
    },

    subscribe(listener: (chatId: string, event: DockEvent) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
