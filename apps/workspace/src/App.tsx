import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, Check, Code2, FileDown, FileText, MessageCircleMore, MoreHorizontal, Trash2, X } from "lucide-react";
import {
  Dialog,
  SignInCard,
  TextFieldDialog,
  WindowControls,
  WorkspaceMark,
  useWindowState,
} from "@hook/ui";
import { ChatDock } from "@hook/chat";
import { DocumentMarkdown, PAPERS, pageMetrics, readDocumentMeta, type PageSize } from "@hook/markdown";

import { api, exportPdf, onAuthEvent, openExternal, type AuthView } from "./lib/bridge";
import { chatTransport, setChatContext } from "./lib/chatTransport";
import { ensurePictures, embedsReady, pictureIdsIn } from "@hook/markdown";

import { laidOut, layOutForPrint, pageHeightIn, paperSheet, picturesReady, printDialog, withPaper } from "./lib/pdf";
import { rememberOpened } from "./lib/projectShortcuts";
import type { DocumentMeta } from "./lib/types";
import { useWorkspaceStore } from "./store/useWorkspaceStore";
import { BoardPage, TaskPanel } from "./components/BoardView";
import { DocumentEditor, type DocumentEditorHandle } from "./components/DocumentEditor";
import { RoadmapPage } from "./components/RoadmapPage";
import { BrainstormPage } from "./components/BrainstormPage";
import { InvitesPanel } from "./components/MembersPanel";
import { ProjectHome } from "./components/ProjectHome";
import { Sidebar } from "./components/Sidebar";
import { WorkspaceHome } from "./components/WorkspaceHome";
import { WorkspaceSettings } from "./components/WorkspaceSettings";

export default function App() {
  const maximized = useWindowState();
  const isMac = document.documentElement.dataset.platform === "mac";
  const [auth, setAuth] = useState<AuthView | null>(null);

  useEffect(() => {
    void api.authStatus().then(setAuth);
    return onAuthEvent(setAuth);
  }, []);

  if (!auth) {
    return <div className="shell" data-maximized={maximized} aria-busy="true" />;
  }
  if (!auth.signedIn) {
    return <SignIn auth={auth} setAuth={setAuth} maximized={maximized} />;
  }
  return (
    <Workspace
      auth={auth}
      setAuth={setAuth}
      maximized={maximized}
      windowControls={!isMac}
    />
  );
}

const EMPTY: never[] = [];

export function Workspace({
  auth,
  setAuth,
  maximized,
  onChat,
  windowControls = true,
}: {
  auth: AuthView;
  setAuth: (view: AuthView) => void;
  maximized: boolean;
  /** The chat product's way back, offered at the top of the rail. */
  onChat?: () => void;
  /**
   * The Windows buttons. The chat window is frameless and keeps them; a macOS
   * window uses the system's traffic lights, so the chat product hides them.
   */
  windowControls?: boolean;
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

  const [invitesOpen, setInvitesOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [dockOpen, setDockOpen] = useState(false);
  const [newProject, setNewProject] = useState(false);
  const [projectName, setProjectName] = useState("");

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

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
  }, [auth.email, activeProjectId, activeBoardId, activeDocumentId, board, documentMeta]);

  // Picking something in the tree leaves the invites list behind.
  useEffect(() => {
    if (activeProjectId) setInvitesOpen(false);
  }, [activeProjectId, activeBoardId, activeDocumentId, activeRoadmapId, activeBrainstormId]);

  // The chat agent should know what "this" is. While the dock is open the
  // summary is refreshed on a slow tick, because a text selection is not a
  // React event; a string compare in Rust makes repeats free.
  useEffect(() => {
    if (!dockOpen) {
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
    <div className="shell" data-maximized={maximized}>
      <Sidebar
        email={auth.email ?? null}
        name={auth.name ?? null}
        homeActive={!project && !invitesOpen}
        invitesActive={invitesOpen}
        onHome={() => {
          setInvitesOpen(false);
          void openProject(null);
        }}
        onNewProject={() => {
          setInvitesOpen(false);
          setNewProject(true);
        }}
        onOpenInvites={showInvites}
        onSettings={() => setSettingsOpen(true)}
        onLogout={() => void api.authLogout().then(setAuth)}
        onChat={onChat}
      />

      <main className="ws-pane" data-dock={dockOpen}>
        <header className="ws-head" data-tauri-drag-region>
          <div className="ws-head-left" data-tauri-drag-region>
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
            <button
              className="icon-btn"
              data-active={dockOpen}
              title={dockOpen ? "Hide Hook" : "Ask Hook"}
              aria-label={dockOpen ? "Hide Hook" : "Ask Hook"}
              aria-pressed={dockOpen}
              onClick={() => setDockOpen((open) => !open)}
            >
              <MessageCircleMore />
            </button>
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
          {invitesOpen ? (
            <InvitesPanel onOpenProject={showProject} />
          ) : !project ? (
            <WorkspaceHome
              onNewProject={() => setNewProject(true)}
              onAskHook={() => setDockOpen(true)}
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
              <div className="ws-board-container" hidden={Boolean(task)}><BoardPage board={board} tasks={tasks} /></div>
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

      <ChatDock
        transport={chatTransport}
        open={dockOpen}
        userName={auth.name}
        suggestions={suggestions}
        onClose={() => setDockOpen(false)}
      />

      <WorkspaceSettings open={settingsOpen} onClose={() => setSettingsOpen(false)} />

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
  // The paper the switch was asked for, waiting for the person to accept what
  // pages do to the document's structure.
  const [pagesAsk, setPagesAsk] = useState<PageSize | null>(null);
  // The copy on its way to a PDF. Null except while the export runs: the page
  // that prints is this one, drawn on its own (`pdf.ts`).
  const [printCopy, setPrintCopy] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const editor = useRef<DocumentEditorHandle>(null);
  // The sheet on its way to a PDF, so the export can measure how tall one page
  // has to be before the window draws it (`pdf.ts::pageHeightIn`).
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

  useEffect(() => { setRaw(false); }, [id]);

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
      setPages(readDocumentMeta(document.markdown ?? "").pages);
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

  if (!loaded) {
    return <section className="ws-empty">Opening…</section>;
  }

  const readOnly = project.role === "viewer";

  /**
   * Export the document as it stands.
   *
   * The window prints; the editor does not. CodeMirror holds only the lines it
   * is showing, so a sheet printed from the editor would end where the screen
   * does — the copy mounted below is the whole document, drawn by the read
   * view's own renderer (`pdf.ts` has the steps and why each one counts). It
   * leaves as one page as tall as the document, measured from that same copy.
   */
  const exportDocument = async () => {
    if (exporting) return;
    setOptionsOpen(false);
    setExporting(true);
    const current = editor.current?.markdown() ?? loaded.markdown ?? "";
    // The screen's automatic page starts are not in the text. They become
    // `::pagebreak` lines in this copy only, so the PDF cuts where the editor
    // cut instead of paginating a read view with different margins.
    const markdown = pages ? (editor.current?.printMarkdown() ?? current) : current;
    setPrintCopy(markdown);
    // A document laid out as pages prints on the paper it named, at the page's
    // own size: its `::pagebreak` markers do the cutting, and the dialog's page
    // setup has to agree or the sheets come out the wrong shape.
    const paper = pages ? withPaper(pages) : null;
    try {
      await laidOut();
      // A picture in a document is an id, not bytes: fetch the ids this sheet
      // names before anything is measured, or the page is laid out around
      // captions and comes out shorter than the document.
      await ensurePictures(pictureIdsIn(markdown));
      await picturesReady();
      // A diagram laid out as pages is never measured (its paper is fixed), so
      // the copy is still `display: none` when it would print. Give it one real
      // layout first, or a chart's canvas and a diagram's SVG have no box to
      // draw into and the sheets come out with empty rectangles on them.
      if (pages && sheet.current) {
        await layOutForPrint(sheet.current, () => embedsReady(), paperSheet(pages).widthIn);
      }
      let result;
      if (pages) {
        // The paper, both ways: the writer is told the same width and height
        // the stylesheet's `@page` names, so WebView2 cannot fall back to its
        // own Letter sheet. The document's markers do the cutting.
        const sheetSize = paperSheet(pages);
        result = await exportPdf(title.trim() || "Document", sheetSize);
      } else {
        // One page as tall as the document, in inches — `null` when there is
        // nothing to measure and the writer should keep its sheets.
        const pageHeight = sheet.current ? await pageHeightIn(sheet.current) : null;
        result = await exportPdf(title.trim() || "Document", { widthIn: 8.5, heightIn: pageHeight });
      }
      // A platform with a silent writer has written the file, or the person
      // cancelled the dialog. Without one, the system's print dialog is where
      // "Save as PDF" lives.
      if (!result.direct) await printDialog();
    } catch (error) {
      window.alert(
        error instanceof Error ? error.message : "Could not export this document as a PDF.",
      );
    } finally {
      paper?.();
      setExporting(false);
      setPrintCopy(null);
    }
  };

  return (
    <div className="ws-document">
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
          <span>{pages ? PAPERS[pages].label : "Scroll"}</span>
        </button>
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
              <button type="button" className="ws-document-option" disabled={exporting} onClick={() => void exportDocument()}>
                <FileDown aria-hidden="true" />
                <span><strong>{exporting ? "Exporting…" : "Export as PDF…"}</strong><small>Save the document as a PDF file</small></span>
              </button>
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
            Someone else edited this document while you were writing. Your text
            is still in the editor.
          </span>
          <button
            className="btn"
            onClick={() => {
              baseRev.current = conflict.rev;
              setLoaded(conflict);
              setConflict(null);
              setDirty(false);
              setEpoch((value) => value + 1);
            }}
          >
            Load theirs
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
        forceSave={forceSave}
        onChange={setDirty}
        onSave={async (markdown) => {
          const result = await saveDocument(id, { markdown, baseRev: baseRev.current });
          if (result.conflict) {
            setConflict(result.conflict);
            return false;
          }
          if (result.document) {
            baseRev.current = result.document.rev;
            setLoaded((current) => (current ? { ...current, rev: result.document!.rev } : current));
            return true;
          }
          return false;
        }}
        onPages={setPages}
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
      {printCopy !== null &&
        createPortal(
          <div className="ws-print" ref={sheet} data-pages={pages ?? undefined}>
            <DocumentMarkdown markdown={printCopy} imageLoading="eager" />
          </div>,
          document.body,
        )}
    </div>
  );
}

function SignIn({
  auth,
  setAuth,
  maximized,
}: {
  auth: AuthView;
  setAuth: (view: AuthView) => void;
  maximized: boolean;
}) {
  const isMac = document.documentElement.dataset.platform === "mac";
  return (
    <div className="shell ws-signin-shell" data-maximized={maximized}>
      <header className="ws-drag" data-tauri-drag-region>
        <span className="ws-drag-title">Hook Workspace</span>
        {isMac ? null : <WindowControls />}
      </header>
      <main className="ws-signin">
        <SignInCard
          title="Hook Workspace"
          mark={<WorkspaceMark />}
          copy="Projects, boards, tasks and documents — shared with the same account as Hook, and synced between your computers."
          signInLabel="Sign in with your Hook account"
          state={auth.state === "pending" && auth.userCode ? "pending" : "idle"}
          code={auth.userCode ?? undefined}
          error={auth.message ?? undefined}
          hint="Enter this code in the browser window that just opened."
          onSignIn={() => void api.authLogin().then(setAuth)}
          onOpenPage={
            auth.verificationUrl
              ? () => void openExternal(auth.verificationUrl!)
              : undefined
          }
          onCancel={() => void api.authCancelLogin().then(setAuth)}
        />
      </main>
    </div>
  );
}
