import { useEffect, useRef, useState, type DragEvent, type ReactNode, type Ref } from "react";
import {
  ChevronRight,
  FilePlus2,
  FileText,
  Folder as FolderIcon,
  MessageSquare,
  MessageCircleMore,
  FolderPlus,
  House,
  KanbanSquare,
  Lightbulb,
  Mail,
  MoreHorizontal,
  Plus,
  Route,
  Settings2,
  Users,
} from "lucide-react";

import { Dialog, InstallCta, TextFieldDialog, WorkspaceMark, isTauri } from "@hook/ui";

import type { Board, Brainstorm, DocumentMeta, Folder, Project, Roadmap, Role } from "../lib/types";
import { useWorkspaceStore } from "../store/useWorkspaceStore";
import { CreateItemDialog, type CreateRequest } from "./CreateItem";
import { PopupMenu, type MenuEntry } from "./PopupMenu";
import { canMoveInto, projectTreeItems, type TreeItem } from "../lib/workspaceTree";

const CAN_WRITE: Role[] = ["owner", "manager", "editor"];
/** Where Workspace is described and installed: its page on hookcode.io. */
const TREE_ICONS = { folder: FolderIcon, board: KanbanSquare, document: FileText, roadmap: Route, brainstorm: Lightbulb };

type Target =
  | { kind: "project"; id: string }
  | { kind: "folder"; id: string }
  | { kind: "board"; id: string }
  | { kind: "document"; id: string }
  | { kind: "roadmap"; id: string }
  | { kind: "brainstorm"; id: string };

type Menu = { x: number; y: number; target: Target };
type Rename = { target: Target; projectId: string; value: string };
type Remove = { target: Target; projectId: string };

const PREF_KEY = "hook.workspace.tree";

function readExpanded(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(PREF_KEY);
    return raw ? (JSON.parse(raw) as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

/**
 * The rail: every project with its folders, boards and documents in one tree.
 *
 * There is no second column anywhere. A project behaves like a special folder
 * — it is the account's unit of sharing, so it is the root — and everything
 * else lives under it. Right click anywhere in the tree for what that thing
 * can do; the plus on a project or folder creates something inside it.
 */
export function Sidebar({
  accountAvailable = true,
  homeActive,
  invitesActive,
  onHome,
  onNewProject,
  onOpenInvites,
  onSettings,
  settingsInRail = true,
  onToggleHook,
  hookOpen,
  hookButtonRef,
  onChat,
  onNavigate,
}: {
  accountAvailable?: boolean;
  homeActive: boolean;
  invitesActive: boolean;
  onHome: () => void;
  onNewProject: () => void;
  onOpenInvites: () => void;
  onSettings: () => void;
  /**
   * Whether the rail footer carries its own Settings row. The merged desktop
   * window has Settings once, at the bottom of the app rail beside this one,
   * so this rail leaves its copy out.
   */
  settingsInRail?: boolean;
  /**
   * The rail's way into the chat dock. A host without a page to open — the
   * web app, where the dock is not mounted — leaves it out and the row goes
   * with it, rather than drawing a button that does nothing.
   */
  onToggleHook?: () => void;
  hookOpen: boolean;
  hookButtonRef: Ref<HTMLButtonElement>;
  /** Present only when Workspace lives inside the chat window. */
  onChat?: () => void;
  /**
   * The rail is a drawer on a phone: a host that draws it over the page hands
   * this in, and anything that goes somewhere puts the drawer away first.
   */
  onNavigate?: () => void;
}) {
  const navigate = (action: () => void) => () => {
    onNavigate?.();
    action();
  };
  const accountProjects = useWorkspaceStore((state) => state.projects);
  const projects = accountAvailable ? accountProjects : [];
  const invites = useWorkspaceStore((state) => state.invites);
  const pendingInviteCount = accountAvailable ? invites.filter((invite) => invite.status === "pending").length : 0;
  const boards = useWorkspaceStore((state) => state.boards);
  const documents = useWorkspaceStore((state) => state.documents);
  const roadmaps = useWorkspaceStore((state) => state.roadmaps);
  const brainstorms = useWorkspaceStore((state) => state.brainstorms);
  const folders = useWorkspaceStore((state) => state.folders);
  const activeProjectId = useWorkspaceStore((state) => state.activeProjectId);
  const activeBoardId = useWorkspaceStore((state) => state.activeBoardId);
  const activeDocumentId = useWorkspaceStore((state) => state.activeDocumentId);
  const activeRoadmapId = useWorkspaceStore((state) => state.activeRoadmapId);
  const activeBrainstormId = useWorkspaceStore((state) => state.activeBrainstormId);

  const openProject = useWorkspaceStore((state) => state.openProject);
  const openBoard = useWorkspaceStore((state) => state.openBoard);
  const openDocument = useWorkspaceStore((state) => state.openDocument);
  const openRoadmap = useWorkspaceStore((state) => state.openRoadmap);
  const openBrainstorm = useWorkspaceStore((state) => state.openBrainstorm);
  const loadProjectContents = useWorkspaceStore((state) => state.loadProjectContents);
  const renameProject = useWorkspaceStore((state) => state.renameProject);
  const renameFolder = useWorkspaceStore((state) => state.renameFolder);
  const renameBoard = useWorkspaceStore((state) => state.renameBoard);
  const renameDocument = useWorkspaceStore((state) => state.renameDocument);
  const renameRoadmap = useWorkspaceStore((state) => state.renameRoadmap);
  const renameBrainstorm = useWorkspaceStore((state) => state.renameBrainstorm);
  const moveTreeItem = useWorkspaceStore((state) => state.moveTreeItem);
  const treeMoving = useWorkspaceStore((state) => state.treeMoving);
  const deleteProject = useWorkspaceStore((state) => state.deleteProject);
  const deleteFolder = useWorkspaceStore((state) => state.deleteFolder);
  const deleteBoard = useWorkspaceStore((state) => state.deleteBoard);
  const deleteDocument = useWorkspaceStore((state) => state.deleteDocument);
  const deleteRoadmap = useWorkspaceStore((state) => state.deleteRoadmap);
  const deleteBrainstorm = useWorkspaceStore((state) => state.deleteBrainstorm);

  const [expanded, setExpanded] = useState<Record<string, boolean>>(readExpanded);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [creating, setCreating] = useState<CreateRequest | null>(null);
  const [renaming, setRenaming] = useState<Rename | null>(null);
  const [removing, setRemoving] = useState<Remove | null>(null);
  const [dragging, setDragging] = useState<TreeItem | null>(null);
  const [dropHint, setDropHint] = useState<{ id: string; zone: "before" | "after" | "inside" } | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const treeElement = useRef<HTMLDivElement>(null);
  const expandTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hovering = useRef<string | null>(null);
  const trees = new Map(projects.map((project) => [project.id, projectTreeItems({
    folders: folders[project.id] ?? [], boards: boards[project.id] ?? [], documents: documents[project.id] ?? [],
    roadmaps: roadmaps[project.id] ?? [], brainstorms: brainstorms[project.id] ?? [],
  }, project.id)]));
  const itemsById = new Map([...trees.values()].flat().map((item) => [item.id, item]));

  const stopDrag = () => {
    setDragging(null);
    setDropHint(null);
    hovering.current = null;
    if (expandTimer.current !== null) clearTimeout(expandTimer.current);
  };
  useEffect(() => () => { if (expandTimer.current !== null) clearTimeout(expandTimer.current); }, []);

  const reorder = async (item: TreeItem, offset: -1 | 1) => {
    const siblings = (trees.get(item.projectId) ?? []).filter((entry) => entry.parentId === item.parentId);
    const at = siblings.findIndex((entry) => entry.id === item.id);
    if (at + offset < 0 || at + offset >= siblings.length) return;
    const beforeId = offset < 0 ? siblings[at - 1].id : siblings[at + 2]?.id ?? null;
    if (await moveTreeItem(item.projectId, item, item.parentId, beforeId)) setAnnouncement(`${item.label} moved ${offset < 0 ? "up" : "down"}.`);
  };

  const reorderEntries = (target: Target): MenuEntry[] => {
    const item = itemsById.get(target.id);
    const project = projects.find((project) => project.id === item?.projectId);
    if (!item || !project || !CAN_WRITE.includes(project.role)) return [];
    const siblings = (trees.get(item.projectId) ?? []).filter((entry) => entry.parentId === item.parentId);
    const at = siblings.findIndex((entry) => entry.id === item.id);
    return [
      { kind: "action", label: "Move up", disabled: treeMoving || at === 0, onSelect: () => void reorder(item, -1) },
      { kind: "action", label: "Move down", disabled: treeMoving || at === siblings.length - 1, onSelect: () => void reorder(item, 1) },
      { kind: "separator" },
    ];
  };

  useEffect(() => {
    try {
      localStorage.setItem(PREF_KEY, JSON.stringify(expanded));
    } catch {
      // A full quota must not break the rail.
    }
  }, [expanded]);

  // The project you are looking at is always open, and its contents are only
  // fetched when it is (or when it is expanded for the first time).
  useEffect(() => {
    if (!activeProjectId) return;
    setExpanded((current) => (current[activeProjectId] ? current : { ...current, [activeProjectId]: true }));
    if (!boards[activeProjectId]) void loadProjectContents(activeProjectId);
  }, [activeProjectId, boards, loadProjectContents]);

  const projectOf = (target: Target): Project | null =>
    projects.find((project) =>
      target.kind === "project"
        ? project.id === target.id
        : target.kind === "folder"
          ? (folders[project.id] ?? []).some((folder) => folder.id === target.id)
          : target.kind === "board"
            ? (boards[project.id] ?? []).some((board) => board.id === target.id)
            : target.kind === "document"
              ? (documents[project.id] ?? []).some((document) => document.id === target.id)
              : target.kind === "roadmap"
                ? (roadmaps[project.id] ?? []).some((roadmap) => roadmap.id === target.id)
                : (brainstorms[project.id] ?? []).some((brainstorm) => brainstorm.id === target.id),
    ) ?? null;

  const findFolder = (id: string): { folder: Folder; projectId: string } | null => {
    for (const [projectId, list] of Object.entries(folders)) {
      const folder = list.find((candidate) => candidate.id === id);
      if (folder) return { folder, projectId };
    }
    return null;
  };
  const findBoard = (id: string): { board: Board; projectId: string } | null => {
    for (const [projectId, list] of Object.entries(boards)) {
      const board = list.find((candidate) => candidate.id === id);
      if (board) return { board, projectId };
    }
    return null;
  };
  const findDocument = (id: string): { document: DocumentMeta; projectId: string } | null => {
    for (const [projectId, list] of Object.entries(documents)) {
      const document = list.find((candidate) => candidate.id === id);
      if (document) return { document, projectId };
    }
    return null;
  };
  const findRoadmap = (id: string): { roadmap: Roadmap; projectId: string } | null => {
    for (const [projectId, list] of Object.entries(roadmaps)) {
      const roadmap = list.find((candidate) => candidate.id === id);
      if (roadmap) return { roadmap, projectId };
    }
    return null;
  };
  const findBrainstorm = (id: string): { brainstorm: Brainstorm; projectId: string } | null => {
    for (const [projectId, list] of Object.entries(brainstorms)) {
      const brainstorm = list.find((candidate) => candidate.id === id);
      if (brainstorm) return { brainstorm, projectId };
    }
    return null;
  };

  const toggle = (id: string, projectId: string, loaded: boolean) => {
    const next = !expanded[id];
    setExpanded((current) => ({ ...current, [id]: next }));
    if (next && !loaded) void loadProjectContents(projectId);
  };

  const startCreate = (kind: CreateRequest["kind"], projectId: string, folderId: string | null) => {
    setExpanded((current) => ({ ...current, [folderId ?? projectId]: true }));
    setCreating({ kind, projectId, folderId });
  };

  /**
   * Where a folder really sits.
   *
   * A row can point at a folder that no longer exists — another device removed
   * it, or this one did before the server learned to move its contents. Such a
   * row belongs at the top level: the tree must never hide work because of a
   * tidy-up, so an unknown parent is treated as none.
   */
  const parentOf = (projectId: string, folderId: string | null): string | null => {
    if (!folderId) return null;
    const known = (folders[projectId] ?? []).some((folder) => folder.id === folderId);
    return known ? folderId : null;
  };

  /** What a folder delete would take with it, for the dialog to say out loud. */
  const countInside = (projectId: string, folderId: string) => {
    const list = folders[projectId] ?? [];
    const inside = new Set([folderId]);
    for (const folder of inside) {
      for (const candidate of list) {
        if (candidate.parentId === folder) inside.add(candidate.id);
      }
    }
    return {
      boards: (boards[projectId] ?? []).filter(
        (board) => board.folderId && inside.has(board.folderId),
      ).length,
      documents: (documents[projectId] ?? []).filter(
        (document) => document.folderId && inside.has(document.folderId),
      ).length,
      roadmaps: (roadmaps[projectId] ?? []).filter(
        (roadmap) => roadmap.folderId && inside.has(roadmap.folderId),
      ).length,
      brainstorms: (brainstorms[projectId] ?? []).filter(
        (brainstorm) => brainstorm.folderId && inside.has(brainstorm.folderId),
      ).length,
    };
  };

  /** Every folder of a project, flattened in tree order for a "Move to" list. */
  const folderOptions = (projectId: string): Array<{ folder: Folder; depth: number }> => {
    const list = folders[projectId] ?? [];
    const out: Array<{ folder: Folder; depth: number }> = [];
    const walk = (parent: string | null, depth: number) => {
      for (const folder of list.filter(
        (candidate) => parentOf(projectId, candidate.parentId) === parent,
      )) {
        out.push({ folder, depth });
        walk(folder.id, depth + 1);
      }
    };
    walk(null, 0);
    return out;
  };

  const moveEntries = (target: Target, projectId: string, kind: "board" | "document" | "roadmap" | "brainstorm" | "folder"): MenuEntry[] => {
    const options = folderOptions(projectId);
    const inside = new Set<string>([target.id]);
    if (kind === "folder") {
      // A folder cannot move into itself or below itself.
      const list = folders[projectId] ?? [];
      const walk = (parent: string) => {
        for (const folder of list) {
          if (folder.parentId !== parent || inside.has(folder.id)) continue;
          inside.add(folder.id);
          walk(folder.id);
        }
      };
      walk(target.id);
    }
    const current =
      kind === "board"
        ? findBoard(target.id)?.board.folderId ?? null
        : kind === "document"
          ? findDocument(target.id)?.document.folderId ?? null
          : kind === "roadmap"
            ? findRoadmap(target.id)?.roadmap.folderId ?? null
            : kind === "brainstorm"
              ? findBrainstorm(target.id)?.brainstorm.folderId ?? null
              : findFolder(target.id)?.folder.parentId ?? null;
    const move = (folderId: string | null) => {
      const before = (trees.get(projectId) ?? []).find((item) => item.parentId === folderId && item.id !== target.id);
      void moveTreeItem(projectId, { kind, id: target.id }, folderId, before?.id ?? null);
    };
    return [
      { kind: "heading", label: "Move to" },
      {
        kind: "action",
        label: "Top level",
        checked: current === null,
        onSelect: () => move(null),
      },
      ...options
        .filter(({ folder }) => !inside.has(folder.id))
        .map(({ folder, depth }) => ({
          kind: "action" as const,
          label: folder.name,
          indent: depth,
          checked: current === folder.id,
          onSelect: () => move(folder.id),
        })),
    ];
  };

  const entriesFor = (target: Target): MenuEntry[] => {
    const project = projectOf(target);
    if (!project) return [];
    const canWrite = CAN_WRITE.includes(project.role);
    const isOwner = project.role === "owner";

    if (target.kind === "project") {
      return [
        { kind: "action", label: "Open", onSelect: navigate(() => void openProject(project.id)) },
        ...(canWrite
          ? [
              { kind: "separator" as const },
              {
                kind: "action" as const,
                label: "New folder…",
                icon: <FolderPlus />,
                onSelect: () => startCreate("folder", project.id, null),
              },
              {
                kind: "action" as const,
                label: "New board…",
                icon: <KanbanSquare />,
                onSelect: () => startCreate("board", project.id, null),
              },
              {
                kind: "action" as const,
                label: "New document…",
                icon: <FilePlus2 />,
                onSelect: () => startCreate("document", project.id, null),
              },
              {
                kind: "action" as const,
                label: "New roadmap…",
                icon: <Route />,
                onSelect: () => startCreate("roadmap", project.id, null),
              },
              {
                kind: "action" as const,
                label: "New brainstorm…",
                icon: <Lightbulb />,
                onSelect: () => startCreate("brainstorm", project.id, null),
              },
            ]
          : []),
        { kind: "separator" },
        { kind: "action", label: "People", icon: <Users />, onSelect: navigate(() => void openProject(project.id)) },
        ...(canWrite
          ? [
              {
                kind: "action" as const,
                label: "Rename project…",
                onSelect: () => setRenaming({ target, projectId: project.id, value: project.name }),
              },
            ]
          : []),
        ...(isOwner
          ? [
              { kind: "separator" as const },
              {
                kind: "action" as const,
                label: "Delete project…",
                danger: true,
                onSelect: () => setRemoving({ target, projectId: project.id }),
              },
            ]
          : []),
      ];
    }

    if (target.kind === "folder") {
      const folder = findFolder(target.id);
      if (!folder) return [];
      return [
        ...(canWrite
          ? [
              {
                kind: "action" as const,
                label: "New folder inside…",
                icon: <FolderPlus />,
                onSelect: () => startCreate("folder", project.id, folder.folder.id),
              },
              {
                kind: "action" as const,
                label: "New board…",
                icon: <KanbanSquare />,
                onSelect: () => startCreate("board", project.id, folder.folder.id),
              },
              {
                kind: "action" as const,
                label: "New document…",
                icon: <FilePlus2 />,
                onSelect: () => startCreate("document", project.id, folder.folder.id),
              },
              {
                kind: "action" as const,
                label: "New roadmap…",
                icon: <Route />,
                onSelect: () => startCreate("roadmap", project.id, folder.folder.id),
              },
              {
                kind: "action" as const,
                label: "New brainstorm…",
                icon: <Lightbulb />,
                onSelect: () => startCreate("brainstorm", project.id, folder.folder.id),
              },
              { kind: "separator" as const },
              {
                kind: "action" as const,
                label: "Rename folder…",
                onSelect: () =>
                  setRenaming({ target, projectId: project.id, value: folder.folder.name }),
              },
            ]
          : []),
        ...(canWrite
          ? [
              { kind: "separator" as const },
              ...moveEntries(target, project.id, "folder"),
              { kind: "separator" as const },
              {
                kind: "action" as const,
                label: "Delete folder…",
                danger: true,
                onSelect: () => setRemoving({ target, projectId: project.id }),
              },
            ]
          : []),
      ];
    }

    if (target.kind === "board") {
      const board = findBoard(target.id)?.board;
      if (!board) return [];
      return [
        { kind: "action", label: "Open", onSelect: navigate(() => void openBoard(board.id, project.id)) },
        ...(canWrite
          ? [
              { kind: "separator" as const },
              {
                kind: "action" as const,
                label: "Rename board…",
                onSelect: () => setRenaming({ target, projectId: project.id, value: board.name }),
              },
              { kind: "separator" as const },
              ...moveEntries(target, project.id, "board"),
              { kind: "separator" as const },
              {
                kind: "action" as const,
                label: "Delete board…",
                danger: true,
                onSelect: () => setRemoving({ target, projectId: project.id }),
              },
            ]
          : []),
      ];
    }

    if (target.kind === "roadmap") {
      const roadmap = findRoadmap(target.id)?.roadmap;
      if (!roadmap) return [];
      return [
        { kind: "action", label: "Open", onSelect: navigate(() => void openRoadmap(roadmap.id, project.id)) },
        ...(canWrite
          ? [
              { kind: "separator" as const },
              {
                kind: "action" as const,
                label: "Rename roadmap…",
                onSelect: () =>
                  setRenaming({ target, projectId: project.id, value: roadmap.name || "Untitled" }),
              },
              { kind: "separator" as const },
              ...moveEntries(target, project.id, "roadmap"),
              { kind: "separator" as const },
              {
                kind: "action" as const,
                label: "Delete roadmap…",
                danger: true,
                onSelect: () => setRemoving({ target, projectId: project.id }),
              },
            ]
          : []),
      ];
    }

    if (target.kind === "brainstorm") {
      const brainstorm = findBrainstorm(target.id)?.brainstorm;
      if (!brainstorm) return [];
      return [
        {
          kind: "action",
          label: "Open",
          onSelect: navigate(() => void openBrainstorm(brainstorm.id, project.id)),
        },
        ...(canWrite
          ? [
              { kind: "separator" as const },
              {
                kind: "action" as const,
                label: "Rename brainstorm",
                onSelect: () =>
                  setRenaming({
                    target,
                    projectId: project.id,
                    value: brainstorm.name || "Untitled",
                  }),
              },
              { kind: "separator" as const },
              ...moveEntries(target, project.id, "brainstorm"),
              { kind: "separator" as const },
              {
                kind: "action" as const,
                label: "Delete brainstorm",
                danger: true,
                onSelect: () => setRemoving({ target, projectId: project.id }),
              },
            ]
          : []),
      ];
    }

    const document = findDocument(target.id)?.document;
    if (!document) return [];
    return [
      { kind: "action", label: "Open", onSelect: navigate(() => void openDocument(document.id, project.id)) },
      ...(canWrite
        ? [
            { kind: "separator" as const },
            {
              kind: "action" as const,
              label: "Rename document…",
              onSelect: () =>
                setRenaming({
                  target,
                  projectId: project.id,
                  value: document.title || "Untitled",
                }),
            },
            { kind: "separator" as const },
            ...moveEntries(target, project.id, "document"),
            { kind: "separator" as const },
            {
              kind: "action" as const,
              label: "Delete document…",
              danger: true,
              onSelect: () => setRemoving({ target, projectId: project.id }),
            },
          ]
        : []),
    ];
  };

  const row = (
    options: {
      kind: "project" | "folder" | "board" | "document" | "roadmap" | "brainstorm";
      id: string;
      label: string;
      depth: number;
      icon: ReactNode;
      active: boolean;
      open?: boolean;
      hasChildren?: boolean;
      projectId: string;
      loaded: boolean;
      onOpen: () => void;
    },
  ) => {
    const openMenu = (x: number, y: number) =>
      setMenu({ x, y, target: { kind: options.kind, id: options.id } });
    const project = projects.find((candidate) => candidate.id === options.projectId);
    const canWrite = project ? CAN_WRITE.includes(project.role) : false;
    const item = itemsById.get(options.id);
    const destination = (event: DragEvent<HTMLDivElement>) => {
      if (!dragging || !canWrite || treeMoving || dragging.projectId !== options.projectId || dragging.id === options.id) return null;
      const rect = event.currentTarget.getBoundingClientRect();
      const y = event.clientY - rect.top;
      const container = options.kind === "project" || options.kind === "folder";
      const zone: "inside" | "before" | "after" = options.kind === "project" ? "inside" : container && y > 7 && y < rect.height - 7 ? "inside" : y < rect.height / 2 ? "before" : "after";
      const parentId = zone === "inside" ? options.kind === "project" ? null : options.id : item?.parentId ?? null;
      const items = trees.get(options.projectId) ?? [];
      if (!canMoveInto(items, dragging, parentId)) return null;
      const siblings = items.filter((entry) => entry.parentId === parentId && entry.id !== dragging.id);
      const at = siblings.findIndex((entry) => entry.id === options.id);
      const beforeId = zone === "inside" ? siblings[0]?.id ?? null : zone === "before" ? options.id : siblings[at + 1]?.id ?? null;
      return { zone, parentId, beforeId };
    };
    return (
      <div
        key={options.kind + options.id}
        className="ws-row"
        data-kind={options.kind}
        data-id={options.id}
        data-active={options.active}
        data-dragging={dragging?.id === options.id || undefined}
        data-drop={dropHint?.id === options.id ? dropHint.zone : undefined}
        role="treeitem"
        aria-level={options.depth + 1}
        aria-selected={options.active}
        aria-expanded={options.hasChildren ? Boolean(options.open) : undefined}
        draggable={Boolean(item && canWrite && !treeMoving)}
        onDragStart={(event) => {
          if (!item || !canWrite || treeMoving) { event.preventDefault(); return; }
          event.stopPropagation();
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("application/x-hook-workspace-item", item.id);
          setDragging(item);
        }}
        onDragEnd={stopDrag}
        onDragOver={(event) => {
          const next = destination(event);
          if (!next) { event.dataTransfer.dropEffect = "none"; return; }
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          setDropHint({ id: options.id, zone: next.zone });
          const tree = treeElement.current;
          if (tree) {
            const bounds = tree.getBoundingClientRect();
            if (event.clientY < bounds.top + 32) tree.scrollTop -= 14;
            else if (event.clientY > bounds.bottom - 32) tree.scrollTop += 14;
          }
          const hovered = next.zone === "inside" ? options.id : null;
          if (hovering.current !== hovered) {
            if (expandTimer.current !== null) clearTimeout(expandTimer.current);
            hovering.current = hovered;
            if (hovered) expandTimer.current = setTimeout(() => setExpanded((current) => ({ ...current, [hovered]: true })), 600);
          }
        }}
        onDragLeave={(event) => {
          if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
          if (dropHint?.id === options.id) setDropHint(null);
          if (hovering.current === options.id) {
            hovering.current = null;
            if (expandTimer.current !== null) clearTimeout(expandTimer.current);
          }
        }}
        onDrop={(event) => {
          const next = destination(event);
          if (!next || !dragging) return;
          event.preventDefault();
          const source = dragging;
          stopDrag();
          void moveTreeItem(options.projectId, source, next.parentId, next.beforeId).then((moved) => {
            if (!moved) return;
            if (next.zone === "inside") setExpanded((current) => ({ ...current, [options.id]: true }));
            setAnnouncement(`${source.label} moved.`);
          });
        }}
        style={{ paddingLeft: 4 + options.depth * 13 }}
        onContextMenu={(event) => {
          event.preventDefault();
          openMenu(event.clientX, event.clientY);
        }}
      >
        {options.hasChildren ? (
          <button
            className="ws-row-toggle"
            data-open={options.open ? "true" : undefined}
            aria-label={options.open ? "Collapse" : "Expand"}
            onClick={() =>
              toggle(options.id, options.projectId, options.loaded)
            }
          >
            <ChevronRight strokeWidth={2} />
          </button>
        ) : (
          <span className="ws-row-toggle" aria-hidden="true" />
        )}
        <span className="ws-row-icon">{options.icon}</span>
        <button className="ws-row-label" title={options.label} onClick={options.onOpen}
          aria-keyshortcuts={canWrite && item ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
          onKeyDown={(event) => {
            if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown") && canWrite && item && !treeMoving) {
              event.preventDefault();
              void reorder(item, event.key === "ArrowUp" ? -1 : 1);
            }
          }}>
          {options.label}
        </button>
        {canWrite && (options.kind === "project" || options.kind === "folder") ? (
          <button
            className="ws-row-action"
            title="Add inside"
            aria-label="Add inside"
            onClick={(event) => {
              event.stopPropagation();
              const rect = event.currentTarget.getBoundingClientRect();
              setMenu({
                x: rect.right - 4,
                y: rect.bottom + 4,
                target: { kind: options.kind, id: options.id },
              });
            }}
          >
            <Plus strokeWidth={2} />
          </button>
        ) : null}
        <button
          className="ws-row-action ws-row-more"
          title="Options"
          aria-label="Options"
          onClick={(event) => {
            event.stopPropagation();
            const rect = event.currentTarget.getBoundingClientRect();
            openMenu(rect.right - 172, rect.bottom + 4);
          }}
        >
          <MoreHorizontal strokeWidth={2} />
        </button>
      </div>
    );
  };

  const childrenRows = (project: Project, parentId: string | null, depth: number, visited = new Set<string>()): ReactNode[] =>
    (trees.get(project.id) ?? []).filter((item) => item.parentId === parentId && !visited.has(item.id)).flatMap((item) => {
      const nextVisited = new Set(visited).add(item.id);
      const children = item.kind === "folder" ? childrenRows(project, item.id, depth + 1, nextVisited) : [];
      const open = expanded[item.id] ?? false;
      const Icon = TREE_ICONS[item.kind];
      return [row({
        kind: item.kind, id: item.id, label: item.label, depth, projectId: project.id,
        active: item.id === activeBoardId || item.id === activeDocumentId || item.id === activeRoadmapId || item.id === activeBrainstormId,
        loaded: true, icon: <Icon strokeWidth={1.8} />, open: item.kind === "folder" ? open : undefined,
        hasChildren: item.kind === "folder" && children.length > 0,
        onOpen: () => {
          if (item.kind === "folder") {
            toggle(item.id, project.id, true);
            return;
          }
          onNavigate?.();
          if (item.kind === "board") void openBoard(item.id, project.id);
          else if (item.kind === "document") void openDocument(item.id, project.id);
          else if (item.kind === "roadmap") void openRoadmap(item.id, project.id);
          else void openBrainstorm(item.id, project.id);
        },
      }), ...(open ? children : [])];
    });

  const tree = projects.map((project) => {
    const loaded = boards[project.id] !== undefined;
        const open = expanded[project.id] ?? false;
        const children = open
          ? [
              ...childrenRows(project, null, 1),
            ]
          : [];
        return (
          <div className="ws-tree-group" key={project.id}>
            {row({
              kind: "project",
              id: project.id,
              label: project.name,
              depth: 0,
              projectId: project.id,
              active:
                project.id === activeProjectId &&
                !activeBoardId &&
                !activeDocumentId &&
                !activeRoadmapId &&
                !activeBrainstormId,
              open,
              hasChildren: true,
              loaded,
              icon: (
                <span className="ws-project-badge" aria-hidden="true">
                  {project.name.trim().charAt(0).toUpperCase() || "H"}
                </span>
              ),
              onOpen: navigate(() => void openProject(project.id)),
            })}
            {open ? (
              children.length > 0 ? (
                children
              ) : (
                <p className="ws-tree-hint">
                  {loaded ? "Empty. Right-click to add something." : "Opening…"}
                </p>
              )
            ) : null}
          </div>
        );
      });

  const removeCopy = (() => {
    if (!removing) return null;
    if (removing.target.kind === "project") {
      return {
        title: "Delete this project?",
        description:
          "Its boards, tasks and documents go with it, for everyone in it. This cannot be undone.",
        confirm: "Delete project",
      };
    }
    if (removing.target.kind === "folder") {
      const inner = countInside(removing.projectId, removing.target.id);
      return {
        title: "Delete this folder and everything in it?",
        description: `The boards${inner.boards > 0 ? ` (${inner.boards})` : ""}${
          inner.boards > 0 ? " with their tasks" : ""
        }, its documents${inner.documents > 0 ? ` (${inner.documents})` : ""}, its roadmaps${
          inner.roadmaps > 0 ? ` (${inner.roadmaps})` : ""
        }, its brainstorms${inner.brainstorms > 0 ? ` (${inner.brainstorms})` : ""} and any folders inside it are deleted for everyone in the project. This cannot be undone.`,
        confirm: "Delete everything",
      };
    }
    if (removing.target.kind === "board") {
      return {
        title: "Delete this board?",
        description: "Its tasks go with it, for everyone in the project. This cannot be undone.",
        confirm: "Delete board",
      };
    }
    if (removing.target.kind === "roadmap") {
      return {
        title: "Delete this roadmap?",
        description: "Its milestones go with it, for everyone in the project. This cannot be undone.",
        confirm: "Delete roadmap",
      };
    }
    if (removing.target.kind === "brainstorm") {
      return {
        title: "Delete this brainstorm?",
        description: "Its ideas go with it, for everyone in the project. This cannot be undone.",
        confirm: "Delete brainstorm",
      };
    }
    return {
      title: "Delete this document?",
      description:
        "The text goes with it, for everyone in the project. This cannot be undone.",
      confirm: "Delete document",
    };
  })();

  return (
    <>
      <aside className="ws-rail" data-tauri-drag-region>
        <button className="ws-wordmark" onClick={navigate(onHome)} aria-label="Workspace home">
          <WorkspaceMark />
          <span>Workspace</span>
        </button>

        <nav className="ws-main-nav" aria-label="Workspace navigation">
          {onChat ? (
            <button
              className="ws-nav-row"
              onClick={navigate(onChat)}
              title="Chat"
              aria-label="Chat"
            >
              <MessageSquare />
              <span className="ws-nav-label">Chat</span>
            </button>
          ) : null}
          <button
            className="ws-nav-row"
            data-active={homeActive}
            aria-current={homeActive ? "page" : undefined}
            onClick={navigate(onHome)}
            title="Home"
          >
            <House />
            <span className="ws-nav-label">Home</span>
          </button>
          <button
            className="ws-nav-row ws-nav-invites"
            data-active={invitesActive}
            data-pending={pendingInviteCount > 0}
            aria-current={invitesActive ? "page" : undefined}
            aria-label={`Invites${pendingInviteCount ? `, ${pendingInviteCount} pending` : ""}`}
            onClick={navigate(onOpenInvites)}
            title="Invites"
          >
            <Mail />
            <span className="ws-nav-label">Invites</span>
            {pendingInviteCount > 0 && <span className="ws-badge">{pendingInviteCount}</span>}
          </button>
        </nav>

        <button className="ws-new" onClick={navigate(onNewProject)} title="New project" aria-label="New project">
          <Plus strokeWidth={1.9} />
          <span>New project</span>
        </button>

        <div className="ws-tree" ref={treeElement} role="tree" aria-label="Projects">
          {projects.length === 0 ? (
            <p className="ws-tree-hint">No projects yet. Make the first one.</p>
          ) : (
            tree
          )}
        </div>
        <span className="ws-tree-announcement" role="status" aria-live="polite">{announcement}</span>

        <div className="ws-rail-foot">
          {onToggleHook ? (
            <button
              type="button"
              className="ws-nav-row"
              onClick={navigate(onToggleHook)}
              title={hookOpen ? "Hide Hook" : "Ask Hook"}
              aria-label="Ask Hook"
              ref={hookButtonRef}
              aria-expanded={hookOpen}
              aria-controls="workspace-hook-chat"
              data-active={hookOpen}
            >
              <MessageCircleMore />
              <span className="ws-nav-label">Ask Hook</span>
            </button>
          ) : null}
          {settingsInRail ? (
            <button
              className="ws-nav-row"
              onClick={navigate(onSettings)}
              title="Settings"
              aria-label="Settings"
            >
              <Settings2 />
              <span className="ws-nav-label">Settings</span>
            </button>
          ) : null}
          {/* A tab is the whole product except being on the computer. The
              installed app is not in this window: the rail offers its section in
              the new tab a link opens, and says nothing at all in the window
              that is the app. */}
          {isTauri() ? null : (
            <InstallCta product="workspace" label="Get Hook Workspace" hint="for desktop" />
          )}
        </div>
      </aside>

      {menu ? (
        <PopupMenu
          x={menu.x}
          y={menu.y}
          entries={[...reorderEntries(menu.target), ...entriesFor(menu.target)]}
          onClose={() => setMenu(null)}
        />
      ) : null}

      <CreateItemDialog request={creating} onClose={() => setCreating(null)} />

      <TextFieldDialog
        open={renaming !== null}
        title={
          renaming?.target.kind === "project"
            ? "Rename project"
            : renaming?.target.kind === "folder"
              ? "Rename folder"
              : renaming?.target.kind === "board"
                ? "Rename board"
                : renaming?.target.kind === "roadmap"
                  ? "Rename roadmap"
                  : "Rename document"
        }
        label={renaming?.target.kind === "document" ? "Title" : "Name"}
        value={renaming?.value ?? ""}
        onChange={(value) => setRenaming((current) => (current ? { ...current, value } : current))}
        confirm="Save"
        onClose={() => setRenaming(null)}
        onConfirm={() => {
          const pending = renaming;
          const value = pending?.value.trim();
          if (!pending || !value) return;
          setRenaming(null);
          if (pending.target.kind === "project") void renameProject(pending.projectId, value);
          if (pending.target.kind === "folder")
            void renameFolder(pending.projectId, pending.target.id, value);
          if (pending.target.kind === "board") void renameBoard(pending.target.id, value);
          if (pending.target.kind === "document") void renameDocument(pending.target.id, value);
          if (pending.target.kind === "roadmap") void renameRoadmap(pending.target.id, value);
          if (pending.target.kind === "brainstorm") void renameBrainstorm(pending.target.id, value);
        }}
      />

      <Dialog
        open={removing !== null}
        title={removeCopy?.title ?? ""}
        description={removeCopy?.description ?? ""}
        onClose={() => setRemoving(null)}
        footer={
          <>
            <button className="btn btn-ghost" onClick={() => setRemoving(null)}>
              Keep it
            </button>
            <button
              className="btn btn-primary"
              onClick={() => {
                const pending = removing;
                setRemoving(null);
                if (!pending) return;
                if (pending.target.kind === "project") void deleteProject(pending.projectId);
                if (pending.target.kind === "folder")
                  void deleteFolder(pending.projectId, pending.target.id);
                if (pending.target.kind === "board") void deleteBoard(pending.target.id);
                if (pending.target.kind === "document") void deleteDocument(pending.target.id);
                if (pending.target.kind === "roadmap") void deleteRoadmap(pending.target.id);
                if (pending.target.kind === "brainstorm") void deleteBrainstorm(pending.target.id);
              }}
            >
              {removeCopy?.confirm ?? "Delete"}
            </button>
          </>
        }
      />
    </>
  );
}
