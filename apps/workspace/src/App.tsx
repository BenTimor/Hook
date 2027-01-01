import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, Check, Code2, FileDown, FileText, Menu, Minus, MoreHorizontal, Plus, Trash2, X } from "lucide-react";
import {
  Dialog,
  TextFieldDialog,
  WindowControls,
  WorkspaceMark,
  applyTheme,
  useWindowState,
} from "@hook/ui";
import type { DocumentExportRequest, DocumentExportResult } from "@hook/chat";
import {
  DocumentMarkdown,
  PAPERS,
  exportFileName,
  pageMetrics,
  paginateMarkdown,
  parsePageSelection,
  readDocumentMeta,
  splitMarkdownPages,
  withDocumentMeta,
  type PageOrientation,
  type PageSize,
} from "@hook/markdown";

import {
  api,
  exportPdf,
  exportPdfBytes,
  onAuthEvent,
  savePdfBytes,
  type AuthView,
} from "./lib/bridge";
import { chatTransport, setChatContext } from "./lib/chatTransport";
import { ensurePictures, embedsReady, pictureIdsIn } from "@hook/markdown";

import {
  laidOut,
  layOutForPrint,
  layoutRuns,
  mergePdfParts,
  paperSheet,
  picturesReady,
  printDialog,
  withPaper,
} from "./lib/pdf";
import { rememberOpened } from "./lib/projectShortcuts";
import {
  DOCUMENT_ZOOM_MAX,
  DOCUMENT_ZOOM_MIN,
  formatZoom,
  nearestZoom,
  readDocumentZoom,
  saveDocumentZoom,
  stepZoom,
  wheelDistance,
  wheelZoom,
} from "./lib/documentZoom";
import type { DocumentMeta } from "./lib/types";
import { WorkspaceOnboarding, useWorkspaceOnboarding } from "./components/WorkspaceOnboarding";
import { stopPolling, useWorkspaceStore } from "./store/useWorkspaceStore";
import { BoardPage, TaskPanel } from "./components/BoardView";
import { DocumentEditor, type DocumentEditorHandle } from "./components/DocumentEditor";
import { RoadmapPage } from "./components/RoadmapPage";
import { BrainstormPage } from "./components/BrainstormPage";
import { InvitesPanel } from "./components/MembersPanel";
import { ProjectHome } from "./components/ProjectHome";
import { Sidebar } from "./components/Sidebar";
import { WorkspaceHome } from "./components/WorkspaceHome";
import { WorkspaceSettings } from "./components/WorkspaceSettings";
import { WorkspaceChatDock } from "./components/WorkspaceChatDock";

export default function App() {
  const maximized = useWindowState();
  const isMac = document.documentElement.dataset.platform === "mac";
  const [auth, setAuth] = useState<AuthView | null>(null);
  const setup = useWorkspaceOnboarding(auth);

  useEffect(() => {
    // Check the cached account on launch, the way the chat window does: an
    // account deleted or revoked while this window was closed drops back to
    // the account choice instead of trusting a dead session.
    void api.authRefresh().then(setAuth);
    // The palette is this product's, and the login screen is already painted
    // before the Settings dialog has been opened once.
    void api.getSettings().then((settings) => applyTheme(settings.theme));
    return onAuthEvent(setAuth);
  }, []);

  if (!auth || (!auth.signedIn && !auth.local) || (setup.stage !== "complete" && setup.stage !== "skipped")) {
    return <WorkspaceOnboarding auth={auth} setAuth={setAuth} maximized={maximized} setup={setup} />;
  }
  return (
    <Workspace
      auth={auth}
      setAuth={setAuth}
      maximized={maximized}
      windowControls={!isMac}
      onAddProvider={setup.connect}
      onSettingsChanged={() => void setup.prepare()}
      onSignIn={() => setAuth({ signedIn: false, state: "signed_out" })}
    />
  );
}

const EMPTY: never[] = [];

export function Workspace({
  auth,
  setAuth,
  maximized,
  onChat,
  initialOpen,
  onInitialOpenDone,
  windowControls = true,
  chat = true,
  embedded = false,
  onOpenSettings,
  homeSetup,
  onAddProvider,
  onSettingsChanged,
  onSignIn,
}: {
  auth: AuthView;
  setAuth: (view: AuthView) => void;
  maximized: boolean;
  /** The chat product's way back, offered at the top of the rail. */
  onChat?: () => void;
  /** A document a preview asked to open, at the account's current revision. */
  initialOpen?: { projectId: string; documentId: string } | null;
  /** Called once that document is on screen, so a host does not keep forcing it. */
  onInitialOpenDone?: () => void;
  /**
   * The Windows buttons. The chat window is frameless and keeps them; a macOS
   * window uses the system's traffic lights, so the chat product hides them.
   */
  windowControls?: boolean;
  /**
   * Whether the chat dock is this host's to draw. The desktop has an engine
   * beside it; a browser tab in the Workspace product has no chat of its own,
   * so the rail's Ask Hook row goes and no dock is mounted, instead of a panel
   * that would draw a conversation it cannot answer.
   */
  chat?: boolean;
  /**
   * The merged desktop window's frame: the rail beside this half already draws
   * the window card, so Workspace draws its own tree into the space it is
   * given (`.ws-space`) instead of a second `.shell`.
   */
  embedded?: boolean;
  /**
   * The host's Settings, when the window already has one. The merged app has a
   * single Settings overlay opened from the rail, so the rail's Settings row
   * and this half's own `WorkspaceSettings` give way to it.
   */
  onOpenSettings?: (page?: string | null) => void;
  homeSetup?: ReactNode;
  onAddProvider?: () => void;
  onSettingsChanged?: () => void;
  onSignIn?: () => void;
}) {
  const bootstrap = useWorkspaceStore((state) => state.bootstrap);
  const projects = useWorkspaceStore((state) => state.projects);
  const error = useWorkspaceStore((state) => state.error);
  const dismissError = useWorkspaceStore((state) => state.dismissError);
  const activeProjectId = useWorkspaceStore((state) => state.activeProjectId);
  const activeBoardId = useWorkspaceStore((state) => state.activeBoardId);
  const activeTaskId = useWorkspaceStore((state) => state.activeTaskId);
  const activeDocumentId = useWorkspaceStore((state) => state.activeDocumentId);
  const activeRoadmapId = useWorkspaceStore((state) => state.activeRoadmapId);
  const activeBrainstormId = useWorkspaceStore((state) => state.activeBrainstormId);
  const boards = useWorkspaceStore((state) =>
    state.activeProjectId ? (state.boards[state.activeProjectId] ?? EMPTY) : EMPTY,
  );
  const documents = useWorkspaceStore((state) =>
    state.activeProjectId ? (state.documents[state.activeProjectId] ?? EMPTY) : EMPTY,
  );
  const roadmaps = useWorkspaceStore((state) =>
    state.activeProjectId ? (state.roadmaps[state.activeProjectId] ?? EMPTY) : EMPTY,
  );
  const brainstorms = useWorkspaceStore((state) =>
    state.activeProjectId ? (state.brainstorms[state.activeProjectId] ?? EMPTY) : EMPTY,
  );
  const tasks = useWorkspaceStore((state) =>
    state.activeBoardId ? (state.tasks[state.activeBoardId] ?? EMPTY) : EMPTY,
  );
  const openProject = useWorkspaceStore((state) => state.openProject);
  const openBoard = useWorkspaceStore((state) => state.openBoard);
  const openTask = useWorkspaceStore((state) => state.openTask);
  const openDocument = useWorkspaceStore((state) => state.openDocument);
  const openRoadmap = useWorkspaceStore((state) => state.openRoadmap);
  const openBrainstorm = useWorkspaceStore((state) => state.openBrainstorm);
  const createProject = useWorkspaceStore((state) => state.createProject);

  useEffect(() => {
    if (!initialOpen) return;
    let alive = true;
    void openProject(initialOpen.projectId).then(async () => {
      if (!alive) return;
      await openDocument(initialOpen.documentId, initialOpen.projectId);
      if (alive) onInitialOpenDone?.();
    });
    return () => {
      alive = false;
    };
  }, [initialOpen?.projectId, initialOpen?.documentId, openProject, openDocument]);

  const [invitesOpen, setInvitesOpen] = useState(false);
  /** A phone-width window: the rail is a drawer over the page, closed by default. */
  const [railOpen, setRailOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsPage, setSettingsPage] = useState<string | null>(null);
  const [dockOpen, setDockOpen] = useState(false);
  const hookButtonRef = useRef<HTMLButtonElement>(null);
  const [newProject, setNewProject] = useState(false);
  const [projectName, setProjectName] = useState("");

  useEffect(() => {
    if (!railOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      setRailOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [railOpen]);

  useEffect(() => {
    if (auth.signedIn) void bootstrap();
    return stopPolling;
  }, [bootstrap, auth.signedIn, auth.email]);

  const project = useMemo(
    () => projects.find((candidate) => candidate.id === activeProjectId) ?? null,
    [projects, activeProjectId],
  );
  const board = useMemo(
    () => boards.find((candidate) => candidate.id === activeBoardId) ?? null,
    [boards, activeBoardId],
  );
  const documentMeta = useMemo(
    () => documents.find((candidate) => candidate.id === activeDocumentId) ?? null,
    [documents, activeDocumentId],
  );
  const roadmapMeta = useMemo(
    () => roadmaps.find((candidate) => candidate.id === activeRoadmapId) ?? null,
    [roadmaps, activeRoadmapId],
  );
  const brainstormMeta = useMemo(
    () => brainstorms.find((candidate) => candidate.id === activeBrainstormId) ?? null,
    [brainstorms, activeBrainstormId],
  );
  const task = useMemo(
    () => tasks.find((candidate) => candidate.id === activeTaskId) ?? null,
    [tasks, activeTaskId],
  );

  useEffect(() => {
    if (!activeProjectId) return;
    if (board && board.id === activeBoardId) rememberOpened(auth.email ?? null, activeProjectId, { kind: "board", id: board.id });
    else if (documentMeta && documentMeta.id === activeDocumentId) rememberOpened(auth.email ?? null, activeProjectId, { kind: "document", id: documentMeta.id });
    else if (roadmapMeta && roadmapMeta.id === activeRoadmapId) rememberOpened(auth.email ?? null, activeProjectId, { kind: "roadmap", id: roadmapMeta.id });
    else if (brainstormMeta && brainstormMeta.id === activeBrainstormId) rememberOpened(auth.email ?? null, activeProjectId, { kind: "brainstorm", id: brainstormMeta.id });
  }, [auth.email, activeProjectId, activeBoardId, activeDocumentId, activeRoadmapId, activeBrainstormId, board, documentMeta, roadmapMeta, brainstormMeta]);

  // Picking something in the tree leaves the invites list behind.
  useEffect(() => {
    if (activeProjectId) setInvitesOpen(false);
  }, [activeProjectId, activeBoardId, activeDocumentId, activeRoadmapId, activeBrainstormId]);

  // The chat agent should know what "this" is. While the dock is open the
  // summary is refreshed on a slow tick, because a text selection is not a
  // React event; a string compare in Rust makes repeats free.
  useEffect(() => {
    if (!dockOpen || !auth.signedIn) {
      void setChatContext("");
      return;
    }
    const push = () => {
      const lines: string[] = [];
      if (project) {
        lines.push(`Project: ${project.name}`);
        // The role is per project, and the agent answers questions about what
        // the user may do here: it has to be told, not guessed from who owns
        // the board. It travels with the project, so a switch updates it.
        lines.push(
          `The signed-in user (${auth.name || auth.email}) has the role \`${project.role}\` in this project.`,
        );
      }
      if (board) lines.push(`Board: ${board.name}`);
      if (task) lines.push(`Open task: ${task.title}`);
      if (activeDocumentId) lines.push(`Document: ${documentMeta?.title || "Untitled"}`);
      if (activeRoadmapId) lines.push(`Roadmap: ${roadmapMeta?.name || "Untitled"}`);
      if (activeBrainstormId) lines.push(`Brainstorm: ${brainstormMeta?.name || "Untitled"}`);
      const selection = window.getSelection()?.toString().trim();
      if (selection) lines.push(`Selected text: "${selection.slice(0, 800)}"`);
      void setChatContext(lines.join("\n"));
    };
    push();
    const timer = window.setInterval(push, 1500);
    return () => window.clearInterval(timer);
  }, [
    dockOpen,
    auth.signedIn,
    auth.email,
    auth.name,
    project,
    board,
    task,
    activeDocumentId,
    documentMeta,
    activeRoadmapId,
    roadmapMeta,
    activeBrainstormId,
    brainstormMeta,
  ]);

  // Leaving Workspace for Chat must not leave the chat agent reading a board it
  // can no longer see. The workspace app never unmounts; the embedded one does.
  useEffect(() => () => void setChatContext(""), []);

  const suggestions = board
    ? [
        "Plan the next tasks on this board",
        "Which task should I do first?",
        "Summarise what is on this board",
      ]
    : activeRoadmapId
      ? [
          "Summarise this roadmap",
          "What should be done before the next milestone?",
          "Turn these milestones into tasks",
        ]
      : activeBrainstormId
        ? [
            "Add an idea to this brainstorm",
            "Group these ideas into themes",
            "Which idea is worth pursuing first?",
          ]
        : activeDocumentId
      ? [
          "Summarise this document",
          "Tighten this document's opening",
          "Turn this into a task list",
        ]
      : project ? [
          "Create a board for this project",
          "What should we work on next?",
          "Invite someone to this project",
        ] : [
          "Help me plan a new project",
          "Turn my idea into a task list",
          "What can I do in Workspace?",
        ];

  const crumbs: Array<{ label: string; onClick?: () => void }> = invitesOpen
    ? [{ label: "Invites" }]
    : project
      ? [
          { label: project.name, onClick: () => void openProject(project.id) },
          ...(board
            ? [{ label: board.name, ...(task ? { onClick: () => void openTask(null) } : {}) }, ...(task ? [{ label: task.title }] : [])]
            : roadmapMeta
              ? [{ label: roadmapMeta.name || "Untitled" }]
              : brainstormMeta
                ? [{ label: brainstormMeta.name || "Untitled" }]
                : documentMeta
                  ? [{ label: documentMeta.title || "Untitled" }]
                  : []),
        ]
      : [{ label: "Home" }];

  const back = Boolean(board || activeDocumentId || activeRoadmapId || activeBrainstormId);
  const showProject = (id: string) => {
    setInvitesOpen(false);
    void openProject(id);
  };
  const showInvites = () => {
    void openProject(null);
    setInvitesOpen(true);
  };

  return (
    <div
      className={embedded ? "ws-space" : "shell"}
      data-maximized={maximized}
      data-rail={railOpen ? "open" : "closed"}
    >
      <Sidebar
        onNavigate={() => setRailOpen(false)}
        accountAvailable={auth.signedIn}
        homeActive={!project && !invitesOpen}
        invitesActive={invitesOpen}
        onHome={() => {
          setInvitesOpen(false);
          void openProject(null);
        }}
        onNewProject={() => {
          if (!auth.signedIn) { onSignIn?.(); return; }
          setInvitesOpen(false);
          setNewProject(true);
        }}
        onOpenInvites={auth.signedIn ? showInvites : onSignIn ?? showInvites}
        onSettings={() => {
          if (onOpenSettings) onOpenSettings(null);
          else setSettingsOpen(true);
        }}
        settingsInRail={!onOpenSettings}
        onToggleHook={chat ? () => setDockOpen((open) => !open) : undefined}
        hookOpen={dockOpen}
        hookButtonRef={hookButtonRef}
        onChat={onChat}
      />

      {/* Phone only: the drawer's scrim, and the tap that puts it back. */}
      <div
        className="ws-rail-scrim"
        aria-hidden="true"
        onClick={() => setRailOpen(false)}
      />

      <div className="ws-workbench">
        <main className="ws-pane">
        <header className="ws-head" data-tauri-drag-region>
          <div className="ws-head-left" data-tauri-drag-region>
            <button
              className="icon-btn ws-rail-toggle"
              type="button"
              aria-label="Open navigation"
              aria-expanded={railOpen}
              title="Navigation"
              onClick={() => setRailOpen(true)}
            >
              <Menu strokeWidth={1.9} />
            </button>
            {back && project ? (
              <button
                className="icon-btn ws-back"
                title={task ? "Back to the board" : "Back to the project"}
                aria-label={task ? "Back to the board" : "Back to the project"}
                onClick={() => task ? void openTask(null) : void openProject(project.id)}
              >
                <ArrowLeft strokeWidth={1.8} />
              </button>
            ) : null}
            <nav className="ws-crumbs" aria-label="Location">
              {crumbs.map((crumb, index) => (
                <span className="ws-crumb" key={`${crumb.label}-${index}`}>
                  {index > 0 ? <span className="ws-crumb-sep">/</span> : null}
                  {crumb.onClick ? (
                    <button className="ws-crumb-link" onClick={crumb.onClick} title={crumb.label}>
                      {crumb.label}
                    </button>
                  ) : (
                    <span className="ws-crumb-now" title={crumb.label}>
                      {crumb.label}
                    </span>
                  )}
                </span>
              ))}
            </nav>
          </div>
          <div className="ws-head-right">
            {windowControls ? <WindowControls /> : null}
          </div>
        </header>

        {error ? (
          <div className="ws-error" role="alert">
            <span>{error}</span>
            <button className="icon-btn" onClick={dismissError} aria-label="Dismiss">
              <X strokeWidth={1.9} />
            </button>
          </div>
        ) : null}

        <div className="ws-body">
          {!auth.signedIn ? (
            <div className="ws-home">
              <header className="ws-home-heading"><WorkspaceMark className="ws-local-mark" /><h1>Your space to get things done.</h1><p>Sign in to create projects, boards and documents. You can use Hook chat without an account.</p></header>
              <button className="btn btn-primary" onClick={onSignIn}>Sign in with Google</button>
              <button className="btn" style={{ marginInlineStart: 8 }} onClick={() => setDockOpen(true)}>Open Hook chat</button>
            </div>
          ) : invitesOpen ? (
            <InvitesPanel onOpenProject={showProject} />
          ) : !project ? (
            <WorkspaceHome
              onNewProject={() => setNewProject(true)}
              onAskHook={chat ? () => setDockOpen(true) : onChat}
              setup={homeSetup}
              onOpenProject={showProject}
              onOpenInvites={showInvites}
            />
          ) : activeRoadmapId ? (
            <RoadmapPage id={activeRoadmapId} project={project} />
          ) : activeBrainstormId ? (
            <BrainstormPage
              id={activeBrainstormId}
              project={project}
              onBack={() => void openProject(project.id)}
            />
          ) : activeDocumentId ? (
            <DocumentPage
              id={activeDocumentId}
              project={project}
              onBack={() => void openProject(project.id)}
            />
          ) : board ? (
            <>
              <div className="ws-board-container" hidden={Boolean(task)}><BoardPage key={board.id} board={board} tasks={tasks} /></div>
              {task && <TaskPanel key={task.id} task={task} accountEmail={auth.email ?? null} />}
            </>
          ) : (
            <ProjectHome
              key={`${auth.email ?? ""}:${project.id}`}
              project={project}
              accountEmail={auth.email ?? null}
              onOpenBoard={(id) => void openBoard(id, project.id)}
              onOpenDocument={(id) => void openDocument(id, project.id)}
              onOpenRoadmap={(id) => void openRoadmap(id, project.id)}
              onOpenBrainstorm={(id) => void openBrainstorm(id, project.id)}
            />
          )}
        </div>
      </main>

        {chat ? (
          <WorkspaceChatDock
            transport={chatTransport}
            onAddProvider={onAddProvider}
            onOpenSettings={() => {
              if (onOpenSettings) onOpenSettings("models");
              else { setSettingsPage("models"); setSettingsOpen(true); }
            }}
            open={dockOpen}
            userName={auth.name}
            suggestions={suggestions}
            onClose={() => { setDockOpen(false); hookButtonRef.current?.focus(); }}
            className="ws-chat-dock"
          />
        ) : null}
      </div>

      {onOpenSettings ? null : (
        <WorkspaceSettings
          open={settingsOpen}
          initialPage={settingsPage}
          onClose={() => { setSettingsOpen(false); setSettingsPage(null); onSettingsChanged?.(); }}
          onSignOut={async () => setAuth(await api.authLogout())}
        />
      )}

      <TextFieldDialog
        open={newProject}
        title="New project"
        description="A project holds boards, documents, roadmaps and the people you share them with."
        label="Project name"
        placeholder="Website redesign"
        value={projectName}
        onChange={setProjectName}
        confirm="Create project"
        onClose={() => setNewProject(false)}
        onConfirm={() => {
          const name = projectName.trim();
          if (!name) return;
          void createProject(name);
          setProjectName("");
          setNewProject(false);
          setInvitesOpen(false);
        }}
      />
    </div>
  );
}

type Project = ReturnType<typeof useWorkspaceStore.getState>["projects"][number];

/** One sheet on its way to a PDF, with the run its orientation prints in. */
interface PrintPage {
  number: number;
  markdown: string;
  layout: PageOrientation;
  group: number;
}

function recordGroup(pages: PrintPage[], group: number) {
  for (const page of pages) page.group = group;
}


/** A document: title, raw toggle, save state, and the conflict choice. */
function DocumentPage({
  id,
  project,
  onBack,
}: {
  id: string;
  project: Project;
  onBack: () => void;
}) {
  const loadDocument = useWorkspaceStore((state) => state.loadDocument);
  const saveDocument = useWorkspaceStore((state) => state.saveDocument);
  const deleteDocument = useWorkspaceStore((state) => state.deleteDocument);

  const [loaded, setLoaded] = useState<DocumentMeta | null>(null);
  const [raw, setRaw] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [conflict, setConflict] = useState<DocumentMeta | null>(null);
  const [title, setTitle] = useState("");
  const [epoch, setEpoch] = useState(0);
  const [forceSave, setForceSave] = useState(0);
  const [optionsOpen, setOptionsOpen] = useState(false);
  // The paper the document is laid out on, from its own `::meta{pages=…}` line:
  // null is one endless column, which is what every document starts as.
  const [pages, setPages] = useState<PageSize | null>(null);
  const [layout, setLayout] = useState<PageOrientation>("portrait");
  // The paper the switch was asked for, waiting for the person to accept what
  // pages do to the document's structure.
  const [pagesAsk, setPagesAsk] = useState<PageSize | null>(null);
  // The copy on its way to a PDF. Null except while the export runs: the page
  // that prints is this one, drawn on its own (`pdf.ts`).
  const [printPages, setPrintPages] = useState<PrintPage[] | null>(null);
  const [exportRange, setExportRange] = useState("");
  const [exportError, setExportError] = useState("");
  const [exporting, setExporting] = useState(false);
  const editor = useRef<DocumentEditorHandle>(null);
  // The reader's zoom (1 = 100%). It belongs to this reader on this machine —
  // remembered in localStorage, never written into the document — and it is
  // the whole document page that scales, so the bar and the window keep their
  // own size.
  const [zoom, setZoom] = useState(readDocumentZoom);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const root = useRef<HTMLDivElement>(null);
  const wheelCarry = useRef(0);
  // The sheet on its way to a PDF: the copy the writer draws, and the element
  // the pictures and diagrams finish in before it is handed over.
  const sheet = useRef<HTMLDivElement>(null);
  const optionsRef = useRef<HTMLDivElement>(null);
  const optionsButton = useRef<HTMLButtonElement>(null);
  // A rename from the tree is a save like any other; follow it here too, unless
  // the title field is the thing being typed in.
  const meta = useWorkspaceStore((state) =>
    (state.documents[project.id] ?? EMPTY).find((candidate) => candidate.id === id),
  );

  // The revision every write is based on. It moves forward on each accepted
  // save, and jumps when the user chooses to keep their text over someone
  // else's version.
  const baseRev = useRef(0);
  const saveEpoch = useRef(0);

  /**
   * Change the reader's zoom, keeping the document point at `point` (a
   * viewport coordinate; the scroller's centre without one) under the cursor.
   */
  const zoomTo = (next: number, point?: { x: number; y: number }) => {
    const wanted = nearestZoom(next);
    if (wanted === zoomRef.current) return;
    let anchor = point;
    if (!anchor) {
      const scroller = root.current?.querySelector<HTMLElement>(".cm-scroller");
      if (scroller) {
        const rect = scroller.getBoundingClientRect();
        anchor = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      }
    }
    if (anchor) editor.current?.rememberZoomPoint(anchor.x, anchor.y);
    zoomRef.current = wanted;
    setZoom(wanted);
  };
  const zoomToRef = useRef(zoomTo);
  zoomToRef.current = zoomTo;
  const ready = loaded !== null;

  // Ctrl + wheel (and Cmd + wheel, and a Mac trackpad pinch, which the browser
  // reports as ctrl+wheel) zooms the document rather than the window. It is a
  // native listener because the browser only lets a non-passive one cancel the
  // window's own zoom.
  useEffect(() => {
    const node = root.current;
    if (!ready || !node) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const delta = wheelDistance(event.deltaY, event.deltaMode);
      const next = wheelZoom(zoomRef.current, wheelCarry.current, delta);
      wheelCarry.current = next.carry;
      if (next.zoom !== null) zoomToRef.current(next.zoom, { x: event.clientX, y: event.clientY });
    };
    node.addEventListener("wheel", onWheel, { passive: false });
    return () => node.removeEventListener("wheel", onWheel);
  }, [ready]);

  // The keyboard side of the same zoom: Ctrl/Cmd +, − and 0, the shortcuts a
  // browser teaches. They work wherever focus is on the document page, the
  // editor included, and 0 is always exactly 100%.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      if (event.key === "0") {
        event.preventDefault();
        zoomToRef.current(1);
      } else if (event.key === "=" || event.key === "+") {
        event.preventDefault();
        zoomToRef.current(stepZoom(zoomRef.current, 1));
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        zoomToRef.current(stepZoom(zoomRef.current, -1));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    saveDocumentZoom(zoom);
  }, [zoom]);

  useEffect(() => {
    setRaw(false);
    setExportRange("");
    setExportError("");
  }, [id]);

  useEffect(() => {
    if (!optionsOpen) return;
    const dismiss = (event: PointerEvent) => {
      if (!optionsRef.current?.contains(event.target as Node)) setOptionsOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOptionsOpen(false);
        optionsButton.current?.focus();
      }
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", escape);
    };
  }, [optionsOpen]);

  useEffect(() => {
    let alive = true;
    void loadDocument(id).then((document) => {
      if (!alive || !document) return;
      baseRev.current = document.rev;
      setLoaded(document);
      setTitle(document.title);
      const paper = readDocumentMeta(document.markdown ?? "");
      setPages(paper.pages);
      setLayout(paper.layout);
    });
    return () => {
      alive = false;
    };
  }, [id, loadDocument]);

  useEffect(() => {
    if (!meta) return;
    if (document.activeElement?.classList.contains("ws-document-title")) return;
    setTitle(meta.title);
  }, [meta?.title]);

  // The changes feed carries the body too. A clean editor follows it; a local
  // draft keeps the existing conflict choice instead of being overwritten.
  useEffect(() => {
    if (!loaded || !meta || meta.rev <= baseRev.current) return;
    let alive = true;
    const accept = (next: DocumentMeta | null) => {
      if (!alive || !next || next.rev <= baseRev.current) return;
      const sameText = next.markdown === editor.current?.markdown();
      if (!sameText && (dirty || editor.current?.isDirty())) {
        setConflict(next);
        return;
      }
      baseRev.current = next.rev;
      setLoaded(next);
      setConflict(null);
      const paper = readDocumentMeta(next.markdown ?? "");
      setPages(paper.pages);
      setLayout(paper.layout);
    };
    if (meta.markdown !== undefined) accept(meta);
    else void loadDocument(id).then(accept);
    return () => { alive = false; };
  }, [meta, loaded?.id, dirty, id, loadDocument]);

  if (!loaded) {
    return <section className="ws-empty">Opening…</section>;
  }

  const readOnly = project.role === "viewer";

  const totalPagesNow = () => {
    const markdown = editor.current?.markdown() ?? loaded.markdown ?? "";
    // A PDF is a paginated thing even when the document is being written as one
    // column: A4 is the default paper for that export.
    return pages
      ? editor.current?.pageCount() ?? 1
      : splitMarkdownPages(paginateMarkdown(markdown, "a4")).length;
  };

  /**
   * Export the document as it stands.
   *
   * The window prints; the editor does not. CodeMirror holds only the lines it
   * is showing, so a sheet printed from the editor would end where the screen
   * does — the copy mounted below is the whole document, drawn by the read
   * view's own renderer (`pdf.ts` has the steps and why each one counts). A PDF
   * is always pages: the document's own paper, or A4 for one still written as a
   * column.
   */
  const runExport = async (request: DocumentExportRequest): Promise<DocumentExportResult> => {
    if (exporting) return { ok: false, error: "Another export is already running." };
    const current = editor.current?.markdown() ?? loaded.markdown ?? "";
    const sheetSize = pages ?? "a4";
    setExporting(true);
    try {
      // The screen's automatic page starts are not in the text. They become
      // `::pagebreak` lines in this copy only, so the PDF cuts where the editor
      // cut instead of paginating a read view with different margins. A
      // continuous document is paginated at A4 for the export: choosing PDF is
      // asking for pages, and the document itself is not changed.
      const fullPrint = pages
        ? (editor.current?.printMarkdown() ?? current)
        : paginateMarkdown(current, sheetSize);
      const all = splitMarkdownPages(fullPrint);
      const wanted = request.pages ?? all.map((page) => page.number);
      const chosen: PrintPage[] = all
        .filter((page) => wanted.includes(page.number))
        .map((page) => ({
          number: page.number,
          markdown: withDocumentMeta(fullPrint, page.markdown),
          layout: page.layout,
          group: 0,
        }));
      const runs = layoutRuns(chosen);
      runs.forEach((run, index) => recordGroup(run.pages, index));
      setPrintPages(chosen);
      const markdown = chosen.map((page) => page.markdown).join("\n");

      await laidOut();
      // A picture in a document is an id, not bytes: fetch the ids this sheet
      // names before anything is measured, or the page is laid out around
      // captions and comes out shorter than the document.
      await ensurePictures(pictureIdsIn(markdown));
      await picturesReady();

      if (runs.length === 1) {
        const orientation = runs[0]?.layout ?? layout;
        const paper = withPaper(sheetSize, orientation);
        try {
          if (sheet.current) {
            await layOutForPrint(sheet.current, () => embedsReady(), paperSheet(sheetSize, orientation).widthIn);
          }
          const result = await exportPdf(request.fileName, paperSheet(sheetSize, orientation));
          if (!result.direct) await printDialog();
        } finally {
          paper();
        }
        return { ok: true };
      }

      // WebView2 takes one page size per print, so each run of sheets is its
      // own PDF. The parts are merged back into the document's page order.
      const elements = Array.from(
        sheet.current?.querySelectorAll<HTMLElement>(".ws-print-page") ?? [],
      );
      const parts: string[] = [];
      try {
        for (const run of runs) {
          elements.forEach((element) => {
            element.style.display = Number(element.dataset.group) === run.pages[0].group ? "" : "none";
          });
          const paper = withPaper(sheetSize, run.layout);
          try {
            if (sheet.current) {
              await layOutForPrint(sheet.current, () => embedsReady(), paperSheet(sheetSize, run.layout).widthIn);
            }
            await laidOut();
            parts.push(await exportPdfBytes(paperSheet(sheetSize, run.layout)));
          } finally {
            paper();
          }
        }
        await savePdfBytes(request.fileName, await mergePdfParts(parts));
      } catch (error) {
        if (parts.length > 0) throw error;
        // No silent writer on this platform: the system dialog is still the
        // place "Save as PDF" lives, and named @page rules describe both sheets.
        elements.forEach((element) => {
          element.style.display = "";
        });
        const paper = withPaper(sheetSize);
        try {
          await printDialog();
        } finally {
          paper();
        }
      }
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "Could not export this document.",
      };
    } finally {
      setExporting(false);
      setPrintPages(null);
    }
  };

  const exportFromMenu = () => {
    const total = totalPagesNow();
    const entered = exportRange.trim();
    const selection = entered ? parsePageSelection(exportRange, total) : null;
    if (selection?.error) {
      setExportError(selection.error);
      return;
    }
    setExportError("");
    setOptionsOpen(false);
    void runExport({
      pages: selection?.pages ?? null,
      fileName: exportFileName(title || "Document", selection?.pages ?? null, total),
    }).then((result) => {
      if (!result.ok) window.alert(result.error);
    });
  };

  return (
    <div className="ws-document" ref={root}>
      <div className="ws-document-bar">
        <div className="ws-document-heading">
          <span className="ws-page-kicker">Document</span>
          <input
            className="ws-document-title"
            dir="auto"
            value={title}
            readOnly={readOnly}
            onChange={(event) => setTitle(event.target.value)}
            onBlur={() => {
              if (title.trim() && title !== loaded.title) {
                void saveDocument(id, { title: title.trim() });
              }
            }}
          />
        </div>
        <span className="ws-document-state" data-dirty={dirty} title={dirty ? "Saving changes" : `Saved · revision ${baseRev.current}`} aria-live="polite">
          {!dirty && <Check aria-hidden="true" />}
          {dirty ? "Saving…" : "Saved"}
        </span>
        {/* The page mode is visible without opening anything: it is what a
            reader is looking at. Pressing it switches, and turning pages on
            asks first — the document is laid out again, and that cannot be
            undone line for line. */}
        <button
          type="button"
          className="ws-document-pages"
          data-pages={pages ?? "scroll"}
          disabled={readOnly || exporting}
          aria-pressed={Boolean(pages)}
          title={
            readOnly
              ? pages
                ? `Laid out as ${PAPERS[pages].label} pages`
                : "One scrolling column"
              : pages
                ? `Laid out as ${PAPERS[pages].label} pages — press for one column`
                : "One scrolling column — press to lay it out as pages"
          }
          onClick={() => {
            if (pages) editor.current?.setPages(null);
            else setPagesAsk("a4");
          }}
        >
          <FileText aria-hidden="true" />
          <span>
            {pages
              ? `${PAPERS[pages].label} · ${layout === "landscape" ? "Landscape" : "Portrait"}`
              : layout === "landscape"
                ? "Scroll · Landscape"
                : "Scroll"}
          </span>
        </button>
        <div className="ws-document-zoom" role="group" aria-label="Zoom">
          <button
            type="button"
            aria-label="Zoom out"
            title="Zoom out (Ctrl+-)"
            disabled={zoom <= DOCUMENT_ZOOM_MIN}
            onClick={() => zoomTo(stepZoom(zoom, -1))}
          >
            <Minus aria-hidden="true" />
          </button>
          <button
            type="button"
            className="ws-zoom-value"
            data-zoomed={zoom !== 1}
            title="Reset zoom to 100% (Ctrl+0)"
            aria-label={`Document zoom ${Math.round(zoom * 100)} percent. Reset zoom.`}
            onClick={() => zoomTo(1)}
          >
            {formatZoom(zoom)}
          </button>
          <button
            type="button"
            aria-label="Zoom in"
            title="Zoom in (Ctrl+=)"
            disabled={zoom >= DOCUMENT_ZOOM_MAX}
            onClick={() => zoomTo(stepZoom(zoom, 1))}
          >
            <Plus aria-hidden="true" />
          </button>
        </div>
        {raw && (
          <button type="button" className="ws-source-indicator" onClick={() => setRaw(false)} title="Return to the formatted document">
            <Code2 aria-hidden="true" /> <span>Markdown</span><span className="ws-source-return">Back to document</span>
          </button>
        )}
        <div className="ws-document-options" ref={optionsRef}>
          <button type="button" ref={optionsButton} className="ws-document-options-trigger" aria-label="Document options" aria-expanded={optionsOpen} aria-controls="document-options" onClick={() => setOptionsOpen((open) => !open)}>
            <MoreHorizontal aria-hidden="true" />
          </button>
          {optionsOpen && (
            <div className="ws-document-options-menu" id="document-options" aria-label="Document options">
              <div className="ws-document-options-heading">Document options</div>
              <button type="button" className="ws-document-option" onClick={() => { setRaw(!raw); setOptionsOpen(false); }}>
                <Code2 aria-hidden="true" />
                <span><strong>{raw ? "Back to document" : readOnly ? "View Markdown" : "Edit Markdown"}</strong><small>{raw ? "Return to the formatted document" : readOnly ? "View the source" : "View and edit the source"}</small></span>
              </button>
              <div className="ws-document-options-divider" />
              <div className="ws-document-export-row">
                <button type="button" className="ws-document-option ws-document-export-button" disabled={exporting} onClick={exportFromMenu}>
                  <FileDown aria-hidden="true" />
                  <span><strong>{exporting ? "Exporting…" : "Export PDF"}</strong><small>Empty pages = all</small></span>
                </button>
                <input
                  className="text-input ws-document-export-pages"
                  type="text"
                  inputMode="numeric"
                  dir="ltr"
                  value={exportRange}
                  placeholder="1-3, 7"
                  title="Pages to export; leave empty for all"
                  aria-label="Pages to export"
                  disabled={exporting}
                  onChange={(event) => {
                    setExportRange(event.target.value);
                    setExportError("");
                  }}
                />
              </div>
              {exportError ? <p className="ws-document-export-error" role="alert">{exportError}</p> : null}
              {!readOnly && (
                <>
                  <div className="ws-document-options-divider" />
                  <button type="button" className="ws-document-option ws-document-option-danger" onClick={() => {
                    setOptionsOpen(false);
                    if (confirm("Delete this document for everyone?")) void deleteDocument(id).then(onBack);
                  }}>
                    <Trash2 aria-hidden="true" /><span><strong>Delete document</strong><small>Remove for everyone</small></span>
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      {conflict ? (
        <div className="ws-conflict" role="alert">
          <span>
            This document changed while you were writing. Your text
            is still in the editor.
          </span>
          <button
            className="btn"
            onClick={() => {
              editor.current?.cancelPendingSave();
              saveEpoch.current += 1;
              baseRev.current = conflict.rev;
              setLoaded(conflict);
              const paper = readDocumentMeta(conflict.markdown ?? "");
              setPages(paper.pages);
              setLayout(paper.layout);
              setConflict(null);
              setDirty(false);
              setEpoch((value) => value + 1);
            }}
          >
            Load latest
          </button>
          <button
            className="btn btn-primary"
            onClick={() => {
              // Keep mine: write over the fresh revision deliberately.
              baseRev.current = conflict.rev;
              setLoaded({ ...loaded, rev: conflict.rev });
              setConflict(null);
              setForceSave((value) => value + 1);
            }}
          >
            Keep mine
          </button>
        </div>
      ) : null}

      <DocumentEditor
        ref={editor}
        key={`${id}-${epoch}`}
        document={loaded}
        raw={raw}
        readOnly={readOnly}
        zoom={zoom}
        forceSave={forceSave}
        onChange={setDirty}
        onSave={async (markdown) => {
          const generation = saveEpoch.current;
          const result = await saveDocument(id, { markdown, baseRev: baseRev.current });
          if (generation !== saveEpoch.current) return false;
          if (result.conflict) {
            setConflict(result.conflict);
            return false;
          }
          if (result.document) {
            const saved = result.document;
            baseRev.current = Math.max(baseRev.current, saved.rev);
            // The editor is the author of this save: keep its buffer as the
            // text for this revision, so a service that normalizes Markdown
            // cannot write the normalization back over a just-typed space.
            setLoaded((current) => current && current.rev > saved.rev ? current : { ...saved, markdown });
            return true;
          }
          return false;
        }}
        onPages={(size, nextLayout) => {
          setPages(size);
          setLayout(nextLayout);
        }}
      />

      {/* Turning a document into pages: the layout is recomputed from the text
          and the page boundaries it had are not kept, which is not something
          to do to a document someone is halfway through reading. */}
      <Dialog
        open={pagesAsk !== null}
        title="Lay this document out as pages?"
        onClose={() => setPagesAsk(null)}
        footer={
          <>
            <button type="button" className="btn btn-ghost" onClick={() => setPagesAsk(null)}>Cancel</button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                const size = pagesAsk ?? "a4";
                setPagesAsk(null);
                editor.current?.setPages(size);
              }}
            >
              Use pages
            </button>
          </>
        }
      >
        <p>
          The document is laid out again from its text: paragraphs, tables and
          pictures are cut into pages of fixed size, so where a page ends is not
          where it ended before. Some sections may straddle a page.
        </p>
        <p>
          Your words are untouched — only the metadata line at the top changes,
          and `::pagebreak` markers already in the text stay where they are.
          Turning pages off puts the document back into one column, but the page
          boundaries it filled up with are not restored.
        </p>
        <div className="ws-pages-choice" role="radiogroup" aria-label="Paper size">
          {(Object.keys(PAPERS) as PageSize[]).map((size) => (
            <button
              key={size}
              type="button"
              role="radio"
              aria-checked={pagesAsk === size}
              className="ws-pages-option"
              data-selected={pagesAsk === size}
              onClick={() => setPagesAsk(size)}
            >
              <strong>{PAPERS[size].label}</strong>
              <small>
                {Math.round(pageMetrics(size).widthPx / 96 * 25.4)} × {""}
                {Math.round(pageMetrics(size).heightPx / 96 * 25.4)} mm
                {size === "a4" ? " · the default" : " · US and Canada"}
              </small>
            </button>
          ))}
        </div>
        <p className="ws-pages-hint">
          To start a page exactly where you want one, put <code>::pagebreak</code> on
          a line of its own — the toolbar's page-break button writes it.
        </p>
      </Dialog>

      {/* The sheet, and only the sheet: `index.css` hides the window in the
          print media and shows this. It is mounted for the length of the
          export, so nothing is drawn twice while a person is writing. */}
      {printPages !== null &&
        createPortal(
          <div className="ws-print" ref={sheet} data-pages={pages ?? "a4"}>
            {printPages.map((page) => (
              <section
                className="ws-print-page"
                data-page={page.number}
                data-layout={page.layout}
                data-group={page.group}
                key={page.number}
              >
                <DocumentMarkdown markdown={page.markdown} imageLoading="eager" pageGaps />
              </section>
            ))}
          </div>,
          document.body,
        )}
    </div>
  );
}