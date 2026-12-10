import {
  ArrowDownAZ,
  ArrowUp,
  ArrowDown,
  ArrowUpRight,
  ChevronRight,
  Clock3,
  FileText,
  Folder,
  FolderInput,
  GripVertical,
  KanbanSquare,
  Lightbulb,
  MoreHorizontal,
  Pencil,
  Plus,
  Route,
  Search,
  Star,
  Users,
  X,
} from "lucide-react";
import { useRef, useState, type MouseEvent, type KeyboardEvent } from "react";
import { Dialog, TextFieldDialog } from "@hook/ui";
import type { Project } from "../lib/types";
import { projectOverviewItems, type ProjectItem } from "../lib/projectOverview";
import {
  readShortcuts,
  rememberOpened,
  writeShortcuts,
  type Shortcut,
} from "../lib/projectShortcuts";
import { canMoveInto, type TreeKind } from "../lib/workspaceTree";
import { useWorkspaceStore } from "../store/useWorkspaceStore";
import { CreateItemDialog, type CreateRequest } from "./CreateItem";
import { MembersPanel } from "./MembersPanel";
import { ProjectFavoritePreview } from "./ProjectFavoritePreview";
import { PopupMenu, type MenuEntry } from "./PopupMenu";
import { SelectMenu } from "./SelectMenu";
import { when } from "./when";

const EMPTY: never[] = [];
const ICONS = {
  board: KanbanSquare,
  document: FileText,
  roadmap: Route,
  brainstorm: Lightbulb,
  folder: Folder,
};
const NAMES = {
  board: "Board",
  document: "Document",
  roadmap: "Roadmap",
  brainstorm: "Brainstorm",
  folder: "Folder",
};
const TABS: { id: "all" | TreeKind; label: string }[] = [
  { id: "all", label: "All" },
  { id: "board", label: "Boards" },
  { id: "document", label: "Documents" },
  { id: "roadmap", label: "Roadmaps" },
  { id: "brainstorm", label: "Brainstorms" },
  { id: "folder", label: "Folders" },
];
type Sort = "project" | "name" | "updated";
type Menu = {
  x: number;
  y: number;
  itemId?: string;
  mode: "new" | "item" | "move";
};

/** The complete project library, with personal shortcuts kept above the list. */
export function ProjectHome({
  project,
  accountEmail,
  onOpenBoard,
  onOpenDocument,
  onOpenRoadmap,
  onOpenBrainstorm,
}: {
  project: Project;
  accountEmail: string | null;
  onOpenBoard: (id: string) => void;
  onOpenDocument: (id: string) => void;
  onOpenRoadmap: (id: string) => void;
  onOpenBrainstorm: (id: string) => void;
}) {
  const boards = useWorkspaceStore((state) => state.boards[project.id]);
  const documents = useWorkspaceStore(
    (state) => state.documents[project.id] ?? EMPTY,
  );
  const roadmaps = useWorkspaceStore(
    (state) => state.roadmaps[project.id] ?? EMPTY,
  );
  const brainstorms = useWorkspaceStore(
    (state) => state.brainstorms[project.id] ?? EMPTY,
  );
  const folders = useWorkspaceStore(
    (state) => state.folders[project.id] ?? EMPTY,
  );
  const members = useWorkspaceStore(
    (state) => state.members[project.id] ?? EMPTY,
  );
  const treeMoving = useWorkspaceStore((state) => state.treeMoving);
  const items = projectOverviewItems(
    { boards: boards ?? EMPTY, documents, roadmaps, brainstorms, folders },
    project.id,
  );
  const canWrite = ["owner", "manager", "editor"].includes(project.role);
  const [creating, setCreating] = useState<CreateRequest | null>(null);
  const [peopleOpen, setPeopleOpen] = useState(false);
  const [shortcuts, setShortcuts] = useState(() =>
    readShortcuts(accountEmail, project.id),
  );
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<"all" | TreeKind>("all");
  const [folderId, setFolderId] = useState<string | null>(null);
  const sortKey = `hook.workspace.project-sort:${accountEmail ?? "local"}:${project.id}`;
  const [sort, setSort] = useState<Sort>(() => {
    try {
      const value = localStorage.getItem(sortKey);
      return value === "name" || value === "updated" ? value : "project";
    } catch {
      return "project";
    }
  });
  const [menu, setMenu] = useState<Menu | null>(null);
  const [renaming, setRenaming] = useState<{
    item: ProjectItem;
    value: string;
  } | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [dropHint, setDropHint] = useState<{
    id: string;
    after: boolean;
  } | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const returnFocus = useRef<HTMLElement | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const searchRef = useRef<HTMLInputElement>(null);
  const currentFolder = items.find(
    (item) => item.id === folderId && item.kind === "folder",
  );
  const folderPath = currentFolder
    ? [...currentFolder.ancestors, currentFolder.id].flatMap((id) =>
        items.filter((item) => item.id === id),
      )
    : [];
  const scoped = currentFolder
    ? items.filter((item) => item.ancestors.includes(currentFolder.id))
    : items;
  const search = query.trim().toLocaleLowerCase();
  const visible = scoped.filter(
    (item) =>
      (kind === "all" || item.kind === kind) &&
      (!search ||
        `${item.label} ${item.location}`.toLocaleLowerCase().includes(search)),
  );
  if (sort === "name")
    visible.sort(
      (a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id),
    );
  if (sort === "updated")
    visible.sort(
      (a, b) =>
        b.updatedAt - a.updatedAt || items.indexOf(a) - items.indexOf(b),
    );
  const favorites = shortcuts.favorites.flatMap((ref) =>
    items.filter((item) => item.id === ref.id && item.kind === ref.kind),
  );
  const recent = shortcuts.recent
    .flatMap((ref) =>
      items.filter((item) => item.id === ref.id && item.kind === ref.kind),
    )
    .filter((item) => !favorites.some((favorite) => favorite.id === item.id))
    .slice(0, 4);
  const favorite = (item: Shortcut) =>
    shortcuts.favorites.some(
      (ref) => ref.id === item.id && ref.kind === item.kind,
    );
  const saveShortcuts = (next: typeof shortcuts) => {
    setShortcuts(next);
    writeShortcuts(accountEmail, project.id, next);
  };
  const toggleFavorite = (item: ProjectItem) => {
    saveShortcuts({
      ...shortcuts,
      favorites: favorite(item)
        ? shortcuts.favorites.filter((ref) => ref.id !== item.id)
        : [...shortcuts.favorites, { kind: item.kind, id: item.id }],
    });
    setAnnouncement(
      `${item.label} ${favorite(item) ? "removed from" : "added to"} favorites.`,
    );
  };
  const reorderFavorite = (id: string, beforeId: string | null) => {
    if (id === beforeId) return;
    const next = [...favorites],
      item = next.find((entry) => entry.id === id);
    if (!item) return;
    next.splice(next.indexOf(item), 1);
    const at = beforeId
      ? next.findIndex((entry) => entry.id === beforeId)
      : next.length;
    if (at < 0) return;
    next.splice(at, 0, item);
    saveShortcuts({
      ...shortcuts,
      favorites: next.map(({ kind, id }) => ({ kind, id })),
    });
    setAnnouncement(`${item.label} moved to position ${at + 1} in favorites.`);
  };
  const open = (item: ProjectItem) => {
    if (item.kind === "folder") {
      setFolderId(item.id);
      setQuery("");
      setKind("all");
      rememberOpened(accountEmail, project.id, item);
      setShortcuts(readShortcuts(accountEmail, project.id));
      return;
    }
    ({
      board: onOpenBoard,
      document: onOpenDocument,
      roadmap: onOpenRoadmap,
      brainstorm: onOpenBrainstorm,
    })[item.kind](item.id);
  };
  const showMenu = (
    event: MouseEvent<HTMLElement>,
    mode: Menu["mode"],
    itemId?: string,
    context = false,
  ) => {
    event.preventDefault();
    returnFocus.current =
      event.currentTarget instanceof HTMLButtonElement
        ? event.currentTarget
        : event.currentTarget.querySelector("button");
    const rect = event.currentTarget.getBoundingClientRect();
    setMenu({
      x: context ? event.clientX : rect.left,
      y: context ? event.clientY : rect.bottom + 5,
      mode,
      itemId,
    });
  };
  const closeMenu = () => {
    setMenu(null);
    returnFocus.current?.focus();
  };
  const keyboardMenu = (event: KeyboardEvent<HTMLElement>, itemId: string) => {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10"))
      return;
    event.preventDefault();
    returnFocus.current = event.currentTarget;
    const rect = event.currentTarget.getBoundingClientRect();
    setMenu({ x: rect.left + 20, y: rect.bottom, mode: "item", itemId });
  };
  const create = (kind: TreeKind, destination = currentFolder?.id ?? null) =>
    setCreating({ kind, projectId: project.id, folderId: destination });
  const selected = items.find((item) => item.id === menu?.itemId);
  const entries = (): MenuEntry[] => {
    if (!menu) return [];
    if (menu.mode === "new")
      return (Object.keys(NAMES) as TreeKind[]).map((kind) => {
        const Icon = ICONS[kind];
        return {
          kind: "action",
          label: `New ${NAMES[kind].toLowerCase()}`,
          icon: <Icon />,
          onSelect: () => create(kind),
        };
      });
    if (!selected) return [];
    if (menu.mode === "move") {
      const destination = (parentId: string | null) => {
        const first = items.find(
          (item) => item.parentId === parentId && item.id !== selected.id,
        );
        void useWorkspaceStore
          .getState()
          .moveTreeItem(project.id, selected, parentId, first?.id ?? null);
      };
      return [
        { kind: "heading", label: "Move to" },
        {
          kind: "action",
          label: project.name,
          icon: <Folder />,
          checked: selected.parentId === null,
          disabled: selected.parentId === null,
          onSelect: () => destination(null),
        },
        ...items
          .filter(
            (item) =>
              item.kind === "folder" && canMoveInto(items, selected, item.id),
          )
          .map(
            (item): MenuEntry => ({
              kind: "action",
              label: item.location
                ? `${item.location} / ${item.label}`
                : item.label,
              icon: <Folder />,
              checked: selected.parentId === item.id,
              disabled: selected.parentId === item.id,
              onSelect: () => destination(item.id),
            }),
          ),
      ];
    }
    const at = favorites.findIndex((item) => item.id === selected.id);
    return [
      {
        kind: "action",
        label: "Open",
        icon: <ArrowUpRight />,
        onSelect: () => open(selected),
      },
      {
        kind: "action",
        label: favorite(selected)
          ? "Remove from favorites"
          : "Add to favorites",
        icon: <Star />,
        disabled: !accountEmail,
        onSelect: () => toggleFavorite(selected),
      },
      ...(at < 0
        ? []
        : [
            {
              kind: "action" as const,
              label: "Move favorite earlier",
              icon: <ArrowUp />,
              disabled: at === 0,
              onSelect: () =>
                reorderFavorite(selected.id, favorites[at - 1]?.id ?? null),
            },
            {
              kind: "action" as const,
              label: "Move favorite later",
              icon: <ArrowDown />,
              disabled: at === favorites.length - 1,
              onSelect: () =>
                reorderFavorite(selected.id, favorites[at + 2]?.id ?? null),
            },
          ]),
      ...(canWrite
        ? [
            { kind: "separator" as const },
            {
              kind: "action" as const,
              label: "Rename…",
              icon: <Pencil />,
              onSelect: () =>
                setRenaming({ item: selected, value: selected.label }),
            },
            {
              kind: "action" as const,
              label: "Move to…",
              icon: <FolderInput />,
              disabled: treeMoving,
              onSelect: () => setMenu({ ...menu, mode: "move" }),
            },
            ...(selected.kind === "folder"
              ? [
                  {
                    kind: "action" as const,
                    label: "New document inside…",
                    icon: <FileText />,
                    onSelect: () => create("document", selected.id),
                  },
                ]
              : []),
          ]
        : []),
    ];
  };
  const saveName = () => {
    if (!renaming?.value.trim()) return;
    const { item, value } = renaming,
      state = useWorkspaceStore.getState();
    setRenaming(null);
    if (item.kind === "folder")
      void state.renameFolder(project.id, item.id, value.trim());
    else
      void {
        board: state.renameBoard,
        document: state.renameDocument,
        roadmap: state.renameRoadmap,
        brainstorm: state.renameBrainstorm,
      }[item.kind](item.id, value.trim());
  };

  return (
    <div className="ws-overview ws-project-library">
      <header className="ws-library-header">
        <span
          className="ws-project-badge ws-project-badge-lg"
          aria-hidden="true"
        >
          {project.name.trim().charAt(0).toUpperCase() || "H"}
        </span>
        <div className="ws-library-heading">
          <h1 dir="auto">{project.name}</h1>
          {project.description ? <p dir="auto">{project.description}</p> : null}
          <div className="ws-library-meta">
            <span className="ws-pill">{project.role}</span>
            <span>{items.length} items</span>
          </div>
        </div>
        <div className="ws-library-actions">
          <button
            type="button"
            className="ws-action"
            onClick={() => setPeopleOpen(true)}
          >
            <Users />
            People <span>{members.length}</span>
          </button>
          {canWrite ? (
            <button
              type="button"
              className="btn btn-primary"
              aria-haspopup="menu"
              aria-expanded={menu?.mode === "new"}
              onClick={(event) => showMenu(event, "new")}
            >
              <Plus />
              New
            </button>
          ) : null}
        </div>
      </header>
      {favorites.length ? (
        <section
          className="ws-library-favorites"
          aria-labelledby="project-favorites"
        >
          <div className="ws-library-section-title">
            <h2 id="project-favorites">
              <Star />
              Favorites
            </h2>
            <span>Your shortcuts · drag to reorder</span>
          </div>
          <div className="ws-library-pins">
            {favorites.map((item, index) => {
              const Icon = ICONS[item.kind];
              return (
                <div
                  key={item.id}
                  className="ws-library-pin"
                  data-dragging={dragging === item.id || undefined}
                  data-drop={
                    dropHint?.id === item.id
                      ? dropHint.after
                        ? "after"
                        : "before"
                      : undefined
                  }
                  onContextMenu={(event) =>
                    showMenu(event, "item", item.id, true)
                  }
                  onDragOver={(event) => {
                    if (dragging && dragging !== item.id) {
                      event.preventDefault();
                      event.dataTransfer.dropEffect = "move";
                      const rect = event.currentTarget.getBoundingClientRect();
                      setDropHint({
                        id: item.id,
                        after: event.clientX > rect.left + rect.width / 2,
                      });
                    }
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    if (dragging)
                      reorderFavorite(
                        dragging,
                        dropHint?.after
                          ? (favorites[index + 1]?.id ?? null)
                          : item.id,
                      );
                    setDragging(null);
                    setDropHint(null);
                  }}
                >
                  <button
                    type="button"
                    className="ws-library-grip"
                    draggable
                    aria-label={`Reorder ${item.label}`}
                    title="Drag to reorder · Alt + ↑ / ↓"
                    onDragStart={(event) => {
                      event.dataTransfer.setData("text/plain", item.id);
                      event.dataTransfer.effectAllowed = "move";
                      setDragging(item.id);
                    }}
                    onDragEnd={() => {
                      setDragging(null);
                      setDropHint(null);
                    }}
                    onKeyDown={(event) => {
                      if (
                        !event.altKey ||
                        !["ArrowUp", "ArrowDown"].includes(event.key)
                      )
                        return;
                      event.preventDefault();
                      if (event.key === "ArrowUp" && index > 0)
                        reorderFavorite(item.id, favorites[index - 1].id);
                      if (
                        event.key === "ArrowDown" &&
                        index < favorites.length - 1
                      )
                        reorderFavorite(
                          item.id,
                          favorites[index + 2]?.id ?? null,
                        );
                    }}
                  >
                    <GripVertical />
                  </button>
                  <button
                    type="button"
                    className="ws-library-pin-open"
                    onClick={() => open(item)}
                    onKeyDown={(event) => keyboardMenu(event, item.id)}
                  >
                    <span
                      className="ws-library-pin-preview"
                      inert
                      aria-hidden="true"
                    >
                      <ProjectFavoritePreview item={item} items={items} />
                    </span>
                    <span className="ws-library-pin-label">
                      <span className="ws-library-item-icon">
                        <Icon />
                      </span>
                      <span>
                        <strong dir="auto">{item.label}</strong>
                        <small>
                          {NAMES[item.kind]}
                          {item.location ? ` · ${item.location}` : ""}
                        </small>
                      </span>
                    </span>
                  </button>
                  <button
                    type="button"
                    className="ws-favorite"
                    aria-label={`Remove ${item.label} from favorites`}
                    aria-pressed="true"
                    onClick={() => toggleFavorite(item)}
                  >
                    <Star />
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}
      {recent.length ? (
        <section className="ws-library-recent" aria-label="Recently opened">
          <span>
            <Clock3 />
            Recently opened
          </span>
          <div>
            {recent.map((item) => {
              const Icon = ICONS[item.kind];
              return (
                <button
                  type="button"
                  key={item.id}
                  onClick={() => open(item)}
                  title={item.label}
                >
                  <Icon />
                  <span dir="auto">{item.label}</span>
                </button>
              );
            })}
          </div>
        </section>
      ) : null}
      <section
        className="ws-library-content"
        aria-label="Project content"
        aria-busy={!boards}
      >
        <nav
          className="ws-library-tabs"
          aria-label="Content types"
          role="tablist"
        >
          {TABS.map((tab, index) => (
            <button
              type="button"
              role="tab"
              id={`project-tab-${tab.id}`}
              aria-controls="project-content-list"
              aria-selected={kind === tab.id}
              tabIndex={kind === tab.id ? 0 : -1}
              key={tab.id}
              ref={(el) => {
                tabRefs.current[index] = el;
              }}
              onClick={() => setKind(tab.id)}
              onKeyDown={(event) => {
                if (
                  !["ArrowLeft", "ArrowRight", "Home", "End"].includes(
                    event.key,
                  )
                )
                  return;
                event.preventDefault();
                const at =
                  event.key === "Home"
                    ? 0
                    : event.key === "End"
                      ? TABS.length - 1
                      : (index +
                          (event.key === "ArrowRight" ? 1 : -1) +
                          TABS.length) %
                        TABS.length;
                setKind(TABS[at].id);
                tabRefs.current[at]?.focus();
              }}
            >
              {tab.label}
              <span>
                {tab.id === "all"
                  ? scoped.length
                  : scoped.filter((item) => item.kind === tab.id).length}
              </span>
            </button>
          ))}
        </nav>
        <div className="ws-library-toolbar">
          <div className="ws-library-search">
            <Search />
            <input
              ref={searchRef}
              aria-label="Search project content"
              placeholder="Search by name or folder…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") setQuery("");
              }}
            />
            {query ? (
              <button
                type="button"
                className="icon-btn"
                aria-label="Clear search"
                onClick={() => {
                  setQuery("");
                  searchRef.current?.focus();
                }}
              >
                <X />
              </button>
            ) : null}
          </div>
          <span className="ws-library-result" role="status">
            {visible.length} {visible.length === 1 ? "item" : "items"}
            {search ? " found" : ""}
          </span>
          <div className="ws-library-sort">
            <ArrowDownAZ />
            <SelectMenu
              label="Sort project content"
              value={sort}
              options={[
                { id: "project", label: "Project order" },
                { id: "name", label: "Name A–Z" },
                { id: "updated", label: "Last updated" },
              ]}
              onChange={(value) => {
                setSort(value as Sort);
                try {
                  localStorage.setItem(sortKey, value);
                } catch {
                  /* Device storage may be unavailable. */
                }
              }}
            />
          </div>
        </div>
        {currentFolder ? (
          <nav className="ws-library-breadcrumbs" aria-label="Folder location">
            <button type="button" onClick={() => setFolderId(null)}>
              {project.name}
            </button>
            {folderPath.map((item) => (
              <span key={item.id}>
                <ChevronRight />
                <button
                  type="button"
                  aria-current={
                    item.id === currentFolder.id ? "location" : undefined
                  }
                  onClick={() => setFolderId(item.id)}
                >
                  {item.label}
                </button>
              </span>
            ))}
          </nav>
        ) : null}
        <div
          id="project-content-list"
          role="tabpanel"
          aria-labelledby={`project-tab-${kind}`}
          className="ws-library-list"
        >
          <div className="ws-library-columns" aria-hidden="true">
            <span>Name</span>
            <span>Type</span>
            <span>Location</span>
            <span>Last updated</span>
            <span />
          </div>
          {!boards ? (
            <div className="ws-library-empty" role="status">
              <p>Opening project…</p>
            </div>
          ) : visible.length ? (
            visible.map((item) => {
              const Icon = ICONS[item.kind];
              return (
                <div
                  className="ws-library-row"
                  key={item.id}
                  data-item-id={item.id}
                  onContextMenu={(event) =>
                    showMenu(event, "item", item.id, true)
                  }
                >
                  <button
                    type="button"
                    className="ws-library-row-open"
                    onClick={() => open(item)}
                    onKeyDown={(event) => keyboardMenu(event, item.id)}
                  >
                    <span
                      className="ws-library-item-icon"
                      data-kind={item.kind}
                    >
                      <Icon />
                    </span>
                    <span className="ws-library-row-name">
                      <strong dir="auto">{item.label}</strong>
                      <small>
                        {NAMES[item.kind]}
                        {item.location ? ` · ${item.location}` : ""}
                      </small>
                    </span>
                  </button>
                  <span className="ws-library-row-type">
                    {NAMES[item.kind]}
                  </span>
                  <span
                    className="ws-library-location"
                    title={item.location || project.name}
                  >
                    {item.parentId ? (
                      <button
                        type="button"
                        onClick={() => {
                          setFolderId(item.parentId);
                          setQuery("");
                          setKind("all");
                        }}
                      >
                        {item.location}
                      </button>
                    ) : (
                      <span>—</span>
                    )}
                  </span>
                  <time
                    className="ws-library-updated"
                    dateTime={
                      item.updatedAt
                        ? new Date(item.updatedAt).toISOString()
                        : undefined
                    }
                    title={
                      item.updatedAt
                        ? new Date(item.updatedAt).toLocaleString()
                        : undefined
                    }
                  >
                    {when(item.updatedAt)}
                  </time>
                  <div className="ws-library-row-actions">
                    <button
                      type="button"
                      className="ws-favorite"
                      aria-label={`${favorite(item) ? "Remove" : "Add"} ${item.label} ${favorite(item) ? "from" : "to"} favorites`}
                      aria-pressed={favorite(item)}
                      disabled={!accountEmail}
                      title={
                        accountEmail ? "Favorite" : "Sign in to save favorites"
                      }
                      onClick={() => toggleFavorite(item)}
                    >
                      <Star />
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Actions for ${item.label}`}
                      aria-haspopup="menu"
                      onClick={(event) => showMenu(event, "item", item.id)}
                    >
                      <MoreHorizontal />
                    </button>
                  </div>
                </div>
              );
            })
          ) : (
            <div className="ws-library-empty">
              <span className="ws-library-empty-icon">
                {search ? <Search /> : <Folder />}
              </span>
              <h3>
                {search
                  ? "No matching items"
                  : currentFolder
                    ? "Nothing here yet"
                    : kind === "all"
                      ? "A place for your next idea"
                      : `No ${TABS.find((tab) => tab.id === kind)?.label.toLowerCase()} yet`}
              </h3>
              <p>
                {search
                  ? "Try another name, or clear your search."
                  : "Create something new, or move existing work here from its menu."}
              </p>
              {search ? (
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => setQuery("")}
                >
                  Clear search
                </button>
              ) : canWrite ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => create(kind === "all" ? "document" : kind)}
                >
                  <Plus />
                  New {kind === "all" ? "document" : NAMES[kind].toLowerCase()}
                </button>
              ) : null}
            </div>
          )}
        </div>
      </section>
      <span className="ws-tree-announcement" role="status" aria-live="polite">
        {announcement}
      </span>
      {menu ? (
        <PopupMenu
          key={`${menu.mode}:${menu.itemId ?? "new"}`}
          x={menu.x}
          y={menu.y}
          entries={entries()}
          onClose={closeMenu}
          autoFocus
        />
      ) : null}
      <Dialog
        open={peopleOpen}
        title="People"
        description="Members and invitations for this project."
        width={680}
        onClose={() => setPeopleOpen(false)}
      >
        <MembersPanel project={project} />
      </Dialog>
      <TextFieldDialog
        open={renaming !== null}
        title={`Rename ${renaming ? NAMES[renaming.item.kind].toLowerCase() : "item"}`}
        label="Name"
        value={renaming?.value ?? ""}
        onChange={(value) =>
          setRenaming((current) => (current ? { ...current, value } : null))
        }
        confirm="Rename"
        onClose={() => setRenaming(null)}
        onConfirm={saveName}
      />
      <CreateItemDialog request={creating} onClose={() => setCreating(null)} />
    </div>
  );
}
