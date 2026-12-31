import { create } from "zustand";
import { toast } from "sonner";
import { applyTheme } from "@hook/ui";

import {
  api,
  onAgentsEvent,
  onAuthEvent,
  onChatEvent,
  onChatRowsEvent,
  onDevicesEvent,
  onPreviewEvent,
  onSyncEvent,
  onTurnEvent,
} from "../lib/bridge";
import type {
  AgentsOverview,
  AppInfo,
  AuthView,
  ChatContextView,
  ChatMeta,
  ChatRowsEvent,
  CreditBalance,
  DraftImage,
  ModelCatalogue,
  Message,
  MessagePath,
  PreviewView,
  RemoteTarget,
  QuestionAnswers,
  SettingsView,
  SlashCommand,
  StreamEvent,
  SyncView,
  DevicesView,
  JobView,
  TurnView,
} from "../lib/types";
import { composeOutgoing, restorePendingAnswers } from "@hook/chat";
import type { StreamStep } from "@hook/chat";

import { sortMetas, upsertMeta, isCodingChat } from "../lib/utils";
import { chatAvailable, connectedProvider, hookModelsAvailable, onboardingSettings, onboardingEntry, onboardingSkipKey, providerSetupSkipped, rememberProviderSkip, type OnboardingState } from "../lib/onboarding";

/** The last onboarding step this process reported: one event per step reached. */
let reportedOnboardingStep: string | null = null;

function reportOnboardingStep(step: "welcome" | "provider" | "complete") {
  if (reportedOnboardingStep === step) return;
  reportedOnboardingStep = step;
  void api.trackEvent("onboarding_step", step);
}

type StreamState = {
  /** The assistant row the thread is drawing the reply into, when known. */
  messageId: string | null;
  text: string;
  reasoning: string;
  /** Finished live steps, in order: thinking, narration, then each script. */
  steps: StreamStep[];
};

interface ChatStore {
  info: AppInfo | null;
  ready: boolean;
  /** Who is signed in. Null until the first status call finishes. */
  auth: AuthView | null;
  authBusy: boolean;
  authError: string | null;
  onboarding: OnboardingState;
  onboardingError: string | null;
  showSetupChecklist: boolean;
  prepareOnboarding: () => Promise<void>;
  finishOnboarding: (source: "import" | "manual") => Promise<void>;
  skipOnboarding: () => void;
  openProviderOnboarding: () => void;
  continueToChat: () => void;
  chats: ChatMeta[];
  activeId: string | null;
  /**
   * The loaded window of the active conversation: the newest page the backend
   * handed over, plus every row that changed here since. The ones above it are
   * read backwards with `loadBefore`; nothing reloads the whole chat.
   */
  messages: Message[];
  /** There are older rows than the ones in `messages`, still to be read. */
  hasMoreBefore: boolean;
  /** The page of history before the first message is being read right now. */
  loadingBefore: boolean;
  /**
   * How full each conversation's context window is, for the meter under the
   * thread. Kept per chat so switching back is instant; refreshed when a chat
   * opens, when a turn ends and after a fold.
   */
  contexts: Record<string, ChatContextView>;
  streams: Record<string, StreamState>;
  /**
   * What each running turn is doing, oldest label first. The store only keeps
   * the record; `TurnActivity` paces it. A chat with an entry is running even
   * while no text is arriving, which is the whole point: a tool has the floor.
   * A `null` activity event empties the labels and keeps the entry, because a
   * finished script hands the turn to the next model call.
   */
  activity: Record<string, string[]>;
  /**
   * The agent's standing description of the running turn, in its own words:
   * the script's title, then whatever `progress.note` said last. It replaces
   * the status line's `Thinking…` and lives exactly as long as the turn.
   */
  notes: Record<string, string>;
  draft: string;
  /** Pictures staged for the next message in the active chat. */
  draftImages: DraftImage[];
  /**
   * Files and folders staged for the next message: what the person pointed the
   * agent at. They belong to that message, so they go with it and never with
   * the conversation.
   */
  draftPaths: MessagePath[];
  addDraftImages: (images: DraftImage[]) => void;
  removeDraftImage: (id: string) => void;
  clearDraftImages: () => void;
  addDraftPaths: (paths: MessagePath[]) => void;
  removeDraftPath: (path: string) => void;
  clearDraftPaths: () => void;
  sidebarOpen: boolean;
  focusToken: number;
  searchToken: number;
  /** A brand new chat is being created by the first send. */
  pendingNewChat: boolean;
  agents: AgentsOverview;
  /** The page the preview panel is showing, or null when nothing is open. */
  preview: PreviewView | null;
  /** The user's choice for the right-side panel; auto-opens the first time a run shows one. */
  previewOpen: boolean;
  settings: SettingsView | null;
  /** The models Hook's service sells, with prices. Empty without an account. */
  catalogue: ModelCatalogue | null;
  /** The catalogue has been read at least once — the picker may be empty for real. */
  catalogueLoaded: boolean;
  /** What the account can spend on those models, in USD. */
  credits: CreditBalance | null;
  /** Commands the composer offers. The backend only hands them to advanced mode. */
  commands: SlashCommand[];
  /** Whether conversations may leave this computer, and why not when they may not. */
  sync: SyncView | null;
  /** The account's machines and this device's relay state. */
  devices: DevicesView | null;
  /**
   * Who is running each open chat's turn, as the relay's lease broadcasts
   * say. A chat absent from the map has no answer yet (and this machine's own
   * turn is the ordinary case).
   */
  turns: Record<string, TurnView>;
  /** Why the cached copy of a remote chat could not refresh, if it could not. */
  remoteErrors: Record<string, string>;
  /**
   * The background jobs of each chat, oldest first, as the backend's `jobs`
   * event sends them: the scripts running off the turn, finished or stopped.
   */
  jobs: Record<string, JobView[]>;
  /**
   * A Stop has been asked for and the turn has not settled yet: the stop
   * button shows a spinner for that moment instead of looking dead.
   */
  stopping: Record<string, boolean>;
  settingsOpen: boolean;
  /** The Settings page an outside link asked for ("models"), cleared when closed. */
  settingsPage: string | null;
  /** The coding agent whose transcript the inspector is showing, if any. */
  inspectAgentId: string | null;

  bootstrap: () => Promise<void>;
  /** Reload the catalogue and the balance (sign-in, Settings, a refused turn). */
  loadModels: () => Promise<void>;
  /** Answer this chat with `ref`, and remember it for the next one. */
  chooseModel: (ref: string | null) => Promise<void>;
  /** The levels the chat's model publishes; empty when its card is silent. */
  thinkingLevels: string[];
  /** Reload them for the chat (or this computer's model) now in force. */
  loadThinkingLevels: () => Promise<void>;
  /** Answer this chat at `level`, and start the next one there. */
  chooseThinking: (level: string | null) => Promise<void>;
  /** Add one of the user's own model endpoints, or change one that is here. */
  saveProvider: (input: {
    id?: string | null;
    name: string;
    baseUrl: string;
    apiKey?: string;
    model: string;
    models?: string[];
  }) => Promise<void>;
  deleteProvider: (id: string) => Promise<void>;
  signIn: () => Promise<void>;
  cancelSignIn: () => Promise<void>;
  signOut: () => Promise<void>;
  /**
   * This computer's own answer: use Hook without an account (`true`), or go
   * back to the login screen (`false`). It is not a sign-in — nothing is
   * created, and no call is made — which is the point.
   */
  useLocally: (local: boolean) => Promise<void>;
  refreshAuth: () => Promise<void>;
  select: (id: string | null) => Promise<void>;
  newChat: () => void;
  /**
   * Start a coding-agent conversation: pick a folder, then talk to the engine
   * in it. Advanced mode only; the backend refuses otherwise.
   */
  newCodingChat: () => Promise<void>;
  /** Start a direct coding chat on another machine, in one of its projects. */
  newRemoteCodingChat: (deviceId: string, target: RemoteTarget) => Promise<void>;
  /** Point a coding chat at another folder (a moved or renamed project). */
  changeCodingFolder: (id: string) => Promise<void>;
  send: (text: string) => Promise<void>;
  stop: () => Promise<void>;
  regenerate: () => Promise<void>;
  /** Resume an interrupted reply from the last round it finished. */
  continueTurn: () => Promise<void>;
  edit: (messageId: string, text: string) => Promise<void>;
  /** Answer a question the agent is parked on. The turn carries on by itself. */
  answerQuestion: (messageId: string, answers: QuestionAnswers) => Promise<void>;
  /** Skip the questions: the agent decides and carries on. */
  declineQuestion: (messageId: string) => Promise<void>;
  rename: (id: string, title: string) => Promise<void>;
  togglePin: (id: string) => Promise<void>;
  remove: (id: string) => Promise<void>;
  restore: (id: string) => Promise<void>;
  setDraft: (value: string) => void;
  focusComposer: () => void;
  toggleSidebar: () => void;
  togglePreview: () => void;
  setPreviewOpen: (open: boolean) => void;
  requestSearch: () => void;
  openSettings: (page?: string) => Promise<void>;
  closeSettings: () => void;
  refreshSettings: () => Promise<void>;
  setAdvancedMode: (enabled: boolean) => Promise<void>;
  /** How long conversations are folded, on every device that signs in. */
  setCompaction: (
    auto: boolean,
    atPercent: number,
    selfCompact: boolean,
  ) => Promise<void>;
  /** This product's palette; it applies at once and is then saved. */
  setTheme: (theme: "light" | "dark") => Promise<void>;
  /** Share anonymous usage analytics, or stop this product sending them. */
  setAnalyticsEnabled: (enabled: boolean) => Promise<void>;
  /** Turn the account-wide cloud sync on or off. Every account may. */
  setCloudSync: (enabled: boolean) => Promise<void>;
  /** Re-read whether data is moving; Settings polls it while open. */
  refreshSync: () => Promise<void>;
  /** Re-read the machines list (the relay pushes it too). */
  refreshDevices: () => Promise<void>;
  renameDevice: (id: string, name: string) => Promise<void>;
  setDeviceRemote: (id: string, allowed: boolean) => Promise<void>;
  removeDevice: (id: string) => Promise<void>;
  /** Save this product's own model endpoint and key. Throws with a readable reason. */
  saveCustomProvider: (baseUrl: string, apiKey: string, model: string) => Promise<void>;
  clearCustomProvider: () => Promise<void>;
  /** Open or close the read-only coding-agent inspector. */
  inspectAgent: (id: string | null) => void;
  /** Reload the sidebar after something wrote chats outside a turn. */
  refreshChats: () => Promise<void>;
  /** Read the page of history before the first message on screen. */
  loadBefore: () => Promise<void>;
  /** Re-read how full the active conversation's context window is. */
  refreshContext: (chatId: string) => Promise<void>;
  chooseProjectsDir: () => Promise<void>;
  /** Remove a project from this computer and from the account. The folder goes
   * to the trash for seven days, so a mistake can be undone. */
  deleteProject: (id: string) => Promise<void>;
  /** Put a project from the trash back. Throws when it is no longer there. */
  restoreProject: (id: string) => Promise<void>;
  /** Stop every coding agent working in the active chat, right now. */
  stopChatAgents: () => Promise<void>;
  /** Re-read a chat's background jobs (switching to it, after a turn). */
  refreshJobs: (chatId: string) => Promise<void>;
  /** Stop one running background job. */
  stopJob: (jobId: string) => Promise<void>;
  /** Stop every running background job of the active chat. */
  stopAllJobs: () => Promise<void>;
}

function textOf(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return "Something went wrong.";
}

/** Keep a cached chat's local identity when its owner sends an event. The
 * host's meta names its own folder and session; neither exists here. */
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

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}

/**
 * How many rows one scroll up the history asks for. The thread stops asking
 * near the top, and a reader who scrolls to the start of a long chat does it
 * a page at a time.
 */
const BEFORE_PAGE = 40;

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

/**
 * The window on screen after a hook://chat-rows event: only the rows that
 * changed, merged in by id. Without `order` the rows replace what they match
 * and new ones go to the end in the order they came. With it, the chat's whole
 * order is the truth: the rows on screen it names stand in that order (and the
 * ones this window has not loaded are simply not here), whatever it does not
 * name follows at the end — an optimistic row the backend has not stored yet —
 * and the first row differing from the order's first says there is history
 * above.
 */
function applyRows(
  messages: Message[],
  event: ChatRowsEvent,
): { messages: Message[]; hasMoreBefore?: boolean } {
  const byId = new Map(messages.map((message) => [message.id, message]));
  for (const id of event.removed ?? []) byId.delete(id);
  for (const row of event.rows ?? []) byId.set(row.id, row);
  if (event.order) {
    const order = event.order;
    const placed = new Set(order);
    const next = order
      .map((id) => byId.get(id))
      .filter((message): message is Message => message !== undefined);
    for (const message of messages) {
      if (placed.has(message.id)) continue;
      const row = byId.get(message.id);
      if (row) next.push(row);
    }
    return {
      messages: next,
      hasMoreBefore: next.length > 0 && order[0] !== next[0].id,
    };
  }
  const next: Message[] = [];
  const seen = new Set<string>();
  for (const message of messages) {
    const row = byId.get(message.id);
    // A row that went is dropped; one that stayed is its newest copy.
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

/**
 * The live block of a turn this window did not see start. The turn's `started`
 * is sent once, when it begins, so a window opened mid-turn never receives it:
 * the first note, thought, word or script to reach the window opens the block
 * itself. It attaches to the row the thread is drawing the reply into — found
 * in the active chat's messages, the only conversation whose messages this
 * store keeps — and starts from what that row already carries: the deltas that
 * arrive from here on continue the saved text instead of replacing it.
 */
function openStream(
  state: Pick<ChatStore, "activeId" | "messages">,
  chatId: string,
): StreamState {
  const streaming =
    state.activeId === chatId
      ? [...state.messages]
          .reverse()
          .find(
            (message) => message.role === "assistant" && message.status === "streaming",
          )
      : undefined;
  return {
    messageId: streaming?.id ?? null,
    text: streaming?.content ?? "",
    reasoning: streaming?.reasoning ?? "",
    steps: [],
  };
}

/**
 * A turn the relay says is over without this window having seen its `done`:
 * a row it left `streaming` is a reply cut off mid-round — what Continue
 * resumes — not a live stream, so the thread stops drawing it as running.
 */
function interrupted(messages: Message[]): Message[] {
  return messages.some((message) => message.status === "streaming")
    ? messages.map((message) =>
        message.status === "streaming" ? { ...message, status: "interrupted" } : message,
      )
    : messages;
}

let deltaQueue: Record<string, string> = {};
let reasoningQueue: Record<string, string> = {};
/** The chats the relay has answered for: whether a lease is held and by whom. */
const turnAnswered = new Set<string>();
let rafId = 0;
let booting = false;
let unsubscribe: (() => void) | null = null;
let unsubscribeAuth: (() => void) | null = null;
let unsubscribeSync: (() => void) | null = null;
let unsubscribeDevices: (() => void) | null = null;
let unsubscribeRows: (() => void) | null = null;

export const useChatStore = create<ChatStore>((set, get) => {
  let authGeneration = 0;
  /**
   * The row of a send that is on its way to the backend, until the call has
   * answered. A message into a new chat makes the chat there, and the row
   * event for it can arrive before the call answers with the chat's id: the
   * row is how this window knows that chat is the one it is making.
   */
  let pendingRow: string | null = null;
  /**
   * The chat a window is opening right now, and the rows that landed for it
   * while the open was on its way. They are newer than the window the open
   * answers with, so they are applied on top of it instead of being lost.
   */
  let opening: { id: string; rows: ChatRowsEvent[] } | null = null;
  /** Load everything that belongs to the signed-in window. */
  const loadWorkspace = async (current: () => boolean) => {
    const [info, chats, agents, preview, settings, sync, devices, commands] =
      await Promise.all([
        api.appInfo(),
        api.listChats(),
        api.agentsOverview(),
        api.previewState(),
        api.getSettings(),
        api.syncStatus(),
        api.devices(),
        api.slashCommands(),
      ]);
    if (!current()) return;
    applyTheme(settings.theme);
    set({
      commands,
      info,
      chats: sortMetas(chats),
      ready: true,
      agents,
      preview,
      previewOpen: Boolean(preview?.active),
      // Loaded at boot so advanced mode (and the projects folder) survives a
      // restart instead of waiting for Settings to be opened.
      settings,
      // The sidebar draws the "not synced" mark from this, so it is read once
      // per window rather than polling from Settings.
      sync,
      devices,
    });
  };

  const clearWorkspace = () => {
    authGeneration += 1;
    turnAnswered.clear();
    set({
      ready: false,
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
      jobs: {},
      stopping: {},
      draft: "",
      draftImages: [],
      draftPaths: [],
      pendingNewChat: false,
      agents: { working: 0, live: 0, agents: [] },
      preview: null,
      previewOpen: false,
      settings: null,
      catalogue: null,
      catalogueLoaded: false,
      credits: null,
      commands: [],
      thinkingLevels: [],
      sync: null,
      turns: {},
      settingsOpen: false,
      settingsPage: null,
      inspectAgentId: null,
    });
  };

  const dismissSetupChecklist = () => {
    const { auth, showSetupChecklist } = get();
    if (!auth || !showSetupChecklist) return;
    rememberProviderSkip(onboardingSkipKey("chat", auth), false);
    set({ onboarding: "complete", showSetupChecklist: false });
  };

  const handleAuth = (view: AuthView) => {
    const previous = get().auth;
    const wasActive = Boolean(previous?.signedIn || previous?.local);
    set({
      auth: view,
      authBusy: view.state === "pending",
      authError: view.message,
    });
    if (view.message && view.state !== "signed_out") toast.error(view.message);
    // A computer with no account has no workspace to read: Workspace lives on
    // the account, so its half of the window stays empty.
    if (!view.signedIn && !view.local) {
      clearWorkspace();
      reportOnboardingStep("welcome");
      return;
    }
    if (!wasActive || previous?.signedIn !== view.signedIn || previous?.email !== view.email) {
      clearWorkspace();
      // Signed in: the catalogue and the balance are readable now, and a
      // signed-out window showed none of Hook's models. The previous
      // account's catalogue is not this one's.
      set({ catalogue: null, catalogueLoaded: false });
      void get().loadModels();
      void get().prepareOnboarding();
      return;
    }
    // A plan change or the sync switch moving in another product arrives as an
    // auth view. The settings and the sidebar both depend on it.
    void get().refreshSettings();
    void get().refreshSync();
  };

  /** Open a chat's live block when a frame arrives for a turn this window did not see start. */
  const openLiveBlock = (chatId: string) => {
    if (get().streams[chatId]) return;
    set((state) => ({
      streams: { ...state.streams, [chatId]: openStream(state, chatId) },
    }));
  };

  const flushDeltas = () => {
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      const queued = deltaQueue;
      const reasoning = reasoningQueue;
      deltaQueue = {};
      reasoningQueue = {};
      set((state) => {
        const streams = { ...state.streams };
        let touched = false;
        for (const [chatId, text] of Object.entries(queued)) {
          const prev = streams[chatId];
          if (!prev) continue;
          streams[chatId] = {
            ...prev,
            text: prev.text + text,
          };
          touched = true;
        }
        for (const [chatId, text] of Object.entries(reasoning)) {
          const prev = streams[chatId];
          if (!prev) continue;
          streams[chatId] = {
            ...prev,
            reasoning: prev.reasoning + text,
          };
          touched = true;
        }
        return touched ? { streams } : {};
      });
    });
  };

  /**
   * The persisted rows of a chat changed (hook://chat-rows). Everything that
   * is written down arrives here — a turn's rows, a steered message, a
   * question card, a fold, a rename, a delta from another device, the window
   * of a chat opened before its rows were here. The open chat is updated in
   * place, never reloaded whole; any chat's meta keeps the list in step.
   */
  const handleRows = (event: ChatRowsEvent) => {
    const chatId = event.chatId;
    // Rows that land while this chat is being opened are newer than the window
    // the open will answer with: they wait for it and go on top of it.
    if (opening?.id === chatId) {
      opening.rows.push(event);
      return;
    }
    set((state) => {
      const known = state.chats.find((chat) => chat.id === chatId);
      const chats = event.meta
        ? upsertMeta(state.chats, cachedMeta(event.meta, known))
        : state.chats;
      // The open chat follows its rows; so does the chat a send is making,
      // whose id this window has not been told yet (the message row arrives
      // before send_message answers with it).
      const open = state.activeId === chatId;
      const adopting =
        state.activeId === null &&
        pendingRow !== null &&
        (event.rows.some((row) => row.id === pendingRow) ||
          Boolean(event.order?.includes(pendingRow)));
      // A round that wrote its rows streams its next answer into a fresh
      // placeholder: the live block follows the row it is drawing into and
      // starts empty, so what settled into the rows above is not drawn twice.
      // This holds for a chat that is not on screen too — its turn runs all
      // the same, and the block is drawn the moment the reader opens it.
      const live = state.streams[chatId];
      const fresh = live
        ? event.rows.find(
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
              steps: [],
            },
          }
        : state.streams;
      if (!open && !adopting) {
        return {
          ...(chats === state.chats ? {} : { chats }),
          ...(fresh ? { streams } : {}),
        };
      }
      // A meta-only event (a rename, a pin) changes no row: the window stays.
      const touched =
        event.rows.length > 0 ||
        event.removed.length > 0 ||
        event.order !== undefined;
      if (!touched) return { chats, streams };
      const merged = applyRows(state.messages, event);
      return {
        chats,
        streams,
        messages: merged.messages,
        ...(merged.hasMoreBefore !== undefined
          ? { hasMoreBefore: merged.hasMoreBefore }
          : {}),
        ...(adopting
          ? { activeId: chatId, pendingNewChat: false }
          : {}),
      };
    });
  };

  const handleEvent = (chatId: string, event: StreamEvent) => {
    switch (event.kind) {
      case "started": {
        set((state) => {
          const shows = state.activeId === chatId || state.pendingNewChat;
          // A started event can announce a rewrite of the same running turn
          // (the agent folded its own context), or the start of the turn a
          // window opened in the middle of: the rows came first as
          // hook://chat-rows, so a live block that is already open — anchored
          // to a row of this turn — keeps what it has streamed instead of
          // starting over. Only a turn with no block yet opens one here.
          const placeholder =
            state.activeId === chatId ? streamingRow(state.messages) : null;
          const live = state.streams[chatId];
          return {
            chats: upsertMeta(
              state.chats,
              cachedMeta(
                event.meta,
                state.chats.find((chat) => chat.id === chatId),
              ),
            ),
            // A new turn opens the activity line with "Thinking"; the next
            // model call of the same turn leaves what is already queued. A
            // note cannot outlive the turn it described.
            activity: state.activity[chatId]
              ? state.activity
              : { ...state.activity, [chatId]: [] },
            notes: state.activity[chatId] ? state.notes : without(state.notes, chatId),
            // The turn's rows — its placeholder, its frame — arrived as
            // hook://chat-rows; this only announces the turn and opens its
            // live block, which every delta then draws into.
            streams: live?.messageId
              ? state.streams
              : {
                  ...state.streams,
                  [chatId]: {
                    messageId: placeholder,
                    text: live?.text ?? "",
                    reasoning: live?.reasoning ?? "",
                    steps: live?.steps ?? [],
                  },
                },
            ...(shows ? { activeId: chatId, pendingNewChat: false } : {}),
          };
        });
        break;
      }
      case "activity": {
        const label = event.label;
        set((state) => {
          const activity = { ...state.activity };
          if (label === null) {
            // A script that finished hands the turn to the next model call.
            // The labels go; the turn, and the note it is carrying, stay.
            if (activity[chatId]) activity[chatId] = [];
          } else {
            activity[chatId] = [...(activity[chatId] ?? []), label];
          }
          return { activity };
        });
        break;
      }
      case "note": {
        const text = event.text;
        set((state) => {
          if (text === null) {
            // The turn is over: the note does not outlive it.
            const activity = { ...state.activity };
            delete activity[chatId];
            return { activity, notes: without(state.notes, chatId) };
          }
          return {
            // A note is proof of a running turn even before a label arrives.
            // A window opened mid-turn opens its live block with it too.
            activity: state.activity[chatId]
              ? state.activity
              : { ...state.activity, [chatId]: [] },
            notes: { ...state.notes, [chatId]: text },
            streams: state.streams[chatId]
              ? state.streams
              : { ...state.streams, [chatId]: openStream(state, chatId) },
          };
        });
        break;
      }
      case "title": {
        // The agent named the conversation in the middle of its turn. The
        // sidebar and the header show the new name now; `done` carries the
        // same meta again when the turn settles.
        set((state) => ({
          chats: sortMetas(
            state.chats.map((chat) =>
              chat.id === chatId
                ? { ...chat, title: event.title, updatedAt: event.updatedAt }
                : chat,
            ),
          ),
        }));
        break;
      }
      case "question": {
        // One question card: the agent asked it, or its card changed state
        // (answered, skipped, no longer answerable). It arrives as the one row
        // rather than inside a whole-conversation `done`, so the card shows the
        // moment it is asked however big the chat is, and it lands after the
        // turn's live block — under the work that asked, not above it.
        const row = event.message;
        set((state) => {
          if (state.activeId !== chatId) return {};
          const known = state.messages.some((message) => message.id === row.id);
          return {
            messages: known
              ? state.messages.map((message) =>
                  message.id === row.id ? row : message,
                )
              : [...state.messages, row],
          };
        });
        break;
      }
      case "reasoning": {
        // A window opened mid-turn never saw `started`: its first reasoning
        // frame opens the live block.
        openLiveBlock(chatId);
        reasoningQueue[chatId] = (reasoningQueue[chatId] ?? "") + event.text;
        flushDeltas();
        break;
      }
      case "delta": {
        openLiveBlock(chatId);
        deltaQueue[chatId] = (deltaQueue[chatId] ?? "") + event.text;
        flushDeltas();
        break;
      }
      case "tool": {
        // The model's thinking for this round finished when it asked for the
        // script. Freeze it, and any narration it wrote, before the tool card,
        // so the next round's thinking appears after the code instead of
        // growing the block above it. Pending deltas are flushed first: they
        // were queued for the next animation frame and belong to this round.
        const pendingText = deltaQueue[chatId] ?? "";
        const pendingReasoning = reasoningQueue[chatId] ?? "";
        delete deltaQueue[chatId];
        delete reasoningQueue[chatId];
        set((state) => {
          const prev = state.streams[chatId] ?? openStream(state, chatId);
          const text = prev.text + pendingText;
          const reasoning = prev.reasoning + pendingReasoning;
          const steps = [
            ...prev.steps,
            ...(reasoning.trim()
              ? [{ kind: "reasoning" as const, text: reasoning }]
              : []),
            ...(text.trim() ? [{ kind: "text" as const, text }] : []),
            {
              kind: "tool" as const,
              id: event.id,
              name: event.name,
              arguments: event.arguments,
              machine: event.machine,
              running: true,
            },
          ];
          return {
            streams: {
              ...state.streams,
              [chatId]: { ...prev, text: "", reasoning: "", steps },
            },
          };
        });
        break;
      }
      case "toolDone": {
        set((state) => {
          const prev = state.streams[chatId] ?? openStream(state, chatId);
          const steps = prev.steps.map((step) =>
            step.kind === "tool" && step.id === event.id
              ? {
                  ...step,
                  output: event.output,
                  isError: event.isError,
                  running: false,
                }
              : step,
          );
          return { streams: { ...state.streams, [chatId]: { ...prev, steps } } };
        });
        break;
      }
      case "jobs": {
        // The chat's background jobs changed: one started, finished or was
        // stopped. The backend sends the whole list, oldest first.
        set((state) => ({
          jobs: { ...state.jobs, [chatId]: event.jobs },
        }));
        break;
      }
      case "context": {
        // The live context meter of a running turn: the backend pushes the
        // estimate as the model writes, so the bar fills before the reply ends.
        set((state) => ({
          contexts: {
            ...state.contexts,
            [chatId]: {
              usedTokens: event.usedTokens,
              windowTokens: event.windowTokens,
              thresholdPercent: event.thresholdPercent,
              auto: event.auto,
            },
          },
        }));
        break;
      }
      case "done": {
        set((state) => {
          // A turn's done is sent for more than the end of its reply: every
          // model call or checkpoint, a question card shown or answered, a
          // picture made mid-turn. `running` says whether a reply is still
          // streaming into the chat; the rows it settled arrived before this
          // as hook://chat-rows, so there is nothing here to settle or merge.
          const streams = { ...state.streams };
          const activity = { ...state.activity };
          if (!event.running) {
            delete streams[chatId];
            delete activity[chatId];
          }
          return {
            streams,
            activity,
            notes: event.running ? state.notes : without(state.notes, chatId),
            stopping: event.running ? state.stopping : without(state.stopping, chatId),
            chats: upsertMeta(
              state.chats,
              cachedMeta(
                event.meta,
                state.chats.find((chat) => chat.id === chatId),
              ),
            ),
          };
        });
        // A finished turn is when the context grew (or was folded): re-read the
        // meter for a chat that is on screen.
        if (!event.running && get().activeId === chatId) void refreshContext(chatId);
        break;
      }
      case "error": {
        const active = get().activeId === chatId;
        set((state) => {
          const streams = { ...state.streams };
          delete streams[chatId];
          const activity = { ...state.activity };
          delete activity[chatId];
          return {
            streams,
            activity,
            notes: without(state.notes, chatId),
            stopping: without(state.stopping, chatId),
            chats: upsertMeta(
              state.chats,
              cachedMeta(
                event.meta,
                state.chats.find((chat) => chat.id === chatId),
              ),
            ),
          };
        });
        if (active) void refreshContext(chatId);
        // A reply that was streaming carries the error on its own row, which
        // the backend wrote before it sent this. A turn that failed before it
        // wrote one — a hand-off to the machine that owns the chat, a start
        // that never ran — has nothing on screen to say it, so it is said here.
        const inline = active
          ? get().messages.some(
              (message) =>
                message.status === "error" && message.error === event.message,
            )
          : false;
        if (!inline) toast.error(event.message, { duration: 6000 });
        break;
      }
    }
  };

  /**
   * Re-read a chat's background jobs (the jobs event keeps them live).
   *
   * `null` means this process cannot say: no job lives here and no live lease
   * names the process running the chat's turn, so the list the `jobs` events
   * brought is kept rather than wiped with this process's empty board. A read
   * that fails keeps it too.
   */
  const refreshJobs = async (chatId: string) => {
    try {
      const jobs = await api.listJobs(chatId);
      if (jobs === null) return;
      set((state) => ({ jobs: { ...state.jobs, [chatId]: jobs } }));
    } catch {
      // The jobs event will bring the list when something changes.
    }
  };

  /** Re-read how full one conversation's context window is. */
  const refreshContext = async (chatId: string) => {
    try {
      const context = await api.chatContext(chatId);
      set((state) => ({
        contexts: { ...state.contexts, [chatId]: context },
      }));
    } catch {
      // A meter is an aid, not a promise: a read that fails leaves the last
      // figure (or no meter at all) rather than an error in the conversation.
    }
  };

  return {
    info: null,
    ready: false,
    auth: null,
    authBusy: false,
    authError: null,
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
    jobs: {},
    stopping: {},
    draft: "",
    draftImages: [],
    draftPaths: [],
    sidebarOpen: true,
    focusToken: 0,
    searchToken: 0,
    pendingNewChat: false,
    agents: { working: 0, live: 0, agents: [] },
    preview: null,
    previewOpen: false,
    settings: null,
    catalogue: null,
    catalogueLoaded: false,
    credits: null,
    commands: [],
    thinkingLevels: [],
    sync: null,
    devices: null,
    turns: {},
    remoteErrors: {},
    settingsOpen: false,
    settingsPage: null,
    inspectAgentId: null,

    prepareOnboarding: async () => {
      const auth = get().auth;
      if (!auth?.signedIn && !auth?.local) return;
      const generation = ++authGeneration;
      const current = () => generation === authGeneration;
      set({ onboarding: "loading", onboardingError: null });
      try {
        await loadWorkspace(current);
        if (!current()) return;
        const local = get().settings;
        if (!local) throw new Error("Could not load your settings. Please try again.");
        let settings = await onboardingSettings(auth, local, api.onboardingSettings);
        if (!current()) return;
        const provider = connectedProvider(settings);
        if (provider && !settings.model) {
          settings = await api.setModel(`${provider.id}/${provider.model}`);
          if (!current()) return;
        }
        // Hook's own models (prepaid credits) can answer without a personal
        // provider, so setup is complete for an account that has them.
        let hookModels = false;
        if (!provider) {
          const catalogue = await api.modelCatalogue().catch(() => null);
          if (!current()) return;
          hookModels = hookModelsAvailable(catalogue);
        }
        const skipped = providerSetupSkipped(onboardingSkipKey("chat", auth));
        const onboarding = onboardingEntry(settings, skipped, hookModels);
        set({ settings, onboarding, showSetupChecklist: skipped });
        if (onboarding === "complete" || onboarding === "provider") reportOnboardingStep(onboarding);
      } catch (error) {
        if (current()) set({ onboarding: "error", onboardingError: textOf(error) });
      }
    },

    skipOnboarding: () => {
      const auth = get().auth;
      if (!auth?.signedIn && !auth?.local) return;
      rememberProviderSkip(onboardingSkipKey("chat", auth), true);
      set({ onboarding: "skipped", onboardingError: null, showSetupChecklist: true });
    },

    openProviderOnboarding: () => {
      set({ onboarding: "provider", onboardingError: null, settingsOpen: false });
      reportOnboardingStep("provider");
    },

    finishOnboarding: async (source) => {
      const generation = authGeneration;
      const provider = connectedProvider(get().settings);
      if (!provider) throw new Error("Connect a provider to continue.");
      // Make the connected provider the next chat's default, even if an older
      // Hook model was selected before setup.
      const settings = await api.setModel(`${provider.id}/${provider.model}`);
      if (generation !== authGeneration || get().onboarding !== "provider") return;
      set({ settings, onboarding: "complete", onboardingError: null });
      if (source === "import") {
        dismissSetupChecklist();
        get().focusComposer();
      }
      reportOnboardingStep("complete");
    },

    continueToChat: () => {
      const { auth, settings, catalogue, activeId, showSetupChecklist } = get();
      if ((!auth?.signedIn && !auth?.local) || activeId || !showSetupChecklist || !chatAvailable(settings, catalogue)) return;
      dismissSetupChecklist();
      get().focusComposer();
    },

    bootstrap: async () => {
      if (booting) return;
      booting = true;

      // The catalogue and the balance are one read each, and the picker is in
      // the composer from the first frame.
      void get().loadModels();

      unsubscribe?.();
      unsubscribe = onChatEvent(handleEvent);
      unsubscribeRows?.();
      unsubscribeRows = onChatRowsEvent(handleRows);
      unsubscribeAuth?.();
      unsubscribeAuth = onAuthEvent(handleAuth);
      unsubscribeSync?.();
      unsubscribeSync = onSyncEvent((event) => {
        // Projects and the personal endpoint both live in the settings view.
        if (event.projects || event.settings) void get().refreshSettings();
        // A cycle that finished says something about whether data is moving.
        void get().refreshSync();
        // The list is metas only. A chat's rows arrive as hook://chat-rows —
        // the backend pulls the delta for the chat on screen — so nothing
        // here reloads a conversation.
        if (!event.chats) return;
        void api
          .listChats()
          .then((chats) => set({ chats: sortMetas(chats) }))
          .catch(() => {});
      });
      // Returning to the window is a good moment to catch up: the other
      // computer may have written while this one was in the background.
      window.addEventListener("focus", () => {
        // A quota reset, a plan change or a switch flipped elsewhere is cheapest
        // to notice here: the account view carries all three. A computer with
        // no account has no server to ask, so it asks nothing.
        if (get().auth?.local) return;
        void get().refreshAuth();
        void api.syncNow();
      });
      unsubscribeDevices?.();
      unsubscribeDevices = onDevicesEvent((view) => set({ devices: view }));
      onTurnEvent((turn) => {
        turnAnswered.add(turn.chatId);
        set((state) => {
          const turns = { ...state.turns };
          // The thread only needs the one answer; when nobody holds the lease
          // the chat goes back to the ordinary local look.
          if (!turn.ownerDevice || turn.mine) delete turns[turn.chatId];
          else turns[turn.chatId] = turn;
          // No machine holds a live lease, so no turn is running: the activity
          // line, its note and the live block belonged to a turn that is over.
          // A `done` that never reached this window (a chat too big for the
          // relay's mirror, or a process that went away) would otherwise leave
          // them standing, and a Stop waiting on a turn that ended elsewhere
          // would spin for good.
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
            stopping: without(state.stopping, turn.chatId),
            ...(state.activeId === turn.chatId
              ? { messages: interrupted(state.messages) }
              : {}),
          };
        });
      });
      onAgentsEvent((overview) => set({ agents: overview }));
      onPreviewEvent((preview) => {
        if (!preview.active) {
          set({ preview: null, previewOpen: false });
          return;
        }
        set((state) => ({
          preview,
          // Only the first show in a run opens the panel; later page switches,
          // refreshes and the run settling leave the user's choice alone.
          previewOpen: preview.open ? true : state.previewOpen,
        }));
      });

      try {
        const auth = await api.authStatus();
        set({ auth, authBusy: auth.state === "pending" });
        if (!auth.signedIn && !auth.local) {
          set({ ready: true });
          reportOnboardingStep("welcome");
          return;
        }
        await get().prepareOnboarding();

        // Design-time deep link used by the browser preview only.
        const params = new URLSearchParams(window.location.search);
        const demoChat = params.get("chat");
        if (demoChat) await get().select(demoChat);
        const demoText = params.get("send");
        if (demoText) await get().send(demoText);

        // A cached login may have been revoked while Hook was closed.
        if (auth.signedIn) void get().refreshAuth();
      } catch (error) {
        const message = textOf(error);
        if (get().auth?.signedIn || get().auth?.local) {
          // The account is fine (or there is none to be wrong): a command
          // failed. Keep the window usable and let the user retry rather than
          // showing a login screen that is not the problem.
          set({ ready: true });
        } else {
          set({
            ready: true,
            auth: {
              signedIn: false,
              state: "signed_out",
              email: null,
              name: null,
              userCode: null,
              verificationUrl: null,
              message,
              plan: null,
              cloudSync: null,
              local: false,
            },
            authError: message,
          });
        }
        toast.error(message);
      }
    },

    signIn: async () => {
      if (get().authBusy) return;
      set({ authBusy: true, authError: null });
      try {
        const auth = await api.authLogin();
        handleAuth(auth);
      } catch (error) {
        const message = textOf(error);
        set({ authBusy: false, authError: message });
        toast.error(message);
      }
    },

    cancelSignIn: async () => {
      try {
        const auth = await api.authCancelLogin();
        set({ auth, authBusy: false, authError: null });
      } catch (error) {
        toast.error(textOf(error));
      }
    },

    signOut: async () => {
      set({ authBusy: true });
      try {
        const auth = await api.authLogout();
        handleAuth(auth);
      } catch (error) {
        toast.error(textOf(error));
      } finally {
        set({ authBusy: false });
      }
    },

    useLocally: async (local) => {
      set({ authBusy: true, authError: null });
      try {
        const auth = await api.authUseLocally(local);
        handleAuth(auth);
      } catch (error) {
        toast.error(textOf(error));
      } finally {
        set({ authBusy: false });
      }
    },

    refreshAuth: async () => {
      try {
        const auth = await api.authRefresh();
        handleAuth(auth);
      } catch (error) {
        // A network blip should not hide a working cached session.
        toast.error(textOf(error));
      }
    },

    newRemoteCodingChat: async (deviceId, target) => {
      if (!get().auth?.signedIn) {
        toast.error("Sign in to Hook to start a coding agent.");
        return;
      }
      try {
        const meta = await api.createRemoteCodingChat(deviceId, target);
        set((state) => ({
          chats: upsertMeta(state.chats, meta),
          activeId: meta.id,
          messages: [],
          hasMoreBefore: false,
          loadingBefore: false,
          draft: "",
          draftImages: [],
          draftPaths: [],
          inspectAgentId: null,
          remoteErrors: without(state.remoteErrors, meta.id),
          focusToken: state.focusToken + 1,
        }));
        void api.subscribeChat(meta.id);
      } catch (error) {
        toast.error(textOf(error));
        throw error;
      }
    },
    select: async (id) => {
      if (get().activeId === id) return;
      const previous = get().activeId;
      if (previous && previous !== id) void api.unsubscribeChat(previous);
      if (id === null) {
        set({
          activeId: null,
          messages: [],
          hasMoreBefore: false,
          loadingBefore: false,
          inspectAgentId: null,
        });
        return;
      }
      // The chat becomes the active one at once, with the newest page still on
      // its way: live events for it can come from another machine, and the
      // relay keeps the subscription across a reconnect and drops it when the
      // chat is left.
      void api.subscribeChat(id);
      opening = { id, rows: [] };
      set((state) => ({
        activeId: id,
        messages: [],
        hasMoreBefore: false,
        loadingBefore: false,
        // Moving to another chat ends the inspection. A finished run only
        // stays in the sidebar tree while the user is still looking at it.
        inspectAgentId: null,
        remoteErrors: without(state.remoteErrors, id),
      }));
      try {
        // Opening reads the newest page of rows this machine holds — never the
        // whole chat — and wakes the backend to bring it up to date: what
        // changed follows as hook://chat-rows, what is older is loadBefore.
        const view = await api.openChat(id);
        const buffered = opening?.id === id ? opening.rows : [];
        if (opening?.id === id) opening = null;
        // The reader moved on to another chat while this one was opening.
        if (get().activeId !== id) return;
        // Coding agents are part of the advanced view. The list already hides
        // them; this is the other half, for anything that still asks by name
        // (`?chat=`, a stale shortcut).
        if (isCodingChat(view.meta) && !get().settings?.advancedMode) {
          toast.error("Turn on advanced mode to open a coding agent.");
          void api.unsubscribeChat(id);
          set({ activeId: null, messages: [] });
          return;
        }
        set((state) => ({
          messages: view.messages,
          hasMoreBefore: view.hasMoreBefore,
          loadingBefore: false,
          chats: upsertMeta(state.chats, view.meta),
        }));
        // Rows that changed while the chat was opening are newer than the
        // window it answered with: they go on top of it, in the order the
        // backend sent them.
        for (const event of buffered) handleRows(event);
        void refreshContext(id);
        void get().refreshJobs(id);
      } catch (error) {
        if (opening?.id === id) opening = null;
        if (get().activeId === id) {
          void api.unsubscribeChat(id);
          set({
            activeId: null,
            messages: [],
            hasMoreBefore: false,
            loadingBefore: false,
            inspectAgentId: null,
          });
        }
        toast.error(textOf(error));
      }
    },

    newChat: () =>
      set((state) => ({
        activeId: null,
        messages: [],
        hasMoreBefore: false,
        loadingBefore: false,
        draft: "",
        inspectAgentId: null,
        focusToken: state.focusToken + 1,
      })),

    newCodingChat: async () => {
      if (!get().auth?.signedIn && !get().auth?.local) {
        toast.error("Add a model provider in Settings to start a coding agent.");
        return;
      }
      const folder = await api.pickFolder("Choose a folder for the coding agent");
      if (!folder) return;
      try {
        const meta = await api.createCodingChat(folder);
        set((state) => ({
          chats: upsertMeta(state.chats, meta),
          activeId: meta.id,
          messages: [],
          hasMoreBefore: false,
          loadingBefore: false,
          draft: "",
          draftImages: [],
          draftPaths: [],
          inspectAgentId: null,
          focusToken: state.focusToken + 1,
        }));
      } catch (error) {
        toast.error(textOf(error));
      }
    },

    changeCodingFolder: async (id) => {
      const chat = get().chats.find((entry) => entry.id === id);
      if (!isCodingChat(chat)) return;
      const folder = await api.pickFolder("Choose a folder for the coding agent");
      if (!folder) return;
      try {
        const meta = await api.setCodingChatFolder(id, folder);
        set((state) => ({ chats: upsertMeta(state.chats, meta) }));
      } catch (error) {
        toast.error(textOf(error));
      }
    },

    send: async (text) => {
      const state = get();
      const generation = authGeneration;
      if (!chatAvailable(state.settings, state.catalogue)) return;
      if (!get().auth?.signedIn && !get().auth?.local) {
        toast.error("Add a model provider in Settings to send messages.");
        return;
      }
      const { activeId } = get();
      // A coding agent's conversation accepts a message while it is working:
      // that message steers the run instead of waiting for it.
      const chat = get().chats.find((chat) => chat.id === activeId);
      const coding = isCodingChat(chat);
      const typed = text.trim();
      // A coding agent that runs on this computer takes pictures like any other
      // conversation; a cached copy's engine is on another machine.
      const images = coding && chat?.remote ? [] : get().draftImages;
      const paths = get().draftPaths;
      // Answers picked on the last turn's questions ride with this message, or
      // are the message when nothing was typed.
      const questionKey = activeId ?? "new";
      const { text: composed, taken } = composeOutgoing(questionKey, typed);
      const trimmed = composed.trim();
      if (!trimmed && images.length === 0 && paths.length === 0) {
        restorePendingAnswers(questionKey, taken);
        return;
      }
      // The row is made here and now, with an id of its own: what the person
      // presses send on is the row the backend stores and the turn answers, so
      // nothing is swapped out when the window catches up with it.
      const row: Message = {
        id: crypto.randomUUID(),
        role: "user",
        content: trimmed,
        createdAt: Date.now(),
        status: "complete",
        ...(paths.length ? { paths } : {}),
      };
      // A message typed while the agent works is sent too: the backend hands it
      // to the running turn, which reads it as the newest word after cutting
      // the step in flight short (and the composer shows the steer hint).
      set((state) => ({
        draft: "",
        draftImages: [],
        draftPaths: [],
        pendingNewChat: !activeId,
        // On screen before the backend has heard of it. The turn's rows settle
        // it: the stored row has this same id and takes its place.
        messages: [...state.messages, row],
        // "Thinking…" from the press itself, for a chat that exists. A new
        // chat's line opens with its first turn event, the first moment there
        // is an id for the line to hang under. The store never clears the line
        // itself; the turn's events do.
        activity: activeId
          ? { ...state.activity, [activeId]: [] }
          : state.activity,
      }));
      pendingRow = row.id;
      try {
        // A turn always starts here. Handing one to another machine by hand is
        // gone: the relay still takes over a conversation whose owner went
        // away, which is the hand-over that matters and the only one left.
        // A new conversation answered on another machine streams back over the
        // relay: its events reach only subscribers, and nothing subscribed to
        // this id yet. Subscribe first under a provisional key would be wrong
        // (the id is made by the backend), so the send subscribes the id it
        // returns at once — before the host's first event can arrive, since
        // the host is only asked after the id exists.
        const id = await api.sendMessage(
          activeId,
          trimmed,
          images.map(({ dataUrl, width, height }) => ({ dataUrl, width, height })),
          paths,
          row.id,
        );
        if (activeId) return;
        if (state.showSetupChecklist && generation === authGeneration) dismissSetupChecklist();
        void api.subscribeChat(id);
        // The new chat's rows may have been adopted already while the send was
        // on its way (hook://chat-rows arrives before this answer): the id is
        // the same one, so the window is on that chat either way.
        set((state) => ({
          activeId: state.activeId === null ? id : state.activeId,
          inspectAgentId: null,
          pendingNewChat: false,
        }));
      } catch (error) {
        restorePendingAnswers(questionKey, taken);
        set((state) => ({
          draft: typed,
          draftImages: images,
          draftPaths: paths,
          pendingNewChat: false,
          // The row never reached the chat: it goes from the thread as well.
          messages: state.messages.filter((message) => message.id !== row.id),
          activity: activeId ? without(state.activity, activeId) : state.activity,
        }));
        toast.error(textOf(error));
      } finally {
        pendingRow = null;
      }
    },

    addDraftImages: (images) =>
      set((state) => ({ draftImages: [...state.draftImages, ...images].slice(0, 6) })),

    removeDraftImage: (id) =>
      set((state) => ({ draftImages: state.draftImages.filter((image) => image.id !== id) })),

    clearDraftImages: () => set({ draftImages: [] }),

    // A path is its own identity: asking for the same folder twice is one chip.
    addDraftPaths: (paths) =>
      set((state) => ({
        draftPaths: paths.reduce<MessagePath[]>(
          (all, path) =>
            all.some((entry) => entry.path === path.path) ? all : [...all, path],
          state.draftPaths,
        ),
      })),

    removeDraftPath: (path) =>
      set((state) => ({ draftPaths: state.draftPaths.filter((entry) => entry.path !== path) })),

    clearDraftPaths: () => set({ draftPaths: [] }),

    stop: async () => {
      const { activeId } = get();
      if (!activeId) return;
      // The backend stops the turn at once; the flag only tells the button to
      // show a spinner for the moment until the stream settles.
      set((state) => ({
        stopping: { ...state.stopping, [activeId]: true },
      }));
      try {
        const outcome = await api.stopStream(activeId);
        if (outcome.stopped) return;
        // Nothing was stopped: say where the turn is (or that there is none)
        // and clear the spinner instead of letting it spin for good.
        set((state) => ({ stopping: without(state.stopping, activeId) }));
        toast.error(
          outcome.owner
            ? `The turn is running on ${outcome.owner}, not here.`
            : "The turn is not running on this computer.",
        );
      } catch (error) {
        set((state) => ({ stopping: without(state.stopping, activeId) }));
        toast.error(textOf(error));
      }
    },

    refreshJobs: async (chatId) => {
      await refreshJobs(chatId);
    },

    stopJob: async (jobId) => {
      const { activeId } = get();
      try {
        // The chat id lets the backend ask the process that runs the chat's
        // turn when this one is not running it. A false answer is not treated
        // as stopped: the jobs events show what really happened.
        await api.stopJob(jobId, activeId ?? undefined);
      } catch (error) {
        toast.error(textOf(error));
      }
    },

    stopAllJobs: async () => {
      const { activeId } = get();
      if (!activeId) return;
      try {
        await api.stopAllJobs(activeId);
      } catch (error) {
        toast.error(textOf(error));
      }
    },

    regenerate: async () => {
      const state = get();
      if (!chatAvailable(state.settings, state.catalogue)) return;
      const { activeId } = get();
      if (!activeId) return;
      try {
        await api.regenerate(activeId);
      } catch (error) {
        toast.error(textOf(error));
      }
    },

    continueTurn: async () => {
      const { activeId } = get();
      if (!activeId) return;
      try {
        await api.continueTurn(activeId);
      } catch (error) {
        toast.error(textOf(error));
      }
    },

    edit: async (messageId, text) => {
      const { activeId } = get();
      if (!activeId) return;
      try {
        await api.editMessage(activeId, messageId, text);
      } catch (error) {
        toast.error(textOf(error));
      }
    },

    answerQuestion: async (messageId, answers) => {
      const { activeId } = get();
      if (!activeId) return;
      try {
        await api.answerQuestion(activeId, messageId, answers);
      } catch (error) {
        // The card stays as it is and says nothing was applied: a question
        // whose turn is over must not look answered.
        toast.error(textOf(error));
      }
    },

    declineQuestion: async (messageId) => {
      const { activeId } = get();
      if (!activeId) return;
      try {
        await api.declineQuestion(activeId, messageId);
      } catch (error) {
        toast.error(textOf(error));
      }
    },

    rename: async (id, title) => {
      const clean = title.trim();
      if (!clean) return;
      const previous = get().chats;
      set({
        chats: sortMetas(
          previous.map((c) => (c.id === id ? { ...c, title: clean } : c)),
        ),
      });
      try {
        const meta = await api.renameChat(id, clean);
        set((state) => ({ chats: upsertMeta(state.chats, meta) }));
      } catch (error) {
        set({ chats: previous });
        toast.error(textOf(error));
      }
    },

    togglePin: async (id) => {
      const chat = get().chats.find((c) => c.id === id);
      if (!chat) return;
      try {
        const meta = await api.setPinned(id, !chat.pinned);
        set((state) => ({ chats: upsertMeta(state.chats, meta) }));
      } catch (error) {
        toast.error(textOf(error));
      }
    },

    remove: async (id) => {
      const previous = get().chats;
      const chat = previous.find((c) => c.id === id);
      const wasActive = get().activeId === id;
      set((state) => {
        const streams = { ...state.streams };
        delete streams[id];
        const activity = { ...state.activity };
        delete activity[id];
        return {
          chats: state.chats.filter((c) => c.id !== id),
          streams,
          activity,
          notes: without(state.notes, id),
          contexts: without(state.contexts, id),
          jobs: without(state.jobs, id),
          stopping: without(state.stopping, id),
          ...(wasActive
            ? {
                activeId: null,
                messages: [],
                hasMoreBefore: false,
                loadingBefore: false,
                inspectAgentId: null,
              }
            : {}),
        };
      });
      try {
        await api.deleteChat(id);
      } catch (error) {
        set({ chats: previous });
        toast.error(textOf(error));
        return;
      }
      // A copy of a remote conversation has no trash to come back from: the
      // original is deleted on its host, so there is nothing to undo to.
      if (chat?.remote) {
        toast("Chat deleted", {
          description: `Removed on ${chat.deviceName ?? "its machine"}.`,
        });
        return;
      }
      toast("Chat deleted", {
        duration: 6000,
        action: { label: "Undo", onClick: () => void get().restore(id) },
      });
    },

    restore: async (id) => {
      try {
        const meta = await api.restoreChat(id);
        set((state) => ({ chats: upsertMeta(state.chats, meta) }));
      } catch (error) {
        toast.error(textOf(error));
      }
    },

    setDraft: (value) => set({ draft: value }),

    focusComposer: () => set((state) => ({ focusToken: state.focusToken + 1 })),

    toggleSidebar: () => set((state) => ({ sidebarOpen: !state.sidebarOpen })),

    togglePreview: () =>
      set((state) => (state.preview ? { previewOpen: !state.previewOpen } : {})),

    setPreviewOpen: (open) => set({ previewOpen: open }),

    requestSearch: () => set((state) => ({ searchToken: state.searchToken + 1 })),

    openSettings: async (page) => {
      set({ settingsOpen: true, settingsPage: page ?? null });
      // The plan and the free window are account state; ask before drawing them.
      void get().refreshAuth();
      await get().refreshSettings();
    },

    closeSettings: () => set({ settingsOpen: false, settingsPage: null }),

    refreshSettings: async () => {
      try {
        const settings = await api.getSettings();
        applyTheme(settings.theme);
        set({ settings });
      } catch (error) {
        toast.error(textOf(error));
      }
    },

    loadModels: async () => {
      const [catalogue, credits] = await Promise.all([
        api.modelCatalogue().catch(() => null),
        api.creditsBalance().catch(() => null),
      ]);
      // A signed-out window has no catalogue on purpose: Hook serves no model
      // without an account, and the picker then shows only the user's own.
      set({ catalogue, credits, catalogueLoaded: true });
    },

    chooseModel: async (ref) => {
      // The chat keeps the model it was sent with, and this computer keeps it
      // for the next chat and every coding agent: one control, one habit.
      const chatId = get().activeId;
      try {
        if (chatId) await api.setChatModel(chatId, ref);
        else await api.setModel(ref);
      } catch (error) {
        toast.error(textOf(error));
        return;
      }
      const settings = await api.getSettings().catch(() => null);
      set((state) => ({
        settings: settings ?? state.settings,
        chats: state.chats.map((chat) =>
          chat.id === chatId ? { ...chat, model: ref ?? undefined } : chat,
        ),
      }));
    },

    loadThinkingLevels: async () => {
      const levels = await api.thinkingLevels(get().activeId).catch(() => null);
      set({ thinkingLevels: levels ?? [] });
    },

    chooseThinking: async (level) => {
      // A new chat has no file yet: the backend keeps the choice as this
      // computer's default, which is what the chat it creates will start from.
      const chatId = get().activeId;
      try {
        const meta = await api.setChatThinking(chatId, level);
        set((state) => ({
          // `null` clears the computer's default too, or the pill would fall
          // back to the value just cleared.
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
        toast.error(textOf(error));
      }
    },

    setAdvancedMode: async (enabled) => {
      const previous = get().settings;
      // Paint the switch at once; the backend is what actually persists it.
      if (previous) set({ settings: { ...previous, advancedMode: enabled } });
      if (!enabled) {
        set({ inspectAgentId: null });
        // A coding-agent conversation is this switch's feature, and the simple
        // view cannot draw it: its turns are tool traffic, not one reply after
        // another, so it would read as empty bubbles that flash. Step back to
        // the empty pane instead. The chat itself is untouched and comes back
        // with the switch.
        if (isCodingChat(get().chats.find((chat) => chat.id === get().activeId))) {
          set({ activeId: null, messages: [] });
          toast.message("Coding agents are hidden while advanced mode is off.");
        }
      }
      try {
        const settings = await api.setAdvancedMode(enabled);
        set({ settings });
        // The list is the backend's: off is empty, so the menu cannot linger
        // after the switch is turned off.
        set({ commands: await api.slashCommands() });
      } catch (error) {
        set({ settings: previous });
        toast.error(textOf(error));
      }
    },

    /** How long conversations are folded. Account state: every device follows
     * it, and `settings.json` only answers when the account has none. */
    setCompaction: async (auto, atPercent, selfCompact) => {
      const previous = get().settings;
      // Paint the controls at once; the backend is what persists them.
      if (previous) {
        set({
          settings: {
            ...previous,
            compactAuto: auto,
            compactAtPercent: atPercent,
            compactSelf: selfCompact,
          },
        });
      }
      try {
        const settings = await api.setCompaction(auto, atPercent, selfCompact);
        set({ settings });
      } catch (error) {
        set({ settings: previous });
        toast.error(textOf(error));
      }
    },

    setTheme: async (theme) => {
      const previous = get().settings;
      applyTheme(theme);
      if (previous) set({ settings: { ...previous, theme } });
      try {
        const settings = await api.setTheme(theme);
        applyTheme(settings.theme);
        set({ settings });
      } catch (error) {
        applyTheme(previous?.theme ?? "light");
        set({ settings: previous });
        toast.error(textOf(error));
      }
    },

    setAnalyticsEnabled: async (enabled) => {
      const previous = get().settings;
      if (previous) set({ settings: { ...previous, analyticsEnabled: enabled } });
      try {
        const settings = await api.setAnalyticsEnabled(enabled);
        set({ settings });
      } catch (error) {
        set({ settings: previous });
        toast.error(textOf(error));
      }
    },

    setCloudSync: async (enabled) => {
      try {
        const settings = await api.setCloudSync(enabled);
        set({ settings });
        await get().refreshSync();
      } catch (error) {
        toast.error(textOf(error));
      }
    },

    refreshSync: async () => {
      try {
        set({ sync: await api.syncStatus() });
      } catch {
        // Settings can wait for the next tick; a stale line is not an error.
      }
    },

    refreshDevices: async () => {
      try {
        set({ devices: await api.devices() });
      } catch {
        // The relay pushes presence; a slow HTTP read is not worth a toast.
      }
    },

    renameDevice: async (id, name) => {
      await api.renameDevice(id, name);
      await get().refreshDevices();
    },

    setDeviceRemote: async (id, allowed) => {
      await api.setDeviceRemote(id, allowed);
      await get().refreshDevices();
    },

    removeDevice: async (id) => {
      await api.removeDevice(id);
      await get().refreshDevices();
    },

    saveCustomProvider: async (baseUrl, apiKey, model) => {
      const settings = await api.setCustomProvider(baseUrl, apiKey, model);
      set({ settings });
    },

    clearCustomProvider: async () => {
      const settings = await api.clearCustomProvider();
      set({ settings });
    },

    saveProvider: async (input) => {
      const settings = await api.saveProvider(input);
      set({ settings });
      // A new endpoint adds a group to the picker, so the list is reloaded.
      await get().loadModels();
    },

    deleteProvider: async (id) => {
      const settings = await api.deleteProvider(id);
      set({ settings });
    },

    inspectAgent: (id) => set({ inspectAgentId: id }),

    refreshChats: async () => {
      try {
        const chats = await api.listChats();
        set({ chats: sortMetas(chats) });
      } catch (error) {
        toast.error(textOf(error));
      }
    },

    loadBefore: async () => {
      const { activeId, messages, hasMoreBefore, loadingBefore } = get();
      if (!activeId || !hasMoreBefore || loadingBefore || messages.length === 0) {
        return;
      }
      const anchor = messages[0].id;
      set({ loadingBefore: true });
      try {
        const page = await api.chatBefore(activeId, anchor, BEFORE_PAGE);
        // The reader may have left this chat while the page was on its way.
        if (get().activeId !== activeId) return;
        set((state) => {
          if (state.activeId !== activeId) return {};
          // The page is older than the first row on screen. A row that arrived
          // while it was read may already be here: each row once, in the
          // history's order.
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
        // Offline, or the window went stale: the flag goes so the next scroll
        // to the top asks again instead of spinning for good.
        if (get().activeId === activeId) set({ loadingBefore: false });
      }
    },

    refreshContext,

    chooseProjectsDir: async () => {
      try {
        const picked = await api.pickFolder();
        if (!picked) return;
        const settings = await api.setProjectsDir(picked);
        set({ settings });
        toast.success("Projects folder updated");
      } catch (error) {
        toast.error(textOf(error));
      }
    },

    deleteProject: async (id) => {
      // No catch: a refusal is the sheet's to explain, under the list.
      const settings = await api.deleteProject(id);
      set({ settings });
      toast.success("Project moved to the trash");
    },

    restoreProject: async (id) => {
      try {
        const settings = await api.restoreProject(id);
        set({ settings });
        toast.success("Project restored");
      } catch (error) {
        toast.error(textOf(error));
      }
    },

    stopChatAgents: async () => {
      const { activeId, agents, devices } = get();
      if (!activeId) return;
      try {
        // A chat can have runs on several machines. The local command stops
        // this one; the rest are asked directly, and each host publishes the
        // updated board back over the relay.
        const remote = agents.agents.filter(
          (agent) =>
            agent.chatId === activeId &&
            agent.deviceId &&
            agent.deviceId !== devices?.selfId,
        );
        await Promise.allSettled(
          remote.map((agent) =>
            api.stopRemoteAgent(agent.deviceId!, agent.id),
          ),
        );
        const overview = await api.stopChatAgents(activeId);
        set({ agents: overview });
        toast("Coding agent stopped", { duration: 4000 });
      } catch (error) {
        toast.error(textOf(error));
      }
    },
  };
});
