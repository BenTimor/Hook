import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { isTauri } from "@hook/ui";

import { demo } from "./demo";
import { startOpenRouterHeadless } from "@hook/chat";
import type { ChatQuestionAnswers, ModelProviderInput, OpenRouterFlow } from "@hook/chat";
import type {
  AppInfo,
  AuthView,
  Chat,
  ChatContextView,
  ChatMeta,
  ChatPage,
  ChatRowsEvent,
  ChatView,
  CreditBalance,
  DeviceView,
  DevicesView,
  ModelCatalogue,
  PreviewEvent,
  RemoteFolders,
  RemoteProject,
  RemoteTarget,
  SettingsView,
  SlashCommand,
  StreamEvent,
  SyncEvent,
  SyncView,
  TurnView,
} from "./types";

/**
 * What a Stop got: whether an engine was told to stop, and the display name of
 * the machine or process the stop was handed to when it ran elsewhere (absent
 * when nothing was running anywhere or the stop was local).
 */
export type StopOutcome = { stopped: boolean; owner?: string };

/**
 * The phone's whole IPC surface.
 *
 * It is deliberately small: `hook-core` runs with `Capabilities::mobile()`, so
 * there is no agent, no folder picker and no installer here. Every call has a
 * browser fallback so `pnpm --dir apps/mobile dev` renders a working shell with
 * demo data — the same two-backend shape the desktop's `bridge.ts` uses.
 */

export const mobile = {
  /** The native photo picker/camera, without the WebView's source chooser. */
  pickImages: (source: "camera" | "photos", limit: number) =>
    invoke<{ images: { dataUrl: string; width: number; height: number }[] }>(
      "plugin:mobile-shell|pick_images", { source, limit },
    ),

  appInfo: (): Promise<AppInfo> =>
    isTauri() ? invoke<AppInfo>("app_info") : demo.appInfo(),

  /**
   * The native status bar, keyboard traits and backing views follow the screen
   * and palette. RGB comes from the shared canvas token. A no-op elsewhere.
   */
  setStatusBarStyle: (style: "light" | "dark", background?: [number, number, number]): Promise<void> =>
    isTauri()
      ? invoke<void>("set_status_bar_style", { style, background })
      : Promise.resolve(),

  /**
   * A native tap for a long press. iOS has no web haptics API; the command is
   * a no-op on a platform without one, so the caller never branches.
   */
  haptic: (): Promise<void> =>
    isTauri() ? invoke<void>("haptic_feedback") : Promise.resolve(),

  authStatus: (): Promise<AuthView> =>
    isTauri() ? invoke<AuthView>("auth_status") : demo.authStatus(),

  authLogin: (): Promise<AuthView> =>
    isTauri() ? invoke<AuthView>("auth_login") : demo.authLogin(),

  authCancelLogin: (): Promise<AuthView> =>
    isTauri() ? invoke<AuthView>("auth_cancel_login") : demo.authCancelLogin(),

  authRefresh: (): Promise<AuthView> =>
    isTauri() ? invoke<AuthView>("auth_refresh") : demo.authStatus(),

  authLogout: (): Promise<AuthView> =>
    isTauri() ? invoke<AuthView>("auth_logout") : demo.authLogout(),
  /** Delete the account itself, not just this session. */
  deleteAccount: (): Promise<AuthView> =>
    isTauri()
      ? invoke<AuthView>("auth_delete_account")
      : demo.authDeleteAccount(),

  /** This phone's own answer: run without an account, or go back to sign-in. */
  authUseLocally: (local: boolean): Promise<AuthView> =>
    isTauri()
      ? invoke<AuthView>("auth_use_locally", { local })
      : demo.authUseLocally(local),

  /**
   * Whether this build has a native account sheet. Android answers yes; a
   * desktop has none, which is why the desktop keeps the device flow.
   */
  googleAvailable: (): Promise<boolean> =>
    isTauri()
      ? invoke<{ google: boolean }>("plugin:google-signin|available")
          .then((value) => Boolean(value?.google))
          .catch(() => false)
      : Promise.resolve(false),

  /** The Google client id this server expects a native token to name. */
  googleClientId: (): Promise<string | null> =>
    isTauri() ? invoke<string | null>("auth_google_config") : Promise.resolve(null),

  /**
   * The phone's own account sheet, then the exchange that turns its ID token
   * into a session. The token never leaves this process except to the server
   * that issued the account.
   */
  signInWithGoogle: async (): Promise<AuthView> => {
    const clientId = await mobile.googleClientId();
    if (!clientId) {
      throw new Error("This build has no Google sign-in configured.");
    }
    void mobile.trackEvent("sign_in_started");
    let idToken: string;
    try {
      ({ idToken } = await invoke<{ idToken: string }>(
        "plugin:google-signin|sign_in",
        { serverClientId: clientId },
      ));
    } catch (error) {
      // Closing the account sheet is a decision; any other failure is the
      // sheet itself. The exchange's own failures are reported by auth_google.
      void mobile.trackEvent(
        "sign_in_failed",
        /cancel/i.test(String(error)) ? "cancelled" : "google",
      );
      throw error;
    }
    return invoke<AuthView>("auth_google", { idToken });
  },

  /**
   * The phone's read-only window into Hook Workspace. The backend keeps the
   * permission checks; this is the same `ws_request` command the workspace
   * window uses.
   */
  wsRequest: async (
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
    if (!isTauri()) return demo.wsRequest(method, path, body);
    // The command returns the status beside the body, because a 403 or a 409
    // is an answer, not a transport failure. The screen only wants the body,
    // and a refusal has to read like a sentence.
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

  listChats: (): Promise<ChatMeta[]> =>
    isTauri() ? invoke<ChatMeta[]>("list_chats") : demo.listChats(),

  getChat: (chatId: string): Promise<Chat> =>
    isTauri() ? invoke<Chat>("get_chat", { chatId }) : demo.getChat(chatId),

  /**
   * Open a conversation: its meta and the newest page of rows this machine
   * holds. A chat the account knows but this phone has not loaded yet answers
   * `ordered: false` with no rows; the rows follow as `hook://chat-rows`.
   */
  openChat: (chatId: string): Promise<ChatView> =>
    isTauri()
      ? invoke<ChatView>("open_chat", { chatId })
      : demo.openChat(chatId),

  /** The older page of history directly before `beforeId`, ascending. */
  chatBefore: (
    chatId: string,
    beforeId: string,
    limit?: number,
  ): Promise<ChatPage> =>
    isTauri()
      ? invoke<ChatPage>("chat_before", {
          chatId,
          beforeId,
          limit: limit ?? null,
        })
      : demo.chatBefore(chatId, beforeId, limit),

  /** How full this conversation's context window is, for the meter under it. */
  chatContext: (chatId: string): Promise<ChatContextView> =>
    isTauri()
      ? invoke<ChatContextView>("chat_context", { chatId })
      : demo.chatContext(chatId),

  /** Read a cached remote chat's transcript from the machine that owns it. */
  fetchRemoteChat: (chatId: string): Promise<Chat> =>
    isTauri()
      ? invoke<Chat>("fetch_remote_chat", { chatId })
      : demo.fetchRemoteChat(chatId),

  /** Start a direct coding chat on another machine: in one of its projects,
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
      : demo.createRemoteCodingChat(deviceId, target),

  /** One level of a machine's folders. `path: null` lists the places. */
  remoteFolders: (
    deviceId: string,
    path: string | null,
  ): Promise<RemoteFolders> =>
    isTauri()
      ? invoke<RemoteFolders>("remote_folders", { deviceId, path })
      : demo.remoteFolders(deviceId, path),

  /** Star or unstar a folder on another machine; answers its pinned paths. */
  pinRemoteFolder: (
    deviceId: string,
    path: string,
    pinned: boolean,
  ): Promise<string[]> =>
    isTauri()
      ? invoke<string[]>("remote_pin_folder", { deviceId, path, pinned })
      : demo.pinRemoteFolder(deviceId, path, pinned),

  remoteProjects: (deviceId: string): Promise<RemoteProject[]> =>
    isTauri()
      ? invoke<RemoteProject[]>("remote_projects", { deviceId })
      : demo.remoteProjects(deviceId),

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
      : demo.createRemoteProject(deviceId, name, description),

  renameChat: (chatId: string, title: string): Promise<void> =>
    isTauri()
      ? invoke<void>("rename_chat", { chatId, title })
      : demo.renameChat(chatId, title),

  setPinned: (chatId: string, pinned: boolean): Promise<void> =>
    isTauri()
      ? invoke<void>("set_pinned", { chatId, pinned })
      : demo.setPinned(chatId, pinned),

  deleteChat: (chatId: string): Promise<void> =>
    isTauri() ? invoke<void>("delete_chat", { chatId }) : demo.deleteChat(chatId),

  /**
   * Send a message. `messageId` is the id of the optimistic row the window
   * already shows: the backend stores the user's row under it, so the row on
   * screen IS the stored row.
   */
  sendMessage: (
    chatId: string | null,
    text: string,
    images: { dataUrl: string; width: number; height: number }[] = [],
    messageId?: string,
  ): Promise<string> =>
    isTauri()
      ? invoke<string>("send_message", {
          chatId,
          text,
          images,
          messageId: messageId ?? null,
        })
      : demo.sendMessage(chatId, text, images, messageId),

  stopStream: (chatId: string): Promise<StopOutcome> =>
    isTauri() ? invoke<StopOutcome>("stop_stream", { chatId }) : demo.stopStream(),

  regenerate: (chatId: string): Promise<void> =>
    isTauri() ? invoke<void>("regenerate", { chatId }) : demo.noop(),

  /** Resume a reply that was cut off before it finished. */
  continueTurn: (chatId: string): Promise<void> =>
    isTauri() ? invoke<void>("continue_turn", { chatId }) : demo.noop(),

  editMessage: (chatId: string, messageId: string, text: string): Promise<void> =>
    isTauri()
      ? invoke<void>("edit_message", { chatId, messageId, text })
      : demo.noop(),

  /** Answer a question the agent asked; the turn is parked on it. */
  answerQuestion: (
    chatId: string,
    messageId: string,
    answers: ChatQuestionAnswers,
  ): Promise<void> =>
    isTauri()
      ? invoke<void>("answer_question", { chatId, messageId, answers })
      : demo.noop(),

  declineQuestion: (chatId: string, messageId: string): Promise<void> =>
    isTauri()
      ? invoke<void>("decline_question", { chatId, messageId })
      : demo.noop(),

  getSettings: (): Promise<SettingsView> =>
    isTauri() ? invoke<SettingsView>("get_settings") : demo.getSettings(),

  /** Wait for account providers before deciding whether first-run setup needs a key. */
  onboardingSettings: (): Promise<SettingsView> =>
    isTauri()
      ? invoke<SettingsView>("onboarding_settings")
      : demo.onboardingSettings(),

  setTheme: (theme: "light" | "dark"): Promise<SettingsView> =>
    isTauri() ? invoke<SettingsView>("set_theme", { theme }) : demo.setTheme(theme),

  /** Share anonymous usage analytics, or stop this phone sending them. */
  setAnalyticsEnabled: (enabled: boolean): Promise<SettingsView> =>
    isTauri()
      ? invoke<SettingsView>("set_analytics_enabled", { enabled })
      : demo.setAnalyticsEnabled(enabled),

  /** One fixed analytics event from the window; the backend checks the pair. */
  trackEvent: (kind: string, detail?: string): Promise<void> =>
    isTauri()
      ? invoke<void>("track_event", { kind, detail: detail ?? null })
      : Promise.resolve(),

  /** Commands the composer may offer. Empty unless advanced mode is on. */
  slashCommands: (): Promise<SlashCommand[]> =>
    isTauri() ? invoke<SlashCommand[]>("slash_commands") : demo.slashCommands(),

  setAdvancedMode: (enabled: boolean): Promise<SettingsView> =>
    isTauri()
      ? invoke<SettingsView>("set_advanced_mode", { enabled })
      : demo.setAdvancedMode(enabled),

  /** How long conversations are folded. Account state, so the computer follows. */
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
      : demo.setCompaction(auto, atPercent, selfCompact),

  /** The account-wide switch; the same one the desktop flips. */
  setCloudSync: (enabled: boolean): Promise<SettingsView> =>
    isTauri()
      ? invoke<SettingsView>("set_cloud_sync", { enabled })
      : demo.setCloudSync(enabled),

  /** This phone's own endpoint and key. The key stays in this app's container. */
  setChatModel: (chatId: string, model: string | null) =>
    isTauri()
      ? invoke<ChatMeta>("set_chat_model", { chatId, model })
      : demo.setChatModel(chatId, model),

  setModel: (model: string | null) =>
    isTauri() ? invoke<SettingsView>("set_model", { model }) : demo.setModel(model),

  /** Remember the thinking level this chat asks for (and new chats start with). */
  setChatThinking: (chatId: string | null, thinking: string | null) =>
    isTauri()
      ? invoke<ChatMeta | null>("set_chat_thinking", { chatId, thinking })
      : demo.setChatThinking(chatId, thinking),

  /** The levels the chat's model publishes, or null when its card is silent. */
  thinkingLevels: (chatId: string | null): Promise<string[] | null> =>
    isTauri()
      ? invoke<string[] | null>("thinking_levels", { chatId })
      : demo.thinkingLevels(),

  modelCatalogue: () =>
    isTauri() ? invoke<ModelCatalogue>("model_catalogue") : demo.modelCatalogue(),

  creditsBalance: () =>
    isTauri() ? invoke<CreditBalance>("credits_balance") : demo.creditsBalance(),

  saveProvider: (input: ModelProviderInput): Promise<SettingsView> =>
    isTauri()
      ? invoke<SettingsView>("save_provider", {
          id: input.id ?? null,
          name: input.name,
          baseUrl: input.baseUrl,
          apiKey: input.apiKey ?? null,
          model: input.model,
          models: input.models ?? null,
        })
      : demo.saveProvider(input),

  deleteProvider: (id: string): Promise<SettingsView> =>
    isTauri() ? invoke<SettingsView>("delete_provider", { id }) : demo.deleteProvider(id),

  /**
   * "Connect with OpenRouter": the phone runs the headless PKCE flow in the
   * WebView; the desktop-style loopback only exists in a plain browser tab.
   */
  openRouter: (): Promise<OpenRouterFlow> => {
    if (!isTauri()) return startOpenRouterHeadless();
    return invoke<{ flowId: string; url: string }>("provider_openrouter_start", {
      headless: true,
    }).then(({ flowId, url }) => ({
      url,
      submit: (code: string) =>
        invoke<string>("provider_openrouter_complete", { flowId, code }),
      cancel: () => {
        void invoke("provider_openrouter_cancel", { flowId });
      },
    }));
  },

  customModels: (baseUrl: string, apiKey: string, providerId?: string | null): Promise<string[]> =>
    isTauri()
      ? invoke<string[]>("custom_models", {
          baseUrl: baseUrl || null,
          apiKey: apiKey || null,
          providerId: providerId ?? null,
        })
      : demo.customModels(baseUrl, apiKey, providerId),

  syncStatus: (): Promise<SyncView> =>
    isTauri() ? invoke<SyncView>("sync_status") : demo.syncStatus(),

  /** The account's machines and this phone's relay state. */
  devices: (): Promise<DevicesView> =>
    isTauri() ? invoke<DevicesView>("devices_list") : demo.devices(),

  subscribeChat: (chatId: string): Promise<void> =>
    isTauri() ? invoke<void>("subscribe_chat", { chatId }) : Promise.resolve(),

  unsubscribeChat: (chatId: string): Promise<void> =>
    isTauri() ? invoke<void>("unsubscribe_chat", { chatId }) : Promise.resolve(),

  renameDevice: (deviceId: string, name: string): Promise<DeviceView> =>
    isTauri()
      ? invoke<DeviceView>("device_rename", { deviceId, name })
      : demo.renameDevice(deviceId, name),

  setDeviceRemote: (deviceId: string, allowed: boolean): Promise<DeviceView> =>
    isTauri()
      ? invoke<DeviceView>("device_set_remote", { deviceId, allowed })
      : demo.setDeviceRemote(deviceId, allowed),

  removeDevice: (deviceId: string): Promise<void> =>
    isTauri()
      ? invoke<void>("device_remove", { deviceId })
      : demo.removeDevice(deviceId),

  syncNow: (): Promise<void> =>
    isTauri() ? invoke<void>("sync_now") : demo.noop(),

  previewState: (): Promise<PreviewEvent | null> =>
    isTauri() ? invoke<PreviewEvent | null>("preview_state") : demo.previewState(),

  exportPdf: (
    suggestedName: string,
    page: { widthIn: number; heightIn: number | null },
  ): Promise<{ path: string | null; direct: boolean }> =>
    isTauri()
      ? invoke<{ path: string | null; direct: boolean }>("export_pdf", {
          suggestedName,
          pageWidth: page.widthIn,
          pageHeight: page.heightIn,
        })
      : Promise.resolve({ path: null, direct: false }),

  reportMessage: (payload: Record<string, unknown>): Promise<void> =>
    isTauri() ? invoke<void>("report_message", { payload }) : demo.noop(),

  reportContent: (payload: Record<string, unknown>): Promise<void> =>
    isTauri() ? invoke<void>("report_content", { payload }) : demo.noop(),

  openUrl: (url: string): Promise<void> =>
    isTauri() ? invoke<void>("open_url", { url }) : demo.openUrl(url),

  // The command's argument is `attachmentId`; Tauri renames a command argument
  // to camelCase, so anything else is a missing field and every picture fails
  // to load — which on a phone is a message with nothing in it.
  readImage: (chatId: string, attachmentId: string): Promise<string> =>
    isTauri()
      ? invoke<string>("read_image", { chatId, attachmentId })
      : Promise.resolve(""),

  /** Any picture Hook holds, by id: a document's picture on a phone. */
  pictureDataUrl: (pictureId: string): Promise<string | undefined> =>
    isTauri()
      ? invoke<string>("picture_data_url", { pictureId }).catch(() => undefined)
      : Promise.resolve(undefined),

  /** A finished turn and a coding-agent note both arrive here. */
  onChatEvent: (listener: (chatId: string, event: StreamEvent) => void): (() => void) =>
    isTauri()
      ? subscribe("hook://chat", (payload: { chatId: string; event: StreamEvent }) =>
          listener(payload.chatId, payload.event),
        )
      : demo.onChat(listener),

  /** Every persisted change to a chat's rows, order or meta. */
  onChatRows: (listener: (event: ChatRowsEvent) => void): (() => void) =>
    isTauri() ? subscribe("hook://chat-rows", listener) : demo.onChatRows(listener),

  onPreview: (listener: (event: PreviewEvent) => void): (() => void) =>
    isTauri() ? subscribe("hook://preview", listener) : demo.onPreview(listener),

  onAuth: (listener: (event: AuthView) => void): (() => void) =>
    subscribe("hook://auth", listener),

  onSync: (listener: (event: SyncEvent) => void): (() => void) =>
    subscribe("hook://sync", listener),

  /** The relay's presence changed, or this phone's connection did. */
  onDevices: (listener: (view: DevicesView) => void): (() => void) =>
    subscribe("hook://devices", listener),

  /** Who is running an open chat's turn, when that changes (a hand-over, a release, an expiry). */
  onTurn: (listener: (turn: TurnView) => void): (() => void) =>
    subscribe("hook://turn", listener),
};

function subscribe<T>(event: string, listener: (payload: T) => void): () => void {
  if (!isTauri()) return () => {};
  const pending = listen<T>(event, (message) => listener(message.payload));
  return () => {
    void pending.then((off) => off()).catch(() => {});
  };
}

/** Re-exported so a component never imports Tauri directly. */
export { isTauri };