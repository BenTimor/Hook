import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Camera, Image, Paperclip } from "lucide-react";

import { BACK_LAYER, useBackHandler } from "../lib/back";

export type PhotoSource = "camera" | "photos";

/** A small action menu anchored to the composer, above the keyboard. */
export function AttachmentMenu({ anchor, onClose, onPick }: {
  anchor: HTMLButtonElement;
  onClose: () => void;
  onPick: (source: PhotoSource) => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: 12, top: 0, maxHeight: 240 });
  useBackHandler(BACK_LAYER.sheet, true, onClose);

  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    const place = () => {
      const panel = menu.current;
      if (!panel || !anchor.isConnected) return;
      const rect = anchor.getBoundingClientRect();
      const top = viewport?.offsetTop ?? 0;
      const left = viewport?.offsetLeft ?? 0;
      const width = viewport?.width ?? window.innerWidth;
      const maxHeight = Math.max(0, rect.top - top - 22);
      setPosition({
        left: Math.max(left + 12, Math.min(rect.left - 6, left + width - panel.offsetWidth - 12)),
        top: Math.max(top + 12, rect.top - Math.min(panel.scrollHeight, maxHeight) - 10),
        maxHeight,
      });
    };
    place();
    menu.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    // The keyboard closing moves the composer; follow its final position too.
    const observer = new ResizeObserver(place);
    observer.observe(anchor);
    observer.observe(document.documentElement);
    window.addEventListener("resize", place);
    viewport?.addEventListener("resize", place);
    viewport?.addEventListener("scroll", place);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      viewport?.removeEventListener("resize", place);
      viewport?.removeEventListener("scroll", place);
    };
  }, [anchor]);

  const close = () => {
    onClose();
    anchor.focus({ preventScroll: true });
  };

  return createPortal(
    <div className="attachment-backdrop" onPointerDown={(event) => {
      if (event.target === event.currentTarget) { event.preventDefault(); close(); }
    }}>
      <div ref={menu} className="attachment-menu" role="menu" aria-label="Add to chat"
        style={position} onKeyDown={(event) => {
          if (event.key === "Escape") { event.preventDefault(); close(); return; }
          const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
          const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
          if (["ArrowDown", "ArrowUp", "Home", "End", "Tab"].includes(event.key)) {
            event.preventDefault();
            const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
              : (index + (event.key === "ArrowUp" || (event.key === "Tab" && event.shiftKey) ? -1 : 1) + buttons.length) % buttons.length;
            buttons[next]?.focus();
          }
        }}>
        <button role="menuitem" onClick={() => onPick("camera")}><span className="attachment-icon"><Camera /></span>Camera</button>
        <button role="menuitem" onClick={() => onPick("photos")}><span className="attachment-icon"><Image /></span>Photos</button>
        <button role="menuitem" disabled title="File attachments are not available yet."><span className="attachment-icon"><Paperclip /></span>Files<span className="attachment-soon">Soon</span></button>
      </div>
    </div>, document.body,
  );
}
