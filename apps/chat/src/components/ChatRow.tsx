import { useRef, useState } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  CloudOff,
  FolderOpen,
  FolderInput,
  Pencil,
  Pin,
  PinOff,
  SquareTerminal,
  Trash2,
} from "lucide-react";

import { Dialog } from "@hook/ui";

import { api } from "../lib/bridge";
import type { ChatMeta } from "../lib/types";
import { isCodingChat } from "../lib/utils";
import { useChatStore } from "../store/useChatStore";

interface Props {
  chat: ChatMeta;
  active: boolean;
  streaming: boolean;
}

export function ChatRow({ chat, active, streaming }: Props) {
  const select = useChatStore((s) => s.select);
  const rename = useChatStore((s) => s.rename);
  const togglePin = useChatStore((s) => s.togglePin);
  const remove = useChatStore((s) => s.remove);
  const changeCodingFolder = useChatStore((s) => s.changeCodingFolder);
  const openSettings = useChatStore((s) => s.openSettings);
  const sync = useChatStore((s) => s.sync);
  const devices = useChatStore((s) => s.devices?.devices);

  const coding = isCodingChat(chat);
  const known = devices?.find((device) => device.id === chat.deviceId);
  const machine = chat.remote
    ? known?.name ?? chat.deviceName ?? "another machine"
    : null;
  // A remote conversation is deleted where it lives, so the host has to be
  // running. Until that is known (the device list has not arrived) the item
  // stays enabled and the command says what is wrong.
  const hostOnline = chat.remote ? (known?.hostOnline ?? true) : true;
  // A coding chat is local by design (its folder and engine live on this
  // computer), so the cloud mark is about ordinary conversations only. When
  // sync is off, every one of them stays here until the account allows it.
  const unsynced = !coding && Boolean(sync && !sync.enabled);

  const [renaming, setRenaming] = useState(false);
  const [title, setTitle] = useState(chat.title);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPoint, setMenuPoint] = useState({ x: 0, y: 0 });
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const cancelled = useRef(false);
  const rowRef = useRef<HTMLDivElement>(null);

  const openMenuAt = (point: { x: number; y: number }) => {
    setMenuPoint(point);
    setMenuOpen(true);
  };

  const beginRename = () => {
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
    if (clean && clean !== chat.title) void rename(chat.id, clean);
  };

  return (
    <div
      ref={rowRef}
      className="row"
      role="button"
      tabIndex={0}
      data-active={active}
      onClick={() => void select(chat.id)}
      onDoubleClick={beginRename}
      onContextMenu={(event) => {
        if ((event.target as HTMLElement).closest("input")) return;
        event.preventDefault();
        event.stopPropagation();
        openMenuAt({ x: event.clientX, y: event.clientY });
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          void select(chat.id);
        } else if (
          event.key === "ContextMenu" ||
          (event.shiftKey && event.key === "F10")
        ) {
          event.preventDefault();
          const rect = event.currentTarget.getBoundingClientRect();
          openMenuAt({ x: rect.left + 24, y: rect.top + rect.height / 2 });
        }
      }}
    >
      {chat.pinned && <Pin className="row-pin" strokeWidth={2} />}
      {coding && (
        <span
          className="row-badge"
          title={
            machine
              ? `Coding agent on ${machine}`
              : `Coding agent — ${chat.projectPath ?? ""}`
          }
        >
          <SquareTerminal strokeWidth={2} />
        </span>
      )}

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

      {machine && (
        <span className="row-device" title={`Lives on ${machine}`}>
          {machine}
        </span>
      )}

      {unsynced && (
        <button
          className="row-sync"
          title={
            sync?.reason === "free"
              ? "Not in the cloud — cloud sync is part of a paid plan. Click to see plans."
              : sync?.reason === "off"
                ? "Not in the cloud — cloud sync is off. Click to turn it on in Settings → Advanced."
                : "Not in the cloud — this build has no account sync."
          }
          aria-label="This chat is not synced to the cloud"
          onClick={(event) => {
            event.stopPropagation();
            void openSettings();
          }}
        >
          <CloudOff strokeWidth={2} />
        </button>
      )}

      {streaming && <span className="row-live live-dot" />}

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
            <DropdownMenu.Item className="menu-item" onSelect={() => void togglePin(chat.id)}>
              {chat.pinned ? <PinOff strokeWidth={1.8} /> : <Pin strokeWidth={1.8} />}
              {chat.pinned ? "Unpin" : "Pin to top"}
            </DropdownMenu.Item>
            <DropdownMenu.Item
              className="menu-item"
              onSelect={() => {
                beginRename();
              }}
            >
              <Pencil strokeWidth={1.8} />
              Rename
            </DropdownMenu.Item>
            {coding && !chat.remote && (
              <>
                <DropdownMenu.Item
                  className="menu-item"
                  onSelect={() => void changeCodingFolder(chat.id)}
                >
                  <FolderInput strokeWidth={1.8} />
                  Change folder…
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  className="menu-item"
                  onSelect={() => {
                    if (chat.projectPath) void api.openPath(chat.projectPath);
                  }}
                >
                  <FolderOpen strokeWidth={1.8} />
                  Open folder
                </DropdownMenu.Item>
              </>
            )}
            {chat.remote ? (
              <DropdownMenu.Item className="menu-item" disabled>
                <SquareTerminal strokeWidth={1.8} />
                Lives on {machine}
              </DropdownMenu.Item>
            ) : null}
            <DropdownMenu.Separator className="menu-sep" />
            <DropdownMenu.Item
              className="menu-item"
              data-danger="true"
              disabled={!hostOnline}
              title={
                hostOnline
                  ? undefined
                  : `Start Hook on ${machine} to delete it there.`
              }
              onSelect={() => {
                // A local chat keeps a copy in the trash, so its toast can
                // offer Undo. A remote one is gone from the machine that owns
                // it, and there is nothing here to restore: ask first.
                if (chat.remote) {
                  setConfirmingDelete(true);
                  return;
                }
                void remove(chat.id);
              }}
            >
              <Trash2 strokeWidth={1.8} />
              Delete
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>

      <Dialog
        open={confirmingDelete}
        title="Delete this conversation?"
        description={`It lives on ${machine}. The conversation is removed there and here; the folder itself stays on that computer. This cannot be undone.`}
        onClose={() => setConfirmingDelete(false)}
        footer={
          <>
            <button
              className="btn btn-ghost"
              onClick={() => setConfirmingDelete(false)}
            >
              Cancel
            </button>
            <button
              className="btn btn-primary"
              onClick={() => {
                setConfirmingDelete(false);
                void remove(chat.id);
              }}
            >
              Delete on {machine}
            </button>
          </>
        }
      />
    </div>
  );
}
