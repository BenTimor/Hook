import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Layers, Pencil, Plus, Share2, Star, Trash2 } from "lucide-react";

import type { Board, BoardView } from "../lib/types";

type Scope = "personal" | "shared" | null;

export function BoardViewsMenu({
  board,
  personalViews,
  activeId,
  activeScope,
  dirty,
  canEdit,
  canSetDefault,
  onSelect,
  onSaveAs,
  onSave,
  onRevert,
  onShare,
  onRename,
  onSetDefault,
  onDelete,
}: {
  board: Board;
  personalViews: BoardView[];
  activeId: string | null;
  activeScope: Scope;
  dirty: boolean;
  canEdit: boolean;
  canSetDefault: boolean;
  onSelect: (id: string | null) => void;
  onSaveAs: (name: string) => void;
  onSave: () => void;
  onRevert: () => void;
  onShare: (id: string) => void;
  onRename: (id: string, name: string) => void;
  onSetDefault: (id: string | null) => void;
  onDelete: (id: string) => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const [creating, setCreating] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

  const sharedViews = board.views ?? [];
  const active =
    personalViews.find((view) => view.id === activeId) ??
    sharedViews.find((view) => view.id === activeId) ??
    null;
  const activeName = active?.name ?? "All tasks";

  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => {
      if (!trigger.current?.contains(event.target as Node) && !menu.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (creating || renaming || confirmDelete) {
        setCreating(false);
        setRenaming(null);
        setConfirmDelete(null);
        return;
      }
      setOpen(false);
      trigger.current?.focus();
    };
    const reposition = (event: Event) => {
      if (event.type === "scroll" && event.target instanceof Node && menu.current?.contains(event.target)) return;
      setOpen(false);
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", escape);
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", escape);
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [open, creating, renaming, confirmDelete]);

  const show = () => {
    const rect = trigger.current?.getBoundingClientRect();
    if (!rect) return;
    const width = 300;
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
    const top = window.innerHeight - rect.bottom < 390 && rect.top > 410
      ? rect.top - 400
      : Math.min(rect.bottom + 8, window.innerHeight - 390);
    setPosition({ top: Math.max(12, top), left });
    setCreating(false);
    setRenaming(null);
    setConfirmDelete(null);
    setOpen(true);
  };

  const choose = (id: string | null) => {
    onSelect(id);
    setOpen(false);
    trigger.current?.focus();
  };

  const commitRename = (id: string) => {
    const name = renameDraft.trim();
    if (name) onRename(id, name);
    setRenaming(null);
  };

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="btn btn-ghost ws-view-trigger"
        data-active={Boolean(active)}
        aria-label="Board views"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => (open ? setOpen(false) : show())}
      >
        <Layers aria-hidden="true" />
        <span className="ws-view-trigger-name">{activeName}</span>
        {dirty ? <span className="ws-view-dirty" title="Modified view" /> : null}
        <ChevronDown className="ws-view-chevron" aria-hidden="true" />
      </button>

      {open && position
        ? createPortal(
            <div
              ref={menu}
              className="ws-view-menu"
              style={{ top: position.top, left: position.left }}
              role="dialog"
              aria-label="Board views"
            >
              <div className="ws-view-menu-head">
                <span>Views</span>
                <span className="ws-view-menu-hint">Saved for you or shared with the project</span>
              </div>

              <div className="ws-view-list">
                <button
                  type="button"
                  className="ws-view-row"
                  data-active={!activeId}
                  onClick={() => choose(null)}
                >
                  <span className="ws-view-row-name">All tasks</span>
                  <span className="ws-view-row-meta">Everything</span>
                  <span className="ws-view-row-check" aria-hidden="true">
                    {!activeId ? <Check /> : null}
                  </span>
                </button>

                {personalViews.length > 0 ? (
                  <div className="ws-view-section">
                    <span className="ws-view-section-label">My views</span>
                    {personalViews.map((view) => (
                      <ViewRow
                        key={view.id}
                        view={view}
                        active={view.id === activeId}
                        renaming={renaming === view.id}
                        renameDraft={renameDraft}
                        onRenameDraft={setRenameDraft}
                        onCommitRename={() => commitRename(view.id)}
                        onCancelRename={() => setRenaming(null)}
                        onSelect={() => choose(view.id)}
                        onBeginRename={() => {
                          setRenameDraft(view.name);
                          setRenaming(view.id);
                        }}
                      />
                    ))}
                  </div>
                ) : null}

                {sharedViews.length > 0 ? (
                  <div className="ws-view-section">
                    <span className="ws-view-section-label">Shared views</span>
                    {sharedViews.map((view) =>
                      renaming === view.id ? (
                        <form
                          className="ws-view-rename"
                          key={view.id}
                          onSubmit={(event) => {
                            event.preventDefault();
                            commitRename(view.id);
                          }}
                        >
                          <input
                            autoFocus
                            value={renameDraft}
                            maxLength={40}
                            aria-label="View name"
                            onChange={(event) => setRenameDraft(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === "Escape") setRenaming(null);
                            }}
                          />
                          <button type="submit" className="btn btn-ghost" disabled={!renameDraft.trim()}>
                            Save
                          </button>
                        </form>
                      ) : (
                        <div className="ws-view-row-wrap" key={view.id}>
                          <button
                            type="button"
                            className="ws-view-row"
                            data-active={view.id === activeId}
                            onClick={() => choose(view.id)}
                          >
                            <span className="ws-view-row-name">{view.name}</span>
                            <span className="ws-view-row-meta">{summaryOf(view)}</span>
                            <span className="ws-view-row-check" aria-hidden="true">
                              {view.id === activeId ? <Check /> : null}
                            </span>
                          </button>
                          {canSetDefault ? (
                            <button
                              type="button"
                              className="ws-view-star"
                              data-active={board.defaultView === view.id}
                              title={board.defaultView === view.id ? "Clear default view" : "Make this the default view"}
                              aria-label={board.defaultView === view.id ? `Clear ${view.name} as default view` : `Make ${view.name} the default view`}
                              aria-pressed={board.defaultView === view.id}
                              onClick={() => onSetDefault(board.defaultView === view.id ? null : view.id)}
                            >
                              <Star />
                            </button>
                          ) : board.defaultView === view.id ? (
                            <span className="ws-view-star" data-active="true" title="Default view">
                              <Star />
                            </span>
                          ) : null}
                        </div>
                      ),
                    )}
                  </div>
                ) : null}
              </div>

              {active ? (
                <div className="ws-view-actions">
                  {dirty ? (
                    <>
                      <button type="button" onClick={onSave} disabled={!activeScope || (activeScope === "shared" && !canEdit)}>
                        Save view
                      </button>
                      <button type="button" onClick={onRevert}>Revert</button>
                    </>
                  ) : null}
                  {activeScope === "personal" ? (
                    <button type="button" onClick={() => onShare(active.id)} disabled={!canEdit}>
                      <Share2 aria-hidden="true" /> Share with project
                    </button>
                  ) : null}
                  {creating || renaming || confirmDelete ? null : (
                    <>
                      <button
                        type="button"
                        disabled={activeScope === "shared" && !canEdit}
                        onClick={() => {
                          setRenameDraft(active.name);
                          setRenaming(active.id);
                        }}
                      >
                        <Pencil aria-hidden="true" /> Rename
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDelete(active.id)}
                        disabled={activeScope === "shared" && !canEdit}
                      >
                        <Trash2 aria-hidden="true" /> Delete
                      </button>
                    </>
                  )}
                  {confirmDelete === active.id ? (
                    <span className="ws-view-confirm">
                      Delete “{active.name}”?
                      <button
                        type="button"
                        className="ws-view-delete"
                        onClick={() => {
                          onDelete(active.id);
                          setConfirmDelete(null);
                          setOpen(false);
                        }}
                      >
                        Delete
                      </button>
                      <button type="button" onClick={() => setConfirmDelete(null)}>Keep</button>
                    </span>
                  ) : null}
                </div>
              ) : null}

              {creating ? (
                <form
                  className="ws-view-create"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const name = draftName.trim();
                    if (!name) return;
                    onSaveAs(name);
                    setDraftName("");
                    setCreating(false);
                    setOpen(false);
                  }}
                >
                  <input
                    autoFocus
                    value={draftName}
                    maxLength={40}
                    placeholder="View name"
                    aria-label="New view name"
                    onChange={(event) => setDraftName(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") setCreating(false);
                    }}
                  />
                  <button type="submit" className="btn btn-ghost" disabled={!draftName.trim()}>
                    Save
                  </button>
                </form>
              ) : (
                <button
                  type="button"
                  className="ws-view-new"
                  onClick={() => {
                    setDraftName(active ? `${active.name} copy` : "");
                    setCreating(true);
                  }}
                >
                  <Plus aria-hidden="true" />
                  Save current as a personal view
                </button>
              )}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

function ViewRow({
  view,
  active,
  renaming,
  renameDraft,
  onRenameDraft,
  onCommitRename,
  onCancelRename,
  onSelect,
  onBeginRename,
}: {
  view: BoardView;
  active: boolean;
  renaming: boolean;
  renameDraft: string;
  onRenameDraft: (value: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
  onSelect: () => void;
  onBeginRename: () => void;
}) {
  if (renaming) {
    return (
      <form
        className="ws-view-rename"
        onSubmit={(event) => {
          event.preventDefault();
          onCommitRename();
        }}
      >
        <input
          autoFocus
          value={renameDraft}
          maxLength={40}
          aria-label="View name"
          onChange={(event) => onRenameDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") onCancelRename();
          }}
        />
        <button type="submit" className="btn btn-ghost" disabled={!renameDraft.trim()}>
          Save
        </button>
      </form>
    );
  }
  return (
    <div className="ws-view-row-wrap">
      <button type="button" className="ws-view-row" data-active={active} onClick={onSelect}>
        <span className="ws-view-row-name">{view.name}</span>
        <span className="ws-view-row-meta">{summaryOf(view)}</span>
        <span className="ws-view-row-check" aria-hidden="true">
          {active ? <Check /> : null}
        </span>
      </button>
      <button
        type="button"
        className="ws-view-star"
        title={`Rename ${view.name}`}
        aria-label={`Rename ${view.name}`}
        onClick={onBeginRename}
      >
        <Pencil />
      </button>
    </div>
  );
}

function summaryOf(view: { filters: unknown[]; hiddenColumns?: string[] }): string {
  const parts = [];
  if (view.filters.length > 0) parts.push(`${view.filters.length} filter${view.filters.length === 1 ? "" : "s"}`);
  const hidden = view.hiddenColumns?.length ?? 0;
  if (hidden > 0) parts.push(`${hidden} hidden`);
  return parts.length > 0 ? parts.join(" · ") : "All columns";
}
