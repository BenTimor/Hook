import { useEffect, useState } from "react";

import { mobile } from "./lib/api";
import { BACK_LAYER, useBackHandler } from "./lib/back";
import { useDrawer } from "./lib/useDrawer";
import { useMobileAppearance } from "./lib/useMobileAppearance";
import { useMobileChat } from "./store/useMobileChat";
import { AppHeader } from "./components/AppHeader";
import { ChatDrawer } from "./components/ChatDrawer";
import { Conversation } from "./components/Conversation";
import { Home } from "./components/Home";
import { Onboarding } from "./components/Onboarding";
import { PreviewSheet } from "./components/PreviewSheet";
import { SettingsSheet } from "./components/SettingsSheet";
import { WorkspaceTasks } from "./components/WorkspaceTasks";
import { WorkspaceDocumentScreen } from "./components/WorkspaceDocumentScreen";
import type { WorkspaceDocument } from "@hook/chat";

type View = "chats" | "workspace";

/**
 * Hook on a phone.
 *
 * One shell, one top bar and one drawer. The welcome screen and a conversation
 * are the same chat surface with or without an id; Workspace is the other
 * section in the drawer. The chat, composer, report dialog and Workspace
 * preview all come from `@hook/chat`; what lives here is the phone's chrome.
 * Before that shell opens, `Onboarding` keeps account choice, the shared
 * provider readiness check and provider setup on one first-run surface.
 */
export function App() {
  const ready = useMobileChat((s) => s.ready);
  const auth = useMobileChat((s) => s.auth);
  const activeId = useMobileChat((s) => s.activeId);
  const chats = useMobileChat((s) => s.chats);
  const devices = useMobileChat((s) => s.devices?.devices);
  const error = useMobileChat((s) => s.error);
  const init = useMobileChat((s) => s.init);
  const newChat = useMobileChat((s) => s.newChat);
  const open = useMobileChat((s) => s.open);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsPage, setSettingsPage] = useState<"models" | null>(null);
  const [view, setView] = useState<View>("chats");
  const [workspaceDocument, setWorkspaceDocument] = useState<WorkspaceDocument | null>(null);
  const drawer = useDrawer();

  useBackHandler(BACK_LAYER.drawer, drawer.open, drawer.closeDrawer);
  useBackHandler(BACK_LAYER.screen, Boolean(workspaceDocument), () => setWorkspaceDocument(null));

  // A phone with no account is still a phone running Hook: the screens below
  // read this, and only the parts that need an account are missing.
  const active = Boolean(auth?.signedIn || auth?.local);
  const onboarding = useMobileChat((s) => s.onboarding);
  const inApp = active && (onboarding === "complete" || onboarding === "skipped");
  // Only the sign-in hero paints the green band under the status bar; the
  // provider stages sit on the plain canvas and read the normal status icons.
  useMobileAppearance(ready && !active);

  useEffect(() => {
    void init();
    // One subscription for the life of the window: streaming replies, the
    // preview the agent opened, sign-in finishing in the background, and the
    // chats the sync engine pulled while the screen was open.
    const offChat = mobile.onChatEvent((chatId, event) =>
      useMobileChat.getState().handleEvent(chatId, event),
    );
    const offRows = mobile.onChatRows((event) =>
      useMobileChat.getState().handleRows(event),
    );
    const offPreview = mobile.onPreview((event) =>
      useMobileChat.getState().handlePreview(event),
    );
    const offAuth = mobile.onAuth((view) =>
      useMobileChat.getState().handleAuth(view),
    );
    const offSync = mobile.onSync((event) =>
      useMobileChat.getState().handleSync(event),
    );
    const offDevices = mobile.onDevices((view) =>
      useMobileChat.getState().handleDevices(view),
    );
    const offTurn = mobile.onTurn((turn) =>
      useMobileChat.getState().handleTurn(turn),
    );
    return () => {
      offChat();
      offRows();
      offPreview();
      offAuth();
      offSync();
      offDevices();
      offTurn();
    };
  }, [init]);

  // Coming back to the app is when a session revoked in the meantime shows:
  // the cached account is checked again, as the desktop welcome does on window
  // focus. Local mode has no account to ask about.
  useEffect(() => {
    const onVisible = () => {
      if (document.hidden) return;
      const state = useMobileChat.getState();
      if (state.auth?.signedIn) void state.refreshAuth();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);

  // Signing out puts every screen back to the start, so signing back in does
  // not land on an archive or a task screen that was open before. Provider
  // onboarding is not a sign-out and keeps the shell's place underneath.
  useEffect(() => {
    if (!active) {
      setView("chats");
      drawer.closeDrawer();
    }
    // The drawer handles are new on every render; only the account transition
    // should run this.
  }, [active]);

  if (!ready) {
    return <div className="screen splash" aria-busy="true" />;
  }

  if (!inApp) {
    return <Onboarding />;
  }

  const activeChat = chats.find((chat) => chat.id === activeId);
  const machine = activeChat?.remote
    ? devices?.find((device) => device.id === activeChat.deviceId)?.name ??
      activeChat.deviceName ??
      "another machine"
    : null;
  const subtitle =
    view === "workspace"
      ? "Workspace"
      : activeChat
        ? machine
          ? `${activeChat.title} · On ${machine}`
          : activeChat.title
        : null;

  const startNewChat = () => {
    newChat();
    setView("chats");
    drawer.closeDrawer();
  };

  const selectChat = (chatId: string) => {
    void open(chatId);
    setView("chats");
    drawer.closeDrawer();
  };

  const goWorkspace = () => {
    setView("workspace");
    drawer.closeDrawer();
  };

  const openSettingsAt = (page: "models" | null = null) => {
    drawer.closeDrawer();
    setSettingsPage(page);
    setSettingsOpen(true);
  };

  const openSettings = () => openSettingsAt(null);

  if (workspaceDocument) {
    return (
      <WorkspaceDocumentScreen
        document={workspaceDocument}
        onClose={() => setWorkspaceDocument(null)}
      />
    );
  }

  return (
    <div className="app">
      <AppHeader
        onMenu={drawer.openDrawer}
        onNewChat={startNewChat}
        subtitle={subtitle}
      />

      {view === "workspace" ? (
        <WorkspaceTasks />
      ) : activeId ? (
        <Conversation onOpenSettings={() => openSettingsAt("models")} />
      ) : (
        <Home
          onWorkspace={goWorkspace}
          onSettings={openSettings}
          onOpenSettings={() => openSettingsAt("models")}
        />
      )}

      {error ? (
        <button
          className="toast"
          onClick={() => useMobileChat.setState({ error: null })}
        >
          {error}
        </button>
      ) : null}

      {!drawer.open ? (
        <div
          className="drawer-edge"
          aria-hidden="true"
          {...drawer.edgeProps}
        />
      ) : null}

      <ChatDrawer
        open={drawer.open}
        dragging={drawer.dragging}
        style={drawer.style}
        backdropStyle={drawer.backdropStyle}
        panelProps={drawer.panelProps}
        backdropProps={drawer.backdropProps}
        onClose={drawer.closeDrawer}
        onNewChat={startNewChat}
        onSelectChat={selectChat}
        onSettings={openSettings}
      />

      <PreviewSheet onOpenWorkspace={setWorkspaceDocument} />
      {settingsOpen ? (
        <SettingsSheet
          initialPage={settingsPage}
          onClose={() => {
            setSettingsOpen(false);
            setSettingsPage(null);
          }}
        />
      ) : null}
    </div>
  );
}