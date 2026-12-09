import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowDown, ArrowUp, Check, ChevronDown, ChevronUp, LayoutList, Rows3, Settings2 } from "lucide-react";
import type { Board, BoardWorkingState, Column } from "../lib/types";
import { SelectMenu } from "./SelectMenu";

export function BoardDisplayMenu({ board, columns, working, disabled, onChange, onMove }: {
  board: Board; columns: Column[]; working: BoardWorkingState; disabled: boolean;
  onChange: (patch: Partial<BoardWorkingState>) => void; onMove: (id: string, delta: number) => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const hidden = new Set(working.hiddenColumns);
  const groups = board.columns.filter((column) => ["status", "select"].includes(column.type) && column.options?.length);
  useEffect(() => {
    if (!position) return;
    panel.current?.focus();
    const outside = (event: PointerEvent) => {
      const target = event.target as Element;
      if (panel.current?.contains(target) || trigger.current?.contains(target) || target.closest(".ws-select-menu")) return;
      setPosition(null);
    };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { setPosition(null); trigger.current?.focus(); } };
    const close = () => setPosition(null);
    window.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", escape);
    window.addEventListener("resize", close);
    return () => { window.removeEventListener("pointerdown", outside); window.removeEventListener("keydown", escape); window.removeEventListener("resize", close); };
  }, [Boolean(position)]);
  return <>
    <button ref={trigger} type="button" className="btn btn-ghost" disabled={disabled} aria-haspopup="dialog" aria-expanded={Boolean(position)}
      onClick={() => { if (position) { setPosition(null); return; } const rect = trigger.current!.getBoundingClientRect();
        setPosition({ left: Math.max(12, Math.min(rect.left, window.innerWidth - 332)), top: Math.max(12, Math.min(rect.bottom + 8, window.innerHeight - 420)) }); }}>
      <Settings2 aria-hidden="true" /> Display
    </button>
    {position ? createPortal(<div ref={panel} className="ws-board-display" style={{ ...position, maxHeight: `calc(100vh - ${position.top + 12}px)` }} role="dialog" aria-label="Display settings" tabIndex={-1}>
      <header><strong>Display</strong><span>Only changes your view</span></header>
      <div className="ws-display-layout" role="group" aria-label="Layout">
        {(["table", "board"] as const).map((layout) => {
          const Icon = layout === "table" ? Rows3 : LayoutList;
          return <button type="button" key={layout} aria-pressed={working.layout === layout} onClick={() => onChange({ layout })}>
            <Icon aria-hidden="true" />{layout === "table" ? "Table" : "Kanban"}{working.layout === layout ? <Check className="ws-display-check" /> : null}
          </button>;
        })}
      </div>
      <div className="ws-display-setting"><span>Sort by</span>
        <SelectMenu label="Sort tasks by" value={working.sort?.field ?? "manual"} options={[{ id: "manual", label: "Manual order" }, { id: "title", label: "Task title" }, ...board.columns.map((c) => ({ id: c.id, label: c.name }))]}
          onChange={(field) => onChange({ sort: field === "manual" ? null : { field, direction: working.sort?.direction ?? "asc" } })} />
        {working.sort ? <button type="button" className="icon-btn" aria-label={working.sort.direction === "asc" ? "Change to descending order" : "Change to ascending order"}
          onClick={() => onChange({ sort: { ...working.sort!, direction: working.sort!.direction === "asc" ? "desc" : "asc" } })}>
          {working.sort.direction === "asc" ? <ArrowUp /> : <ArrowDown />}</button> : null}
      </div>
      {working.layout === "board" && groups.length ? <div className="ws-display-setting"><span>Group by</span>
        <SelectMenu label="Group Kanban by" value={working.groupBy ?? groups[0].id} options={groups.map((c) => ({ id: c.id, label: c.name }))} onChange={(groupBy) => onChange({ groupBy })} />
      </div> : null}
      {working.sort ? <p className="ws-display-help">Switch to manual order to drag tasks.</p> : null}
      <div className="ws-display-columns-head"><strong>Visible properties</strong><button type="button" onClick={() => onChange({ hiddenColumns: [] })}>Show all</button></div>
      <div className="ws-display-columns">
        {columns.map((column, index) => <div className="ws-display-column" key={column.id}>
          <button type="button" aria-pressed={!hidden.has(column.id)} onClick={() => { const next = new Set(hidden); if (next.has(column.id)) next.delete(column.id); else next.add(column.id); onChange({ hiddenColumns: [...next] }); }}>
            <span className="ws-display-checkbox">{!hidden.has(column.id) ? <Check /> : null}</span><span>{column.name}</span>
          </button>
          <button type="button" className="icon-btn" aria-label={`Move ${column.name} earlier`} disabled={index === 0} onClick={() => onMove(column.id, -1)}><ChevronUp /></button>
          <button type="button" className="icon-btn" aria-label={`Move ${column.name} later`} disabled={index === columns.length - 1} onClick={() => onMove(column.id, 1)}><ChevronDown /></button>
        </div>)}
        {!columns.length ? <p className="ws-display-help">Add properties in Board settings to track more details.</p> : null}
      </div>
      <footer><button type="button" className="btn btn-ghost" onClick={() => { setPosition(null); trigger.current?.focus(); }}>Done</button></footer>
    </div>, document.body) : null}
  </>;
}
