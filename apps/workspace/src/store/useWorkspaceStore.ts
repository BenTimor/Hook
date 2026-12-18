import { create } from "zustand";

import { ApiError, api, onWorkspaceChange } from "../lib/bridge";
import { placeTreeItem, projectTreeItems, withDocumentTreeMetadata, type TreeKind } from "../lib/workspaceTree";
import { reorderVisibleTasks, sortBoardTasks, withTaskCreationTimes } from "../lib/boardTasks";
import type {
  Board,
  BoardView,
  Brainstorm,
  BrainstormIdea,
  Change,
  Column,
  Comment,
  DocumentMeta,
  Folder,
  Invite,
  Member,
  Milestone,
  Project,
  Roadmap,
  Task,
} from "../lib/types";

/** How often a visible window asks for changes. A focused window feels live. */
const POLL_MS = 5_000;

type ById<T> = Record<string, T>;

interface WorkspaceState {
  ready: boolean;
  error: string | null;
  projects: Project[];
  invites: Invite[];

  activeProjectId: string | null;
  activeBoardId: string | null;
  activeTaskId: string | null;
  activeDocumentId: string | null;
  activeRoadmapId: string | null;
  activeBrainstormId: string | null;

  boards: ById<Board[]>;
  tasks: ById<Task[]>;
  taskLoads: ById<"loading" | "ready" | "error">;
  comments: ById<Comment[]>;
  documents: ById<DocumentMeta[]>;
  roadmaps: ById<Roadmap[]>;
  milestones: ById<Milestone[]>;
  brainstorms: ById<Brainstorm[]>;
  brainstormIdeas: ById<BrainstormIdea[]>;
  members: ById<Member[]>;
  /** Invitations nobody answered yet: the address is the only handle on them. */
  pending: ById<Invite[]>;
  folders: ById<Folder[]>;

  cursor: number;
  syncing: boolean;
  treeMoving: boolean;
  moveTreeItem: (projectId: string, item: { kind: TreeKind; id: string }, parentId: string | null, beforeId: string | null) => Promise<boolean>;

  bootstrap: () => Promise<void>;
  refresh: () => Promise<void>;
  dismissError: () => void;

  openProject: (id: string | null) => Promise<void>;
  /** Boards, documents, folders and people of a project, without opening it. */
  loadProjectContents: (projectId: string) => Promise<void>;
  createProject: (name: string) => Promise<void>;
  renameProject: (id: string, name: string) => Promise<void>;
  deleteProject: (id: string) => Promise<void>;

  openBoard: (id: string | null, projectId?: string) => Promise<void>;
  createBoard: (
    projectId: string,
    name: string,
    folderId?: string | null,
    options?: { description?: string; columns?: Column[]; view?: "table" | "board" },
  ) => Promise<Board | null>;
  renameBoard: (id: string, name: string) => Promise<void>;
  updateBoardColumns: (id: string, columns: Column[]) => Promise<Board | null>;
  /** Save a board's views, and which one it opens on. */
  saveBoardViews: (
    id: string,
    views: BoardView[] | undefined,
    defaultView?: string | null,
  ) => Promise<Board | null>;
  moveBoard: (id: string, folderId: string | null) => Promise<void>;
  deleteBoard: (id: string) => Promise<void>;

  openTask: (id: string | null) => Promise<void>;
  createTask: (
    boardId: string,
    status: string,
    options?: {
      title?: string;
      activate?: boolean;
      position?: number;
      fields?: Record<string, unknown>;
    },
  ) => Promise<Task | null>;
  updateTask: (id: string, patch: Partial<Task>) => Promise<boolean>;
  /** Rows are ordered by hand: position becomes the index in this list. */
  reorderTasks: (boardId: string, orderedIds: string[]) => Promise<void>;
  deleteTask: (id: string) => Promise<void>;
  addComment: (taskId: string, body: string) => Promise<void>;
  editComment: (taskId: string, id: string, body: string) => Promise<boolean>;
  deleteComment: (taskId: string, id: string) => Promise<void>;

  openDocument: (id: string | null, projectId?: string) => Promise<void>;
  loadDocument: (id: string) => Promise<DocumentMeta | null>;
  createDocument: (
    projectId: string,
    title: string,
    folderId?: string | null,
  ) => Promise<DocumentMeta | null>;
  moveDocument: (id: string, folderId: string | null) => Promise<void>;
  renameDocument: (id: string, title: string) => Promise<void>;
  saveDocument: (
    id: string,
    patch: {
      title?: string;
      markdown?: string;
      baseRev?: number;
      folderId?: string | null;
    },
  ) => Promise<{ document: DocumentMeta | null; conflict: DocumentMeta | null }>;
  deleteDocument: (id: string) => Promise<void>;

  openRoadmap: (id: string | null, projectId?: string) => Promise<void>;
  loadRoadmap: (id: string) => Promise<Roadmap | null>;
  createRoadmap: (
    projectId: string,
    name: string,
    folderId?: string | null,
  ) => Promise<Roadmap | null>;
  updateRoadmap: (id: string, patch: Partial<Roadmap>) => Promise<boolean>;
  moveRoadmap: (id: string, folderId: string | null) => Promise<void>;
  renameRoadmap: (id: string, name: string) => Promise<void>;
  deleteRoadmap: (id: string) => Promise<void>;

  createMilestone: (
    roadmapId: string,
    title: string,
    options?: { dueDate?: string | null; position?: number },
  ) => Promise<Milestone | null>;
  loadMilestone: (id: string) => Promise<Milestone | null>;
  updateMilestone: (id: string, patch: Partial<Milestone>) => Promise<boolean>;
  deleteMilestone: (id: string) => Promise<void>;

  openBrainstorm: (id: string | null, projectId?: string) => Promise<void>;
  loadBrainstorm: (id: string) => Promise<Brainstorm | null>;
  createBrainstorm: (
    projectId: string,
    name: string,
    folderId?: string | null,
  ) => Promise<Brainstorm | null>;
  updateBrainstorm: (id: string, patch: Partial<Brainstorm>) => Promise<boolean>;
  moveBrainstorm: (id: string, folderId: string | null) => Promise<void>;
  renameBrainstorm: (id: string, name: string) => Promise<void>;
  deleteBrainstorm: (id: string) => Promise<void>;
  createBrainstormIdea: (brainstormId: string, text: string) => Promise<BrainstormIdea | null>;
  updateBrainstormIdea: (
    id: string,
    patch: { text?: string; position?: number },
  ) => Promise<BrainstormIdea | null>;
  reorderBrainstormIdeas: (brainstormId: string, orderedIds: string[]) => Promise<void>;
  deleteBrainstormIdea: (id: string) => Promise<void>;

  createFolder: (
    projectId: string,
    name: string,
    parentId?: string | null,
  ) => Promise<Folder | null>;
  renameFolder: (projectId: string, id: string, name: string) => Promise<void>;
  /** A folder can sit inside another one; `null` puts it at the top. */
  moveFolder: (projectId: string, id: string, parentId: string | null) => Promise<void>;
  deleteFolder: (projectId: string, id: string) => Promise<void>;

  refreshMembers: (projectId: string) => Promise<void>;
  invite: (projectId: string, email: string, role: string) => Promise<void>;
  setRole: (projectId: string, subject: string, role: string) => Promise<void>;
  removeMember: (projectId: string, subject: string) => Promise<void>;
  transferOwnership: (projectId: string, subject: string) => Promise<void>;

  acceptInvite: (id: string) => Promise<void>;
  declineInvite: (id: string) => Promise<void>;
}

const sortByPosition = <T extends { position: number; seq: number }>(items: T[]) =>
  [...items].sort((left, right) => left.position - right.position || left.seq - right.seq);

function upsert<T extends { id: string; seq: number }>(items: T[], item: T): T[] {
  const existing = items.find((candidate) => candidate.id === item.id);
  // A request started before an agent write can finish after its feed event.
  // Keep the newer row instead of putting the old snapshot back on screen.
  if (existing && existing.seq > item.seq) return items;
  return existing
    ? items.map((candidate) => (candidate.id === item.id ? { ...candidate, ...item } : candidate))
    : [...items, item];
}

let poller: number | null = null;
let refreshAgain = false;

export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  ready: false,
  error: null,
  projects: [],
  invites: [],
  activeProjectId: null,
  activeBoardId: null,
  activeTaskId: null,
  activeDocumentId: null,
  activeRoadmapId: null,
  activeBrainstormId: null,
  boards: {},
  tasks: {},
  taskLoads: {},
  comments: {},
  documents: {},
  roadmaps: {},
  milestones: {},
  brainstorms: {},
  brainstormIdeas: {},
  members: {},
  pending: {},
  folders: {},
  cursor: 0,
  syncing: false,
  treeMoving: false,

  async moveTreeItem(projectId, reference, parentId, beforeId) {
    if (get().treeMoving) return false;
    const state = get();
    const items = projectTreeItems({
      folders: state.folders[projectId] ?? [], boards: state.boards[projectId] ?? [],
      documents: state.documents[projectId] ?? [], roadmaps: state.roadmaps[projectId] ?? [],
      brainstorms: state.brainstorms[projectId] ?? [],
    }, projectId);
    const item = items.find((item) => item.id === reference.id && item.kind === reference.kind);
    if (!item) return false;
    try {
      const placed = placeTreeItem(items, item, parentId, beforeId);
      const siblings = items.filter((entry) => entry.parentId === parentId);
      if (item.parentId === parentId && placed.every((entry, index) => entry.id === siblings[index]?.id)) return true;
      const reorder = <T extends { id: string }>(list: T[], kind: TreeKind): T[] => list.map((entry) => {
        const next = placed.find((candidate) => candidate.id === entry.id && candidate.kind === kind);
        return next ? { ...entry, position: next.position, [kind === "folder" ? "parentId" : "folderId"]: next.parentId } : entry;
      });
      set({
        treeMoving: true,
        folders: { ...state.folders, [projectId]: reorder(state.folders[projectId] ?? [], "folder") },
        boards: { ...state.boards, [projectId]: reorder(state.boards[projectId] ?? [], "board") },
        documents: { ...state.documents, [projectId]: reorder(state.documents[projectId] ?? [], "document") },
        roadmaps: { ...state.roadmaps, [projectId]: reorder(state.roadmaps[projectId] ?? [], "roadmap") },
        brainstorms: { ...state.brainstorms, [projectId]: reorder(state.brainstorms[projectId] ?? [], "brainstorm") },
      });
      const result = await api.moveTreeItem(projectId, reference, parentId, beforeId);
      for (const change of result.changes) applyChange(set, get, change);
      return true;
    } catch (error) {
      // Recover from a stale destination, permission change or network failure
      // without rolling back unrelated edits that arrived during the move.
      await get().loadProjectContents(projectId);
      set({ error: message(error) });
      return false;
    } finally {
      set({ treeMoving: false });
    }
  },

  async bootstrap() {
    try {
      const [projects, invites] = await Promise.all([api.projects(), api.invites()]);
      set({
        projects: projects.projects,
        invites: invites.invites,
        ready: true,
      });
      startPolling();
      await get().refresh();
    } catch (error) {
      set({ ready: true, error: message(error) });
    }
  },

  async refresh() {
    const { syncing } = get();
    if (syncing) { refreshAgain = true; return; }
    set({ syncing: true });
    try {
      let cursor = get().cursor;
      for (let page = 0; page < 20; page += 1) {
        const result = await api.changes(cursor);
        const state = get();
        const visibleBoardId = state.activeBoardId && state.taskLoads[state.activeBoardId] === "ready" ? state.activeBoardId : null;
        const [documents, tasks] = await Promise.all([
          withDocumentTreeMetadata(result.changes, state.documents, api.documents),
          withTaskCreationTimes(result.changes, state.tasks, api.tasks, visibleBoardId),
        ]);
        const changes = documents.map((change, index) => change.kind === "task" ? tasks[index] : change);
        for (const change of changes) applyChange(set, get, change);
        if (result.cursor === cursor && result.changes.length === 0) break;
        cursor = result.cursor;
        set({ cursor });
        if (!result.hasMore) break;
      }
      // Invitations are addressed to an email, not a project, so they are not
      // part of the cursor stream in the same way: a cheap refetch keeps the
      // inbox honest without a second cursor.
      const invites = await api.invites();
      set({ invites: invites.invites, error: null });
    } catch (error) {
      set({ error: message(error) });
    } finally {
      set({ syncing: false });
      // A tool can finish after the in-flight response took its snapshot.
      // Drain once more rather than losing that notification until the poll.
      if (refreshAgain) {
        refreshAgain = false;
        void get().refresh();
      }
    }
  },

  dismissError() {
    set({ error: null });
  },

  async openProject(id) {
    set({
      activeProjectId: id,
      activeBoardId: null,
      activeTaskId: null,
      activeDocumentId: null,
      activeRoadmapId: null,
      activeBrainstormId: null,
    });
    if (!id) return;
    await get().loadProjectContents(id);
  },

  async loadProjectContents(projectId) {
    try {
      const [boards, documents, roadmaps, milestones, brainstorms, ideas, members, folders] = await Promise.all([
        api.boards(projectId),
        api.documents(projectId),
        // An older service has no roadmaps; an empty list keeps the rest of
        // the project usable while the client is newer than the deployment.
        api.roadmaps(projectId).catch((error) => {
          if (error instanceof ApiError && error.status === 404) return { roadmaps: [] };
          throw error;
        }),
        api.milestones(projectId).catch((error) => {
          if (error instanceof ApiError && error.status === 404) return { milestones: [] };
          throw error;
        }),
        api.brainstorms(projectId).catch((error) => {
          if (error instanceof ApiError && error.status === 404) return { brainstorms: [] };
          throw error;
        }),
        api.brainstormIdeas(projectId).catch((error) => {
          if (error instanceof ApiError && error.status === 404) return { ideas: [] };
          throw error;
        }),
        api.members(projectId),
        api.folders(projectId),
      ]);
      set((state) => ({
        boards: { ...state.boards, [projectId]: sortByPosition(boards.boards) },
        documents: { ...state.documents, [projectId]: documents.documents },
        roadmaps: { ...state.roadmaps, [projectId]: roadmaps.roadmaps },
        milestones: { ...state.milestones, [projectId]: milestones.milestones },
        brainstorms: { ...state.brainstorms, [projectId]: brainstorms.brainstorms },
        brainstormIdeas: { ...state.brainstormIdeas, [projectId]: ideas.ideas },
        members: { ...state.members, [projectId]: members.members },
        // An older service has no pending list; a project without one simply
        // offers no addresses to assign to.
        pending: { ...state.pending, [projectId]: members.pending ?? [] },
        folders: { ...state.folders, [projectId]: sortByPosition(folders.folders) },
      }));
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async createProject(name) {
    try {
      const created = await api.createProject(name);
      set((state) => ({ projects: [created.project, ...state.projects] }));
      await get().openProject(created.project.id);
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async renameProject(id, name) {
    try {
      const updated = await api.updateProject(id, { name });
      set((state) => ({
        projects: state.projects.map((project) =>
          project.id === id ? { ...project, ...updated.project } : project,
        ),
      }));
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async deleteProject(id) {
    try {
      await api.deleteProject(id);
      set((state) => ({
        projects: state.projects.filter((project) => project.id !== id),
        activeProjectId: state.activeProjectId === id ? null : state.activeProjectId,
      }));
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async openBoard(id, projectId) {
    const owner =
      projectId ??
      Object.values(get().boards)
        .flat()
        .find((board) => board.id === id)?.projectId;
    set({
      activeBoardId: id,
      activeTaskId: null,
      activeDocumentId: null,
      activeRoadmapId: null,
      activeBrainstormId: null,
      ...(owner ? { activeProjectId: owner } : {}),
    });
    if (!id) return;
    set((state) => ({ taskLoads: { ...state.taskLoads, [id]: "loading" } }));
    try {
      const tasks = await api.tasks(id);
      set((state) => ({
        tasks: { ...state.tasks, [id]: sortBoardTasks(tasks.tasks.map((task) => {
          const cached = state.tasks[id]?.find((item) => item.id === task.id);
          // A legacy feed can be newer but lack immutable creation metadata.
          // Keep its edits while filling the tie-breaker from the full list.
          return cached && cached.seq > task.seq ? { ...task, ...cached, createdAt: task.createdAt } : task;
        })) },
        taskLoads: { ...state.taskLoads, [id]: "ready" },
      }));
    } catch (error) {
      set((state) => ({ error: message(error), taskLoads: { ...state.taskLoads, [id]: "error" } }));
    }
    // Opening a board from the tree must not skip the people: an assignee with
    // no name to match against is a number in the table.
    if (owner && !get().members[owner]) await get().loadProjectContents(owner);
  },

  async createBoard(projectId, name, folderId = null, options = {}) {
    try {
      const created = await api.createBoard(projectId, name, folderId, options);
      set((state) => ({
        boards: {
          ...state.boards,
          [projectId]: sortByPosition([...(state.boards[projectId] ?? []), created.board]),
        },
      }));
      return created.board;
    } catch (error) {
      set({ error: message(error) });
      return null;
    }
  },

  async moveBoard(id, folderId) {
    try {
      const updated = await api.updateBoard(id, { folderId });
      set((state) => ({
        boards: {
          ...state.boards,
          [updated.board.projectId]: sortByPosition(
            upsert(state.boards[updated.board.projectId] ?? [], updated.board),
          ),
        },
      }));
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async renameBoard(id, name) {
    try {
      const updated = await api.updateBoard(id, { name });
      set((state) => ({
        boards: {
          ...state.boards,
          [updated.board.projectId]: sortByPosition(
            upsert(state.boards[updated.board.projectId] ?? [], updated.board),
          ),
        },
      }));
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async updateBoardColumns(id, columns) {
    try {
      const updated = await api.updateBoard(id, { columns });
      set((state) => ({
        boards: {
          ...state.boards,
          [updated.board.projectId]: sortByPosition(
            upsert(state.boards[updated.board.projectId] ?? [], updated.board),
          ),
        },
      }));
      return updated.board;
    } catch (error) {
      set({ error: message(error) });
      return null;
    }
  },

  async saveBoardViews(id, views, defaultView) {
    try {
      const updated = await api.updateBoard(id, {
        ...(views ? { views } : {}),
        ...(defaultView !== undefined ? { defaultView } : {}),
      });
      set((state) => ({
        boards: {
          ...state.boards,
          [updated.board.projectId]: sortByPosition(
            upsert(state.boards[updated.board.projectId] ?? [], updated.board),
          ),
        },
      }));
      return updated.board;
    } catch (error) {
      set({ error: message(error) });
      return null;
    }
  },

  async deleteBoard(id) {
    try {
      await api.deleteBoard(id);
      const tasks = get().tasks[id] ?? [];
      set((state) => ({
        tasks: Object.fromEntries(Object.entries(state.tasks).filter(([boardId]) => boardId !== id)),
        comments: Object.fromEntries(
          Object.entries(state.comments).filter(
            ([taskId]) => !tasks.some((task) => task.id === taskId),
          ),
        ),
        boards: Object.fromEntries(
          Object.entries(state.boards).map(([project, boards]) => [
            project,
            boards.filter((board) => board.id !== id),
          ]),
        ),
        activeBoardId: state.activeBoardId === id ? null : state.activeBoardId,
      }));
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async openTask(id) {
    set({ activeTaskId: id });
    if (!id) return;
    try {
      const detail = await api.task(id);
      set((state) => ({
        tasks: { ...state.tasks, [detail.task.boardId]: sortBoardTasks(upsert(state.tasks[detail.task.boardId] ?? [], detail.task)) },
        comments: { ...state.comments, [id]: detail.comments },
      }));
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async createTask(boardId, status, options = {}) {
    try {
      const position =
        options.position ??
        (get().tasks[boardId] ?? []).reduce((next, task) => Math.max(next, task.position + 1), 0);
      const created = await api.createTask(boardId, {
        title: options.title?.trim() || "New task",
        status,
        position,
        ...(options.fields ? { fields: options.fields } : {}),
      });
      set((state) => ({
        tasks: {
          ...state.tasks,
          [boardId]: sortBoardTasks([...(state.tasks[boardId] ?? []), created.task]),
        },
        // Quick add creates a row in place; the other entry points still open
        // the new task.
        activeTaskId: options.activate === false ? state.activeTaskId : created.task.id,
      }));
      return created.task;
    } catch (error) {
      set({ error: message(error) });
      return null;
    }
  },

  async updateTask(id, patch) {
    try {
      const updated = await api.updateTask(id, patch);
      set((state) => ({
        tasks: {
          ...state.tasks,
          [updated.task.boardId]: sortBoardTasks(upsert(
            state.tasks[updated.task.boardId] ?? [],
            updated.task,
          )),
        },
      }));
      return true;
    } catch (error) {
      set({ error: message(error) });
      return false;
    }
  },

  async reorderTasks(boardId, orderedIds) {
    const current = get().tasks[boardId] ?? [];
    const byId = new Map(current.map((task) => [task.id, task]));
    const next = reorderVisibleTasks(current, orderedIds);
    // Optimistic: the rows move under the pointer before the round-trip.
    set((state) => ({ tasks: { ...state.tasks, [boardId]: next } }));
    const moved = next.filter((task) => byId.get(task.id)?.position !== task.position);
    if (moved.length === 0) return;
    try {
      await Promise.all(moved.map((task) => api.updateTask(task.id, { position: task.position })));
      const fresh = await api.tasks(boardId);
      set((state) => ({
        tasks: { ...state.tasks, [boardId]: sortBoardTasks(fresh.tasks) },
      }));
    } catch (error) {
      // Some writes may already have reached the server; recover its actual
      // order instead of putting a stale snapshot over newer edits.
      const fresh = await api.tasks(boardId).catch(() => null);
      set((state) => ({ error: message(error), tasks: { ...state.tasks, [boardId]: sortBoardTasks(fresh?.tasks ?? current) } }));
    }
  },

  async deleteTask(id) {
    try {
      await api.deleteTask(id);
      const task = findTask(get(), id);
      if (task) {
        set((state) => ({
          tasks: {
            ...state.tasks,
            [task.boardId]: (state.tasks[task.boardId] ?? []).filter((item) => item.id !== id),
          },
          activeTaskId: state.activeTaskId === id ? null : state.activeTaskId,
        }));
      }
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async addComment(taskId, body) {
    try {
      const created = await api.addComment(taskId, body);
      set((state) => ({
        comments: {
          ...state.comments,
          [taskId]: [...(state.comments[taskId] ?? []), created.comment],
        },
      }));
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async editComment(taskId, id, body) {
    try {
      const updated = await api.editComment(id, body);
      set((state) => ({
        comments: {
          ...state.comments,
          [taskId]: upsert(state.comments[taskId] ?? [], updated.comment),
        },
      }));
      return true;
    } catch (error) {
      set({ error: message(error) });
      return false;
    }
  },

  async deleteComment(taskId, id) {
    try {
      await api.deleteComment(id);
      set((state) => ({
        comments: {
          ...state.comments,
          [taskId]: (state.comments[taskId] ?? []).filter((comment) => comment.id !== id),
        },
      }));
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async openDocument(id, projectId) {
    set({
      activeDocumentId: id,
      activeBoardId: null,
      activeTaskId: null,
      activeRoadmapId: null,
      activeBrainstormId: null,
      ...(projectId ? { activeProjectId: projectId } : {}),
    });
    if (!id) return;
    const document = await get().loadDocument(id);
    const owner = projectId ?? document?.projectId;
    if (owner && document && !get().members[owner]) await get().loadProjectContents(owner);
  },

  async loadDocument(id) {
    try {
      const result = await api.document(id);
      const projectId = result.document.projectId;
      const document = result.document;
      set((state) => ({
        documents: {
          ...state.documents,
          [projectId]: upsert(state.documents[projectId] ?? [], document),
        },
      }));
      const latest = findDocument(get(), id);
      return latest?.markdown !== undefined && latest.rev >= document.rev ? latest : document;
    } catch (error) {
      set({ error: message(error) });
      return null;
    }
  },

  async createDocument(projectId, title, folderId = null) {
    try {
      const created = await api.createDocument(projectId, { title, folderId });
      const document = created.document;
      set((state) => ({
        documents: {
          ...state.documents,
          [projectId]: [document, ...(state.documents[projectId] ?? [])],
        },
        activeDocumentId: document.id,
        activeBrainstormId: null,
      }));
      return document;
    } catch (error) {
      set({ error: message(error) });
      return null;
    }
  },

  async moveDocument(id, folderId) {
    const document = findDocument(get(), id);
    if (!document) return;
    // Only the folder moves; the editor's buffer and revision are untouched.
    const result = await get().saveDocument(id, { folderId });
    if (!result.document) return;
  },

  async renameDocument(id, title) {
    try {
      // The title is part of the document, so a rename is an ordinary save
      // without touching the Markdown or claiming a revision.
      const result = await api.saveDocument(id, { title });
      if (!result.document) return;
      const projectId = result.document.projectId;
      set((state) => ({
        documents: {
          ...state.documents,
          [projectId]: upsert(state.documents[projectId] ?? [], {
            ...result.document!,
            markdown: undefined,
          }),
        },
      }));
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async saveDocument(id, patch) {
    try {
      const result = await api.saveDocument(id, patch);
      if (!result.document) return result;
      const projectId = result.document.projectId;
      const document = result.document;
      set((state) => ({
        documents: {
          ...state.documents,
          [projectId]: upsert(state.documents[projectId] ?? [], {
            ...document,
            markdown: undefined,
            bytes: result.document!.markdown?.length ?? 0,
          }),
        },
      }));
      return { ...result, document };
    } catch (error) {
      set({ error: message(error) });
      return { document: null, conflict: null };
    }
  },

  async openRoadmap(id, projectId) {
    set({
      activeRoadmapId: id,
      activeDocumentId: null,
      activeBoardId: null,
      activeTaskId: null,
      activeBrainstormId: null,
      ...(projectId ? { activeProjectId: projectId } : {}),
    });
    if (!id) return;
    const roadmap = await get().loadRoadmap(id);
    const owner = projectId ?? roadmap?.projectId;
    if (owner && roadmap && !get().members[owner]) await get().loadProjectContents(owner);
  },

  async loadRoadmap(id) {
    try {
      const result = await api.roadmap(id);
      const projectId = result.roadmap.projectId;
      set((state) => ({
        roadmaps: {
          ...state.roadmaps,
          [projectId]: sortByPosition(upsert(state.roadmaps[projectId] ?? [], result.roadmap)),
        },
      }));
      return result.roadmap;
    } catch (error) {
      set({ error: message(error) });
      return null;
    }
  },

  async createRoadmap(projectId, name, folderId = null) {
    try {
      const created = await api.createRoadmap(projectId, { name, folderId });
      set((state) => ({
        roadmaps: {
          ...state.roadmaps,
          [projectId]: sortByPosition([...(state.roadmaps[projectId] ?? []), created.roadmap]),
        },
        activeRoadmapId: created.roadmap.id,
        activeBoardId: null,
        activeTaskId: null,
        activeDocumentId: null,
        activeBrainstormId: null,
      }));
      return created.roadmap;
    } catch (error) {
      set({ error: message(error) });
      return null;
    }
  },

  async updateRoadmap(id, patch) {
    try {
      const result = await api.updateRoadmap(id, patch);
      const projectId = result.roadmap.projectId;
      set((state) => ({
        roadmaps: {
          ...state.roadmaps,
          [projectId]: sortByPosition(upsert(state.roadmaps[projectId] ?? [], result.roadmap)),
        },
      }));
      return true;
    } catch (error) {
      set({ error: message(error) });
      return false;
    }
  },

  async moveRoadmap(id, folderId) {
    await get().updateRoadmap(id, { folderId });
  },

  async renameRoadmap(id, name) {
    await get().updateRoadmap(id, { name });
  },

  async deleteRoadmap(id) {
    try {
      await api.deleteRoadmap(id);
      set((state) => ({
        roadmaps: Object.fromEntries(
          Object.entries(state.roadmaps).map(([project, roadmaps]) => [
            project,
            roadmaps.filter((roadmap) => roadmap.id !== id),
          ]),
        ),
        milestones: Object.fromEntries(
          Object.entries(state.milestones).map(([project, milestones]) => [
            project,
            milestones.filter((milestone) => milestone.roadmapId !== id),
          ]),
        ),
        activeRoadmapId: state.activeRoadmapId === id ? null : state.activeRoadmapId,
      }));
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async createMilestone(roadmapId, title, options = {}) {
    try {
      const created = await api.createMilestone(roadmapId, { title, ...options });
      const projectId = created.milestone.projectId;
      set((state) => ({
        milestones: {
          ...state.milestones,
          [projectId]: [created.milestone, ...(state.milestones[projectId] ?? [])],
        },
      }));
      return created.milestone;
    } catch (error) {
      set({ error: message(error) });
      return null;
    }
  },

  async loadMilestone(id) {
    try {
      const result = await api.milestone(id);
      const projectId = result.milestone.projectId;
      set((state) => ({
        milestones: {
          ...state.milestones,
          [projectId]: upsert(state.milestones[projectId] ?? [], result.milestone),
        },
      }));
      return result.milestone;
    } catch (error) {
      set({ error: message(error) });
      return null;
    }
  },

  async updateMilestone(id, patch) {
    try {
      const result = await api.updateMilestone(id, patch);
      const projectId = result.milestone.projectId;
      set((state) => ({
        milestones: {
          ...state.milestones,
          [projectId]: upsert(state.milestones[projectId] ?? [], result.milestone),
        },
      }));
      return true;
    } catch (error) {
      set({ error: message(error) });
      return false;
    }
  },

  async deleteMilestone(id) {
    try {
      await api.deleteMilestone(id);
      set((state) => ({
        milestones: Object.fromEntries(
          Object.entries(state.milestones).map(([project, milestones]) => [
            project,
            milestones.filter((milestone) => milestone.id !== id),
          ]),
        ),
      }));
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async openBrainstorm(id, projectId) {
    set({
      activeBrainstormId: id,
      activeRoadmapId: null,
      activeDocumentId: null,
      activeBoardId: null,
      activeTaskId: null,
      ...(projectId ? { activeProjectId: projectId } : {}),
    });
    if (!id) return;
    const brainstorm = await get().loadBrainstorm(id);
    const owner = projectId ?? brainstorm?.projectId;
    if (owner && brainstorm && !get().members[owner]) await get().loadProjectContents(owner);
  },

  async loadBrainstorm(id) {
    try {
      const result = await api.brainstorm(id);
      const projectId = result.brainstorm.projectId;
      set((state) => ({
        brainstorms: {
          ...state.brainstorms,
          [projectId]: sortByPosition(upsert(state.brainstorms[projectId] ?? [], result.brainstorm)),
        },
      }));
      return result.brainstorm;
    } catch (error) {
      set({ error: message(error) });
      return null;
    }
  },

  async createBrainstorm(projectId, name, folderId = null) {
    try {
      const created = await api.createBrainstorm(projectId, { name, folderId });
      set((state) => ({
        brainstorms: {
          ...state.brainstorms,
          [projectId]: sortByPosition([...(state.brainstorms[projectId] ?? []), created.brainstorm]),
        },
        activeBrainstormId: created.brainstorm.id,
        activeRoadmapId: null,
        activeDocumentId: null,
        activeBoardId: null,
        activeTaskId: null,
      }));
      return created.brainstorm;
    } catch (error) {
      set({ error: message(error) });
      return null;
    }
  },

  async updateBrainstorm(id, patch) {
    try {
      const result = await api.updateBrainstorm(id, patch);
      const projectId = result.brainstorm.projectId;
      set((state) => ({
        brainstorms: {
          ...state.brainstorms,
          [projectId]: sortByPosition(upsert(state.brainstorms[projectId] ?? [], result.brainstorm)),
        },
      }));
      return true;
    } catch (error) {
      set({ error: message(error) });
      return false;
    }
  },

  async moveBrainstorm(id, folderId) {
    await get().updateBrainstorm(id, { folderId });
  },

  async renameBrainstorm(id, name) {
    await get().updateBrainstorm(id, { name });
  },

  async deleteBrainstorm(id) {
    try {
      await api.deleteBrainstorm(id);
      set((state) => ({
        brainstorms: Object.fromEntries(
          Object.entries(state.brainstorms).map(([project, brainstorms]) => [
            project,
            brainstorms.filter((brainstorm) => brainstorm.id !== id),
          ]),
        ),
        brainstormIdeas: Object.fromEntries(
          Object.entries(state.brainstormIdeas).map(([project, ideas]) => [
            project,
            ideas.filter((idea) => idea.brainstormId !== id),
          ]),
        ),
        activeBrainstormId: state.activeBrainstormId === id ? null : state.activeBrainstormId,
      }));
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async createBrainstormIdea(brainstormId, text) {
    try {
      const created = await api.createBrainstormIdea(brainstormId, text);
      const projectId = created.idea.projectId;
      set((state) => ({
        brainstormIdeas: {
          ...state.brainstormIdeas,
          [projectId]: [...(state.brainstormIdeas[projectId] ?? []), created.idea],
        },
      }));
      return created.idea;
    } catch (error) {
      set({ error: message(error) });
      return null;
    }
  },

  async updateBrainstormIdea(id, patch) {
    try {
      const updated = await api.updateBrainstormIdea(id, patch);
      set((state) => ({
        brainstormIdeas: {
          ...state.brainstormIdeas,
          [updated.idea.projectId]: sortByPosition(
            upsert(state.brainstormIdeas[updated.idea.projectId] ?? [], updated.idea),
          ),
        },
      }));
      return updated.idea;
    } catch (error) {
      set({ error: message(error) });
      return null;
    }
  },

  async reorderBrainstormIdeas(brainstormId, orderedIds) {
    const entry = Object.entries(get().brainstormIdeas).find(([, ideas]) =>
      ideas.some((idea) => idea.brainstormId === brainstormId),
    );
    if (!entry) return;
    const [projectId, projectIdeas] = entry;
    const byId = new Map(projectIdeas.map((idea) => [idea.id, idea]));
    const next = orderedIds
      .map((id, position) => {
        const idea = byId.get(id);
        return idea ? { ...idea, position } : null;
      })
      .filter((idea): idea is BrainstormIdea => idea !== null);
    const rest = projectIdeas.filter((idea) => idea.brainstormId !== brainstormId);
    // Optimistic: the rows move under the pointer before the round-trip.
    set((state) => ({
      brainstormIdeas: { ...state.brainstormIdeas, [projectId]: [...rest, ...next] },
    }));
    const moved = next.filter((idea) => byId.get(idea.id)?.position !== idea.position);
    if (moved.length === 0) return;
    try {
      await Promise.all(
        moved.map((idea) => api.updateBrainstormIdea(idea.id, { position: idea.position })),
      );
      const fresh = await api.brainstormIdeas(projectId);
      set((state) => ({
        brainstormIdeas: {
          ...state.brainstormIdeas,
          [projectId]: sortByPosition(fresh.ideas),
        },
      }));
    } catch (error) {
      set((state) => ({
        error: message(error),
        brainstormIdeas: { ...state.brainstormIdeas, [projectId]: projectIdeas },
      }));
    }
  },

  async deleteBrainstormIdea(id) {
    try {
      await api.deleteBrainstormIdea(id);
      set((state) => ({
        brainstormIdeas: Object.fromEntries(
          Object.entries(state.brainstormIdeas).map(([project, ideas]) => [
            project,
            ideas.filter((idea) => idea.id !== id),
          ]),
        ),
      }));
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async createFolder(projectId, name, parentId = null) {
    try {
      const created = await api.createFolder(projectId, name, parentId);
      set((state) => ({
        folders: {
          ...state.folders,
          [projectId]: sortByPosition([...(state.folders[projectId] ?? []), created.folder]),
        },
      }));
      return created.folder;
    } catch (error) {
      set({ error: message(error) });
      return null;
    }
  },

  async renameFolder(projectId, id, name) {
    try {
      const updated = await api.updateFolder(id, { name });
      set((state) => ({
        folders: {
          ...state.folders,
          [projectId]: sortByPosition(upsert(state.folders[projectId] ?? [], updated.folder)),
        },
      }));
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async moveFolder(projectId, id, parentId) {
    // A folder cannot live inside itself, nor inside anything below it.
    const folders = get().folders[projectId] ?? [];
    const descendants = new Set<string>();
    const walk = (parent: string) => {
      for (const folder of folders) {
        if (folder.parentId !== parent || descendants.has(folder.id)) continue;
        descendants.add(folder.id);
        walk(folder.id);
      }
    };
    walk(id);
    if (parentId === id || (parentId !== null && descendants.has(parentId))) return;
    try {
      const updated = await api.updateFolder(id, { parentId });
      set((state) => ({
        folders: {
          ...state.folders,
          [projectId]: sortByPosition(upsert(state.folders[projectId] ?? [], updated.folder)),
        },
      }));
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async deleteFolder(projectId, id) {
    try {
      const before = new Set((get().boards[projectId] ?? []).map((board) => board.id));
      await api.deleteFolder(id);
      // A folder is a container: the server deletes what it held, so the
      // window reloads the project rather than guessing the cascade.
      await get().loadProjectContents(projectId);
      const state = get();
      const boards = state.boards[projectId] ?? [];
      const documents = state.documents[projectId] ?? [];
      const roadmaps = state.roadmaps[projectId] ?? [];
      const brainstorms = state.brainstorms[projectId] ?? [];
      const gone = new Set([...before].filter((boardId) => !boards.some((board) => board.id === boardId)));
      const boardGone = state.activeBoardId !== null && gone.has(state.activeBoardId);
      const documentGone =
        state.activeDocumentId !== null &&
        !documents.some((document) => document.id === state.activeDocumentId);
      const roadmapGone =
        state.activeRoadmapId !== null &&
        !roadmaps.some((roadmap) => roadmap.id === state.activeRoadmapId);
      const brainstormGone =
        state.activeBrainstormId !== null &&
        !brainstorms.some((brainstorm) => brainstorm.id === state.activeBrainstormId);
      set((current) => ({
        tasks: Object.fromEntries(
          Object.entries(current.tasks).filter(([boardId]) => !gone.has(boardId)),
        ),
        activeBoardId: boardGone ? null : current.activeBoardId,
        activeTaskId: boardGone ? null : current.activeTaskId,
        activeDocumentId: documentGone ? null : current.activeDocumentId,
        activeRoadmapId: roadmapGone ? null : current.activeRoadmapId,
        activeBrainstormId: brainstormGone ? null : current.activeBrainstormId,
      }));
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async deleteDocument(id) {
    try {
      await api.deleteDocument(id);
      set((state) => ({
        documents: Object.fromEntries(
          Object.entries(state.documents).map(([project, documents]) => [
            project,
            documents.filter((document) => document.id !== id),
          ]),
        ),
        activeDocumentId: state.activeDocumentId === id ? null : state.activeDocumentId,
      }));
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async refreshMembers(projectId) {
    try {
      const members = await api.members(projectId);
      set((state) => ({
        members: { ...state.members, [projectId]: members.members },
        pending: { ...state.pending, [projectId]: members.pending ?? [] },
      }));
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async invite(projectId, email, role) {
    try {
      await api.invite(projectId, email, role);
      await get().refreshMembers(projectId);
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async setRole(projectId, subject, role) {
    try {
      await api.setRole(projectId, subject, role);
      await get().refreshMembers(projectId);
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async removeMember(projectId, subject) {
    try {
      await api.removeMember(projectId, subject);
      await get().refreshMembers(projectId);
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async transferOwnership(projectId, subject) {
    try {
      await api.transferOwnership(projectId, subject);
      await Promise.all([get().refreshMembers(projectId), get().refresh()]);
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async acceptInvite(id) {
    try {
      await api.acceptInvite(id);
      const projects = await api.projects();
      set({ projects: projects.projects, invites: (await api.invites()).invites, error: null });
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async declineInvite(id) {
    try {
      await api.declineInvite(id);
      set((state) => ({ invites: state.invites.filter((invite) => invite.id !== id), error: null }));
    } catch (error) {
      set({ error: message(error) });
    }
  },
}));

function message(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "Something went wrong.";
}

function findDocument(state: WorkspaceState, id: string): DocumentMeta | null {
  for (const documents of Object.values(state.documents)) {
    const document = documents.find((candidate) => candidate.id === id);
    if (document) return document;
  }
  return null;
}

function findTask(state: WorkspaceState, id: string): Task | null {
  for (const tasks of Object.values(state.tasks)) {
    const task = tasks.find((candidate) => candidate.id === id);
    if (task) return task;
  }
  return null;
}

/** Apply one feed row. The feed carries full rows, so this is an upsert/remove. */
function applyChange(
  set: (partial: Partial<WorkspaceState> | ((state: WorkspaceState) => Partial<WorkspaceState>)) => void,
  get: () => WorkspaceState,
  change: Change,
) {
  const state = get();
  switch (change.kind) {
    case "project": {
      const project = change as unknown as Project;
      // `role` and `mine` are about the reader, not the project, so a feed row
      // from an older server may not carry them. Keep what the sign-in loaded.
      const existing = state.projects.find((candidate) => candidate.id === change.id);
      const merged = {
        ...(existing ?? project),
        ...project,
        seq: change.seq,
      };
      if (existing) {
        if (!project.role && existing.role) merged.role = existing.role;
        if (project.mine === undefined) merged.mine = existing.mine;
      }
      set({
        projects: change.deleted
          ? state.projects.filter((candidate) => candidate.id !== change.id)
          : upsert(state.projects, merged),
        activeProjectId:
          change.deleted && state.activeProjectId === change.id ? null : state.activeProjectId,
      });
      return;
    }
    case "board": {
      const projectId = change.projectId;
      if (!projectId) return;
      const board = change as unknown as Board;
      set({
        boards: {
          ...state.boards,
          [projectId]: change.deleted
            ? (state.boards[projectId] ?? []).filter((item) => item.id !== change.id)
            : sortByPosition(upsert(state.boards[projectId] ?? [], board)),
        },
      });
      return;
    }
    case "task": {
      const boardId = change.boardId as string | undefined;
      if (!boardId) return;
      const task = change as unknown as Task;
      set({
        tasks: {
          ...state.tasks,
          [boardId]: change.deleted
            ? (state.tasks[boardId] ?? []).filter((item) => item.id !== change.id)
            : sortBoardTasks(upsert(state.tasks[boardId] ?? [], task)),
        },
        activeTaskId:
          change.deleted && state.activeTaskId === change.id ? null : state.activeTaskId,
      });
      return;
    }
    case "comment": {
      const taskId = change.taskId as string | undefined;
      if (!taskId) return;
      set({
        comments: {
          ...state.comments,
          [taskId]: change.deleted
            ? (state.comments[taskId] ?? []).filter((item) => item.id !== change.id)
            : upsert(state.comments[taskId] ?? [], change as unknown as Comment),
        },
      });
      return;
    }
    case "document": {
      const projectId = change.projectId;
      if (!projectId) return;
      const existing = (state.documents[projectId] ?? []).find((item) => item.id === change.id);
      if (existing && existing.seq > change.seq) return;
      set({
        documents: {
          ...state.documents,
          [projectId]: change.deleted
            ? (state.documents[projectId] ?? []).filter((item) => item.id !== change.id)
            : upsert(state.documents[projectId] ?? [], { ...existing, ...change } as unknown as DocumentMeta),
        },
        activeDocumentId:
          change.deleted && state.activeDocumentId === change.id ? null : state.activeDocumentId,
      });
      return;
    }
    case "roadmap": {
      const projectId = change.projectId;
      if (!projectId) return;
      set({
        roadmaps: {
          ...state.roadmaps,
          [projectId]: change.deleted
            ? (state.roadmaps[projectId] ?? []).filter((item) => item.id !== change.id)
            : sortByPosition(upsert(state.roadmaps[projectId] ?? [], change as unknown as Roadmap)),
        },
        activeRoadmapId:
          change.deleted && state.activeRoadmapId === change.id ? null : state.activeRoadmapId,
      });
      return;
    }
    case "milestone": {
      const projectId = change.projectId;
      if (!projectId) return;
      set({
        milestones: {
          ...state.milestones,
          [projectId]: change.deleted
            ? (state.milestones[projectId] ?? []).filter((item) => item.id !== change.id)
            : upsert(state.milestones[projectId] ?? [], change as unknown as Milestone),
        },
      });
      return;
    }
    case "brainstorm": {
      const projectId = change.projectId;
      if (!projectId) return;
      set({
        brainstorms: {
          ...state.brainstorms,
          [projectId]: change.deleted
            ? (state.brainstorms[projectId] ?? []).filter((item) => item.id !== change.id)
            : sortByPosition(
                upsert(state.brainstorms[projectId] ?? [], change as unknown as Brainstorm),
              ),
        },
        activeBrainstormId:
          change.deleted && state.activeBrainstormId === change.id
            ? null
            : state.activeBrainstormId,
      });
      return;
    }
    case "brainstorm_idea": {
      const projectId = change.projectId;
      if (!projectId) return;
      set({
        brainstormIdeas: {
          ...state.brainstormIdeas,
          [projectId]: change.deleted
            ? (state.brainstormIdeas[projectId] ?? []).filter((item) => item.id !== change.id)
            : upsert(
                state.brainstormIdeas[projectId] ?? [],
                change as unknown as BrainstormIdea,
              ),
        },
      });
      return;
    }
    case "folder": {
      const projectId = change.projectId;
      if (!projectId) return;
      set({
        folders: {
          ...state.folders,
          [projectId]: change.deleted
            ? (state.folders[projectId] ?? []).filter((item) => item.id !== change.id)
            : upsert(state.folders[projectId] ?? [], change as unknown as Folder),
        },
      });
      return;
    }
    case "member": {
      const projectId = change.projectId;
      if (!projectId) return;
      const subject = change.subject as string | undefined;
      if (!subject) return;
      // A feed row knows the role but not the profile, and an older server's
      // row carries neither name nor email. Until this project's people have
      // been listed, leave the map empty so opening a board loads them: a
      // nameless placeholder would otherwise win and the table would show
      // "Member" (or, before, the account number) forever.
      if (!state.members[projectId]) return;
      // Accepting an invitation turns the address into a member, so the same
      // address must stop being offered as a pending invitee.
      const email = (change.email as string | null)?.toLowerCase() ?? null;
      const pending = state.pending[projectId];
      set({
        members: {
          ...state.members,
          [projectId]: change.deleted
            ? (state.members[projectId] ?? []).filter((item) => item.subject !== subject)
            : upsertMember(state.members[projectId] ?? [], {
                subject,
                role: change.role as string,
                email: (change.email as string | null) ?? null,
                name: (change.name as string | null) ?? null,
                joinedAt: Number(change.joinedAt) || undefined,
              }),
        },
        ...(email && pending
          ? {
              pending: {
                ...state.pending,
                [projectId]: pending.filter(
                  (invite) => invite.email.toLowerCase() !== email,
                ),
              },
            }
          : {}),
      });
      return;
    }
    case "invite": {
      if (change.deleted) return;
      // Only invitations addressed to this account reach the feed.
      set({ invites: upsert(state.invites, change as unknown as Invite) });
      return;
    }
    default:
      return;
  }
}

/**
 * Apply a member row from the feed.
 *
 * The feed may know the role but not the profile; never let a missing name
 * erase one the window already has, or the table starts calling people by
 * their account number.
 */
function upsertMember(
  members: Member[],
  change: {
    subject: string;
    role: string;
    email: string | null;
    name: string | null;
    joinedAt?: number;
  },
): Member[] {
  const existing = members.find((member) => member.subject === change.subject);
  if (existing) {
    return members.map((member) =>
      member.subject === change.subject
        ? {
            ...member,
            role: change.role as Member["role"],
            email: change.email ?? member.email,
            name: change.name ?? member.name,
            joinedAt: change.joinedAt ?? member.joinedAt,
          }
        : member,
    );
  }
  return [
    ...members,
    {
      subject: change.subject,
      role: change.role as Member["role"],
      joinedAt: change.joinedAt ?? 0,
      email: change.email,
      name: change.name,
    },
  ];
}

function startPolling() {
  if (poller !== null) return;
  onWorkspaceChange(() => void useWorkspaceStore.getState().refresh());
  poller = window.setInterval(() => {
    if (document.visibilityState === "visible") void useWorkspaceStore.getState().refresh();
  }, POLL_MS);
  window.addEventListener("focus", refreshOnFocus);
}

/**
 * Stop asking for changes.
 *
 * A window never needs this — the process ends with the account still on it.
 * A page does: after Sign out the tree is not on screen, and a poll that keeps
 * answering 401 every five seconds is an error the person did not cause. The
 * next bootstrap starts it again.
 */
export function stopPolling(): void {
  if (poller !== null) {
    window.clearInterval(poller);
    poller = null;
  }
  window.removeEventListener("focus", refreshOnFocus);
}

function refreshOnFocus(): void {
  void useWorkspaceStore.getState().refresh();
}
