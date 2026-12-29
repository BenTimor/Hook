import { create } from "zustand";
import { toast } from "sonner";
import { applyTheme } from "@hook/ui";

import {
  api,
  onAgentsEvent,
  onAuthEvent,
  onChatEvent,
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
import { connectedProvider, onboardingSettings, onboardingEntry, onboardingSkipKey, providerSetupSkipped, rememberProviderSkip, type OnboardingState } from "../lib/onboarding";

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
  prepareOnboarding: () => Promise<void>;
  finishOnboarding: () => Promise<void>;
  skipOnboarding: () => void;
  openProviderOnboarding: () => void;
  chats: ChatMeta[];
  activeId: string | null;
  messages: Message[];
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
  openSettings: () => Promise<void>;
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

/** System frames live in history but never on screen. The thread decides what
 * else advanced mode may show, so tool traffic is kept here for it to use. */
function visible(messages: Message[]): Message[] {
  return messages.filter((m) => m.role !== "system");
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

/** Union a streamed turn into what is on screen. A turn on another machine
 * carries its own view of the chat, which may not include a reply this device
 * wrote a moment ago; losing it would make the window flicker. */
function mergeMessages(local: Message[], incoming: Message[]): Message[] {
  const known = new Set(incoming.map((message) => message.id));
  return [...incoming, ...local.filter((message) => !known.has(message.id))];
}

/**
 * What to do with a message the backend stopped writing. A user's Stop leaves
 * "Stopped"; a turn that died says why, so a reply replaced mid-stream is not
 * shown as if the person had stopped it.
 */
function settle(messages: Message[], streaming: boolean, failed?: string): Message[] {
  const shown = visible(messages);
  if (streaming) return shown;
  return shown.map((m) => {
    if (m.status !== "streaming") return m;
    return failed
      ? { ...m, status: "error", error: failed }
      : { ...m, status: "aborted" };
  });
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

export const useChatStore = create<ChatStore>((set, get) => {
  let authGeneration = 0;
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
      chats: [],
      activeId: null,
      messages: [],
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
      credits: null,
      commands: [],
      thinkingLevels: [],
      sync: null,
      turns: {},
      settingsOpen: false,
      inspectAgentId: null,
    });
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
      // signed-out window showed none of Hook's models.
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

  const handleEvent = (chatId: string, event: StreamEvent) => {
    switch (event.kind) {
      case "started": {
        const streaming = [...event.messages]
          .reverse()
          .find((m) => m.status === "streaming");
        set((state) => {
          const shows = state.activeId === chatId || state.pendingNewChat;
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
            // A started event can announce a rewrite of the same running
            // turn (the agent folded its own context): the placeholder it
            // names is the one already streaming into, so what it has
            // streamed so far stays instead of starting the live block over.
            streams:
              streaming && state.streams[chatId]?.messageId !== streaming.id
                ? {
                    ...state.streams,
                    [chatId]: {
                      messageId: streaming.id,
                      text: "",
                      reasoning: "",
                      steps: [],
                    },
                  }
                : state.streams,
            ...(shows
              ? {
                  activeId: chatId,
                  messages: visible(mergeMessages(state.messages, event.messages)),
                  pendingNewChat: false,
                }
              : {}),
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
          // A turn's done is sent for more than the end of its reply: a
          // question card shown or answered and a picture made mid-turn each
          // announce the chat as it now stands. While a reply is still
          // streaming the turn goes on, so its steps, thinking and activity
          // line stay, and the messages are taken as the new truth without
          // settling the placeholder.
          const running = event.messages.some(
            (message) =>
              message.role === "assistant" && message.status === "streaming",
          );
          let streams = { ...state.streams };
          if (!running) delete streams[chatId];
          else {
            // A round's rows are written mid-turn and the reply goes on
            // streaming into a fresh placeholder after them. When the
            // placeholder is a new row, everything streamed so far belongs to
            // the rows just written above it, so the live block starts empty
            // instead of drawing the same thinking and scripts again.
            const placeholder = [...event.messages]
              .reverse()
              .find(
                (message) =>
                  message.role === "assistant" && message.status === "streaming",
              );
            const previous = state.streams[chatId];
            if (placeholder && previous && previous.messageId !== placeholder.id) {
              streams = {
                ...streams,
                [chatId]: {
                  messageId: placeholder.id,
                  text: "",
                  reasoning: "",
                  steps: [],
                },
              };
            }
          }
          // A reply that ended in a tool call hands the turn to the next model
          // call, so the activity line keeps what it has. Anything else is the
          // end of the turn: drop the line here instead of waiting a frame for
          // the turn's final event to arrive.
          const last = [...event.messages]
            .reverse()
            .find((message) => message.role === "assistant");
          const activity = { ...state.activity };
          if (!running && (!last || !last.toolCalls?.length)) {
            delete activity[chatId];
          }
          return {
            streams,
            activity,
            notes:
              running || last?.toolCalls?.length
                ? state.notes
                : without(state.notes, chatId),
            stopping: running ? state.stopping : without(state.stopping, chatId),
            chats: upsertMeta(
              state.chats,
              cachedMeta(
                event.meta,
                state.chats.find((chat) => chat.id === chatId),
              ),
            ),
            ...(state.activeId === chatId
              ? {
                  messages: settle(
                    mergeMessages(state.messages, event.messages),
                    running,
                  ),
                }
              : {}),
          };
        });
        // A finished turn is when the context grew (or was folded): re-read the
        // meter for a chat that is on screen.
        if (get().activeId === chatId) void refreshContext(chatId);
        break;
      }
      case "error": {
        const active = get().activeId === chatId;
        const settled = active
          ? settle(mergeMessages(get().messages, event.messages), false, event.message)
          : null;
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
            ...(settled ? { messages: settled } : {}),
          };
        });
        if (active) void refreshContext(chatId);
        // A reply that was streaming carries the error on its own row, in the
        // chat the user is looking at. A turn that failed before it wrote one —
        // a hand-off to the machine that owns the chat, a start that never ran
        // — has nothing on screen to say it, so it is said here.
        const inline = Boolean(
          settled?.some(
            (message) => message.status === "error" && message.error === event.message,
          ),
        );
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
    chats: [],
    activeId: null,
    messages: [],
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
    credits: null,
    commands: [],
    thinkingLevels: [],
    sync: null,
    devices: null,
    turns: {},
    remoteErrors: {},
    settingsOpen: false,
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
        const onboarding = onboardingEntry(settings, providerSetupSkipped(onboardingSkipKey("chat", auth)));
        set({ settings, onboarding });
        if (onboarding === "complete" || onboarding === "provider") reportOnboardingStep(onboarding);
      } catch (error) {
        if (current()) set({ onboarding: "error", onboardingError: textOf(error) });
      }
    },

    skipOnboarding: () => {
      const auth = get().auth;
      if (!auth?.signedIn && !auth?.local) return;
      rememberProviderSkip(onboardingSkipKey("chat", auth), true);
      set({ onboarding: "skipped", onboardingError: null });
    },

    openProviderOnboarding: () => {
      set({ onboarding: "provider", onboardingError: null, settingsOpen: false });
      reportOnboardingStep("provider");
    },

    finishOnboarding: async () => {
      const generation = authGeneration;
      const provider = connectedProvider(get().settings);
      if (!provider) throw new Error("Connect a provider to continue.");
      // Make the connected provider the next chat's default, even if an older
      // Hook model was selected before setup.
      const settings = await api.setModel(`${provider.id}/${provider.model}`);
      if (generation !== authGeneration) return;
      const auth = get().auth;
      if (auth) rememberProviderSkip(onboardingSkipKey("chat", auth), false);
      set({ settings, onboarding: "complete", onboardingError: null });
      reportOnboardingStep("complete");
    },

    bootstrap: async () => {
      if (booting) return;
      booting = true;

      // The catalogue and the balance are one read each, and the picker is in
      // the composer from the first frame.
      void get().loadModels();

      unsubscribe?.();
      unsubscribe = onChatEvent(handleEvent);
      unsubscribeAuth?.();
      unsubscribeAuth = onAuthEvent(handleAuth);
      unsubscribeSync?.();
      unsubscribeSync = onSyncEvent((event) => {
        // Projects and the personal endpoint both live in the settings view.
        if (event.projects || event.settings) void get().refreshSettings();
        // A cycle that finished says something about whether data is moving.
        void get().refreshSync();
        if (!event.chats) return;
        const activeId = get().activeId;
        void api
          .listChats()
          .then((chats) => {
            set({ chats: sortMetas(chats) });
            if (
              !activeId ||
              get().streams[activeId] ||
              get().activity[activeId]
            )
              return;
            // A cached remote chat is refreshed by `select`; its stub is not a
            // reason to replace the messages this device already has.
            if (get().chats.find((chat) => chat.id === activeId)?.remote) return;
            void api
              .getChat(activeId)
              .then((chat) => {
                if (
                  get().activeId !== activeId ||
                  get().streams[activeId] ||
                  get().activity[activeId]
                )
                  return;
                // A file that still says "streaming" belongs to a turn this
                // window is not watching — or one whose last save was lost.
                // Settling it would show an empty "Stopped" reply and throw
                // away the answer on screen, so leave the messages alone.
                if (chat.messages.some((message) => message.status === "streaming"))
                  return;
                set({ messages: settle(chat.messages, false) });
                void refreshContext(activeId);
              })
              .catch(() => {
                // It was deleted on another computer.
                if (get().activeId === activeId)
                  set({ activeId: null, messages: [], inspectAgentId: null });
              });
          })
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
        set({ activeId: null, messages: [], inspectAgentId: null });
        return;
      }
      // Live events for this chat can come from another machine. The relay
      // keeps the subscription across a reconnect and drops it when the chat
      // is left.
      void api.subscribeChat(id);
      try {
        const chat = await api.getChat(id);
        // Coding agents are part of the advanced view. The list already hides
        // them; this is the other half, for anything that still asks by name
        // (`?chat=`, a stale shortcut).
        if (isCodingChat(chat.meta) && !get().settings?.advancedMode) {
          toast.error("Turn on advanced mode to open a coding agent.");
          return;
        }
        const streamingRow = chat.messages.some(
          (message) => message.status === "streaming",
        );
        // A row the file still marks `streaming` is a reply a turn is writing:
        // another machine's, or this computer's other process (the browser
        // host). Keep it streaming while the relay may still say a turn runs —
        // its answer when it has come, or before the subscribed chat's first
        // turn frame arrives — so the live block that opens on the next frame
        // attaches to the row the thread draws. Once the relay says no lease is
        // held, the turn handler settles the row.
        const keepStreaming =
          streamingRow && (Boolean(get().turns[id]?.live) || !turnAnswered.has(id));
        set({
          activeId: id,
          // Moving to another chat ends the inspection. A finished run only
          // stays in the sidebar tree while the user is still looking at it.
          inspectAgentId: null,
          messages: settle(
            chat.messages,
            Boolean(
              get().streams[id] ||
                get().activity[id] ||
                keepStreaming ||
                (chat.meta.remote && streamingRow),
            ),
          ),
          remoteErrors: without(get().remoteErrors, id),
        });
        void refreshContext(id);
        void get().refreshJobs(id);
      } catch (error) {
        toast.error(textOf(error));
      }
    },

    newChat: () =>
      set((state) => ({
        activeId: null,
        messages: [],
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
      if (!connectedProvider(get().settings)) return;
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
      // A message typed while the agent works is sent too: the backend hands it
      // to the running turn, which reads it as the newest word after cutting
      // the step in flight short (and the composer shows the steer hint).
      set({ draft: "", draftImages: [], draftPaths: [], pendingNewChat: !activeId });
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
        );
        if (!activeId) {
          void api.subscribeChat(id);
          set({ activeId: id, inspectAgentId: null });
        }
      } catch (error) {
        restorePendingAnswers(questionKey, taken);
        set({
          draft: typed,
          draftImages: images,
          draftPaths: paths,
          pendingNewChat: false,
        });
        toast.error(textOf(error));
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
      if (!connectedProvider(get().settings)) return;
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
          ...(wasActive ? { activeId: null, messages: [], inspectAgentId: null } : {}),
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

    openSettings: async () => {
      set({ settingsOpen: true });
      // The plan and the free window are account state; ask before drawing them.
      void get().refreshAuth();
      await get().refreshSettings();
    },

    closeSettings: () => set({ settingsOpen: false }),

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
      set({ catalogue, credits });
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
