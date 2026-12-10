import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
} from "react";
import { ChatDock } from "@hook/chat";
import {
  chatDockWidth,
  CHAT_DRAWER_BREAKPOINT,
  DEFAULT_CHAT_WIDTH,
  MAX_CHAT_WIDTH,
  MIN_CHAT_WIDTH,
} from "../lib/chatDockLayout";

const WIDTH_KEY = "hook.workspace.chat-width";

/** Workspace owns the split; the shared chat keeps its conversation mounted. */
export function WorkspaceChatDock(props: ComponentProps<typeof ChatDock>) {
  const panel = useRef<HTMLDivElement>(null);
  const [preferred, setPreferred] = useState(() => {
    try {
      const saved = Number(localStorage.getItem(WIDTH_KEY));
      return saved >= MIN_CHAT_WIDTH && saved <= MAX_CHAT_WIDTH
        ? saved
        : DEFAULT_CHAT_WIDTH;
    } catch {
      return DEFAULT_CHAT_WIDTH;
    }
  });
  const [available, setAvailable] = useState(0);
  const [resizing, setResizing] = useState(false);
  const drag = useRef<{
    pointerId: number;
    x: number;
    width: number;
    rtl: boolean;
    previous: number;
  } | null>(null);
  const width = chatDockWidth(preferred, available);
  const maximum = chatDockWidth(MAX_CHAT_WIDTH, available);

  useEffect(() => {
    const workbench = panel.current?.parentElement;
    if (!workbench) return;
    const measure = () => setAvailable(workbench.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(workbench);
    return () => observer.disconnect();
  }, []);

  const remember = (value: number) => {
    const next = chatDockWidth(value, available);
    setPreferred(next);
    try {
      localStorage.setItem(WIDTH_KEY, String(next));
    } catch {
      /* Resizing still works without device storage. */
    }
  };

  useEffect(() => {
    if (props.open && available > CHAT_DRAWER_BREAKPOINT) return;
    drag.current = null;
    setResizing(false);
  }, [props.open, available]);

  return (
    <div
      ref={panel}
      id="workspace-hook-chat"
      className="ws-chat-panel"
      hidden={!props.open}
      data-resizing={resizing || undefined}
      style={{ "--ws-chat-width": `${width}px` } as CSSProperties}
    >
      <div
        role="separator"
        aria-label="Resize Hook chat"
        aria-orientation="vertical"
        aria-controls="workspace-hook-chat"
        aria-valuemin={MIN_CHAT_WIDTH}
        aria-valuemax={Math.max(MIN_CHAT_WIDTH, maximum)}
        aria-valuenow={Math.round(width)}
        tabIndex={0}
        className="ws-chat-resize"
        title="Drag to resize · Arrow keys to adjust · Double-click to reset"
        onPointerDown={(event) => {
          if (event.button !== 0 || available <= CHAT_DRAWER_BREAKPOINT) return;
          event.preventDefault();
          event.currentTarget.focus();
          drag.current = {
            pointerId: event.pointerId,
            x: event.clientX,
            width,
            rtl: getComputedStyle(panel.current!).direction === "rtl",
            previous: preferred,
          };
          event.currentTarget.setPointerCapture(event.pointerId);
          setResizing(true);
        }}
        onPointerMove={(event) => {
          const start = drag.current;
          if (!start || start.pointerId !== event.pointerId) return;
          setPreferred(
            chatDockWidth(
              start.width + (event.clientX - start.x) * (start.rtl ? 1 : -1),
              available,
            ),
          );
        }}
        onPointerUp={(event) => {
          const start = drag.current;
          if (start?.pointerId !== event.pointerId) return;
          drag.current = null;
          remember(
            start.width + (event.clientX - start.x) * (start.rtl ? 1 : -1),
          );
          setResizing(false);
          event.currentTarget.releasePointerCapture(event.pointerId);
        }}
        onPointerCancel={() => {
          if (drag.current) setPreferred(drag.current.previous);
          drag.current = null;
          setResizing(false);
        }}
        onLostPointerCapture={() => {
          drag.current = null;
          setResizing(false);
        }}
        onDoubleClick={() => remember(DEFAULT_CHAT_WIDTH)}
        onKeyDown={(event) => {
          const rtl = getComputedStyle(panel.current!).direction === "rtl";
          if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
            event.preventDefault();
            remember(
              width +
                (event.key === "ArrowLeft" ? 1 : -1) *
                  (rtl ? -1 : 1) *
                  (event.shiftKey ? 8 : 32),
            );
          } else if (event.key === "Home" || event.key === "End") {
            event.preventDefault();
            remember(event.key === "Home" ? MIN_CHAT_WIDTH : maximum);
          }
        }}
      >
        <span />
      </div>
      <ChatDock {...props} />
    </div>
  );
}
