import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDownUp, ArrowLeft, LayoutList, Pencil, Plus, Rows3, Settings2, Trash2, X } from "lucide-react";
import { firstLine } from "@hook/markdown";

import { api, ApiError } from "../lib/bridge";
import type {
  Board,
  BoardFilterRule,
  BoardLayout,
  BoardPrefs,
  BoardSort,
  BoardView,
  BoardWorkingState,
  Comment,
  Member,
  Task,
  WeekStart,
} from "../lib/types";
import {
  boardAsShown,
  filterTasks,
  isRuleActive,
  newPersonalViewId,
  newViewId,
  orderedRules,
  regionalWeekStart,
  sameWorking,
  seedFromFilters,
  sortTasks,
  weekStartFor,

  type EffectiveWeekStart,
} from "../lib/boardFilters";
import { pendingPeople, personLabel, taskAssignees } from "../lib/people";
import { useWorkspaceStore } from "../store/useWorkspaceStore";
import { AssigneesPicker, PersonAvatar } from "./AssigneesPicker";
import { BoardColumnsMenu } from "./BoardColumnsMenu";
import { BoardFilter, ruleChip } from "./BoardFilter";
import { BoardPropertiesDialog } from "./BoardPropertiesDialog";
import { BoardTable } from "./BoardTable";
import { BoardViewsMenu } from "./BoardViewsMenu";
import { DocumentEditor } from "./DocumentEditor";
import { PopupMenu, type MenuEntry } from "./PopupMenu";
import { SelectMenu } from "./SelectMenu";
import { optionColor, TaskStatus } from "./TaskStatus";

export function BoardPage({ board, tasks }: { board: Board; tasks: Task[] }) {
  const createTask = useWorkspaceStore((state) => state.createTask);
  const saveBoardViews = useWorkspaceStore((state) => state.saveBoardViews);
  const project = useWorkspaceStore((state) =>
    state.projects.find((candidate) => candidate.id === state.activeProjectId),
  );
  const members = useWorkspaceStore((state) =>
    state.activeProjectId ? (state.members[state.activeProjectId] ?? EMPTY) : EMPTY,
  );
  const pending = useWorkspaceStore((state) =>
    state.activeProjectId ? (state.pending[state.activeProjectId] ?? EMPTY) : EMPTY,
  );

  const role = project?.role ?? "viewer";
  const canWrite = role !== "viewer";
  const canDefault = role === "manager" || role === "owner";

  const [prefs, setPrefs] = useState<BoardPrefs>(() => initialBoardPrefs(board));
  const [ready, setReady] = useState(false);
  const [weekStartPreference, setWeekStartPreference] = useState<WeekStart>("auto");
  const [weekStart, setWeekStart] = useState<EffectiveWeekStart>(() => regionalWeekStart());
  const [notice, setNotice] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [propertiesOpen, setPropertiesOpen] = useState(false);
  const revRef = useRef(0);
  const saveQueue = useRef<Promise<unknown>>(Promise.resolve());
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let cancelled = false;
    setReady(false);
    setPrefs(initialBoardPrefs(board));
    revRef.current = 0;
    setNotice(null);
    Promise.all([api.boardPrefs(board.id), api.userPrefs()])
      .then(([saved, user]) => {
        if (cancelled) return;
        const preference = user.weekStart;
        setWeekStartPreference(preference);
        setWeekStart(weekStartFor(preference));
        if (saved.state) {
          setPrefs(saved.state);
          revRef.current = saved.rev;
        } else {
          setPrefs(initialBoardPrefs(board));
          revRef.current = 0;
        }
        setReady(true);
      })
      .catch((error) => {
        if (cancelled) return;
        setNotice(error instanceof Error ? error.message : "Could not load this board's view.");
        setReady(true);
      });
    return () => {
      cancelled = true;
    };
    // A different board starts from its own personal state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [board.id]);

  const activePersonal = prefs.views.find((view) => view.id === prefs.active.viewId) ?? null;
  const activeShared =
    (board.views ?? []).find((view) => view.id === prefs.active.viewId) ?? null;
  const active = activePersonal ?? activeShared;
  const activeScope = activePersonal ? "personal" : activeShared ? "shared" : null;
  const working = prefs.working;
  const hidden = new Set(working.hiddenColumns);
  const order = new Map(working.columnOrder.map((id, index) => [id, index]));
  const orderedColumns = [...board.columns].sort(
    (left, right) =>
      (order.get(left.id) ?? Number.MAX_SAFE_INTEGER) -
        (order.get(right.id) ?? Number.MAX_SAFE_INTEGER) ||
      board.columns.indexOf(left) - board.columns.indexOf(right),
  );
  const shown = boardAsShown({ ...board, columns: orderedColumns }, hidden);
  const filters = working.filters;
  const status = board.columns.find((column) => column.type === "status");
  const groupable = shown.columns.filter(
    (column) =>
      !column.hidden &&
      (column.type === "status" || column.type === "select") &&
      (column.options?.length ?? 0) > 0,
  );
  const groupBy =
    working.groupBy && groupable.some((column) => column.id === working.groupBy)
      ? working.groupBy
      : status?.id ?? groupable[0]?.id ?? "";
  const activeSnapshot = active ? workingForView(board, active) : null;
  const dirty = activeSnapshot ? !sameWorking(working, activeSnapshot) : false;
  const defaultGroup = status?.id ?? null;
  const hasState =
    Boolean(active) ||
    filters.length > 0 ||
    working.hiddenColumns.length > 0 ||
    working.columnOrder.length > 0 ||
    Boolean(working.sort) ||
    Boolean(working.groupBy && working.groupBy !== defaultGroup);

  const visibleTasks = useMemo(
    () =>
      sortTasks(
        filterTasks(tasks, board.columns, filters, { weekStart }),
        working.sort,
        board.columns,
      ),
    [tasks, board.columns, filters, working.sort, weekStart],
  );

  const queuePrefs = (next: BoardPrefs, immediate = false) => {
    setPrefs(next);
    if (!ready) return;
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    const send = () => {
      saveQueue.current = saveQueue.current
        .catch(() => undefined)
        .then(async () => {
          try {
            const saved = await api.saveBoardPrefs(board.id, next, revRef.current);
            revRef.current = saved.rev;
            if (saved.state) setPrefs(saved.state);
          } catch (error) {
            if (error instanceof ApiError && error.status === 409) {
              const latest = await api.boardPrefs(board.id);
              if (latest.state) setPrefs(latest.state);
              revRef.current = latest.rev;
              setNotice("That view changed on another device. Reloaded the newer copy.");
            } else {
              setNotice(error instanceof Error ? error.message : "Could not save this board view.");
            }
          }
        });
    };
    if (immediate) send();
    else saveTimer.current = setTimeout(send, 450);
  };

  const changeWorking = (patch: Partial<BoardWorkingState>) => {
    queuePrefs({ ...prefs, working: { ...prefs.working, ...patch } });
  };

  const selectView = (id: string | null) => {
    if (!id) {
      queuePrefs(
        {
          ...prefs,
          active: { viewId: null },
          working: workingForView(board, null),
        },
        true,
      );
      return;
    }
    const view = prefs.views.find((candidate) => candidate.id === id) ??
      (board.views ?? []).find((candidate) => candidate.id === id);
    if (!view) return;
    queuePrefs({ ...prefs, active: { viewId: id }, working: workingForView(board, view) }, true);
  };

  const saveAsView = (name: string) => {
    const view: BoardView = {
      id: newPersonalViewId(),
      name,
      filters: working.filters,
      hiddenColumns: working.hiddenColumns,
      columnOrder: working.columnOrder,
      sort: working.sort,
      groupBy: working.groupBy,
      layout: working.layout,
    };
    queuePrefs(
      {
        ...prefs,
        active: { viewId: view.id },
        views: [...prefs.views, view],
      },
      true,
    );
  };

  const saveActiveView = () => {
    if (!active) return;
    if (activePersonal) {
      queuePrefs(
        {
          ...prefs,
          views: prefs.views.map((view) =>
            view.id === activePersonal.id
              ? {
                  ...view,
                  filters: working.filters,
                  hiddenColumns: working.hiddenColumns,
                  columnOrder: working.columnOrder,
                  sort: working.sort,
                  groupBy: working.groupBy,
                  layout: working.layout,
                }
              : view,
          ),
        },
        true,
      );
      return;
    }
    if (!canWrite) {
      setNotice("This is a shared view; save a personal copy to change it.");
      return;
    }
    const nextShared = (board.views ?? []).map((view) =>
      view.id === activeShared?.id
        ? {
            ...view,
            filters: working.filters,
            hiddenColumns: working.hiddenColumns,
            columnOrder: working.columnOrder,
            sort: working.sort,
            groupBy: working.groupBy,
            layout: working.layout,
          }
        : view,
    );
    void saveBoardViews(board.id, nextShared);
  };

  const revertActiveView = () => {
    if (!active) return;
    queuePrefs({ ...prefs, working: workingForView(board, active) }, true);
  };

  const deleteView = (id: string) => {
    const personal = prefs.views.some((view) => view.id === id);
    if (personal) {
      const nextViews = prefs.views.filter((view) => view.id !== id);
      const nextActive = prefs.active.viewId === id ? null : prefs.active.viewId;
      queuePrefs(
        {
          ...prefs,
          views: nextViews,
          active: { viewId: nextActive },
          working: nextActive ? prefs.working : workingForView(board, null),
        },
        true,
      );
      return;
    }
    if (!canWrite) return;
    if (board.defaultView === id && !canDefault) {
      setNotice("Only a manager or owner can remove the default view.");
      return;
    }
    const nextShared = (board.views ?? []).filter((view) => view.id !== id);
    void saveBoardViews(
      board.id,
      nextShared,
      board.defaultView === id ? null : undefined,
    );
    if (prefs.active.viewId === id) {
      queuePrefs(
        { ...prefs, active: { viewId: null }, working: workingForView(board, null) },
        true,
      );
    }
  };

  const renameView = (id: string, name: string) => {
    const personal = prefs.views.some((view) => view.id === id);
    if (personal) {
      queuePrefs({
        ...prefs,
        views: prefs.views.map((view) => (view.id === id ? { ...view, name } : view)),
      });
      return;
    }
    if (!canWrite) return;
    void saveBoardViews(
      board.id,
      (board.views ?? []).map((view) => (view.id === id ? { ...view, name } : view)),
    );
  };

  const shareView = (id: string) => {
    const view = prefs.views.find((candidate) => candidate.id === id);
    if (!view) return;
    if (!canWrite) {
      setNotice("Only an editor, manager or owner can share a view with the project.");
      return;
    }
    const shared: BoardView = { ...view, id: newViewId() };
    void saveBoardViews(board.id, [...(board.views ?? []), shared]);
    setNotice(`Shared “${view.name}” with the project.`);
  };

  const setDefault = (id: string | null) => {
    if (!canDefault) {
      setNotice("Only a manager or owner can set the board's default view.");
      return;
    }
    void saveBoardViews(board.id, board.views ?? [], id);
  };

  const changeWeekStart = (next: "sunday" | "monday") => {
    setWeekStartPreference(next);
    setWeekStart(next);
    void api.saveUserPrefs(next).then(
      (prefs) => {
        setWeekStartPreference(prefs.weekStart);
        setWeekStart(weekStartFor(prefs.weekStart));
      },
      (error) => setNotice(error instanceof Error ? error.message : "Could not save the week start."),
    );
  };

  const changeLayout = (layout: BoardLayout) => changeWorking({ layout });
  const changeFilters = (next: BoardFilterRule[]) => changeWorking({ filters: next });
  const changeColumns = (next: Set<string>) => changeWorking({ hiddenColumns: [...next] });
  const changeOrder = (next: string[]) => changeWorking({ columnOrder: next });
  const changeGroup = (next: string) => changeWorking({ groupBy: next });
  const changeSort = (sort: BoardSort | null) => changeWorking({ sort });
  const moveColumn = (id: string, delta: number) => {
    const ids = orderedColumns.map((column) => column.id).filter((columnId) => columnId !== id);
    const current = orderedColumns.findIndex((column) => column.id === id);
    const index = Math.max(0, Math.min(ids.length, current + delta));
    ids.splice(index, 0, id);
    changeOrder(ids);
  };

  const clearFilters = () => changeFilters([]);

  const addTask = async () => {
    setAdding(true);
    const grouping = board.columns.find((column) => column.id === groupBy);
    const seeded = seedFromFilters(board, filters);
    const fields = {
      ...(grouping && grouping.type !== "status" && grouping.options?.[0]
        ? { [grouping.id]: grouping.options[0].id }
        : {}),
      ...seeded.fields,
    };
    const created = await createTask(
      board.id,
      seeded.status ?? status?.options?.[0]?.id ?? "",
      { fields: Object.keys(fields).length ? fields : undefined },
    );
    setAdding(false);
    if (
      created &&
      filters.some(isRuleActive) &&
      filterTasks([created], board.columns, filters, { weekStart }).length === 0
    ) {
      setNotice("Created — not in this view. Clear filters to find it.");
    }
  };

  const groupOptions = groupable.map((column) => ({ id: column.id, label: column.name }));
  const sortOptions = [
    { id: "manual", label: "Manual" },
    { id: "title", label: "Title" },
    ...board.columns.map((column) => ({ id: column.id, label: column.name })),
  ];
  const sortValue = working.sort ? working.sort.field : "manual";
  const toggleSortDirection = () => {
    if (!working.sort) return;
    changeSort({ ...working.sort, direction: working.sort.direction === "asc" ? "desc" : "asc" });
  };

  return (
    <div className="ws-board-page">
      <header className="ws-page-head">
        <div className="ws-page-title">
          <span className="ws-page-kicker">Board</span>
          <h1>{board.name}</h1>
          {board.description ? <p>{board.description}</p> : null}
        </div>
        <div className="ws-page-actions">
          <BoardViewsMenu
            board={{ ...board, views: board.views ?? [], defaultView: board.defaultView ?? null }}
            personalViews={prefs.views}
            activeId={prefs.active.viewId}
            activeScope={activeScope}
            dirty={dirty}
            canEdit={canWrite}
            canSetDefault={canDefault}
            onSelect={selectView}
            onSaveAs={saveAsView}
            onSave={saveActiveView}
            onRevert={revertActiveView}
            onShare={shareView}
            onRename={renameView}
            onSetDefault={setDefault}
            onDelete={deleteView}
          />
          <div className="ws-segment" role="tablist" aria-label="Board layout">
            <button
              type="button"
              role="tab"
              aria-selected={working.layout === "table"}
              data-active={working.layout === "table"}
              onClick={() => changeLayout("table")}
              title="Table view"
            >
              <Rows3 strokeWidth={1.8} />
              Table
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={working.layout === "board"}
              data-active={working.layout === "board"}
              onClick={() => changeLayout("board")}
              title="Board view"
            >
              <LayoutList strokeWidth={1.8} />
              Board
            </button>
          </div>
          <BoardFilter
            board={{ ...board, columns: shown.columns }}
            rules={filters}
            onChange={changeFilters}
            members={members}
            pending={pending}
            weekStart={weekStart}
            weekStartPreference={weekStartPreference}
            onWeekStartChange={changeWeekStart}
          />
          <BoardColumnsMenu
            board={{ ...board, columns: shown.columns }}
            hidden={hidden}
            onChange={changeColumns}
            scope="personal"
            onMove={moveColumn}
          />
          {working.layout === "board" && groupable.length > 0 ? (
            <div className="ws-group-by">
              <span>Group</span>
              <SelectMenu
                className="ws-group-select"
                value={groupBy}
                options={groupOptions}
                label="Group board by"
                onChange={changeGroup}
              />
            </div>
          ) : null}
          <div className="ws-group-by">
            <span>Sort</span>
            <SelectMenu
              className="ws-group-select"
              value={sortValue}
              options={sortOptions}
              label="Sort tasks by"
              onChange={(value) => {
                if (value === "manual") changeSort(null);
                else changeSort({ field: value, direction: working.sort?.direction ?? "asc" });
              }}
            />
            {working.sort ? (
              <button
                type="button"
                className="icon-btn"
                title={`Sort ${working.sort.direction === "asc" ? "descending" : "ascending"}`}
                aria-label={`Sort ${working.sort.direction === "asc" ? "descending" : "ascending"}`}
                onClick={toggleSortDirection}
              >
                <ArrowDownUp strokeWidth={1.8} />
              </button>
            ) : null}
          </div>
          {canWrite ? (
            <button
              type="button"
              className="btn btn-ghost"
              title="Add, rename or reorder properties"
              onClick={() => setPropertiesOpen(true)}
            >
              <Settings2 /> Properties
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-primary"
            disabled={adding}
            onClick={() => void addTask()}
          >
            <Plus /> New task
          </button>
        </div>
      </header>

      {notice ? (
        <div className="ws-board-notice" role="status">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)} aria-label="Dismiss notice">
            <X aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {hasState ? (
        <div className="ws-filter-bar" aria-label="Active board view">
          {active ? (
            <span className="ws-filter-view">
              <span className="ws-filter-chip-key">{activeScope === "shared" ? "Shared view" : "View"}</span>
              {active.name}
              {dirty ? <em>Modified</em> : null}
            </span>
          ) : null}
          {orderedRules(filters).map((rule) => {
            const chip = ruleChip(board, rule, members, pending);
            return (
              <span className="ws-filter-chip" key={rule.id}>
                <span className="ws-filter-chip-key">{chip.key}</span>
                <span>{chip.value}</span>
                <button
                  type="button"
                  aria-label={`Clear ${chip.key} filter`}
                  onClick={() => changeFilters(filters.filter((entry) => entry.id !== rule.id))}
                >
                  <X aria-hidden="true" />
                </button>
              </span>
            );
          })}
          <span className="ws-filter-count" aria-live="polite">
            {visibleTasks.length} of {tasks.length}
          </span>
          {dirty ? (
            <>
              <button type="button" className="ws-filter-clear" onClick={saveActiveView}>
                Save view
              </button>
              <button type="button" className="ws-filter-clear" onClick={revertActiveView}>
                Revert
              </button>
            </>
          ) : null}
          {filters.length > 0 ? (
            <button type="button" className="ws-filter-clear" onClick={clearFilters}>
              Clear filters
            </button>
          ) : null}
        </div>
      ) : null}

      <BoardPropertiesDialog board={board} open={propertiesOpen} onClose={() => setPropertiesOpen(false)} />

      {tasks.length > 0 && visibleTasks.length === 0 && filters.some(isRuleActive) ? (
        <div className="ws-board-no-matches" role="status">
          <strong>No tasks match this view.</strong>
          <span>
            {tasks.length} {tasks.length === 1 ? "task is" : "tasks are"} hidden by filters.
          </span>
          <button type="button" className="btn" onClick={clearFilters}>
            Clear filters
          </button>
        </div>
      ) : working.layout === "table" ? (
        <BoardTable
          key={board.id}
          board={shown}
          tasks={visibleTasks}
          filters={filters}
          weekStart={weekStart}
          onFilteredOut={() => setNotice("Created — not in this view. Clear filters to find it.")}
        />
      ) : (
        <BoardColumns
          key={board.id}
          board={shown}
          tasks={visibleTasks}
          groupBy={groupBy}
          filters={filters}
          weekStart={weekStart}
          onFilteredOut={() => setNotice("Created — not in this view. Clear filters to find it.")}
        />
      )}
    </div>
  );
}

function initialBoardPrefs(board: Board): BoardPrefs {
  const shared = board.defaultView
    ? (board.views ?? []).find((view) => view.id === board.defaultView) ?? null
    : null;
  return {
    active: { viewId: shared?.id ?? null },
    working: workingForView(board, shared),
    views: [],
  };
}

function workingForView(board: Board, view: BoardView | null): BoardWorkingState {
  const status = board.columns.find((column) => column.type === "status");
  return {
    filters: view?.filters ?? [],
    hiddenColumns: view?.hiddenColumns ?? [],
    columnOrder: view?.columnOrder ?? [],
    sort: view?.sort ?? null,
    groupBy: view?.groupBy ?? status?.id ?? null,
    layout: view?.layout ?? (board.view === "board" ? "board" : "table"),
  };
}

export function BoardColumns({
  board,
  tasks,
  groupBy,
  filters = [],
  weekStart,
  onFilteredOut,
}: {
  board: Board;
  tasks: Task[];
  groupBy?: string;
  filters?: BoardFilterRule[];
  weekStart?: EffectiveWeekStart;
  onFilteredOut?: () => void;
}) {
  const openTask = useWorkspaceStore((state) => state.openTask);
  const createTask = useWorkspaceStore((state) => state.createTask);
  const updateTask = useWorkspaceStore((state) => state.updateTask);
  const deleteTask = useWorkspaceStore((state) => state.deleteTask);
  const activeTaskId = useWorkspaceStore((state) => state.activeTaskId);
  const [pending, setPending] = useState<string | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const dragRef = useRef<string | null>(null);
  const [overColumn, setOverColumn] = useState<string | null>(null);
  // Show the card in its destination immediately; the task row catches up
  // when the server answers.
  const [moving, setMoving] = useState<Record<string, string>>({});
  const [arrived, setArrived] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; task: Task } | null>(null);

  const statusColumn = board.columns.find((column) => column.type === "status");
  const groupColumn =
    board.columns.find(
      (column) =>
        column.id === groupBy &&
        !column.hidden &&
        (column.type === "status" || column.type === "select") &&
        (column.options?.length ?? 0) > 0,
    ) ??
    board.columns.find(
      (column) =>
        !column.hidden &&
        (column.type === "status" || column.type === "select") &&
        (column.options?.length ?? 0) > 0,
    );
  const columns = groupColumn?.options ?? [];
  const groupOf = (task: Task) => {
    if (moving[task.id]) return moving[task.id];
    if (!groupColumn) return "";
    if (groupColumn.type === "status") return task.status;
    return typeof task.fields?.[groupColumn.id] === "string"
      ? String(task.fields[groupColumn.id])
      : "";
  };
  const extra = tasks.filter(
    (task) => !columns.some((option) => option.id === groupOf(task)),
  );

  const moveTask = async (taskId: string, columnId: string) => {
    const task = tasks.find((candidate) => candidate.id === taskId);
    if (!task || !groupColumn || groupOf(task) === columnId) return;
    const position = tasks
      .filter((candidate) => candidate.id !== taskId && groupOf(candidate) === columnId)
      .reduce((next, candidate) => Math.max(next, candidate.position + 1), 0);
    setMoving((current) => ({ ...current, [taskId]: columnId }));
    setArrived(taskId);
    window.setTimeout(() => setArrived((current) => (current === taskId ? null : current)), 320);
    await updateTask(
      taskId,
      groupColumn.type === "status"
        ? { status: columnId, position }
        : { fields: { ...task.fields, [groupColumn.id]: columnId }, position },
    );
    setMoving((current) => {
      const next = { ...current };
      delete next[taskId];
      return next;
    });
  };

  const menuEntries: MenuEntry[] = menu
    ? [
        {
          kind: "action",
          label: "Open task",
          onSelect: () => void openTask(menu.task.id),
        },
        { kind: "separator" },
        {
          kind: "action",
          label: "Delete task",
          icon: <Trash2 />,
          danger: true,
          onSelect: () => void deleteTask(menu.task.id),
        },
      ]
    : [];

  return (
    <div
      className="ws-board"
      data-dragging={Boolean(dragId)}
      onDragOver={(event) => {
        if (!dragRef.current) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
      }}
      onDrop={(event) => {
        event.preventDefault();
        dragRef.current = null;
        setDragId(null);
        setOverColumn(null);
      }}
    >
      {columns.map((column) => {
        const items = tasks.filter((task) => groupOf(task) === column.id);
        return (
          <section
            className="ws-column"
            key={column.id}
            data-over={overColumn === column.id && Boolean(dragId)}
            onDragOver={(event) => {
              if (!dragRef.current) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              if (overColumn !== column.id) setOverColumn(column.id);
            }}
            onDragLeave={(event) => {
              if (event.currentTarget.contains(event.relatedTarget as Node)) return;
              if (overColumn === column.id) setOverColumn(null);
            }}
            onDrop={(event) => {
              event.preventDefault();
              const id = event.dataTransfer.getData("text/plain") || dragRef.current;
              dragRef.current = null;
              setDragId(null);
              setOverColumn(null);
              if (id) void moveTask(id, column.id);
            }}
          >
            <header className="ws-column-head">
              <span className="ws-column-dot" data-color={optionColor(column)} aria-hidden="true" />
              <span className="ws-column-name">{column.label}</span>
              <span className="ws-column-count">{items.length}</span>
              <button
                className="icon-btn"
                title={`New task in ${column.label}`}
                disabled={pending === column.id}
                onClick={async () => {
                  setPending(column.id);
                  const seeded = seedFromFilters(board, filters);
                  const status =
                    groupColumn?.type === "status"
                      ? column.id
                      : seeded.status ?? statusColumn?.options?.[0]?.id ?? "";
                  const fields = {
                    ...(groupColumn && groupColumn.type !== "status"
                      ? { [groupColumn.id]: column.id }
                      : {}),
                    ...seeded.fields,
                  };
                  const created = await createTask(board.id, status, {
                    fields: Object.keys(fields).length ? fields : undefined,
                  });
                  if (
                    created &&
                    filters.some(isRuleActive) &&
                    filterTasks([created], board.columns, filters, { weekStart }).length === 0
                  ) {
                    onFilteredOut?.();
                  }
                  setPending(null);
                }}
              >
                <Plus strokeWidth={2} />
              </button>
            </header>
            <div className="ws-column-body">
              {items.map((task) => (
                <button
                  className="ws-card"
                  key={task.id}
                  draggable
                  data-active={task.id === activeTaskId}
                  data-dragging={dragId === task.id}
                  data-arrived={arrived === task.id}
                  onClick={() => void openTask(task.id)}
                  onDragStart={(event) => {
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData("text/plain", task.id);
                    dragRef.current = task.id;
                    setDragId(task.id);
                    setOverColumn(null);
                  }}
                  onDragEnd={() => {
                    dragRef.current = null;
                    setDragId(null);
                    setOverColumn(null);
                  }}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    setMenu({ x: event.clientX, y: event.clientY, task });
                  }}
                >
                  <span className="ws-card-title">{task.title}</span>
                  {task.description ? (
                    <span className="ws-card-note">{firstLine(task.description)}</span>
                  ) : null}
                </button>
              ))}
              {items.length === 0 && <div className="ws-column-empty">Nothing here yet</div>}
            </div>
          </section>
        );
      })}
      {columns.length === 0 && (
        <section className="ws-column">
          <header className="ws-column-head">
            <span className="ws-column-name">Tasks</span>
            <span className="ws-column-count">{tasks.length}</span>
          </header>
          <div className="ws-column-body">
            {tasks.map((task) => (
              <button
                className="ws-card"
                key={task.id}
                onClick={() => void openTask(task.id)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setMenu({ x: event.clientX, y: event.clientY, task });
                }}
              >
                <span className="ws-card-title">{task.title}</span>
              </button>
            ))}
          </div>
        </section>
      )}
      {extra.length > 0 && (
        <section className="ws-column">
          <header className="ws-column-head">
            <span className="ws-column-name">Other</span>
            <span className="ws-column-count">{extra.length}</span>
          </header>
          <div className="ws-column-body">
            {extra.map((task) => (
              <button
                className="ws-card"
                key={task.id}
                onClick={() => void openTask(task.id)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setMenu({ x: event.clientX, y: event.clientY, task });
                }}
              >
                <span className="ws-card-title">{task.title}</span>
              </button>
            ))}
          </div>
        </section>
      )}
      {menu ? (
        <PopupMenu
          x={menu.x}
          y={menu.y}
          entries={menuEntries}
          onClose={() => setMenu(null)}
        />
      ) : null}
    </div>
  );
}

const EMPTY: never[] = [];

/**
 * The task view. Description and title are edited in place and saved on blur,
 * so there is no Save button to forget.
 */
export function TaskPanel({ task, accountEmail }: { task: Task; accountEmail?: string | null }) {
  const members = useWorkspaceStore((state) =>
    state.activeProjectId ? (state.members[state.activeProjectId] ?? EMPTY) : EMPTY,
  );
  const pending = useWorkspaceStore((state) =>
    state.activeProjectId ? (state.pending[state.activeProjectId] ?? EMPTY) : EMPTY,
  );
  const board = useWorkspaceStore((state) => {
    if (!state.activeProjectId) return null;
    return (state.boards[state.activeProjectId] ?? []).find((item) => item.id === task.boardId) ?? null;
  });
  const comments = useWorkspaceStore((state) => state.comments[task.id] ?? EMPTY);
  const updateTask = useWorkspaceStore((state) => state.updateTask);
  const deleteTask = useWorkspaceStore((state) => state.deleteTask);
  const openTask = useWorkspaceStore((state) => state.openTask);
  const addComment = useWorkspaceStore((state) => state.addComment);
  const editComment = useWorkspaceStore((state) => state.editComment);
  const deleteComment = useWorkspaceStore((state) => state.deleteComment);

  const [title, setTitle] = useState(task.title);
  const [descriptionDirty, setDescriptionDirty] = useState(false);
  const [sourceMode, setSourceMode] = useState(false);
  const saveQueue = useRef<Promise<boolean>>(Promise.resolve(true));
  const project = useWorkspaceStore((state) => state.projects.find((item) => item.id === state.activeProjectId));
  const readOnly = project?.role === "viewer";
  const canManage = project?.role === "manager" || project?.role === "owner";
  const currentSubject = accountEmail
    ? members.find((member) => member.email?.toLowerCase() === accountEmail.toLowerCase())?.subject
    : undefined;
  const [draft, setDraft] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [editingComment, setEditingComment] = useState<string | null>(null);
  const [commentDraft, setCommentDraft] = useState("");
  const [confirmComment, setConfirmComment] = useState<string | null>(null);
  useEffect(() => {
    setTitle(task.title);
  }, [task.title]);

  const status = board?.columns.find((column) => column.type === "status" && !column.hidden);
  // Assignees are a property of the board, not an assumption about every board.
  const assigneeColumn = board?.columns.find((column) => column.type === "person" && !column.hidden);
  const assigned = taskAssignees(task);
  const invited = pendingPeople(members, pending);
  const creator = personLabel(members.find((member) => member.subject === task.createdBy));
  const canChangeComment = (comment: Comment) =>
    !readOnly && (canManage || comment.author === currentSubject);
  const beginEditComment = (comment: Comment) => {
    setEditingComment(comment.id);
    setCommentDraft(comment.body);
    setConfirmComment(null);
  };
  const saveComment = async (comment: Comment) => {
    const body = commentDraft.trim();
    if (!body || body === comment.body) {
      setEditingComment(null);
      return;
    }
    if (await editComment(task.id, comment.id, body)) setEditingComment(null);
  };

  return (
    <section className="ws-task" aria-label="Task details">
      <div className="ws-task-inner">
        <div className="ws-task-topbar">
          <button className="ws-task-back" onClick={() => void openTask(null)}>
            <ArrowLeft /> {board?.name ?? "Back to board"}
          </button>
          <span className="ws-task-topbar-label">Task</span>
        </div>

        <header className="ws-task-head">
          <input
            className="ws-task-title"
            value={title}
            readOnly={readOnly}
            onChange={(event) => setTitle(event.target.value)}
            onBlur={() => {
              const next = title.trim();
              if (next && next !== task.title) void updateTask(task.id, { title: next });
              else setTitle(task.title);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
              if (event.key === "Escape") {
                setTitle(task.title);
                event.currentTarget.blur();
              }
            }}
          />
          {!readOnly ? (
            <div className="ws-task-head-actions">
              {confirmDelete ? (
                <div className="ws-task-delete-confirm">
                  <span>Delete task?</span>
                  <button className="btn btn-ghost" onClick={() => setConfirmDelete(false)}>Keep</button>
                  <button
                    className="ws-task-delete-danger"
                    onClick={() => {
                      void deleteTask(task.id);
                      setConfirmDelete(false);
                    }}
                  >
                    Delete
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="ws-task-delete"
                  title="Delete task"
                  aria-label="Delete task"
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 />
                  Delete
                </button>
              )}
            </div>
          ) : null}
        </header>

        <div className="ws-task-layout">
          <div className="ws-task-main">
            <div className="ws-task-section">
              <div className="ws-task-section-heading">
                <div><h2>Description</h2><p>Give this task the context it needs.</p></div>
                <div className="ws-task-description-actions">
                  <span aria-live="polite">{descriptionDirty ? "Saving…" : "Saved"}</span>
                  <button type="button" className="ws-task-source" onClick={() => setSourceMode(!sourceMode)}>{sourceMode ? "Formatted" : "Markdown"}</button>
                </div>
              </div>
              <DocumentEditor
                document={{ id: task.id, markdown: task.description }}
                raw={sourceMode}
                readOnly={readOnly}
                compact
                onChange={setDescriptionDirty}
                onSave={(markdown) => {
                  const pendingSave = saveQueue.current.catch(() => false).then(() => updateTask(task.id, { description: markdown }));
                  saveQueue.current = pendingSave;
                  return pendingSave;
                }}
              />
            </div>

            <div className="ws-task-section ws-task-discussion">
              <div className="ws-task-section-heading">
                <div><h2>Discussion</h2><p>Keep the conversation with the work.</p></div>
                <span className="ws-task-comment-count">{comments.length}</span>
              </div>
              {comments.length === 0 ? (
                <p className="ws-task-empty">No comments yet. Start the conversation below.</p>
              ) : (
                comments.map((comment) => {
                  const name = authorName(members, comment.author);
                  return (
                    <div className="ws-comment" key={comment.id}>
                      <div className="ws-comment-head">
                        <PersonAvatar small value={comment.author} label={name} />
                        <span>{name}</span>
                        {comment.authorKind === "agent" && (
                          <span className="ws-agent-tag">via Hook agent</span>
                        )}
                        {comment.updatedAt > comment.createdAt ? (
                          <span className="ws-comment-edited">edited</span>
                        ) : null}
                        {canChangeComment(comment) && editingComment !== comment.id ? (
                          <div className="ws-comment-actions">
                            {confirmComment === comment.id ? (
                              <span className="ws-comment-confirm">
                                Delete comment?
                                <button
                                  type="button"
                                  onClick={() => {
                                    void deleteComment(task.id, comment.id);
                                    setConfirmComment(null);
                                  }}
                                >
                                  Delete
                                </button>
                                <button type="button" onClick={() => setConfirmComment(null)}>
                                  Keep
                                </button>
                              </span>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  title="Edit comment"
                                  aria-label="Edit comment"
                                  onClick={() => beginEditComment(comment)}
                                >
                                  <Pencil aria-hidden="true" />
                                </button>
                                <button
                                  type="button"
                                  title="Delete comment"
                                  aria-label="Delete comment"
                                  onClick={() => setConfirmComment(comment.id)}
                                >
                                  <Trash2 aria-hidden="true" />
                                </button>
                              </>
                            )}
                          </div>
                        ) : null}
                      </div>
                      {editingComment === comment.id ? (
                        <div className="ws-comment-editor">
                          <textarea
                            className="ws-comment-input"
                            value={commentDraft}
                            autoFocus
                            aria-label="Edit comment"
                            onChange={(event) => setCommentDraft(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === "Escape") setEditingComment(null);
                              if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && commentDraft.trim()) {
                                void saveComment(comment);
                              }
                            }}
                          />
                          <div className="ws-comment-editor-actions">
                            <button className="btn btn-ghost" onClick={() => setEditingComment(null)}>Cancel</button>
                            <button
                              className="btn"
                              disabled={!commentDraft.trim() || commentDraft.trim() === comment.body}
                              onClick={() => void saveComment(comment)}
                            >
                              Save
                            </button>
                          </div>
                        </div>
                      ) : (
                        <p>{comment.body}</p>
                      )}
                    </div>
                  );
                })
              )}
              <div className="ws-comment-compose">
                <textarea
                  className="ws-comment-input"
                  value={draft}
                  placeholder="Write a comment…"
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && draft.trim()) {
                      void addComment(task.id, draft.trim());
                      setDraft("");
                    }
                  }}
                />
                <button
                  className="btn"
                  disabled={!draft.trim()}
                  onClick={() => {
                    void addComment(task.id, draft.trim());
                    setDraft("");
                  }}
                >
                  Comment
                </button>
              </div>
            </div>
          </div>

          <aside className="ws-task-side" aria-label="Task properties">
            <div className="ws-task-properties">
              <div className="ws-task-properties-heading"><h2>Details</h2></div>
              {status ? (
                <div className="ws-property">
                  <span className="ws-property-label">{status.name}</span>
                  <TaskStatus
                    column={status}
                    value={task.status}
                    readOnly={readOnly}
                    onChange={(value) => void updateTask(task.id, { status: value })}
                  />
                </div>
              ) : null}
              {assigneeColumn ? (
                <div className="ws-property">
                  <span className="ws-property-label">{assigneeColumn.name}</span>
                  <AssigneesPicker
                    values={assigned}
                    members={members}
                    invited={invited}
                    readOnly={readOnly}
                    label={assigneeColumn.name}
                    onChange={(next) => updateTask(task.id, { assignees: next, assignee: next[0] ?? null })}
                  />
                </div>
              ) : null}
              <div className="ws-property ws-property-row">
                <span className="ws-property-label">Created by</span>
                <span className="ws-property-value ws-property-person">
                  <PersonAvatar small value={task.createdBy} label={creator} />
                  <span>{creator}</span>
                </span>
              </div>
              <div className="ws-property ws-property-row">
                <span className="ws-property-label">Created</span>
                <span className="ws-property-value">{formatDate(task.createdAt)}</span>
              </div>
              <div className="ws-property ws-property-row">
                <span className="ws-property-label">Updated</span>
                <span className="ws-property-value">{formatDate(task.updatedAt)}</span>
              </div>
            </div>
          </aside>
        </div>
      </div>
    </section>
  );
}

function authorName(members: Member[], subject: string): string {
  const member = members.find((candidate) => candidate.subject === subject);
  return personLabel(member);
}

function formatDate(value: number): string {
  if (!value) return "—";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(new Date(value));
}
