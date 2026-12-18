import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FileText, FolderClosed, Image } from "lucide-react";

export type AttachChoice = "pictures" | "file" | "folder";

/**
 * What the composer's attach button opens: a picture, or a file or folder the
 * agent should look at.
 *
 * A path is a message's business, not a conversation's — it is drawn above the
 * message it belongs to and clears when that message is sent — so this is the
 * same gesture as attaching a picture, in the same place.
 */
export function AttachmentMenu({
  anchor,
  pictures,
  onClose,
  onChoose,
}: {
  anchor: HTMLButtonElement;
  /** Whether this chat takes pictures, so the menu does not offer one. */
  pictures: boolean;
  onClose: () => void;
  onChoose: (choice: AttachChoice) => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: 12, bottom: 12 });

  // Above the button: the composer sits at the bottom of the window.
  useLayoutEffect(() => {
    const panel = menu.current;
    if (!panel || !anchor.isConnected) return;
    const rect = anchor.getBoundingClientRect();
    const width = panel.offsetWidth;
    setPosition({
      left: Math.max(12, Math.min(rect.left - 6, window.innerWidth - width - 12)),
      bottom: Math.max(12, window.innerHeight - rect.top + 8),
    });
  }, [anchor]);

  useEffect(() => {
    menu.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({
      preventScroll: true,
    });
    const away = (event: PointerEvent) => {
      const target = event.target as Node;
      // The anchor toggles: a pointerdown there closes and its click reopens.
      if (anchor.contains(target)) return;
      if (!menu.current?.contains(target)) close();
    };
    window.addEventListener("pointerdown", away);
    return () => window.removeEventListener("pointerdown", away);
  }, []);

  const close = () => {
    onClose();
    anchor.focus({ preventScroll: true });
  };

  return createPortal(
    <div
      ref={menu}
      className="attach-menu"
      role="menu"
      aria-label="Add to chat"
      style={position}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          close();
          return;
        }
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        const buttons = [
          ...(menu.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []),
        ];
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const step = event.key === "ArrowDown" ? 1 : -1;
        buttons[(index + step + buttons.length) % buttons.length]?.focus();
      }}
    >
      {pictures && (
        <button role="menuitem" onClick={() => onChoose("pictures")}>
          <span className="attach-menu-icon">
            <Image size={15} strokeWidth={1.9} />
          </span>
          Picture
        </button>
      )}
      <button role="menuitem" onClick={() => onChoose("file")}>
        <span className="attach-menu-icon">
          <FileText size={15} strokeWidth={1.9} />
        </span>
        File
      </button>
      <button role="menuitem" onClick={() => onChoose("folder")}>
        <span className="attach-menu-icon">
          <FolderClosed size={15} strokeWidth={1.9} />
        </span>
        Folder
      </button>
    </div>,
    document.body,
  );
}
