import { useEffect } from "react";
import { Toaster } from "sonner";
import { useWindowState, WorkspaceIcon } from "@hook/ui";
import { MessageSquare, Settings2 } from "lucide-react";
import { AppRail, type AppRailSpace } from "@hook/chat";

import { isTauri } from "./lib/bridge";
import { modKey } from "./lib/utils";

import { useChatStore } from "./store/useChatStore";
import { useShellStore, type Space } from "./store/useShellStore";
import { UPDATE_CHECK_INTERVAL, useUpdateStore } from "./store/useUpdateStore";
import { JobsPanel, type JobView } from "@hook/chat";
import { AgentBoard } from "./components/AgentBoard";
import { AgentInspector } from "./components/AgentInspector";
import { Composer } from "./components/Composer";
import { Hero } from "./components/Hero";
import { LoginScreen } from "./components/LoginScreen";
import { PaneHead } from "./components/PaneHead";
import { PreviewPanel } from "./components/PreviewPanel";
import { SettingsSheet } from "./components/SettingsSheet";
import { UpdatePrompt } from "./components/UpdatePrompt";
import { Sidebar } from "./components/Sidebar";
import { Thread } from "./components/Thread";
import { WorkspaceView } from "./WorkspaceView";

/**
 * The panel's list for a chat that has no jobs yet. It is one array for the
 * life of the window on purpose: a store selector that answers a fresh `[]`
 * on every read is a new snapshot every time, and React re-renders until it
 * gives up ("Maximum update depth exceeded") — a black window on startup.
 */
const NO_JOBS: JobView[] = [];

/** The two letters a profile disc shows: the name's initials, else the email's. */
function initialsOf(name: string | null | undefined, email: string | null | undefined): string {
  const words = (name ?? "").trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    return (words[0][0] + words[words.length - 1][0]).toUpperCase();
  }
  const source = (words[0] ?? email ?? "").trim();
  return source.slice(0, 2).toUpperCase() || "?";
}

export default function App() {
  const bootstrap = useChatStore((s) => s.bootstrap);
  const auth = useChatStore((s) => s.auth);
  const onboarding = useChatStore((s) => s.onboarding);
  const activeId = useChatStore((s) => s.activeId);
  const newChat = useChatStore((s) => s.newChat);
  const toggleSidebar = useChatStore((s) => s.toggleSidebar);
  const requestSearch = useChatStore((s) => s.requestSearch);
  const stop = useChatStore((s) => s.stop);
  const openSettings = useChatStore((s) => s.openSettings);
  const settingsOpen = useChatStore((s) => s.settingsOpen);
  const settingsPage = useChatStore((s) => s.settingsPage);
  const streaming = useChatStore((s) =>
    s.activeId ? Boolean(s.streams[s.activeId] || s.activity[s.activeId]) : false,
  );
  // The conversation's background scripts, live from the backend's jobs event.
  const jobs = useChatStore((s) => (s.activeId ? s.jobs[s.activeId] : undefined)) ?? NO_JOBS;
  const stopJob = useChatStore((s) => s.stopJob);
  const stopAllJobs = useChatStore((s) => s.stopAllJobs);

  const space = useShellStore((s) => s.space);
  const showSpace = useShellStore((s) => s.show);
  const workspaceReady = useShellStore((s) => s.workspaceReady);
  const workspaceTarget = useShellStore((s) => s.workspaceTarget);
  const openWorkspaceDocument = useShellStore((s) => s.openWorkspaceDocument);
  const clearWorkspaceTarget = useShellStore((s) => s.clearWorkspaceTarget);

  const maximized = useWindowState();
  const theme = useChatStore((s) => s.settings?.theme ?? "light");
  const signedIn = Boolean(auth?.signedIn);
  // Account choice and provider setup share the welcome screen. Chat shortcuts
  // and the rail only become available once that setup is complete.
  const inApp = Boolean(auth?.signedIn || auth?.local) && (onboarding === "complete" || onboarding === "skipped");
  // Workspace is the Workspace product's own tree, and it needs an account: a
  // local-only window stays in Chat, whatever space was last open.
  const view: Space = space === "workspace" && signedIn ? "workspace" : "chat";
  const checkUpdate = useUpdateStore((s) => s.check);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  // The release index is public, so this also runs before signing in: a build
  // below the supported floor must be able to say so on the login screen.
  useEffect(() => {
    void checkUpdate({ silent: true });
    const timer = window.setInterval(
      () => void checkUpdate({ silent: true }),
      UPDATE_CHECK_INTERVAL,
    );
    return () => window.clearInterval(timer);
  }, [checkUpdate]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!inApp) return;
      const mod = event.metaKey || event.ctrlKey;
      // Mod+1 and Mod+2 pick the space from anywhere, the way a browser picks
      // a tab — they work in either space and take the keys before the space's
      // own shortcuts see them.
      if (mod) {
        const key = event.key.toLowerCase();
        if (key === "1") {
          event.preventDefault();
          showSpace("chat");
          return;
        }
        if (key === "2") {
          event.preventDefault();
          if (signedIn) showSpace("workspace");
          else void openSettings("account");
          return;
        }
      }
      // The chat shortcuts must not fire behind Workspace: Cmd+B belongs to the
      // editor there, and Cmd+N and Cmd+K would act on a hidden list.
      if (view !== "chat") return;
      if (!mod) {
        if (
          event.key === "Escape" &&
          streaming &&
          !useChatStore.getState().inspectAgentId
        ) {
          event.preventDefault();
          void stop();
        }
        return;
      }
      const key = event.key.toLowerCase();
      if (key === "n") {
        event.preventDefault();
        newChat();
      } else if (key === "k") {
        event.preventDefault();
        requestSearch();
      } else if (key === "b") {
        event.preventDefault();
        toggleSidebar();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [newChat, requestSearch, streaming, stop, toggleSidebar, inApp, view, showSpace, signedIn, openSettings]);

  useEffect(() => {
    // These guards are the chat surface's: they keep a drop from navigating the
    // webview and a right-click from opening a browser menu. Workspace has its
    // own menus and its own drop targets, so it is left alone.
    if (!isTauri() || view !== "chat") return;
    const block = (event: Event) => {
      const target = event.target as HTMLElement | null;
      // Keep the native menu (cut/copy/paste) inside text fields.
      if (target?.closest("input, textarea")) return;
      event.preventDefault();
    };
    window.addEventListener("contextmenu", block);
    window.addEventListener("dragover", block);
    window.addEventListener("drop", block);
    return () => {
      window.removeEventListener("contextmenu", block);
      window.removeEventListener("dragover", block);
      window.removeEventListener("drop", block);
    };
  }, [view]);

  // Signing out puts the window back to Chat, so signing in again does not
  // land in a workspace that was open before.
  useEffect(() => {
    if (inApp && !signedIn && space === "workspace") showSpace("chat");
  }, [inApp, signedIn, space, showSpace]);

  if (!inApp) {
    return (
      <>
        <LoginScreen maximized={maximized} />
        <UpdatePrompt showBanner={false} />
        <Toaster
          theme={theme}
          position="bottom-center"
          offset={104}
          gap={8}
          toastOptions={{
            unstyled: true,
            classNames: { toast: "toast", actionButton: "toast-action" },
          }}
        />
      </>
    );
  }

  const spaces: AppRailSpace[] = [
    {
      id: "chat",
      label: "Chat",
      icon: <MessageSquare strokeWidth={1.8} />,
      active: view === "chat",
      shortcut: `${modKey}1`,
      onSelect: () => showSpace("chat"),
    },
    {
      id: "workspace",
      label: "Workspace",
      icon: <WorkspaceIcon className="app-rail-workspace-icon" />,
      active: view === "workspace",
      shortcut: `${modKey}2`,
      onSelect: () => {
        if (signedIn) showSpace("workspace");
        else void openSettings("account");
      },
    },
  ];

  return (
    <div className="app-frame" data-maximized={maximized}>
      <AppRail
        spaces={spaces}
        settings={{
          label: "Settings",
          icon: <Settings2 strokeWidth={1.8} />,
          active: settingsOpen && settingsPage !== "account",
          onSelect: () => void openSettings(),
        }}
        profile={{
          label: auth?.name ? `${auth.name} — Account & Credits` : "Account & Credits",
          initials: initialsOf(auth?.name, auth?.email),
          active: settingsOpen && settingsPage === "account",
          onSelect: () => void openSettings("account"),
        }}
      />

      {/* Both halves stay mounted once visited: switching spaces is a class, not
          an unmount, so an open document, the caret in it, a draft and the
          thread's scroll are all where they were left. The hidden one keeps
          its layout (visibility) and gives up its input (inert). */}
      <div
        className="space space-chat"
        data-hidden={view !== "chat"}
        aria-hidden={view !== "chat" || undefined}
        inert={view !== "chat"}
      >
        <Sidebar />
        <main className="pane">
          <PaneHead />
          <UpdatePrompt />
          <div className="pane-body">
            {activeId ? (
              <>
                <Thread />
                <div className="composer-dock">
                  <JobsPanel
                    jobs={jobs}
                    onStop={(id) => void stopJob(id)}
                    onStopAll={() => void stopAllJobs()}
                  />
                  <AgentBoard />
                  <Composer />
                </div>
              </>
            ) : (
              <Hero />
            )}
          </div>
        </main>
        <PreviewPanel
          onOpenWorkspace={(document) => {
            openWorkspaceDocument({ projectId: document.projectId, documentId: document.id });
          }}
        />
        <AgentInspector />
      </div>

      <div
        className="space space-workspace"
        data-hidden={view !== "workspace"}
        aria-hidden={view !== "workspace" || undefined}
        inert={view !== "workspace"}
      >
        {workspaceReady && signedIn && auth ? (
          <WorkspaceView
            auth={auth}
            maximized={maximized}
            onAuth={(next) => useChatStore.setState({ auth: next })}
            initialOpen={workspaceTarget}
            onInitialOpenDone={clearWorkspaceTarget}
            onOpenSettings={(page) => void openSettings(page ?? undefined)}
          />
        ) : null}
      </div>

      <SettingsSheet />
      <Toaster
        theme={theme}
        position="bottom-center"
        offset={104}
        gap={8}
        toastOptions={{
          unstyled: true,
          classNames: { toast: "toast", actionButton: "toast-action" },
        }}
      />
    </div>
  );
}
