import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { LayoutList, LockKeyhole, Plus, Rows3, Star, Trash2, Users } from "lucide-react";
import { Dialog, TextFieldDialog } from "@hook/ui";
import type { Board, BoardView } from "../lib/types";
import { PopupMenu, type MenuEntry } from "./PopupMenu";

/** Saved views are navigation; each view owns its management menu. */
export function BoardViewsMenu({ board, personalViews, activeId, disabled, canEdit, canSetDefault,
  onSelect, onSaveAs, onVisibility, onRename, onSetDefault, onDelete, viewer,
}: {
  board: Board; personalViews: BoardView[]; activeId: string | null; disabled: boolean;
  canEdit: boolean; canSetDefault: boolean; viewer: string | null;
  onSelect: (id: string | null) => void; onSaveAs: (name: string) => void;
  onVisibility: (id: string, visibility: "private" | "project") => void; onRename: (id: string, name: string) => void;
  onSetDefault: (id: string | null) => void; onDelete: (id: string) => void;
}) {
  const tabs = useRef<HTMLDivElement>(null);
  const menuTrigger = useRef<HTMLButtonElement | null>(null);
  const pressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pressStart = useRef<{ x: number; y: number } | null>(null);
  const suppressClickUntil = useRef(0);
  const [menu, setMenu] = useState<{ view: BoardView; personal: boolean; x: number; y: number } | null>(null);
  const [name, setName] = useState<{ id: string | null; value: string } | null>(null);
  const [confirmation, setConfirmation] = useState<BoardView | null>(null);
  const views = [...personalViews.map((view) => ({ view, personal: true })),
    ...(board.views ?? []).map((view) => ({ view, personal: false }))];
  const cancelPress = () => {
    if (pressTimer.current) clearTimeout(pressTimer.current);
    pressTimer.current = null;
    pressStart.current = null;
  };
  useEffect(() => cancelPress, []);
  const openMenu = (view: BoardView, personal: boolean, trigger: HTMLButtonElement, x: number, y: number) => {
    if (disabled) return;
    cancelPress();
    menuTrigger.current = trigger;
    trigger.focus();
    setMenu({ view, personal, x, y });
  };
  const closeMenu = () => {
    setMenu(null);
    menuTrigger.current?.focus({ preventScroll: true });
  };
  const navigate = (event: KeyboardEvent) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const buttons = [...tabs.current!.querySelectorAll<HTMLButtonElement>("[role=tab]")];
    const at = buttons.indexOf(event.target as HTMLButtonElement);
    if (at < 0) return;
    event.preventDefault();
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 :
      (at + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next]?.focus(); buttons[next]?.click();
    buttons[next]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  };
  const owned = menu ? menu.personal || menu.view.owner === viewer : false;
  const entries: MenuEntry[] = menu ? [
    { kind: "heading", label: "Visibility · owner controls" },
    { kind: "action", label: "Private (Only me)", icon: <LockKeyhole />, checked: menu.personal, disabled: !owned,
      onSelect: () => { if (!menu.personal) onVisibility(menu.view.id, "private"); } },
    { kind: "action", label: "Shared", icon: <Users />, checked: !menu.personal, disabled: !owned || (!canEdit && menu.personal),
      onSelect: () => { if (menu.personal) onVisibility(menu.view.id, "project"); } },
    { kind: "separator" },
    { kind: "action", label: "Rename view", disabled: !menu.personal && !canEdit,
      onSelect: () => setName({ id: menu.view.id, value: menu.view.name }) },
    ...(!menu.personal && canSetDefault ? [{ kind: "action" as const,
      label: board.defaultView === menu.view.id ? "Remove as board default" : "Set as board default",
      onSelect: () => onSetDefault(board.defaultView === menu.view.id ? null : menu.view.id) }] : []),
    { kind: "separator" },
    { kind: "action", label: "Delete view…", icon: <Trash2 />, danger: true, disabled: !owned,
      onSelect: () => setConfirmation(menu.view) },
  ] : [];
  return (
    <div className="ws-board-views">
      <div ref={tabs} className="ws-board-tabs" role="tablist" aria-label="Saved board views" onKeyDown={navigate}>
        <button type="button" role="tab" aria-selected={!activeId} aria-controls="board-results"
          tabIndex={!activeId ? 0 : -1} disabled={disabled} onClick={() => onSelect(null)}>
          <Rows3 aria-hidden="true" /> All tasks
        </button>
        {views.map(({ view, personal }) => {
          const Icon = view.layout === "board" ? LayoutList : Rows3;
          const Scope = personal ? LockKeyhole : Users;
          const ownsView = personal || view.owner === viewer;
          return <div className="ws-board-tab" data-active={activeId === view.id} key={view.id}>
            <button type="button" role="tab" aria-selected={activeId === view.id} aria-controls="board-results"
              tabIndex={activeId === view.id ? 0 : -1} disabled={disabled} title={`${view.name} · ${personal ? "Only you" : "Shared with project"} · Right-click for options`}
              aria-description="Right-click, long-press or press Shift+F10 for view options."
              aria-keyshortcuts="Shift+F10"
              onClick={() => { if (Date.now() >= suppressClickUntil.current) onSelect(view.id); }}
              onContextMenu={(event) => {
                event.preventDefault();
                openMenu(view, personal, event.currentTarget, event.clientX, event.clientY);
              }}
              onKeyDown={(event) => {
                if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
                event.preventDefault();
                const rect = event.currentTarget.getBoundingClientRect();
                openMenu(view, personal, event.currentTarget, rect.left, rect.bottom + 6);
              }}
              onPointerDown={(event) => {
                cancelPress();
                suppressClickUntil.current = 0;
                if (event.pointerType !== "touch") return;
                const trigger = event.currentTarget;
                const { clientX: x, clientY: y } = event;
                pressStart.current = { x, y };
                pressTimer.current = setTimeout(() => {
                  suppressClickUntil.current = Date.now() + 800;
                  openMenu(view, personal, trigger, x, y);
                }, 550);
              }}
              onPointerMove={(event) => {
                const start = pressStart.current;
                if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10) cancelPress();
              }}
              onPointerUp={cancelPress} onPointerCancel={cancelPress} onPointerLeave={cancelPress}>
              <Icon aria-hidden="true" /><span>{view.name}</span>
              {board.defaultView === view.id ? <Star className="ws-tab-default" aria-label="Board default" /> : null}
            </button>
            <button type="button" className="ws-view-visibility" disabled={disabled || !ownsView || (personal && !canEdit)}
              aria-label={personal ? `Share ${view.name} with project members` : `Make ${view.name} private`}
              title={!ownsView ? "Only the view owner can change visibility" : personal ? "Private · click to share with project members" : "Shared with project members · click to make private"}
              onClick={() => onVisibility(view.id, personal ? "project" : "private")}>
              <Scope aria-hidden="true" />
            </button>
          </div>;
        })}
      </div>
      <button type="button" className="btn btn-ghost ws-new-view" aria-label="New view" title="New view" disabled={disabled} onClick={() => setName({ id: null, value: "" })}>
        <Plus aria-hidden="true" />
      </button>
      {menu ? <PopupMenu x={menu.x} y={menu.y} entries={entries} autoFocus onClose={closeMenu} /> : null}
      <TextFieldDialog open={name !== null} title={name?.id ? "Rename view" : "New view"}
        description={name?.id ? "Choose a name that describes this view." : "Create a private view from the current filters and display settings. Use its lock to share with project members."}
        label="View name" placeholder="e.g. In progress" value={name?.value ?? ""}
        onChange={(value) => setName((current) => current ? { ...current, value: value.slice(0, 40) } : null)}
        confirm={name?.id ? "Rename" : "Create view"} onClose={() => setName(null)}
        onConfirm={() => { if (!name?.value.trim()) return; if (name.id) onRename(name.id, name.value.trim()); else onSaveAs(name.value.trim()); setName(null); }} />
      <Dialog open={confirmation !== null} title="Delete this view?"
        description={`“${confirmation?.name ?? ""}” will be removed. The tasks themselves will stay.`}
        onClose={() => setConfirmation(null)} footer={<>
          <button type="button" className="btn btn-ghost" onClick={() => setConfirmation(null)}>Cancel</button>
          <button type="button" className="btn btn-primary" onClick={() => { if (confirmation) onDelete(confirmation.id); setConfirmation(null); }}>Delete view</button>
        </>} />
    </div>
  );
}
