import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { GripVertical, Plus, Trash2 } from "lucide-react";

import { firstLine } from "@hook/markdown";

import type { Board, BoardFilterRule, Column, Task } from "../lib/types";
import { filterTasks, isRuleActive, seedFromFilters, type EffectiveWeekStart } from "../lib/boardFilters";
import { pendingPeople, taskAssignees } from "../lib/people";
import { useWorkspaceStore } from "../store/useWorkspaceStore";
import { AssigneesPicker } from "./AssigneesPicker";
import { DateCell } from "./DateCell";
import { MultiSelectMenu } from "./MultiSelectMenu";
import { PopupMenu, type MenuEntry } from "./PopupMenu";
import { SelectMenu } from "./SelectMenu";
import { TaskStatus } from "./TaskStatus";

const EMPTY: never[] = [];

/** The raw value behind a property, regardless of its type. */
function rawValue(task: Task, column: Column): unknown {
  if (column.type === "status") return task.status;
  if (column.type === "person") return taskAssignees(task);
  return task.fields?.[column.id];
}

function valueText(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  if (typeof raw === "string") return raw;
  if (typeof raw === "number" || typeof raw === "boolean") return String(raw);
  return "";
}

function ProgressCell({
  value,
  label,
  onChange,
}: {
  value: string;
  label: string;
  onChange: (value: number) => void;
}) {
  const numeric = value === "" ? Number.NaN : Number(value);
  const parsed = Number.isFinite(numeric)
    ? Math.max(0, Math.min(100, Math.round(numeric)))
    : null;
  const [draft, setDraft] = useState(parsed ?? 0);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    if (!dragging) setDraft(parsed ?? 0);
  }, [parsed, dragging]);

  const commit = (next: number) => {
    if (next !== parsed) onChange(next);
  };

  return (
    <label className="ws-progress-cell" data-empty={parsed === null && !dragging}>
      <input
        className="ws-progress-input"
        type="range"
        min={0}
        max={100}
        step={1}
        value={draft}
        aria-label={label}
        style={{ "--progress": `${draft}%` } as CSSProperties}
        onChange={(event) => {
          setDragging(true);
          setDraft(Number(event.target.value));
        }}
        onPointerUp={(event) => {
          setDragging(false);
          commit(Number(event.currentTarget.value));
        }}
        onPointerCancel={(event) => {
          setDragging(false);
          commit(Number(event.currentTarget.value));
        }}
        onKeyUp={(event) => commit(Number(event.currentTarget.value))}
        onBlur={(event) => {
          if (!dragging) return;
          setDragging(false);
          commit(Number(event.currentTarget.value));
        }}
      />
      <small>{parsed === null && !dragging ? "—" : `${draft}%`}</small>
    </label>
  );
}

/**
 * A board as a table: one task per row, the board's own columns across.
 *
 * Status, people and options are selects so a change is one click; text is an
 * input that saves on blur. The grip on the left reorders the rows, which is
 * the same `position` the board view sorts by — the two views never disagree.
 */
const WIDTHS_KEY = "hook.workspace.board.widths";
type Widths = Record<string, number>;

function readWidths(boardId: string): Widths {
  try {
    const all = JSON.parse(localStorage.getItem(WIDTHS_KEY) ?? "{}") as Record<string, Widths>;
    return all[boardId] ?? {};
  } catch {
    return {};
  }
}
export function BoardTable({
  board,
  tasks,
  filters = [],
  weekStart,
  onFilteredOut,
  canReorder = true,
}: {
  board: Board;
  tasks: Task[];
  filters?: BoardFilterRule[];
  weekStart?: EffectiveWeekStart;
  onFilteredOut?: () => void;
  canReorder?: boolean;
}) {
  const openTask = useWorkspaceStore((state) => state.openTask);
  const createTask = useWorkspaceStore((state) => state.createTask);
  const updateTask = useWorkspaceStore((state) => state.updateTask);
  const reorderTasks = useWorkspaceStore((state) => state.reorderTasks);
  const deleteTask = useWorkspaceStore((state) => state.deleteTask);
  const members = useWorkspaceStore((state) =>
    board.projectId ? (state.members[board.projectId] ?? EMPTY) : EMPTY,
  );
  const pending = useWorkspaceStore((state) =>
    board.projectId ? (state.pending[board.projectId] ?? EMPTY) : EMPTY,
  );
  const invited = pendingPeople(members, pending);
  const activeTaskId = useWorkspaceStore((state) => state.activeTaskId);

  const [widths, setWidths] = useState<Widths>(() => readWidths(board.id));
  const [dragId, setDragId] = useState<string | null>(null);
  const dragRef = useRef<string | null>(null);
  const skipClick = useRef(false);
  const [over, setOver] = useState<{ id: string; after: boolean } | null>(null);
  const [quickTitle, setQuickTitle] = useState<string | null>(null);
  const [quickBusy, setQuickBusy] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number; task: Task } | null>(null);
  const quickSaving = useRef(false);
  const quickCancelled = useRef(false);
  const table = useRef<HTMLDivElement>(null);
  const rowTops = useRef(new Map<string, number>());
  const animateDrop = useRef(false);

  useEffect(() => {
    try {
      const all = JSON.parse(localStorage.getItem(WIDTHS_KEY) ?? "{}") as Record<string, Widths>;
      all[board.id] = widths;
      localStorage.setItem(WIDTHS_KEY, JSON.stringify(all));
    } catch {
      // A full quota must not stop the table from working.
    }
  }, [board.id, widths]);

  // A short FLIP animation after a drop: rows slide from their old position to
  // the new one instead of jumping.
  useLayoutEffect(() => {
    const rows = table.current?.querySelectorAll<HTMLElement>(".ws-trow[data-task-id]");
    if (!rows) return;
    const next = new Map<string, number>();
    for (const row of rows) {
      const id = row.dataset.taskId;
      if (!id) continue;
      const top = row.offsetTop;
      next.set(id, top);
      const previous = rowTops.current.get(id);
      if (!animateDrop.current || previous === undefined || previous === top || window.matchMedia("(prefers-reduced-motion: reduce)").matches) continue;
      row.animate(
        [{ transform: `translateY(${previous - top}px)` }, { transform: "translateY(0)" }],
        { duration: 220, easing: "cubic-bezier(.2,.8,.2,1)" },
      );
    }
    rowTops.current = next;
    animateDrop.current = false;
  });

  // Properties are explicit in the flexible model: a simple board should not
  // grow an assignee column it never asked for.
  const columns = board.columns.filter((column) => !column.hidden);
  const status = board.columns.find((column) => column.type === "status");
  const firstStatus = status?.options?.[0]?.id ?? "";

  const grid = {
    gridTemplateColumns: `${widths.title ?? 280}px ${columns
      .map((column) => `minmax(${widths[column.id] ?? 170}px, 1fr)`)
      .join(" ")}`,
  };

  const startResize = (
    event: ReactPointerEvent<HTMLButtonElement>,
    id: string,
    current: number,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    const startX = event.clientX;
    const move = (next: PointerEvent) => {
      const width = Math.max(90, Math.min(520, current + next.clientX - startX));
      setWidths((values) => ({ ...values, [id]: Math.round(width) }));
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const drop = (targetId: string | null, after: boolean) => {
    const source = dragRef.current;
    dragRef.current = null;
    setDragId(null);
    setOver(null);
    if (source) {
      // A drop can be followed by a click; it should not also open the task.
      skipClick.current = true;
      window.setTimeout(() => {
        skipClick.current = false;
      }, 0);
    }
    if (!source || source === targetId) return;
    if (!canReorder) return;
    animateDrop.current = true;
    const ids = tasks.map((task) => task.id).filter((id) => id !== source);
    let index = targetId ? ids.indexOf(targetId) : -1;
    if (index < 0) index = ids.length;
    else if (after) index += 1;
    ids.splice(index, 0, source);
    void reorderTasks(board.id, ids);
  };

  const saveQuick = async () => {
    if (quickCancelled.current) {
      quickCancelled.current = false;
      return;
    }
    if (quickSaving.current || quickTitle === null) return;
    const title = quickTitle.trim();
    if (!title) {
      setQuickTitle(null);
      return;
    }
    quickSaving.current = true;
    setQuickBusy(true);
    const seeded = seedFromFilters(board, filters);
    const created = await createTask(board.id, seeded.status ?? firstStatus, {
      title,
      activate: false,
      ...(Object.keys(seeded.fields).length ? { fields: seeded.fields } : {}),
    });
    quickSaving.current = false;
    setQuickBusy(false);
    if (created) setQuickTitle(null);
    if (
      created &&
      filters.some(isRuleActive) &&
      filterTasks([created], board.columns, filters, { weekStart }).length === 0
    ) {
      onFilteredOut?.();
    }
  };

  const setField = (task: Task, column: Column, value: unknown) => {
    if (column.type === "status") {
      void updateTask(task.id, { status: String(value ?? "") });
      return;
    }
    if (column.type === "person") {
      const next = Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
      void updateTask(task.id, { assignees: next, assignee: next[0] ?? null });
      return;
    }
    const fields = { ...task.fields };
    if (
      value === null ||
      value === undefined ||
      value === "" ||
      (Array.isArray(value) && value.length === 0)
    ) {
      delete fields[column.id];
    } else {
      fields[column.id] = value;
    }
    void updateTask(task.id, { fields });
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
      className="ws-table-wrap"
      data-dragging={Boolean(dragId)}
      onDragOver={(event) => {
        if (!dragRef.current) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node)) return;
        setOver(null);
      }}
      onDrop={(event) => {
        if (!dragRef.current) return;
        event.preventDefault();
        const target = event.target instanceof Element ? event.target : null;
        const row = target?.closest<HTMLElement>(".ws-trow[data-task-id]");
        const id = row?.dataset.taskId ?? null;
        if (!row || !id) {
          const first = table.current?.querySelector<HTMLElement>(".ws-trow[data-task-id]");
          if (first?.dataset.taskId && event.clientY < first.getBoundingClientRect().top) {
            drop(first.dataset.taskId, false);
          } else {
            drop(null, true);
          }
          return;
        }
        const rect = row.getBoundingClientRect();
        drop(id, event.clientY > rect.top + rect.height / 2);
      }}
    >
      <div className="ws-table" ref={table}>
        <div className="ws-thead" style={grid}>
          <span className="ws-th ws-th-title">
            Task
            <button
              type="button"
              className="ws-col-resizer"
              aria-label="Resize task column"
              title="Drag to resize"
              onPointerDown={(event) => startResize(event, "title", widths.title ?? 280)}
              onKeyDown={(event) => {
                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                event.preventDefault();
                const delta = event.key === "ArrowRight" ? 16 : -16;
                setWidths((values) => ({
                  ...values,
                  title: Math.max(160, Math.min(520, (values.title ?? 280) + delta)),
                }));
              }}
            />
          </span>
          {columns.map((column) => (
            <span
              className={`ws-th${column.type === "checkbox" ? " ws-th-check" : ""}`}
              key={column.id}
            >
              {column.name}
              <button
                type="button"
                className="ws-col-resizer"
                aria-label={`Resize ${column.name} column`}
                title="Drag to resize"
                onPointerDown={(event) => startResize(event, column.id, widths[column.id] ?? 170)}
                onKeyDown={(event) => {
                  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                  event.preventDefault();
                  const delta = event.key === "ArrowRight" ? 16 : -16;
                  setWidths((values) => ({
                    ...values,
                    [column.id]: Math.max(110, Math.min(520, (values[column.id] ?? 170) + delta)),
                  }));
                }}
              />
            </span>
          ))}
        </div>

        {tasks.length === 0 ? (
          <div className="ws-table-empty">No tasks yet. Add the first one below.</div>
        ) : null}

        {tasks.map((task) => (
          <div
            key={task.id}
            className="ws-trow"
            style={grid}
            data-task-id={task.id}
            data-active={task.id === activeTaskId}
            data-dragging={dragId === task.id}
            data-over={
              dragId && dragId !== task.id && over?.id === task.id
                ? over.after
                  ? "after"
                  : "before"
                : undefined
            }
            onDragOver={(event) => {
              if (!dragRef.current) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              const rect = event.currentTarget.getBoundingClientRect();
              const after = event.clientY > rect.top + rect.height / 2;
              if (over?.id !== task.id || over.after !== after) setOver({ id: task.id, after });
            }}
            onClick={(event) => {
              if (skipClick.current) return;
              const target = event.target instanceof Element ? event.target : null;
              if (
                target?.closest(
                  "button, input, select, textarea, a, [role='button'], [contenteditable='true']",
                )
              ) {
                return;
              }
              void openTask(task.id);
            }}
            onContextMenu={(event) => {
              const target = event.target instanceof Element ? event.target : null;
              if (target?.closest("input, textarea, [contenteditable='true']")) return;
              event.preventDefault();
              setMenu({ x: event.clientX, y: event.clientY, task });
            }}
          >
            <div className="ws-cell ws-cell-title">
              {canReorder ? <span
                className="ws-grip"
                draggable
                role="button"
                tabIndex={0}
                title="Drag to reorder, or use Alt + arrow keys"
                aria-label={`Reorder ${task.title}`}
                aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                onKeyDown={(event) => {
                  if (!event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
                  event.preventDefault();
                  const ids = tasks.map((item) => item.id);
                  const at = ids.indexOf(task.id);
                  const next = at + (event.key === "ArrowUp" ? -1 : 1);
                  if (next < 0 || next >= ids.length) return;
                  [ids[at], ids[next]] = [ids[next], ids[at]];
                  animateDrop.current = true;
                  void reorderTasks(board.id, ids);
                }}
                onDragStart={(event) => {
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setData("text/plain", task.id);
                  const row = event.currentTarget.closest<HTMLElement>(".ws-trow");
                  if (row) {
                    const rect = row.getBoundingClientRect();
                    event.dataTransfer.setDragImage(
                      row,
                      event.clientX - rect.left,
                      event.clientY - rect.top,
                    );
                  }
                  dragRef.current = task.id;
                  setDragId(task.id);
                  setOver(null);
                }}
                onDragEnd={() => {
                  dragRef.current = null;
                  setDragId(null);
                  setOver(null);
                }}
              >
                <GripVertical strokeWidth={1.8} />
              </span> : null}
              <button className="ws-cell-task" onClick={() => void openTask(task.id)}>
                <span className="ws-cell-task-title">{task.title}</span>
                {task.description ? (
                  <span className="ws-cell-task-note">{firstLine(task.description)}</span>
                ) : null}
              </button>
            </div>

            {columns.map((column) => {
              const raw = rawValue(task, column);
              const value = valueText(raw);
              const options = (column.options ?? []).map((option) => ({
                id: option.id,
                label: option.label || "Untitled",
                color: option.color,
              }));

              if (column.type === "person") {
                const people = Array.isArray(raw)
                  ? raw.filter((entry): entry is string => typeof entry === "string")
                  : [];
                return (
                  <div className="ws-cell ws-cell-people" key={column.id}>
                    <AssigneesPicker
                      compact
                      values={people}
                      members={members}
                      invited={invited}
                      label={column.name}
                      onChange={(next) => setField(task, column, next)}
                    />
                  </div>
                );
              }

              if (column.type === "status") {
                return (
                  <div className="ws-cell" key={column.id}>
                    <TaskStatus
                      column={column}
                      value={value}
                      readOnly={false}
                      onChange={(next) => setField(task, column, next)}
                    />
                  </div>
                );
              }

              if (column.type === "select") {
                return (
                  <div className="ws-cell" key={column.id}>
                    <SelectMenu
                      variant="cell"
                      value={value}
                      options={[{ id: "", label: "—" }, ...options]}
                      label={column.name}
                      onChange={(next) => setField(task, column, next)}
                    />
                  </div>
                );
              }

              if (column.type === "multiselect") {
                const values = Array.isArray(raw)
                  ? raw.filter((entry): entry is string => typeof entry === "string")
                  : [];
                return (
                  <div className="ws-cell" key={column.id}>
                    <MultiSelectMenu
                      values={values}
                      options={options}
                      label={column.name}
                      onChange={(next) => setField(task, column, next)}
                    />
                  </div>
                );
              }

              if (column.type === "checkbox") {
                return (
                  <div className="ws-cell ws-cell-check" key={column.id}>
                    <input
                      type="checkbox"
                      aria-label={column.name}
                      checked={raw === true}
                      onChange={(event) => setField(task, column, event.target.checked)}
                    />
                  </div>
                );
              }

              if (column.type === "daterange") {
                const range = raw && typeof raw === "object" && !Array.isArray(raw)
                  ? (raw as { start?: unknown; end?: unknown })
                  : {};
                const start = typeof range.start === "string" ? range.start : "";
                const end = typeof range.end === "string" ? range.end : "";
                return (
                  <div className="ws-cell ws-cell-range" key={column.id}>
                    <input
                      className="ws-cell-input"
                      type="date"
                      aria-label={`${column.name} start`}
                      value={start}
                      onChange={(event) => setField(task, column, { start: event.target.value, end })}
                    />
                    <span aria-hidden="true">–</span>
                    <input
                      className="ws-cell-input"
                      type="date"
                      aria-label={`${column.name} end`}
                      value={end}
                      onChange={(event) => setField(task, column, { start, end: event.target.value })}
                    />
                  </div>
                );
              }

              if (column.type === "date" || column.type === "datetime") {
                return (
                  <div className="ws-cell ws-cell-date" key={column.id}>
                    <DateCell
                      value={value}
                      type={column.type}
                      label={column.name}
                      onChange={(next) => setField(task, column, next)}
                    />
                  </div>
                );
              }

              if (column.type === "progress") {
                return (
                  <div className="ws-cell" key={column.id}>
                    <ProgressCell
                      value={value}
                      label={column.name}
                      onChange={(next) => setField(task, column, next)}
                    />
                  </div>
                );
              }

              const inputType =
                column.type === "number"
                  ? "number"
                  : column.type === "url"
                    ? "url"
                    : column.type === "email"
                      ? "email"
                      : column.type === "phone"
                        ? "tel"
                        : "text";
              return (
                <div className="ws-cell" key={column.id}>
                  <input
                    className="ws-cell-input"
                    key={`${task.id}-${value}`}
                    type={inputType}
                    defaultValue={value}
                    placeholder="—"
                    onBlur={(event) => {
                      if (event.target.value === value) return;
                      const next = column.type === "number"
                        ? event.target.value === ""
                          ? null
                          : Number(event.target.value)
                        : event.target.value;
                      setField(task, column, next);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") event.currentTarget.blur();
                      if (event.key === "Escape") {
                        event.currentTarget.value = value;
                        event.currentTarget.blur();
                      }
                    }}
                  />
                </div>
              );
            })}
          </div>
        ))}

        {quickTitle !== null ? (
          <div className="ws-trow ws-trow-quick" style={grid}>
            <div className="ws-cell ws-cell-title ws-quick-cell">
              <span className="ws-quick-mark" aria-hidden="true">
                <Plus strokeWidth={2} />
              </span>
              <input
                className="ws-quick-input"
                autoFocus
                value={quickTitle}
                placeholder="Task name"
                aria-label="New task title"
                disabled={quickBusy}
                onChange={(event) => setQuickTitle(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    quickCancelled.current = false;
                    void saveQuick();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    quickCancelled.current = true;
                    setQuickTitle(null);
                  }
                }}
                onBlur={() => void saveQuick()}
              />
            </div>
            {columns.map((column) => (
              <span className="ws-cell" key={column.id} />
            ))}
          </div>
        ) : (
          <button
            className="ws-trow-add"
            style={grid}
            onClick={() => {
              quickCancelled.current = false;
              setQuickTitle("");
            }}
          >
            <span className="ws-cell ws-cell-add">
              <Plus strokeWidth={2} />
              New task
            </span>
            {columns.map((column) => (
              <span className="ws-cell" key={column.id} />
            ))}
          </button>
        )}
      </div>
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
