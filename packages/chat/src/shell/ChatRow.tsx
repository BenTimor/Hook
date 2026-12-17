/**
 * One conversation in the list.
 *
 * The markup and the class names are the desktop window's, because this *is* the
 * desktop window's row: the same pin, the same live dot, the same right-click
 * menu. What a product owns is the verbs — `actions` — and two slots for the
 * things only one product has (a badge for a coding chat, the machine a
 * conversation lives on).
 */

import { useRef, useState, type ReactNode } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { CloudOff, Pencil, Pin, PinOff, Trash2 } from "lucide-react";

import type { ShellChat } from "./types";

export interface RowActions {
  /** Absent means the row is not clickable to open (a hit row uses its own). */
  onSelect?: () => void;
  /** Absent means the row cannot be renamed; double-click does nothing. */
  onRename?: (title: string) => void;
  onTogglePin?: () => void;
  onDelete?: () => void;
  /** Whether Delete is available, and what to say when it is not. */
  canDelete?: boolean;
  deleteHint?: string;
  /** Items above Delete — a product's own verbs (a folder, a machine). */
  extra?: ReactNode;
  /** Shown beside the pin: "coding agent", "waiting". */
  badge?: ReactNode;
  /** Shown under the title: the machine, a folder. */
  meta?: ReactNode;
  /** The not-in-the-cloud mark's tooltip and click. */
  onUnsyncedClick?: () => void;
}

interface Props {
  chat: ShellChat;
  active: boolean;
  actions?: RowActions;
}

export function ChatRow({ chat, active, actions }: Props) {
  const [renaming, setRenaming] = useState(false);
  const [title, setTitle] = useState(chat.title);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPoint, setMenuPoint] = useState({ x: 0, y: 0 });
  // A blur after Escape must not commit the title the person backed out of.
  const cancelled = useRef(false);
  const rowRef = useRef<HTMLDivElement>(null);

  const openMenuAt = (point: { x: number; y: number }) => {
    setMenuPoint(point);
    setMenuOpen(true);
  };

  const beginRename = () => {
    if (!actions?.onRename) return;
    cancelled.current = false;
    setTitle(chat.title);
    setRenaming(true);
  };

  const commit = () => {
    if (cancelled.current) {
      cancelled.current = true;
      return;
    }
    setRenaming(false);
    const clean = title.trim();
    if (clean && clean !== chat.title) actions?.onRename?.(clean);
  };

  const hasMenu = Boolean(
    actions?.onTogglePin || actions?.onRename || actions?.extra || actions?.onDelete,
  );

  return (
    <div
      ref={rowRef}
      className="row"
      role="button"
      tabIndex={0}
      data-active={active}
      onClick={() => actions?.onSelect?.()}
      onDoubleClick={beginRename}
      onContextMenu={(event) => {
        if (!hasMenu) return;
        if ((event.target as HTMLElement).closest("input")) return;
        event.preventDefault();
        event.stopPropagation();
        openMenuAt({ x: event.clientX, y: event.clientY });
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          actions?.onSelect?.();
        } else if (
          hasMenu &&
          (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))
        ) {
          event.preventDefault();
          const rect = event.currentTarget.getBoundingClientRect();
          openMenuAt({ x: rect.left + 24, y: rect.top + rect.height / 2 });
        }
      }}
    >
      {chat.pinned && <Pin className="row-pin" strokeWidth={2} />}
      {actions?.badge}

      {renaming ? (
        <input
          className="row-input"
          autoFocus
          value={title}
          onClick={(event) => event.stopPropagation()}
          onChange={(event) => setTitle(event.target.value)}
          onFocus={(event) => event.currentTarget.select()}
          onBlur={commit}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === "Enter") {
              event.preventDefault();
              commit();
            } else if (event.key === "Escape") {
              event.preventDefault();
              cancelled.current = true;
              setRenaming(false);
            }
          }}
        />
      ) : (
        <span className="row-title">{chat.title}</span>
      )}

      {actions?.meta}

      {chat.unsynced && (
        <button
          className="row-sync"
          title="Not in the cloud"
          aria-label="This chat is not synced to the cloud"
          onClick={(event) => {
            event.stopPropagation();
            actions?.onUnsyncedClick?.();
          }}
        >
          <CloudOff strokeWidth={2} />
        </button>
      )}

      {chat.busy && <span className="row-live live-dot" />}

      {hasMenu ? (
        <DropdownMenu.Root open={menuOpen} onOpenChange={setMenuOpen}>
          {/* The menu is the row's right-click menu. Radix still needs a trigger
              to anchor the popper, so this one is a 1px invisible point at the
              pointer; the row's own contextmenu handler is what opens it. */}
          <DropdownMenu.Trigger asChild>
            <button
              className="row-menu-anchor"
              style={{ left: menuPoint.x, top: menuPoint.y }}
              aria-hidden="true"
              tabIndex={-1}
            />
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content
              className="menu"
              align="start"
              sideOffset={4}
              collisionPadding={10}
              onClick={(event) => event.stopPropagation()}
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                rowRef.current?.focus();
              }}
            >
              {actions?.onTogglePin ? (
                <DropdownMenu.Item
                  className="menu-item"
                  onSelect={() => actions.onTogglePin?.()}
                >
                  {chat.pinned ? <PinOff strokeWidth={1.8} /> : <Pin strokeWidth={1.8} />}
                  {chat.pinned ? "Unpin" : "Pin to top"}
                </DropdownMenu.Item>
              ) : null}
              {actions?.onRename ? (
                <DropdownMenu.Item
                  className="menu-item"
                  onSelect={() => {
                    beginRename();
                  }}
                >
                  <Pencil strokeWidth={1.8} />
                  Rename
                </DropdownMenu.Item>
              ) : null}
              {actions?.extra}
              {actions?.onDelete ? (
                <>
                  <DropdownMenu.Separator className="menu-sep" />
                  <DropdownMenu.Item
                    className="menu-item"
                    data-danger="true"
                    disabled={actions.canDelete === false}
                    title={actions.deleteHint}
                    onSelect={() => actions.onDelete?.()}
                  >
                    <Trash2 strokeWidth={1.8} />
                    Delete
                  </DropdownMenu.Item>
                </>
              ) : null}
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      ) : null}
    </div>
  );
}
