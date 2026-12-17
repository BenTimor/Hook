/**
 * The desktop window's row: the store's conversation, drawn by the shared shell.
 *
 * Everything a person sees here is `@hook/chat`'s `ChatRow` — the same pin, live
 * dot, cloud mark and right-click menu Hook in a browser tab draws. What is left
 * in this file is the part that belongs to *this* product: which store actions a
 * verb calls, the two legacy coding-chat menu items, and the dialog a remote
 * conversation asks for before it is deleted on the machine that owns it.
 */

import { useState } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { FolderInput, FolderOpen, SquareTerminal } from "lucide-react";

import { ChatRow as ShellRow } from "@hook/chat";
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
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const coding = isCodingChat(chat);
  const known = devices?.find((device) => device.id === chat.deviceId);
  const machine = chat.remote
    ? (known?.name ?? chat.deviceName ?? "another machine")
    : null;
  // A remote conversation is deleted where it lives, so the host has to be
  // running. Until that is known (the device list has not arrived) the item
  // stays enabled and the command says what is wrong.
  const hostOnline = chat.remote ? (known?.hostOnline ?? true) : true;
  // A coding chat is local by design (its folder and engine live on this
  // computer), so the cloud mark is about ordinary conversations only. When
  // sync is off, every one of them stays here until the account allows it.
  const unsynced = !coding && Boolean(sync && !sync.enabled);

  return (
    <>
      <ShellRow
        chat={{
          id: chat.id,
          title: chat.title,
          updatedAt: chat.updatedAt,
          pinned: chat.pinned,
          busy: streaming,
          unsynced,
        }}
        active={active}
        actions={{
          onSelect: () => void select(chat.id),
          onRename: (title) => void rename(chat.id, title),
          onTogglePin: () => void togglePin(chat.id),
          onDelete: () => {
            // A local chat keeps a copy in the trash, so its toast can offer
            // Undo. A remote one is gone from the machine that owns it, and
            // there is nothing here to restore: ask first.
            if (chat.remote) setConfirmingDelete(true);
            else void remove(chat.id);
          },
          canDelete: hostOnline,
          deleteHint: hostOnline
            ? undefined
            : `Start Hook on ${machine} to delete it there.`,
          onUnsyncedClick: () => void openSettings(),
          badge: coding ? (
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
          ) : null,
          meta: machine ? (
            <span className="row-device" title={`Lives on ${machine}`}>
              {machine}
            </span>
          ) : null,
          extra: (
            <>
              {coding && !chat.remote ? (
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
              ) : null}
            </>
          ),
        }}
      />

      <Dialog
        open={confirmingDelete}
        title="Delete this conversation?"
        description={`It lives on ${machine}. The conversation is removed there and here; the folder itself stays on that computer. This cannot be undone.`}
        onClose={() => setConfirmingDelete(false)}
        footer={
          <>
            <button className="btn btn-ghost" onClick={() => setConfirmingDelete(false)}>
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
    </>
  );
}
