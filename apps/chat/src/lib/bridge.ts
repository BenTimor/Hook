import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { startOpenRouterHeadless, type OpenRouterFlow, type ProviderImportCandidate } from "@hook/chat";

import { mock } from "./mock";
import type {
  ChatContextView,
  ChatMeta,
  CreditBalance,
  ModelCatalogue,
  AgentTranscript,
  AgentsOverview,
  AppInfo,
  AuthView,
  Chat,
  ChatEvent,
  ChatPage,
  ChatRowsEvent,
  ChatView,
  ContentReport,
  DeviceView,
  DevicesView,
  ImportPreview,
  ImportProgress,
  ImportSummary,
  JobView,
  MemoryView,
  MessagePath,
  PreviewEvent,
  PreviewView,
  QuestionAnswers,
  RemoteFolders,
  RemoteProject,
  RemoteTarget,
  ReportRequest,
  SearchHit,
  SettingsView,
  SlashCommand,
  StreamEvent,
  SyncEvent,
  SyncView,
  TurnView,
  UpdateEvent,
  UpdateInfo,
} from "./types";

import { isTauri } from "@hook/ui";

export { isTauri, win } from "@hook/ui";

type ChatListener = (chatId: string, event: StreamEvent) => void;
type ChatRowsListener = (event: ChatRowsEvent) => void;
type AgentsListener = (overview: AgentsOverview) => void;
type PreviewListener = (preview: PreviewEvent) => void;
type AuthListener = (view: AuthView) => void;
type UpdateListener = (event: UpdateEvent) => void;
type SyncListener = (event: SyncEvent) => void;
type DevicesListener = (view: DevicesView) => void;
type TurnListener = (turn: TurnView) => void;
type ImportListener = (event: ImportProgress) => void;

const chatListeners = new Set<ChatListener>();
const agentsListeners = new Set<AgentsListener>();
const previewListeners = new Set<PreviewListener>();
const authListeners = new Set<AuthListener>();
const updateListeners = new Set<UpdateListener>();
const syncListeners = new Set<SyncListener>();
const devicesListeners = new Set<DevicesListener>();
const turnListeners = new Set<TurnListener>();
const importListeners = new Set<ImportListener>();

function dispatch(chatId: string, event: StreamEvent) {
  for (const listener of chatListeners) listener(chatId, event);
}

/**
 * Every turn — user-sent or woken by a coding agent — arrives on the same
 * app-wide event, so the UI never has to hold a per-call channel.
 */
export function onChatEvent(listener: ChatListener): () => void {
  if (!isTauri()) {
    chatListeners.add(listener);
    return () => chatListeners.delete(listener);
  }
  let off: (() => void) | null = null;
  let cancelled = false;
  void listen<ChatEvent>("hook://chat", (event) =>
    listener(event.payload.chatId, event.payload.event),
  ).then((unlisten) => {
    if (cancelled) unlisten();
    else off = unlisten;
  });
  return () => {
    cancelled = true;
    off?.();
  };
}

/**
 * The persisted rows of a chat changed. Every change that is written down
 * arrives this way — a turn's rows, a steered message, a question card, a
 * fold, a rename, a delta from another device — carrying only what changed,
 * so the open chat is updated in place and never reloaded whole.
 */
export function onChatRowsEvent(listener: ChatRowsListener): () => void {
  if (!isTauri()) return mock.onChatRows(listener);
  let off: (() => void) | null = null;
  let cancelled = false;
  void listen<ChatRowsEvent>("hook://chat-rows", (event) =>
    listener(event.payload),
  ).then((unlisten) => {
    if (cancelled) unlisten();
    else off = unlisten;
  });
  return () => {
    cancelled = true;
    off?.();
  };
}

export function onAgentsEvent(listener: AgentsListener): () => void {
  if (!isTauri()) {
    agentsListeners.add(listener);
    return () => agentsListeners.delete(listener);
  }
  let off: (() => void) | null = null;
  let cancelled = false;
  void listen<AgentsOverview>("hook://agents", (event) =>
    listener(event.payload),
  ).then((unlisten) => {
    if (cancelled) unlisten();
    else off = unlisten;
  });
  return () => {
    cancelled = true;
    off?.();
  };
}

/**
 * The preview panel is a sidecar of the app, not of one chat: the backend
 * keeps at most one page open and announces the page being shown, every
 * refresh, the run settling (no more auto-refresh) and when the panel closes.
 */
export function onPreviewEvent(listener: PreviewListener): () => void {
  if (!isTauri()) {
    previewListeners.add(listener);
    return () => previewListeners.delete(listener);
  }
  let off: (() => void) | null = null;
  let cancelled = false;
  void listen<PreviewEvent>("hook://preview", (event) =>
    listener(event.payload),
  ).then((unlisten) => {
    if (cancelled) unlisten();
    else off = unlisten;
  });
  return () => {
    cancelled = true;
    off?.();
  };
}

/**
 * Sign-in state changes: pending while the browser approval is open, then
 * signed_in, cancelled or signed_out after a revocation.
 */
export function onAuthEvent(listener: AuthListener): () => void {
  if (!isTauri()) {
    authListeners.add(listener);
    return () => authListeners.delete(listener);
  }
  let off: (() => void) | null = null;
  let cancelled = false;
  void listen<AuthView>("hook://auth", (event) => listener(event.payload)).then(
    (unlisten) => {
      if (cancelled) unlisten();
      else off = unlisten;
    },
  );
  return () => {
    cancelled = true;
    off?.();
  };
}

/**
 * The relay's view changed: a machine connected or went away, or this device
 * lost its own connection. The Settings sheet and the machine picker read it.
 */
/** Who is running a chat's turn, as the relay's lease broadcasts say. */
export function onTurnEvent(listener: TurnListener): () => void {
  if (!isTauri()) {
    turnListeners.add(listener);
    return () => turnListeners.delete(listener);
  }
  let off: (() => void) | null = null;
  let cancelled = false;
  // The Rust side emits the lease fields with the chat id beside them.
  void listen<Record<string, unknown>>("hook://turn", (event) => {
    const payload = event.payload as {
      chatId?: string;
      ownerDevice?: string | null;
      ownerInstance?: string | null;
      ownerName?: string | null;
      epoch?: number | null;
      live?: boolean;
      mine?: boolean;
    };
    if (!payload?.chatId) return;
    listener({
      chatId: payload.chatId,
      ownerDevice: payload.ownerDevice ?? null,
      ownerInstance: payload.ownerInstance ?? null,
      ownerName: payload.ownerName ?? null,
      epoch: payload.epoch ?? null,
      live: Boolean(payload.live),
      mine: Boolean(payload.mine),
    });
  }).then((unlisten) => {
    if (cancelled) unlisten();
    else off = unlisten;
  });
  return () => {
    cancelled = true;
    off?.();
  };
}

export function onDevicesEvent(listener: DevicesListener): () => void {
  if (!isTauri()) {
    devicesListeners.add(listener);
    return () => devicesListeners.delete(listener);
  }
  let off: (() => void) | null = null;
  let cancelled = false;
  void listen<DevicesView>("hook://devices", (event) =>
    listener(event.payload),
  ).then((unlisten) => {
    if (cancelled) unlisten();
    else off = unlisten;
  });
  return () => {
    cancelled = true;
    off?.();
  };
}

/**
 * The background sync applied something from the account. `chats` means the
 * list changed — re-read it with `listChats`; the rows of a chat that changed
 * arrive as `hook://chat-rows`, never here. `projects` means a project was
 * created here.
 */
export function onSyncEvent(listener: SyncListener): () => void {
  if (!isTauri()) {
    syncListeners.add(listener);
    return () => syncListeners.delete(listener);
  }
  let off: (() => void) | null = null;
  let cancelled = false;
  void listen<SyncEvent>("hook://sync", (event) => listener(event.payload)).then(
    (unlisten) => {
      if (cancelled) unlisten();
      else off = unlisten;
    },
  );
  return () => {
    cancelled = true;
    off?.();
  };
}

/**
 * How far an import has got. One event per hundred conversations, plus a final
 * `done`, so a big export does not flood the window.
 */
export function onImportEvent(listener: ImportListener): () => void {
  if (!isTauri()) {
    importListeners.add(listener);
    return () => importListeners.delete(listener);
  }
  let off: (() => void) | null = null;
  let cancelled = false;
  void listen<ImportProgress>("hook://import", (event) =>
    listener(event.payload),
  ).then((unlisten) => {
    if (cancelled) unlisten();
    else off = unlisten;
  });
  return () => {
    cancelled = true;
    off?.();
  };
}

/** Download progress for an in-app update. The app exits when it is installed. */
export function onUpdateEvent(listener: UpdateListener): () => void {
  if (!isTauri()) {
    updateListeners.add(listener);
    return () => updateListeners.delete(listener);
  }
  let off: (() => void) | null = null;
  let cancelled = false;
  void listen<UpdateEvent>("hook://update", (event) => listener(event.payload)).then(
    (unlisten) => {
      if (cancelled) unlisten();
      else off = unlisten;
    },
  );
  return () => {
    cancelled = true;
    off?.();
  };
}

/** Browser preview: the in-memory backend replays turns through the same bus. */
async function streamMock(
  command: string,
  args: Record<string, unknown>,
): Promise<string> {
  let chatId = typeof args.chatId === "string" ? args.chatId : "";
  return mock.stream(command, args, (event) => {
    if ("meta" in event) chatId = event.meta.id;
    dispatch(chatId, event);
  });
}

/**
 * What a Stop got: whether an engine was told to stop, and the display name of
 * the machine or process the stop was handed to when it ran elsewhere (absent
 * when nothing was running anywhere or the stop was local).
 */
export type StopOutcome = { stopped: boolean; owner?: string };

export const api = {
  appInfo: (): Promise<AppInfo> =>
    isTauri() ? invoke<AppInfo>("app_info") : mock.appInfo(),

  authStatus: (): Promise<AuthView> =>
    isTauri() ? invoke<AuthView>("auth_status") : mock.authStatus(),

  authLogin: (): Promise<AuthView> =>
    isTauri() ? invoke<AuthView>("auth_login") : mock.authLogin(),

  authCancelLogin: (): Promise<AuthView> =>
    isTauri() ? invoke<AuthView>("auth_cancel_login") : mock.authCancelLogin(),

  authRefresh: (): Promise<AuthView> =>
    isTauri() ? invoke<AuthView>("auth_refresh") : mock.authRefresh(),

  authLogout: (): Promise<AuthView> =>
    isTauri() ? invoke<AuthView>("auth_logout") : mock.authLogout(),

  /** This computer's own answer: use Hook without an account, or go back to sign-in. */
  authUseLocally: (local: boolean): Promise<AuthView> =>
    isTauri()
      ? invoke<AuthView>("auth_use_locally", { local })
      : mock.authUseLocally(local),

  listChats: (): Promise<ChatMeta[]> =>
    isTauri() ? invoke<ChatMeta[]>("list_chats") : mock.listChats(),

  /** The whole conversation at once. Windows open chats with `openChat`. */
  getChat: (chatId: string): Promise<Chat> =>
    isTauri() ? invoke<Chat>("get_chat", { chatId }) : mock.getChat(chatId),

  /**
   * Open a conversation: its meta and the newest page of rows this machine
   * holds. A chat that only the account's list has named so far answers with
   * no rows and `ordered: false`; its rows follow as `hook://chat-rows`.
   */
  openChat: (chatId: string): Promise<ChatView> =>
    isTauri()
      ? invoke<ChatView>("open_chat", { chatId })
      : mock.openChat(chatId),

  /** The page of history directly before one message, for the thread's scroll-up. */
  chatBefore: (
    chatId: string,
    beforeId: string,
    limit = 40,
  ): Promise<ChatPage> =>
    isTauri()
      ? invoke<ChatPage>("chat_before", { chatId, beforeId, limit })
      : mock.chatBefore(chatId, beforeId, limit),

  /** How full this conversation's context window is, for the meter under it. */
  chatContext: (chatId: string): Promise<ChatContextView> =>
    isTauri()
      ? invoke<ChatContextView>("chat_context", { chatId })
      : mock.chatContext(chatId),

  renameChat: (chatId: string, title: string): Promise<ChatMeta> =>
    isTauri()
      ? invoke<ChatMeta>("rename_chat", { chatId, title })
      : mock.renameChat(chatId, title),

  setPinned: (chatId: string, pinned: boolean): Promise<ChatMeta> =>
    isTauri()
      ? invoke<ChatMeta>("set_pinned", { chatId, pinned })
      : mock.setPinned(chatId, pinned),

  deleteChat: (chatId: string): Promise<void> =>
    isTauri() ? invoke<void>("delete_chat", { chatId }) : mock.deleteChat(chatId),

  restoreChat: (chatId: string): Promise<ChatMeta> =>
    isTauri()
      ? invoke<ChatMeta>("restore_chat", { chatId })
      : mock.restoreChat(chatId),

  searchChats: (query: string): Promise<SearchHit[]> =>
    isTauri()
      ? invoke<SearchHit[]>("search_chats", { query })
      : mock.searchChats(query),

  sendMessage: (
    chatId: string | null,
    text: string,
    images: { dataUrl: string; width: number; height: number }[] = [],
    paths: MessagePath[] = [],
    messageId?: string,
  ): Promise<string> =>
    isTauri()
      ? invoke<string>("send_message", {
          chatId,
          text,
          images,
          paths,
          messageId: messageId ?? null,
        })
      : streamMock("send_message", { chatId, text, images, paths, messageId }),

  /**
   * Point Hook at a file or a folder for the message being written. The native
   * dialog does the picking; only the paths come back.
   */
  pickPaths: (kind: "file" | "folder"): Promise<MessagePath[]> =>
    isTauri()
      ? invoke<MessagePath[]>("pick_paths", { kind })
      : mock.pickPaths(kind),

  readImage: (chatId: string, attachmentId: string): Promise<string> =>
    isTauri()
      ? invoke<string>("read_image", { chatId, attachmentId })
      : mock.readImage(chatId, attachmentId),

  /**
   * Any picture Hook holds, by its id: the one address a document, a chat reply
   * and a tool call share. This machine first, then the account's documents.
   */
  pictureDataUrl: (pictureId: string): Promise<string | undefined> =>
    isTauri()
      ? invoke<string>("picture_data_url", { pictureId }).catch(() => undefined)
      : Promise.resolve(undefined),

  openImage: (chatId: string, attachmentId: string): Promise<void> =>
    isTauri()
      ? invoke<void>("open_image", { chatId, attachmentId })
      : Promise.resolve(),

  saveImageAs: (
    chatId: string,
    attachmentId: string,
    suggestedName: string,
  ): Promise<boolean> =>
    isTauri()
      ? invoke<boolean>("save_image_as", { chatId, attachmentId, suggestedName })
      : Promise.resolve(false),

  /** A copy in Pictures/Hook, with no dialog. Answers the path it wrote. */
  saveImage: (chatId: string, attachmentId: string): Promise<string> =>
    isTauri()
      ? invoke<string>("save_image", { chatId, attachmentId })
      : Promise.reject(new Error("Saving is not available in the browser preview.")),

  regenerate: (chatId: string): Promise<void> =>
    isTauri()
      ? invoke<void>("regenerate", { chatId })
      : streamMock("regenerate", { chatId }).then(() => undefined),

  /** Resume a reply that was cut off before it finished. */
  continueTurn: (chatId: string): Promise<void> =>
    isTauri()
      ? invoke<void>("continue_turn", { chatId })
      : streamMock("continue_turn", { chatId }).then(() => undefined),

  editMessage: (chatId: string, messageId: string, text: string): Promise<void> =>
    isTauri()
      ? invoke<void>("edit_message", { chatId, messageId, text })
      : streamMock("edit_message", { chatId, messageId, text }).then(() => undefined),

  /** Answer a question the agent asked. The turn is already waiting on it. */
  answerQuestion: (
    chatId: string,
    messageId: string,
    answers: QuestionAnswers,
  ): Promise<void> =>
    isTauri()
      ? invoke<void>("answer_question", { chatId, messageId, answers })
      : streamMock("answer_question", { chatId, messageId, answers }).then(() => undefined),

  /** Skip the questions: the agent decides and carries on. */
  declineQuestion: (chatId: string, messageId: string): Promise<void> =>
    isTauri()
      ? invoke<void>("decline_question", { chatId, messageId })
      : streamMock("decline_question", { chatId, messageId }).then(() => undefined),

  stopStream: (chatId: string): Promise<StopOutcome> =>
    isTauri()
      ? invoke<StopOutcome>("stop_stream", { chatId })
      : mock.stopStream(chatId),

  /**
   * The background jobs of a chat, oldest first. `null` means this process
   * cannot say — it has no jobs here and no live lease names the process that
   * runs the chat's turn — so the window keeps the list it learned from the
   * `jobs` stream events instead of overwriting it with its own empty board.
   */
  listJobs: (chatId: string): Promise<JobView[] | null> =>
    isTauri()
      ? invoke<JobView[] | null>("list_jobs", { chatId })
      : mock.listJobs(chatId),

  /**
   * Stop one running background job. True when it was there to be stopped —
   * here, or in the process holding the chat's turn, which the backend asks
   * when it is given the chat id.
   */
  stopJob: (jobId: string, chatId?: string): Promise<boolean> =>
    isTauri()
      ? invoke<boolean>("stop_job", { jobId, chatId })
      : mock.stopJob(jobId, chatId),

  /** Stop every running background job of a chat; returns how many there were. */
  stopAllJobs: (chatId: string): Promise<number> =>
    isTauri()
      ? invoke<number>("stop_all_jobs", { chatId })
      : mock.stopAllJobs(chatId),

  getSettings: (): Promise<SettingsView> =>
    isTauri() ? invoke<SettingsView>("get_settings") : mock.getSettings(),

  /** Commands the composer may offer. Empty unless advanced mode is on. */
  slashCommands: (): Promise<SlashCommand[]> =>
    isTauri() ? invoke<SlashCommand[]>("slash_commands") : mock.slashCommands(),

  setProjectsDir: (path: string): Promise<SettingsView> =>
    isTauri()
      ? invoke<SettingsView>("set_projects_dir", { path })
      : mock.setProjectsDir(path),

  /**
   * Remove a project from this computer and from the account. The folder moves
   * into this product's trash for seven days, so a mistake can be undone;
   * `restoreProject` brings it back.
   */
  deleteProject: (id: string): Promise<SettingsView> =>
    isTauri()
      ? invoke<SettingsView>("delete_project", { id })
      : mock.deleteProject(id),

  /** Put a project from the trash back, with the files it had. */
  restoreProject: (id: string): Promise<SettingsView> =>
    isTauri()
      ? invoke<SettingsView>("restore_project", { id })
      : mock.restoreProject(id),

  setAdvancedMode: (enabled: boolean): Promise<SettingsView> =>
    isTauri()
      ? invoke<SettingsView>("set_advanced_mode", { enabled })
      : mock.setAdvancedMode(enabled),

  /** Open the native picker: "archive" for a .zip, otherwise a folder. */
  pickExtensionSource: (kind: "folder" | "archive"): Promise<string | null> =>
    isTauri()
      ? invoke<string | null>("pick_extension_source", { kind })
      : mock.pickExtensionSource(kind),

  installExtension: (path: string): Promise<SettingsView> =>
    isTauri()
      ? invoke<SettingsView>("install_extension", { path })
      : mock.installExtension(path),

  setExtensionEnabled: (id: string, enabled: boolean): Promise<SettingsView> =>
    isTauri()
      ? invoke<SettingsView>("set_extension_enabled", { id, enabled })
      : mock.setExtensionEnabled(id, enabled),

  removeExtension: (id: string): Promise<SettingsView> =>
    isTauri()
      ? invoke<SettingsView>("remove_extension", { id })
      : mock.removeExtension(id),

  setExtensionSetting: (
    id: string,
    key: string,
    value: unknown,
  ): Promise<SettingsView> =>
    isTauri()
      ? invoke<SettingsView>("set_extension_setting", { id, key, value })
      : mock.setExtensionSetting(id, key, value),

  setTheme: (theme: "light" | "dark"): Promise<SettingsView> =>
    isTauri()
      ? invoke<SettingsView>("set_theme", { theme })
      : mock.setTheme(theme),

  /** Share anonymous usage analytics, or stop this product sending them. */
  setAnalyticsEnabled: (enabled: boolean): Promise<SettingsView> =>
    isTauri()
      ? invoke<SettingsView>("set_analytics_enabled", { enabled })
      : mock.setAnalyticsEnabled(enabled),

  /**
   * One fixed analytics event from the window — the onboarding steps it
   * reached. The kind and optional detail are closed lists the backend checks;
   * an unknown pair is dropped silently.
   */
  trackEvent: (kind: string, detail?: string): Promise<void> =>
    isTauri()
      ? invoke<void>("track_event", { kind, detail: detail ?? null })
      : Promise.resolve(),

  /**
   * How long conversations are folded. All three travel together because they
   * only mean something as a set, and it is account state: the phone folds a
   * conversation the way this computer did.
   */
  setCompaction: (
    auto: boolean,
    atPercent: number,
    selfCompact: boolean,
  ): Promise<SettingsView> =>
    isTauri()
      ? invoke<SettingsView>("set_compaction", {
          auto,
          atPercent,
          selfCompact,
        })
      : mock.setCompaction(auto, atPercent, selfCompact),

  /**
   * The account-wide cloud-sync switch. It is stored on the account, so this
   * also turns sync off in Hook Workspace and on the phone.
   */
  setCloudSync: (enabled: boolean): Promise<SettingsView> =>
    isTauri()
      ? invoke<SettingsView>("set_cloud_sync", { enabled })
      : mock.setCloudSync(enabled),

  /**
   * Save the user's own model endpoint for this product. The key is written to
   * this product's settings file only; leave `apiKey` empty to keep the key
   * already stored.
   */
  setCustomProvider: (
    baseUrl: string,
    apiKey: string,
    model: string,
  ): Promise<SettingsView> =>
    isTauri()
      ? invoke<SettingsView>("set_custom_provider", { baseUrl, apiKey, model })
      : mock.setCustomProvider(baseUrl, apiKey, model),

  clearCustomProvider: (): Promise<SettingsView> =>
    isTauri()
      ? invoke<SettingsView>("clear_custom_provider")
      : mock.clearCustomProvider(),

  /** Ask a personal endpoint which models it offers. Errors are shown inline. */
  /** Remember the model this chat answers with (and this computer's default). */
  setChatModel: (chatId: string, model: string | null): Promise<ChatMeta> =>
    isTauri()
      ? invoke<ChatMeta>("set_chat_model", { chatId, model })
      : mock.setChatModel(chatId, model),

  /**
   * Remember the thinking level this chat asks for, and the one new chats start
   * with. `chatId` is null while a new chat is still being written.
   */
  setChatThinking: (
    chatId: string | null,
    thinking: string | null,
  ): Promise<ChatMeta | null> =>
    isTauri()
      ? invoke<ChatMeta | null>("set_chat_thinking", { chatId, thinking })
      : mock.setChatThinking(chatId, thinking),

  /** The levels the chat's model publishes, or null when its card is silent. */
  thinkingLevels: (chatId: string | null): Promise<string[] | null> =>
    isTauri()
      ? invoke<string[] | null>("thinking_levels", { chatId })
      : mock.thinkingLevels(),

  /** The model new chats and coding agents start with. */
  setModel: (model: string | null): Promise<SettingsView> =>
    isTauri() ? invoke<SettingsView>("set_model", { model }) : mock.setModel(model),

  /** The models Hook's service sells, with prices. Empty without an account. */
  modelCatalogue: (): Promise<ModelCatalogue> =>
    isTauri() ? invoke<ModelCatalogue>("model_catalogue") : mock.modelCatalogue(),

  /** Prepaid credits, in USD. */
  creditsBalance: (): Promise<CreditBalance> =>
    isTauri() ? invoke<CreditBalance>("credits_balance") : mock.creditsBalance(),

  /** Await account providers before the welcome screen opens the setup form. */
  onboardingSettings: (): Promise<SettingsView> =>
    isTauri() ? invoke<SettingsView>("onboarding_settings") : mock.onboardingSettings(),

  /** Add one of the user's own endpoints, or change one that is here. */
  saveProvider: (input: {
    id?: string | null;
    name: string;
    baseUrl: string;
    apiKey?: string;
    model: string;
    models?: string[];
  }): Promise<SettingsView> =>
    isTauri()
      ? invoke<SettingsView>("save_provider", {
          id: input.id ?? null,
          name: input.name,
          baseUrl: input.baseUrl,
          apiKey: input.apiKey ?? null,
          model: input.model,
          models: input.models ?? null,
        })
      : mock.saveProvider(input),

  deleteProvider: (id: string): Promise<SettingsView> =>
    isTauri() ? invoke<SettingsView>("delete_provider", { id }) : mock.deleteProvider(id),

  /** Ask one of the user's endpoints which models it offers. */
  providerModels: (id: string): Promise<string[]> =>
    isTauri() ? invoke<string[]>("provider_models", { id }) : mock.providerModels(id),

  customModels: (baseUrl: string, apiKey: string, providerId?: string | null): Promise<string[]> =>
    isTauri()
      ? invoke<string[]>("custom_models", {
          baseUrl: baseUrl || null,
          apiKey: apiKey || null,
          providerId: providerId ?? null,
        })
      : mock.customModels(baseUrl, apiKey),

  /** Providers other tools on this computer already have (read-only). */
  providerImports: (): Promise<ProviderImportCandidate[]> =>
    isTauri() ? invoke<ProviderImportCandidate[]>("provider_imports") : mock.providerImports(),

  /**
   * "Connect with OpenRouter": the window runs a loopback sign-in the backend
   * receives; a plain browser tab (the mock preview) runs the headless one.
   */
  openRouter: async (): Promise<OpenRouterFlow> => {
    if (!isTauri()) return startOpenRouterHeadless();
    const started = await invoke<{ flowId: string; url: string }>("provider_openrouter_start", { headless: false });
    return {
      url: started.url,
      wait: async () => {
        for (;;) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          const poll = await invoke<{ status: string; apiKey?: string; message?: string }>("provider_openrouter_poll", { flowId: started.flowId });
          if (poll.status === "done" && poll.apiKey) return poll.apiKey;
          if (poll.status === "error") throw new Error(poll.message ?? "OpenRouter sign-in failed.");
        }
      },
      cancel: () => { void invoke("provider_openrouter_cancel", { flowId: started.flowId }); },
    };
  },

  openPath: (path: string): Promise<void> =>
    isTauri() ? invoke<void>("open_path", { path }) : Promise.resolve(),

  agentsOverview: (): Promise<AgentsOverview> =>
    isTauri() ? invoke<AgentsOverview>("agents_overview") : mock.agentsOverview(),

  agentTranscript: (agentId: string): Promise<AgentTranscript> =>
    isTauri()
      ? invoke<AgentTranscript>("agent_transcript", { agentId })
      : mock.agentTranscript(agentId),

  checkUpdate: (): Promise<UpdateInfo> =>
    isTauri() ? invoke<UpdateInfo>("check_update") : mock.checkUpdate(),

  installUpdate: (): Promise<void> =>
    isTauri() ? invoke<void>("install_update") : mock.installUpdate(),

  openStoreUpdate: (): Promise<void> =>
    isTauri() ? invoke<void>("open_store_update") : mock.openStoreUpdate(),

  reportMessage: (payload: ReportRequest): Promise<void> =>
    isTauri()
      ? invoke<void>("report_message", { payload })
      : mock.reportMessage(),

  /** Flag a task, document or board shown in the preview (user-generated text). */
  reportContent: (payload: ContentReport): Promise<void> =>
    isTauri()
      ? invoke<void>("report_content", { payload })
      : mock.reportContent(),

  previewState: (): Promise<PreviewView | null> =>
    isTauri()
      ? invoke<PreviewView | null>("preview_state")
      : mock.previewState(),

  memoryList: (): Promise<MemoryView> =>
    isTauri() ? invoke<MemoryView>("memory_list") : mock.memoryList(),

  memorySave: (text: string, pinned: boolean): Promise<MemoryView> =>
    isTauri()
      ? invoke<MemoryView>("memory_save", { text, pinned })
      : mock.memorySave(text, pinned),

  memoryUpdate: (
    id: string,
    text: string | null,
    pinned: boolean | null,
  ): Promise<MemoryView> =>
    isTauri()
      ? invoke<MemoryView>("memory_update", { id, text, pinned })
      : mock.memoryUpdate(id, text, pinned),

  memoryDelete: (id: string): Promise<MemoryView> =>
    isTauri()
      ? invoke<MemoryView>("memory_delete", { id })
      : mock.memoryDelete(id),

  memoryClear: (): Promise<MemoryView> =>
    isTauri() ? invoke<MemoryView>("memory_clear") : mock.memoryClear(),

  memorySetEnabled: (enabled: boolean): Promise<MemoryView> =>
    isTauri()
      ? invoke<MemoryView>("memory_set_enabled", { enabled })
      : mock.memorySetEnabled(enabled),

  syncStatus: (): Promise<SyncView> =>
    isTauri() ? invoke<SyncView>("sync_status") : mock.syncStatus(),

  /** The account's machines and this device's relay state. */
  devices: (): Promise<DevicesView> =>
    isTauri() ? invoke<DevicesView>("devices_list") : mock.devices(),

  subscribeChat: (chatId: string): Promise<void> =>
    isTauri() ? invoke<void>("subscribe_chat", { chatId }) : Promise.resolve(),

  unsubscribeChat: (chatId: string): Promise<void> =>
    isTauri() ? invoke<void>("unsubscribe_chat", { chatId }) : Promise.resolve(),

  renameDevice: (deviceId: string, name: string): Promise<DeviceView> =>
    isTauri()
      ? invoke<DeviceView>("device_rename", { deviceId, name })
      : mock.renameDevice(deviceId, name),

  setDeviceRemote: (deviceId: string, allowed: boolean): Promise<DeviceView> =>
    isTauri()
      ? invoke<DeviceView>("device_set_remote", { deviceId, allowed })
      : mock.setDeviceRemote(deviceId, allowed),

  removeDevice: (deviceId: string): Promise<void> =>
    isTauri()
      ? invoke<void>("device_remove", { deviceId })
      : mock.removeDevice(deviceId),

  syncNow: (): Promise<void> =>
    isTauri() ? invoke<void>("sync_now") : mock.syncNow(),


  stopChatAgents: (chatId: string): Promise<AgentsOverview> =>
    isTauri()
      ? invoke<AgentsOverview>("stop_chat_agents", { chatId })
      : mock.stopChatAgents(),

  stopRemoteAgent: (deviceId: string, agentId: string): Promise<void> =>
    isTauri()
      ? invoke<void>("stop_remote_agent", { deviceId, agentId })
      : Promise.resolve(),

  /** Start a conversation with a coding agent in a folder the user picked. */
  createCodingChat: (folder: string): Promise<ChatMeta> =>
    isTauri()
      ? invoke<ChatMeta>("create_coding_chat", { folder })
      : mock.createCodingChat(folder),

  /** Point an existing coding chat at a different folder. */
  setCodingChatFolder: (chatId: string, folder: string): Promise<ChatMeta> =>
    isTauri()
      ? invoke<ChatMeta>("set_coding_chat_folder", { chatId, folder })
      : mock.setCodingChatFolder(chatId, folder),

  /** Create a direct coding chat on another machine: in one of its projects,
   * or in a folder it walked to. */
  createRemoteCodingChat: (
    deviceId: string,
    target: RemoteTarget,
  ): Promise<ChatMeta> =>
    isTauri()
      ? invoke<ChatMeta>("create_remote_coding_chat", {
          deviceId,
          project: target.project ?? null,
          folder: target.folder ?? null,
        })
      : mock.createRemoteCodingChat(deviceId, target),

  /** Read the transcript from the machine that owns a cached chat. */
  fetchRemoteChat: (chatId: string): Promise<Chat> =>
    isTauri()
      ? invoke<Chat>("fetch_remote_chat", { chatId })
      : mock.fetchRemoteChat(chatId),

  /** The projects a machine offers for a direct coding chat. */
  remoteProjects: (deviceId: string): Promise<RemoteProject[]> =>
    isTauri()
      ? invoke<RemoteProject[]>("remote_projects", { deviceId })
      : mock.remoteProjects(deviceId),

  /** Create a project folder on another machine. */
  createRemoteProject: (
    deviceId: string,
    name: string,
    description = "",
  ): Promise<RemoteProject> =>
    isTauri()
      ? invoke<RemoteProject>("remote_create_project", {
          deviceId,
          name,
          description,
        })
      : mock.createRemoteProject(deviceId, name, description),

  /** One level of a machine's folders. `path: null` lists the places to start. */
  remoteFolders: (
    deviceId: string,
    path: string | null,
  ): Promise<RemoteFolders> =>
    isTauri()
      ? invoke<RemoteFolders>("remote_folders", { deviceId, path })
      : mock.remoteFolders(deviceId, path),

  /** Star or unstar a folder on another machine; answers its pinned paths. */
  pinRemoteFolder: (
    deviceId: string,
    path: string,
    pinned: boolean,
  ): Promise<string[]> =>
    isTauri()
      ? invoke<string[]>("remote_pin_folder", { deviceId, path, pinned })
      : mock.pinRemoteFolder(deviceId, path, pinned),

  /** The same Workspace request the Workspace window uses, with its server checks. */
  wsRequest: async (
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
    if (!isTauri()) throw new Error("Workspace is unavailable in this preview.");
    const result = await invoke<{ status: number; body: unknown }>("ws_request", {
      method,
      path,
      body: body ?? null,
    });
    if (result.status >= 400) {
      const message =
        (result.body as { error?: { message?: string } })?.error?.message ??
        "The workspace service refused that request.";
      throw new Error(message);
    }
    return result.body;
  },

  /** Read an export and report what importing it would do. Writes nothing. */
  importScan: (path: string): Promise<ImportPreview> =>
    isTauri()
      ? invoke<ImportPreview>("import_scan", { path })
      : mock.importScan(path),

  /** Write the conversations a scan counted. */
  importApply: (path: string): Promise<ImportSummary> =>
    isTauri()
      ? invoke<ImportSummary>("import_apply", { path })
      : mock.importApply(path),

  async pickImportFile(vendor: "chatgpt" | "claude"): Promise<string | null> {
    if (!isTauri()) return `${vendor}-export.zip`;
    const { open } = await import("@tauri-apps/plugin-dialog");
    const picked = await open({
      multiple: false,
      directory: false,
      title: "Choose the export you downloaded",
      filters: [{ name: "Conversation export", extensions: ["zip", "json"] }],
    });
    return typeof picked === "string" ? picked : null;
  },

  async pickFolder(title = "Choose a folder for your projects"): Promise<string | null> {
    if (!isTauri()) return "C:/Users/you/Documents/Hook/site";
    const { open } = await import("@tauri-apps/plugin-dialog");
    const picked = await open({
      directory: true,
      multiple: false,
      title,
    });
    return typeof picked === "string" ? picked : null;
  },
};

/** The answer to "export this window as a PDF". Mirrors `PdfExport` in hook-core. */
export interface PdfExport {
  path: string | null;
  direct: boolean;
}

export async function exportPdf(
  suggestedName: string,
  page: { widthIn: number; heightIn: number | null },
): Promise<PdfExport> {
  if (!isTauri()) return { path: null, direct: false };
  return invoke<PdfExport>("export_pdf", {
    suggestedName,
    pageWidth: page.widthIn,
    pageHeight: page.heightIn,
  });
}

/** One orientation run, as a base64 PDF, for a document that mixes sheets. */
export async function exportPdfBytes(
  page: { widthIn: number; heightIn: number },
): Promise<string> {
  if (!isTauri()) throw new Error("This platform cannot write a PDF without the print dialog.");
  return invoke<string>("export_pdf_bytes", {
    pageWidth: page.widthIn,
    pageHeight: page.heightIn,
  });
}

/** Save the PDF the renderer merged from several orientation runs. */
export async function savePdfBytes(suggestedName: string, data: string): Promise<PdfExport> {
  if (!isTauri()) throw new Error("This platform cannot write a PDF without the print dialog.");
  return invoke<PdfExport>("save_pdf_bytes", { suggestedName, data });
}

export async function openExternal(url: string): Promise<void> {
  if (!isTauri()) {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  try {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(url);
  } catch {
    /* ignore malformed or blocked links */
  }
}
