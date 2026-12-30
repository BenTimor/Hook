import { create } from "zustand";
import { applyTheme, type Theme } from "@hook/ui";
import { composeOutgoing, restorePendingAnswers } from "@hook/chat";
import type { ChatQuestionAnswers, DraftImage, ModelProviderInput } from "@hook/chat";
import {
  chatAvailable,
  connectedProvider,
  hookModelsAvailable,
  onboardingEntry,
  onboardingSettings,
  onboardingSkipKey,
  providerSetupSkipped,
  rememberProviderSkip,
  type OnboardingState,
} from "@hook/chat/onboarding";

import { mobile } from "../lib/api";
import type {
  AuthView,
  ChatContextView,
  ChatMeta,
  ChatRowsEvent,
  DevicesView,
  Message,
  PreviewView,
  RemoteTarget,
  CreditBalance,
  ModelCatalogue,
  SettingsView,
  SlashCommand,
  StreamEvent,
  SyncEvent,
  SyncView,
  TurnView,
} from "../lib/types";

/**
 * The phone's whole state.
 *
 * Deliberately not the desktop store: that one also owns coding agents, the
 * task board, preview pages and the import flow. A phone has none of those, and
 * copying them here would be the first step towards a second implementation of
 * a product this repo already has. What both do share is the event shape
 * (`StreamEvent`), which is why `Thread` and `Composer` need no adapter.
 */

interface Stream {
  /** The assistant row the live text is streaming into, when there is one. */
  messageId: string | null;
  text: string;
  reasoning: string;
}

interface MobileState {
  ready: boolean;
  error: string | null;
  auth: AuthView | null;
  /** First run: account chosen, then a provider connected or skipped. */
  onboarding: OnboardingState;
  onboardingError: string | null;
  showSetupChecklist: boolean;
  chats: ChatMeta[];
  /** The open conversation, or null on the home screen. */
  activeId: string | null;
  messages: Message[];
  /** Older history exists before the first message on screen (chat_before). */
  hasMoreBefore: boolean;
  /** One chat_before read is in flight; the thread draws the loading row. */
  loadingBefore: boolean;
  /** How full each conversation's context window is, for the meter under it. */
  contexts: Record<string, ChatContextView>;
  streams: Record<string, Stream>;
  activity: Record<string, string[]>;
  /**
   * The agent's standing description of the running turn (the script's title,
   * then `progress.note`), shown instead of `Thinking…` until the turn ends.
   */
  notes: Record<string, string>;
  draft: string;
  /** Bumped when a suggestion or a new chat should move the caret to the composer. */
  composerFocus: number;
  /** Pictures staged in the composer, already downscaled by the surface. */
  draftImages: DraftImage[];
  /**
   * A send is in flight and the chat id is not known yet. `send_message`
   * creates the chat, so the first `started` event for a chat we do not have
   * open is ours to adopt — but only while this is true, or a turn waking in
   * another chat would yank the screen away from what the person is typing.
   */
  sending: boolean;
  settings: SettingsView | null;
  /** Hook's models with their prices, and the balance that pays for them. */
  catalogue: ModelCatalogue | null;
  /** The catalogue read has finished; only then may "no provider" be shown. */
  catalogueLoaded: boolean;
  credits: CreditBalance | null;
  /** Commands the composer offers. The backend only hands them to advanced mode. */
  commands: SlashCommand[];
  /** Whether conversations may leave this phone, and why not when they may not. */
  sync: SyncView | null;
  /** The account's machines and this phone's relay state. */
  devices: DevicesView | null;
  /** Who is running each open chat's turn, when another machine is. */
  turns: Record<string, TurnView>;
  preview: PreviewView | null;
  previewOpen: boolean;

  init: () => Promise<void>;
  refreshChats: () => Promise<void>;
  open: (chatId: string) => Promise<void>;
  /** Read the next page of older history and prepend it to the thread. */
  loadBefore: () => Promise<void>;
  newChat: () => void;
  /** Start a direct coding chat on another machine. */
  newRemoteCodingChat: (deviceId: string, target: RemoteTarget) => Promise<void>;
  back: () => void;
  setDraft: (value: string) => void;
  focusComposer: () => void;
  addDraftImages: (images: DraftImage[]) => void;
  removeDraftImage: (id: string) => void;
  renameChat: (id: string, title: string) => Promise<void>;
  togglePinned: (id: string, pinned: boolean) => Promise<void>;
  removeChat: (id: string) => Promise<void>;
  send: () => Promise<void>;
  stop: () => Promise<void>;
  /** Resume an interrupted reply from the last round it finished. */
  continueTurn: () => Promise<void>;
  /** Answer a question the agent is parked on; the turn carries on by itself. */
  answerQuestion: (messageId: string, answers: ChatQuestionAnswers) => Promise<void>;
  /** Skip the questions: the agent decides and carries on. */
  declineQuestion: (messageId: string) => Promise<void>;
  setPreviewOpen: (open: boolean) => void;
  setAdvanced: (enabled: boolean) => Promise<void>;
  /** How long conversations are folded, on every device that signs in. */
  setCompaction: (
    auto: boolean,
    atPercent: number,
    selfCompact: boolean,
  ) => Promise<void>;
  setTheme: (theme: Theme) => Promise<void>;
  /** Share anonymous usage analytics, or stop this phone sending them. */
  setAnalyticsEnabled: (enabled: boolean) => Promise<void>;
  /** Reload Hook's catalogue and the credit balance. */
  loadModels: () => Promise<void>;
  /** Answer this chat with `ref`, and remember it for the next one. */
  chooseModel: (ref: string | null) => Promise<void>;
  /** The account-wide switch; the desktop flips the same one. */
  setCloudSync: (enabled: boolean) => Promise<void>;
  /** This phone's own endpoint and key. Throws with a readable reason. */
  saveProvider: (input: ModelProviderInput) => Promise<void>;
  deleteProvider: (id: string) => Promise<void>;
  refreshSync: () => Promise<void>;
  /** Re-read the machines list (the relay pushes it too). */
  refreshDevices: () => Promise<void>;
  renameDevice: (id: string, name: string) => Promise<void>;
  setDeviceRemote: (id: string, allowed: boolean) => Promise<void>;
  removeDevice: (id: string) => Promise<void>;
  handleDevices: (view: DevicesView) => void;
  /** Who is running a chat's turn, from the relay's lease broadcasts. */
  handleTurn: (turn: TurnView) => void;
  /** The levels the chat's model publishes; empty when its card is silent. */
  thinkingLevels: string[];
  /** Reload them for the chat (or this phone's model) now in force. */
  loadThinkingLevels: () => Promise<void>;
  /** Answer this chat at `level`, and start the next one there. */
  chooseThinking: (level: string | null) => Promise<void>;
  /** Re-read the account view (plan, cloud switch, free window). */
  refreshAuth: () => Promise<void>;
  /** Re-check provider readiness, awaiting account provider sync when enabled. */
  prepareOnboarding: () => Promise<void>;
  skipOnboarding: () => void;
  /** Return to provider setup from the disabled composer or an error. */
  openProviderOnboarding: () => void;
  /** Make the just-connected provider the default and enter the app. */
  finishOnboarding: () => Promise<void>;
  /** Dismiss the checklist and focus the empty-chat composer. */
  continueToChat: () => void;
  signIn: () => Promise<void>;
  signInWithGoogle: () => Promise<void>;
  cancelSignIn: () => Promise<void>;
  signOut: () => Promise<void>;
  /** Delete the account and this phone's copy of its data. */
  deleteAccount: () => Promise<void>;
  /** This phone's own answer: run without an account, or go back to sign-in. */
  useLocally: (local: boolean) => Promise<void>;
  handleAuth: (view: AuthView) => void;
  handleSync: (event: SyncEvent) => void;
  /** A hook://chat-rows patch: the persisted rows of one chat that changed. */
  handleRows: (event: ChatRowsEvent) => void;
  handleEvent: (chatId: string, event: StreamEvent) => void;
  /** Re-read how full a conversation's context window is, for the meter. */
  refreshContext: (chatId: string) => Promise<void>;
  handlePreview: (event: PreviewView | { active: false }) => void;
}

/** Orders onboarding checks; an older account read must not replace a newer one. */
let onboardingGeneration = 0;

/** The last onboarding step this process reported: one event per step reached. */
let reportedOnboardingStep: string | null = null;

function reportOnboardingStep(step: "welcome" | "provider" | "complete") {
  if (reportedOnboardingStep === step) return;
  reportedOnboardingStep = step;
  void mobile.trackEvent("onboarding_step", step).catch(() => undefined);
}

/** Orders overlapping list reads; higher is newer. */
let chatRead = 0;

/**
 * The chat being opened right now, and the rows that landed for it while
 * open_chat was on its way. They are newer than the window it answers with,
 * so they are replayed on top of it instead of being overwritten.
 */
let opening: { id: string; rows: ChatRowsEvent[] } | null = null;

/**
 * A startup read, retried while the backend has not registered its state yet.
 *
 * Every other error is the caller's to handle; this one means "not ready", and
 * it is the only one worth waiting for.
 */
async function ready<T>(read: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      if (attempt >= 60 || !/state not managed/i.test(String(error))) throw error;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
}

export const useMobileChat = create<MobileState>((set, get) => ({
  ready: false,
  error: null,
  auth: null,
  onboarding: "loading",
  onboardingError: null,
  showSetupChecklist: false,
  chats: [],
  activeId: null,
  messages: [],
  hasMoreBefore: false,
  loadingBefore: false,
  contexts: {},
  streams: {},
  activity: {},
  notes: {},
  draft: "",
  composerFocus: 0,
  draftImages: [],
  sending: false,
  settings: null,
  catalogue: null,
  catalogueLoaded: false,
  credits: null,
  commands: [],
  thinkingLevels: [],
  sync: null,
  devices: null,
  turns: {},
  preview: null,
  previewOpen: false,

  /** Re-read the context meter for one conversation. */
  async refreshContext(chatId: string) {
    try {
      const context = await mobile.chatContext(chatId);
      set((state) => ({ contexts: { ...state.contexts, [chatId]: context } }));
    } catch {
      // A failed read leaves the last figure (or no meter): never an error.
    }
  },

  async init() {
    try {
      // The window can load its page before the backend has registered its
      // state: `boot::start` reads the data folder first, and Tauri answers
      // every command with "state not managed" until `app.manage` has run. A
      // phone starts cold, with its storage asleep, and loses that race far
      // more often than a desktop does — a debug build loses it every time.
      // Waiting is what turns it into a moment of "One moment" instead of a
      // signed-out screen with an error nobody can act on.
      const [auth, settings, preview, sync, devices, commands] = await Promise.all([
        ready(() => mobile.authStatus()),
        ready(() => mobile.getSettings()),
        ready(() => mobile.previewState()),
        ready(() => mobile.syncStatus()),
        ready(() => mobile.devices()),
        ready(() => mobile.slashCommands()),
      ]);
      applyTheme(settings.theme);
      set({
        auth,
        settings,
        commands,
        sync,
        devices,
        preview: preview && preview.active ? preview : null,
      });
      // A cached login may belong to an account that was deleted or revoked
      // while the app was closed. Check it on launch, as the desktop welcome
      // does, so a dead session lands on the account choice instead of a
      // provider stage it can no longer sync.
      if (auth.signedIn) void get().refreshAuth();
      if (auth.signedIn || auth.local) {
        void get().prepareOnboarding();
      } else {
        reportOnboardingStep("welcome");
      }
      // Read the list after the auth view exists, so a sync event arriving at
      // the same time cannot be overwritten by a read that started before it.
      if (auth.signedIn) {
        mobile.syncNow();
        void get().loadModels();
        await get().refreshChats();
      } else if (auth.local) {
        // No account and no sync: the chats are the files on this phone.
        // The catalogue read still runs (and answers null): it is what tells
        // the composer whether Hook's own models are on offer.
        void get().loadModels();
        await get().refreshChats();
      }
      set({ ready: true });
    } catch (error) {
      set({ ready: true, error: message(error) });
    }
  },

  /**
   * Re-read the list. The background sync has already merged the changes; this
   * is only what the screen does about it. An already-loaded chat is never
   * reloaded from here: its changes arrive row by row as hook://chat-rows, so
   * the open conversation keeps what is on screen while the list catches up.
   *
   * Reads are numbered: a list read that started before a sync applied must not
   * put its older answer over the one the sync event has just fetched.
   */
  async refreshChats() {
    const read = ++chatRead;
    let chats: ChatMeta[];
    try {
      chats = await mobile.listChats();
    } catch {
      return;
    }
    // `null` is the startup window before `init` has read the auth view; the
    // account's chats are still the right thing to read. A signed-out view,
    // on the other hand, must not be repopulated by a read that was in flight.
    const auth = get().auth;
    if (read !== chatRead || (auth && !auth.signedIn && !auth.local)) return;
    set({ chats });
    // The open chat is gone from the list: it was deleted on another computer.
    const activeId = get().activeId;
    if (activeId && !chats.some((chat) => chat.id === activeId)) {
      set({
        activeId: null,
        messages: [],
        hasMoreBefore: false,
        loadingBefore: false,
      });
    }
  },

  async open(chatId) {
    const previous = get().activeId;
    if (previous && previous !== chatId) void mobile.unsubscribeChat(previous);
    void mobile.subscribeChat(chatId);
    opening = { id: chatId, rows: [] };
    set({
      activeId: chatId,
      messages: [],
      hasMoreBefore: false,
      loadingBefore: false,
      error: null,
    });
    try {
      // The newest page this phone holds, at once. A chat the account knows
      // but this phone has not loaded yet answers empty; its rows follow as
      // hook://chat-rows, and older history through loadBefore.
      const view = await mobile.openChat(chatId);
      const buffered = opening?.id === chatId ? opening.rows : [];
      if (opening?.id === chatId) opening = null;
      if (get().activeId !== chatId) return;
      set((state) => ({
        messages: view.messages,
        hasMoreBefore: view.hasMoreBefore,
        loadingBefore: false,
        chats: upsert(state.chats, view.meta),
      }));
      // Rows that changed while the chat was opening are newer than the
      // window it answered with: they go on top of it, in arrival order.
      for (const event of buffered) get().handleRows(event);
      void get().refreshContext(chatId);
      if (view.meta.remote) {
        // The cache is instant; the owner's copy is the truth. Offline leaves
        // the cache on screen rather than an empty conversation.
        void mobile
          .fetchRemoteChat(chatId)
          .then((remote) => {
            if (get().activeId !== chatId) return;
            set((state) => {
              // The owner's transcript decides whether a turn is still running.
              // A turn whose last frame never reached this phone leaves the
              // activity line ("Thinking…") under a finished answer for good,
              // and the composer on Stop; the owner knows, so ask it.
              const running = remote.messages.some(
                (message) => message.status === "streaming",
              );
              const streams = { ...state.streams };
              const activity = { ...state.activity };
              if (!running) {
                delete streams[chatId];
                delete activity[chatId];
              }
              return {
                streams,
                activity,
                notes: running ? state.notes : without(state.notes, chatId),
                messages: mergeMessages(state.messages, remote.messages),
                chats: upsert(state.chats, remote.meta),
              };
            });
          })
          .catch(() => undefined);
      }
    } catch (error) {
      if (opening?.id === chatId) opening = null;
      if (get().activeId === chatId) {
        void mobile.unsubscribeChat(chatId);
        set({
          activeId: null,
          messages: [],
          hasMoreBefore: false,
          loadingBefore: false,
        });
      }
      set({ error: message(error) });
    }
  },

  newChat() {
    const previous = get().activeId;
    if (previous) void mobile.unsubscribeChat(previous);
    set((state) => ({
      activeId: null,
      messages: [],
      hasMoreBefore: false,
      loadingBefore: false,
      draft: "",
      error: null,
      composerFocus: state.composerFocus + 1,
    }));
  },

  async newRemoteCodingChat(deviceId, target) {
    const meta = await mobile.createRemoteCodingChat(deviceId, target);
    set((state) => ({
      chats: upsert(state.chats, meta),
      activeId: meta.id,
      messages: [],
      hasMoreBefore: false,
      loadingBefore: false,
      draft: "",
      error: null,
    }));
    void mobile.subscribeChat(meta.id);
  },

  back() {
    const previous = get().activeId;
    if (previous) void mobile.unsubscribeChat(previous);
    set({
      activeId: null,
      messages: [],
      hasMoreBefore: false,
      loadingBefore: false,
      draft: "",
    });
  },

  async loadBefore() {
    const { activeId, hasMoreBefore, loadingBefore, messages } = get();
    if (!activeId || !hasMoreBefore || loadingBefore || messages.length === 0) {
      return;
    }
    const before = messages[0].id;
    set({ loadingBefore: true });
    try {
      const page = await mobile.chatBefore(activeId, before, 40);
      // The reader may have left the chat while the page was on its way.
      if (get().activeId !== activeId) return;
      set((state) => {
        if (state.activeId !== activeId) return {};
        // A chat-rows event that landed meanwhile may have brought some of
        // these rows already; prepending one twice would duplicate its key.
        const known = new Set(state.messages.map((message) => message.id));
        return {
          messages: [
            ...page.messages.filter((message) => !known.has(message.id)),
            ...state.messages,
          ],
          hasMoreBefore: page.hasMoreBefore,
          loadingBefore: false,
        };
      });
    } catch {
      // Offline, or the window moved on: clear the flag and let a retry come
      // from the next scroll to the top.
      if (get().activeId === activeId) set({ loadingBefore: false });
    }
  },

  setDraft(value) {
    set({ draft: value });
  },

  focusComposer() {
    set((state) => ({ composerFocus: state.composerFocus + 1 }));
  },

  addDraftImages(images) {
    // Six is enough for a phone: more than that and the strip is the message.
    set((state) => ({
      draftImages: [...state.draftImages, ...images].slice(0, 6),
    }));
  },

  removeDraftImage(id) {
    set((state) => ({
      draftImages: state.draftImages.filter((image) => image.id !== id),
    }));
  },

  // Ordering (pinned first, then newest) is the backend's: it owns the list.
  async renameChat(id, title) {
    const clean = title.trim();
    if (!clean) return;
    try {
      await mobile.renameChat(id, clean);
      set({ chats: await mobile.listChats() });
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async togglePinned(id, pinned) {
    try {
      await mobile.setPinned(id, pinned);
      set({ chats: await mobile.listChats() });
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async removeChat(id) {
    try {
      await mobile.deleteChat(id);
      const open = get().activeId === id;
      set({
        chats: await mobile.listChats(),
        ...(open
          ? {
              activeId: null,
              messages: [],
              hasMoreBefore: false,
              loadingBefore: false,
            }
          : {}),
      });
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async send() {
    // A personal provider or Hook's own models (credits) can answer.
    if (!chatAvailable(get().settings, get().catalogue)) return;
    const { auth, draft, draftImages, activeId, commands, showSetupChecklist } = get();
    const generation = onboardingGeneration;
    const typed = draft.trim();
    // Answers picked on the last turn's questions ride with this message, or
    // are the message when nothing was typed.
    const questionKey = activeId ?? "new";
    const { text: composed, taken } = composeOutgoing(questionKey, typed);
    const text = composed.trim();
    if (!text && draftImages.length === 0) {
      restorePendingAnswers(questionKey, taken);
      return;
    }
    const images = draftImages.map((image) => ({
      dataUrl: image.dataUrl,
      width: image.width,
      height: image.height,
    }));
    // The row the backend stores under the same id, so what appears on screen
    // IS the stored row; its chat-rows arrival clears `pending`. A command is
    // run, not stored as a message: no row to show, or none would ever settle.
    const row: Message | null = isCommand(text, commands)
      ? null
      : {
          id: crypto.randomUUID(),
          role: "user",
          content: text,
          createdAt: Date.now(),
          status: "complete",
          pending: true,
        };
    set((state) => ({
      draft: "",
      draftImages: [],
      error: null,
      // Only while the chat id is unknown: from an open chat the event already
      // knows which one it belongs to.
      sending: !activeId,
      messages: row ? [...state.messages, row] : state.messages,
      // The line reads "Thinking…" the moment the send leaves; the turn's own
      // stream events keep it until the turn ends.
      ...(activeId ? { activity: { ...state.activity, [activeId]: [] } } : {}),
    }));
    try {
      const chatId = await mobile.sendMessage(activeId, text, images, row?.id);
      if (!activeId) {
        if (row && auth && showSetupChecklist && generation === onboardingGeneration) {
          rememberProviderSkip(onboardingSkipKey("mobile", auth), false);
          set({ onboarding: "complete", showSetupChecklist: false });
        }
        // A new conversation answered on another machine streams over the
        // relay: subscribe to the id the send just made.
        void mobile.subscribeChat(chatId);
        // The new chat's rows can beat the command's return value and have
        // already opened it; fill the gap only when no chat is open.
        if (get().activeId === null) set({ activeId: chatId });
        if (!get().chats.some((chat) => chat.id === chatId)) {
          const chats = await mobile.listChats();
          set({ chats });
        }
      }
    } catch (error) {
      restorePendingAnswers(questionKey, taken);
      set((state) => ({
        draft: typed,
        draftImages,
        error: message(error),
        // The optimistic row was never stored: take it back.
        messages: row
          ? state.messages.filter((message) => message.id !== row.id)
          : state.messages,
        ...(activeId ? { activity: without(state.activity, activeId) } : {}),
      }));
    } finally {
      set({ sending: false });
    }
  },

  async stop() {
    const chatId = get().activeId;
    if (!chatId) return;
    try {
      const outcome = await mobile.stopStream(chatId);
      if (outcome.stopped) return;
      // Nothing was stopped: say where the turn is (or that there is none)
      // instead of leaving the Stop looking like it worked.
      set({
        error: outcome.owner
          ? `The turn is running on ${outcome.owner}, not here.`
          : "The turn is not running on this computer.",
      });
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async continueTurn() {
    const chatId = get().activeId;
    if (!chatId) return;
    await mobile.continueTurn(chatId).catch((error) => set({ error: message(error) }));
  },

  async answerQuestion(messageId, answers) {
    const chatId = get().activeId;
    if (!chatId) return;
    await mobile.answerQuestion(chatId, messageId, answers);
  },

  async declineQuestion(messageId) {
    const chatId = get().activeId;
    if (!chatId) return;
    await mobile.declineQuestion(chatId, messageId);
  },

  setPreviewOpen(open) {
    set({ previewOpen: open });
  },

  async loadModels() {
    const [catalogue, credits] = await Promise.all([
      mobile.modelCatalogue().catch(() => null),
      mobile.creditsBalance().catch(() => null),
    ]);
    set({ catalogue, credits, catalogueLoaded: true });
  },

  async chooseModel(ref) {
    const chatId = get().activeId;
    try {
      if (chatId) await mobile.setChatModel(chatId, ref);
      else await mobile.setModel(ref);
    } catch (error) {
      set({ error: String(error) });
      return;
    }
    set((state) => ({
      settings: state.settings ? { ...state.settings, model: ref } : state.settings,
      chats: state.chats.map((chat) =>
        chat.id === chatId ? { ...chat, model: ref ?? undefined } : chat,
      ),
    }));
  },

  async loadThinkingLevels() {
    const levels = await mobile.thinkingLevels(get().activeId).catch(() => null);
    set({ thinkingLevels: levels ?? [] });
  },

  async chooseThinking(level) {
    // A new chat has no file yet: the backend keeps the choice as this phone's
    // default, which is what the chat it creates will start from.
    const chatId = get().activeId;
    try {
      const meta = await mobile.setChatThinking(chatId, level);
      set((state) => ({
        // `null` clears the phone's default too, or the pill would fall back to
        // the value just cleared.
        settings: state.settings ? { ...state.settings, thinking: level } : state.settings,
        chats: chatId
          ? state.chats.map((chat) =>
              chat.id === chatId
                ? { ...chat, thinking: meta?.thinking ?? undefined }
                : chat,
            )
          : state.chats,
      }));
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async setTheme(theme) {
    const settings = await mobile.setTheme(theme);
    applyTheme(settings.theme);
    set({ settings });
  },

  async setAnalyticsEnabled(enabled) {
    const settings = await mobile.setAnalyticsEnabled(enabled);
    set({ settings });
  },

  async setCompaction(auto, atPercent, selfCompact) {
    try {
      const settings = await mobile.setCompaction(auto, atPercent, selfCompact);
      set({ settings });
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async setAdvanced(enabled) {
    try {
      const settings = await mobile.setAdvancedMode(enabled);
      set({ settings });
      // The list is the backend's: off is empty, so the menu cannot linger
      // after the switch is turned off.
      set({ commands: await mobile.slashCommands() });
      if (!enabled) {
        // A coding-agent conversation is tool traffic, not one reply after
        // another; the simple view cannot draw it. Step back to the empty
        // screen instead of showing flashing bubbles. The chat itself is
        // untouched and comes back with the switch.
        const active = get().chats.find((chat) => chat.id === get().activeId);
        if (active?.kind === "coding") set({ activeId: null, messages: [] });
      }
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async setCloudSync(enabled) {
    try {
      set({ settings: await mobile.setCloudSync(enabled) });
      await get().refreshSync();
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async saveProvider(input) {
    set({ settings: await mobile.saveProvider(input) });
    await get().loadModels();
  },

  async deleteProvider(id) {
    set({ settings: await mobile.deleteProvider(id) });
  },

  async refreshSync() {
    try {
      set({ sync: await mobile.syncStatus() });
    } catch {
      // A stale line is not an error worth a banner.
    }
  },

  async refreshDevices() {
    try {
      set({ devices: await mobile.devices() });
    } catch {
      // The relay pushes presence; a slow read is not worth a banner.
    }
  },

  async renameDevice(id, name) {
    await mobile.renameDevice(id, name);
    await get().refreshDevices();
  },

  async setDeviceRemote(id, allowed) {
    await mobile.setDeviceRemote(id, allowed);
    await get().refreshDevices();
  },

  async removeDevice(id) {
    await mobile.removeDevice(id);
    await get().refreshDevices();
  },

  handleDevices(view) {
    set({ devices: view });
  },

  /** Who is running a chat's turn, as the relay's lease broadcasts say. */
  handleTurn(turn) {
    set((state) => {
      const turns = { ...state.turns };
      if (!turn.ownerDevice || turn.mine) delete turns[turn.chatId];
      else turns[turn.chatId] = turn;
      // No machine holds a live lease, so no turn is running: the activity line,
      // its note and the live block belonged to a turn that is over. A `done`
      // that never reached this phone (it was in the background, or the machine
      // running the reply went away) would otherwise leave the line standing
      // for good.
      if (turn.live) return { turns };
      const activity = { ...state.activity };
      delete activity[turn.chatId];
      const streams = { ...state.streams };
      delete streams[turn.chatId];
      return {
        turns,
        activity,
        streams,
        notes: without(state.notes, turn.chatId),
        ...(state.activeId === turn.chatId
          ? { messages: interrupted(state.messages) }
          : {}),
      };
    });
  },

  async refreshAuth() {
    try {
      // Go through handleAuth like an auth event: a revoked or deleted account
      // has to fall back to the account choice and drop what only a signed-in
      // window could show.
      get().handleAuth(await mobile.authRefresh());
    } catch {
      // A network blip must not hide a working cached session.
    }
  },

  async prepareOnboarding() {
    const auth = get().auth;
    if (!auth || (!auth.signedIn && !auth.local)) return;
    const generation = ++onboardingGeneration;
    const current = () => generation === onboardingGeneration;
    set({ onboarding: "loading", onboardingError: null });
    try {
      const local = await mobile.getSettings();
      if (!current()) return;
      let settings = await onboardingSettings(auth, local, () => mobile.onboardingSettings());
      if (!current()) return;
      const provider = connectedProvider(settings);
      if (provider && !settings.model) {
        settings = await mobile.setModel(`${provider.id}/${provider.model}`);
        if (!current()) return;
      }
      // With no provider of their own, Hook's models (paid from credits) are
      // enough for setup to be complete.
      let hookModels = false;
      if (!provider) {
        const catalogue = await mobile.modelCatalogue().catch(() => null);
        if (!current()) return;
        hookModels = hookModelsAvailable(catalogue);
      }
      const skipped = providerSetupSkipped(onboardingSkipKey("mobile", auth));
      const onboarding = onboardingEntry(settings, skipped, hookModels);
      set({ settings, onboarding, showSetupChecklist: skipped });
      if (onboarding === "complete" || onboarding === "provider") reportOnboardingStep(onboarding);
    } catch (error) {
      if (current()) set({ onboarding: "error", onboardingError: message(error) });
    }
  },

  skipOnboarding() {
    const auth = get().auth;
    if (!auth || (!auth.signedIn && !auth.local)) return;
    rememberProviderSkip(onboardingSkipKey("mobile", auth), true);
    get().back();
    set({ onboarding: "skipped", onboardingError: null, showSetupChecklist: true, draftImages: [] });
  },

  openProviderOnboarding() {
    set({ onboarding: "provider", onboardingError: null });
    reportOnboardingStep("provider");
  },

  async finishOnboarding() {
    const generation = onboardingGeneration;
    const provider = connectedProvider(get().settings);
    if (!provider) throw new Error("Connect a provider to continue.");
    const settings = await mobile.setModel(`${provider.id}/${provider.model}`);
    if (generation !== onboardingGeneration || get().onboarding !== "provider") return;
    set({ settings, onboarding: "complete", onboardingError: null });
    reportOnboardingStep("complete");
  },

  continueToChat() {
    const { auth, activeId, catalogue, settings, showSetupChecklist } = get();
    if ((!auth?.signedIn && !auth?.local) || activeId || !showSetupChecklist || !chatAvailable(settings, catalogue)) return;
    rememberProviderSkip(onboardingSkipKey("mobile", auth), false);
    set({ onboarding: "complete", showSetupChecklist: false });
    get().focusComposer();
  },

  async signIn() {
    try {
      get().handleAuth(await mobile.authLogin());
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async signInWithGoogle() {
    try {
      get().handleAuth(await mobile.signInWithGoogle());
      set({ error: null });
    } catch (error) {
      // Closing the account sheet is a decision, not a failure.
      const text = message(error);
      if (/cancel/i.test(text)) return;
      set({ error: text });
    }
  },

  async cancelSignIn() {
    set({ auth: await mobile.authCancelLogin() });
  },

  async signOut() {
    try {
      // The event is the source of truth; the returned view is the same one.
      get().handleAuth(await mobile.authLogout());
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async deleteAccount() {
    try {
      // The backend deletes the account, wipes this phone's chats, pictures,
      // memory, providers and account file, and emits the signed-out view.
      get().handleAuth(await mobile.deleteAccount());
      const settings = await mobile.getSettings().catch(() => null);
      set({
        draft: "",
        draftImages: [],
        preview: null,
        previewOpen: false,
        ...(settings ? { settings } : {}),
      });
    } catch (error) {
      set({ error: message(error) });
      throw error;
    }
  },

  async useLocally(local: boolean) {
    try {
      get().handleAuth(await mobile.authUseLocally(local));
      set({ error: null });
      if (local) {
        const settings = await mobile.getSettings();
        set({ settings });
        await get().refreshChats();
      }
    } catch (error) {
      set({ error: message(error) });
    }
  },

  /**
   * A sign-in, a sign-out, or a revoked account.
   *
   * The first signed-in view is the moment the account's conversations become
   * readable: `init` ran before there was a token, so the list it fetched was
   * empty. Reload it here (and wake sync) rather than making the user close and
   * reopen the app to see what the desktop already has.
   */
  handleAuth(view) {
    const previous = get().auth;
    const wasSignedIn = Boolean(previous?.signedIn);
    // The same session answered again (a launch check, a plan change or the
    // sync switch moving in another product). Local mode is the same answer
    // too: checking it again is not a new account to onboard.
    const sameAccount = Boolean(
      (previous?.signedIn && view.signedIn && previous.email === view.email) ||
        (previous?.local && view.local),
    );
    set({ auth: view });
    if (!view.signedIn && !view.local) {
      onboardingGeneration += 1;
      set({
        onboarding: "loading",
        onboardingError: null,
        showSetupChecklist: false,
        catalogue: null,
        catalogueLoaded: false,
        credits: null,
      });
      if (wasSignedIn) {
        set({
          chats: [],
          activeId: null,
          messages: [],
          hasMoreBefore: false,
          loadingBefore: false,
          draftImages: [],
          sync: null,
          devices: null,
          turns: {},
        });
      }
      reportOnboardingStep("welcome");
      return;
    }
    if (sameAccount) {
      // A plan change or a switch flipped on another product arrives here.
      void get().refreshSync();
      void get().refreshDevices();
      void mobile
        .getSettings()
        .then((settings) => set({ settings }))
        .catch(() => undefined);
      return;
    }
    // A new account or local mode: decide whether first-run setup is needed.
    set({ onboarding: "loading", onboardingError: null, showSetupChecklist: false, catalogueLoaded: false });
    void get().prepareOnboarding();
    void get().loadModels();
    if (view.signedIn) {
      void mobile
        .getSettings()
        .then((settings) => {
          if (!get().auth?.signedIn) return;
          set({ settings });
          void get().refreshSync();
          mobile.syncNow();
          return get().refreshChats();
        })
        .catch((error) => set({ error: message(error) }));
    } else if (view.local) {
      void mobile
        .getSettings()
        .then((settings) => {
          if (!get().auth?.local) return;
          set({ settings });
          return get().refreshChats();
        })
        .catch((error) => set({ error: message(error) }));
    }
  },

  /** The background sync applied something from the account. */
  handleSync(event) {
    // No auth gate: a cycle only runs while a token exists, and at startup the
    // event can arrive before `init` has finished setting the auth view. The
    // list it refreshes is the account's; a signed-out screen ignores it.
    void get().refreshSync();
    // The personal endpoint from a computer changes what this phone talks to.
    if (event.settings) {
      void mobile
        .getSettings()
        .then((settings) => set({ settings }))
        .catch(() => undefined);
    }
    if (!event.chats) return;
    void get().refreshChats();
  },

  /**
   * A hook://chat-rows patch: the persisted rows, order and meta that changed.
   * Applied in place to the open chat; for any other chat only the meta is
   * worth taking (its list row), since its messages are not on screen.
   */
  handleRows(event) {
    const { chatId, rows, removed, order, meta } = event;
    // Rows that land while a chat is being opened are newer than the window
    // open_chat will answer with: they wait and go on top of it.
    if (opening?.id === chatId) {
      opening.rows.push(event);
      return;
    }
    const before = get();
    // A new chat's first rows can beat send_message's answer: while a send is
    // in flight and no chat is open, the event naming the optimistic row is
    // the chat being created, so adopt it. Anything else arriving in that
    // window (a sync delta, a turn in another chat) only updates the list.
    const pending = new Set(
      before.messages.filter((message) => message.pending).map((message) => message.id),
    );
    const adopt =
      before.sending &&
      before.activeId === null &&
      pending.size > 0 &&
      (rows.some((row) => pending.has(row.id)) ||
        Boolean(order?.some((id) => pending.has(id))));
    set((state) => {
      const known = state.chats.find((chat) => chat.id === chatId);
      const chats = meta ? upsert(state.chats, cachedMeta(meta, known)) : state.chats;
      if (state.activeId !== chatId && !adopt) {
        return chats === state.chats ? state : { chats };
      }
      const live = state.streams[chatId];
      // A round that wrote its rows streams its next answer into a fresh
      // placeholder: the live block follows the row it is drawing into and
      // starts empty, so what settled into the rows above is not drawn twice.
      const fresh = live
        ? rows.find(
            (row) =>
              row.role === "assistant" &&
              row.status === "streaming" &&
              row.id !== live.messageId,
          )
        : undefined;
      const streams = fresh
        ? {
            ...state.streams,
            [chatId]: {
              messageId: fresh.id,
              text: fresh.content ?? "",
              reasoning: fresh.reasoning ?? "",
            },
          }
        : state.streams;
      // A meta-only event (a rename, a pin) changes no row: the window stays.
      if (!rows.length && !removed.length && order === undefined) {
        return { chats, streams };
      }
      const patch = applyRows(state.messages, rows, removed, order);
      return {
        chats,
        streams,
        ...(adopt ? { activeId: chatId } : {}),
        messages: patch.messages,
        ...(patch.hasMoreBefore === undefined
          ? {}
          : { hasMoreBefore: patch.hasMoreBefore }),
      };
    });
    // Adopted before send_message answered: subscribe now, as send() will.
    if (adopt) void mobile.subscribeChat(chatId);
  },

  handleEvent(chatId, event) {
    const state = get();
    // A turn this phone did not see start (opened mid-turn, or synced from the
    // machine running it) never sent its `started`: the first frame opens the
    // live block itself, starting from what the streaming row already carries.
    const stream = state.streams[chatId] ?? openStream(state, chatId);
    switch (event.kind) {
      case "started": {
        const chats = upsert(
          state.chats,
          cachedMeta(
            event.meta,
            state.chats.find((chat) => chat.id === chatId),
          ),
        );
        // This chat is on screen, or it is the one being created right now
        // (its rows may not have been adopted yet). The turn's rows arrive via
        // hook://chat-rows; `started` only announces it and opens its live block.
        const adopt =
          state.activeId !== chatId &&
          state.sending &&
          state.activeId === null;
        // A started event can announce a rewrite of the same running turn (the
        // agent folded its own context): when the row the reply is streaming
        // into is the one the live block already draws into, what it has
        // streamed so far stays instead of starting over.
        const placeholder =
          state.activeId === chatId ? streamingRow(state.messages) : null;
        const live = state.streams[chatId];
        set({
          chats,
          // A new turn opens the activity line with "Thinking"; the next model
          // call of the same turn leaves what is already queued. A note cannot
          // outlive the turn it described.
          activity: state.activity[chatId]
            ? state.activity
            : { ...state.activity, [chatId]: [] },
          notes: state.activity[chatId] ? state.notes : without(state.notes, chatId),
          streams:
            live && live.messageId !== null && live.messageId === placeholder
              ? state.streams
              : {
                  ...state.streams,
                  [chatId]: { messageId: placeholder, text: "", reasoning: "" },
                },
          ...(adopt ? { activeId: chatId } : {}),
        });
        return;
      }
      case "title": {
        // The agent named the conversation while its turn is still running:
        // the list row shows the new name now instead of after `done`.
        set({
          chats: state.chats
            .map((chat) =>
              chat.id === chatId
                ? { ...chat, title: event.title, updatedAt: event.updatedAt }
                : chat,
            )
            .sort((a, b) => b.updatedAt - a.updatedAt),
        });
        return;
      }
      case "delta":
        set({
          streams: {
            ...state.streams,
            [chatId]: { ...stream, text: stream.text + event.text },
          },
        });
        return;
      case "reasoning":
        set({
          streams: {
            ...state.streams,
            [chatId]: { ...stream, reasoning: stream.reasoning + event.text },
          },
        });
        return;
      case "activity": {
        const activity = { ...state.activity };
        // `null` ends a label batch, not the turn: a script that finished hands
        // the turn to the next model call. Only `done`/`error` (and the note
        // that ends the turn) clear the entry.
        if (event.label === null) {
          if (activity[chatId]) activity[chatId] = [];
        } else {
          const labels = state.activity[chatId] ?? [];
          activity[chatId] = [...labels, event.label];
        }
        set({ activity });
        return;
      }
      case "tool":
      case "toolDone":
        // The phone draws a script only as the activity line; a tool frame is
        // still proof the turn is running (and a `toolDone` may be the first
        // frame to reach a window that opened mid-round), so the live block
        // opens here as it does on the first delta.
        if (!state.streams[chatId]) {
          set({ streams: { ...state.streams, [chatId]: openStream(state, chatId) } });
        }
        return;
      case "note": {
        if (event.text === null) {
          const activity = { ...state.activity };
          delete activity[chatId];
          set({ activity, notes: without(state.notes, chatId) });
        } else {
          set({
            activity: state.activity[chatId]
              ? state.activity
              : { ...state.activity, [chatId]: [] },
            notes: { ...state.notes, [chatId]: event.text },
            streams: state.streams[chatId]
              ? state.streams
              : { ...state.streams, [chatId]: openStream(state, chatId) },
          });
        }
        return;
      }
      case "context": {
        set({
          contexts: {
            ...state.contexts,
            [chatId]: {
              usedTokens: event.usedTokens,
              windowTokens: event.windowTokens,
              thresholdPercent: event.thresholdPercent,
              auto: event.auto,
            },
          },
        });
        return;
      }
      case "question": {
        // One question card, as soon as the agent asks and again when its state
        // changes. The row comes on its own, not inside a whole-conversation
        // `done`, so the card shows the moment it is asked.
        const row = event.message;
        if (state.activeId !== chatId) return;
        const known = state.messages.some((message) => message.id === row.id);
        set({
          messages: known
            ? state.messages.map((message) =>
                message.id === row.id ? row : message,
              )
            : [...state.messages, row],
        });
        return;
      }
      case "done": {
        // The turn's settled rows already arrived via hook://chat-rows; `done`
        // only says whether the turn goes on. `running` true keeps the live
        // block and the activity line (another round, or still streaming).
        const chats = upsert(
          state.chats,
          cachedMeta(
            event.meta,
            state.chats.find((chat) => chat.id === chatId),
          ),
        );
        const streams = { ...state.streams };
        const activity = { ...state.activity };
        if (!event.running) {
          delete streams[chatId];
          delete activity[chatId];
        }
        set({
          chats,
          streams,
          activity,
          notes: event.running ? state.notes : without(state.notes, chatId),
        });
        // A finished turn is when the title is generated, so the list's order
        // and the row's preview are stale until it is read again. The context
        // meter is re-read once the turn is over, not at every mid-turn done.
        if (!event.running && state.activeId === chatId) void get().refreshContext(chatId);
        void mobile
          .listChats()
          .then((chats) => set({ chats }))
          .catch(() => undefined);
        return;
      }
      case "error": {
        const chats = upsert(
          state.chats,
          cachedMeta(
            event.meta,
            state.chats.find((chat) => chat.id === chatId),
          ),
        );
        const streams = { ...state.streams };
        delete streams[chatId];
        const activity = { ...state.activity };
        delete activity[chatId];
        set({
          chats,
          streams,
          activity,
          notes: without(state.notes, chatId),
          error: event.message,
        });
        if (state.activeId === chatId) void get().refreshContext(chatId);
        return;
      }
    }
  },

  handlePreview(event) {
    if (!event.active) {
      set({ preview: null, previewOpen: false });
      return;
    }
    // The sheet belongs to the reader. An agent that shows something prepares
    // it and leaves a mark beside the conversation; opening it is a tap and
    // never a side effect, or a document nobody asked for eats the screen.
    // A preview for another conversation closes what was open.
    const same = get().preview?.chatId === event.chatId;
    set(same ? { preview: event } : { preview: event, previewOpen: false });
  },
}));

/** Keep a cached chat's own identity when its owner sends an event. */
function cachedMeta(meta: ChatMeta, local: ChatMeta | undefined): ChatMeta {
  if (!local?.remote) return meta;
  return {
    ...meta,
    remote: true,
    deviceId: local.deviceId,
    deviceName: local.deviceName ?? meta.deviceName,
    projectPath: undefined,
    sessionId: undefined,
    pinned: local.pinned,
    pinnedAt: local.pinnedAt,
    stubState: local.stubState,
  };
}

/**
 * The live block of a turn this phone did not see start (a window opened
 * mid-turn never receives its `started`): it starts from the streaming row
 * already on screen, so the deltas that follow continue the saved reply.
 */
function openStream(
  state: { activeId: string | null; messages: Message[] },
  chatId: string,
): Stream {
  const streaming =
    state.activeId === chatId
      ? [...state.messages]
          .reverse()
          .find((message) => message.role === "assistant" && message.status === "streaming")
      : undefined;
  return {
    messageId: streaming?.id ?? null,
    text: streaming?.content ?? "",
    reasoning: streaming?.reasoning ?? "",
  };
}

/** The assistant row a conversation is streaming a reply into right now. */
function streamingRow(messages: Message[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === "assistant" && message.status === "streaming") {
      return message.id;
    }
  }
  return null;
}

/** A turn that ended without this phone seeing its `done`: a row still marked
 * streaming is a reply cut off mid-round, what Continue resumes. */
function interrupted(messages: Message[]): Message[] {
  return messages.some((message) => message.status === "streaming")
    ? messages.map((message) =>
        message.status === "streaming" ? { ...message, status: "interrupted" } : message,
      )
    : messages;
}

/** The record without one key, for a turn whose note just ended. */
function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

/** Union a streamed turn into what is on screen; a remote turn may not carry a
 * reply this phone wrote a moment ago. */
function mergeMessages(local: Message[], incoming: Message[]): Message[] {
  const known = new Set(incoming.map((message) => message.id));
  return [...incoming, ...local.filter((message) => !known.has(message.id))];
}

/**
 * The contract's applyRows: merge a hook://chat-rows patch into the open
 * chat's messages. Merging by id is safe when a row arrives twice (a question
 * event also persists its row).
 */
function applyRows(
  messages: Message[],
  rows: Message[],
  removed: string[],
  order?: string[],
): { messages: Message[]; hasMoreBefore?: boolean } {
  const gone = new Set(removed);
  const byId = new Map<string, Message>();
  for (const message of messages) {
    if (!gone.has(message.id)) byId.set(message.id, message);
  }
  for (const row of rows) byId.set(row.id, row);
  if (order) {
    const listed = new Set(order);
    const next = order
      .map((id) => byId.get(id))
      .filter((row): row is Message => Boolean(row));
    const placed = new Set(next.map((row) => row.id));
    // Rows the backend has not placed yet — the optimistic row of a send it
    // has not stored, or a row that arrived without its order slot — stay at
    // the end, in the order they were on screen.
    for (const message of messages) {
      if (listed.has(message.id) || placed.has(message.id)) continue;
      const row = byId.get(message.id);
      if (row) {
        next.push(row);
        placed.add(row.id);
      }
    }
    for (const row of rows) {
      if (placed.has(row.id)) continue;
      next.push(row);
      placed.add(row.id);
    }
    return {
      messages: next,
      hasMoreBefore: next.length > 0 && order[0] !== next[0].id,
    };
  }
  const next: Message[] = [];
  for (const message of messages) {
    // Removed rows are gone; rows that exist are replaced in place.
    if (gone.has(message.id)) continue;
    const row = byId.get(message.id);
    if (!row) continue;
    next.push(row);
    byId.delete(message.id);
  }
  // Rows that are new are appended at the end in the order of the rows array.
  for (const row of rows) {
    const pending = byId.get(row.id);
    if (!pending) continue;
    next.push(pending);
    byId.delete(row.id);
  }
  return { messages: next };
}

/**
 * Whether the text names a command the composer offers. The backend runs a
 * command and stores no message row for it, so no optimistic row is shown.
 */
function isCommand(text: string, commands: SlashCommand[]): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return false;
  const word = trimmed.slice(1).split(/\s+/)[0]?.toLowerCase() ?? "";
  return commands.some((command) => command.name.toLowerCase() === word);
}

function upsert(chats: ChatMeta[], meta: ChatMeta): ChatMeta[] {
  const next = chats.some((chat) => chat.id === meta.id)
    ? chats.map((chat) => (chat.id === meta.id ? meta : chat))
    : [meta, ...chats];
  return next.sort((a, b) => b.updatedAt - a.updatedAt);
}

function message(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  // An Android plugin rejects with its `{ message, code }` result object, not a
  // string, and hiding that behind a generic sentence is how a real reason (a
  // build whose signing certificate Google does not know, say) reads as
  // "nothing happened".
  if (error && typeof error === "object" && "message" in error) {
    const text = (error as { message?: unknown }).message;
    if (typeof text === "string" && text.trim()) return text;
  }
  return "Something went wrong.";
}
