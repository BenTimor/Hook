import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import type { DataBlock } from "./blocks.ts";
import type { DataKind } from "./rules.ts";

/**
 * The frame every data block is drawn in: the block's own box, its caption, and
 * the two attributes that say whether it has drawn yet.
 *
 * `data-ready` is what `pdf.ts` waits on before it measures the print copy — a
 * chart has no box to draw into while that copy is `display: none` on screen, so
 * "the export waited for the graph" is a fact this attribute states, not a delay
 * someone guessed.
 */
export function BlockShell({
  block,
  kind,
  className,
  ready,
  children,
}: {
  block: DataBlock;
  kind: DataKind;
  className: string;
  ready: boolean;
  children: ReactNode;
}) {
  return (
    <figure className={className} data-block={kind} data-ready={ready ? "true" : "false"}>
      {block.caption ? <figcaption className="hook-block-caption">{block.caption}</figcaption> : <></>}
      {children}
    </figure>
  );
}

/**
 * A box that measures itself: a callback ref, and the element once it exists.
 *
 * A callback ref, not `useRef` plus an effect, because the box is not always
 * there on the first render: a reply arrives a few characters at a time, and a
 * chart whose table is not finished yet draws its "this could not be read" box
 * instead — which has no measuring div in it at all. With a plain ref the
 * effect had already run, the element never appeared, and the chart was never
 * told the width it had: the reply ended with a blank 300x150 canvas.
 */
export function useElement<T extends HTMLElement>(): [(node: T | null) => void, T | null] {
  const [element, setElement] = useState<T | null>(null);
  const attach = useCallback((node: T | null) => setElement(node), []);
  return [attach, element];
}

/**
 * The width a block has been given, in pixels: 0 until it has been measured once.
 *
 * A drawing that scales its text with its `viewBox` ends up with 6px labels in
 * the dock beside 13px ones on a page. So the drawing is built in pixels for the
 * width it actually has — which means it must be measured, and which means a
 * block laid out off screen for a PDF measures the print copy's width, not the
 * window's.
 *
 * **The last real width is kept, not forgotten.** A block never goes back to
 * zero once it has been drawn: the export lays the print copy out, the drawings
 * appear, and then the copy is hidden again before WebView2 prints it — and a
 * width of 0 at that moment unmounted every SVG, so the page printed without the
 * diagram while the chart, whose canvas keeps its pixels, still printed. A
 * hidden drawing is still the right drawing; it is a *different* width that
 * wants a new one.
 */
export function useMeasuredWidth(element: HTMLElement | null): number {
  const [width, setWidth] = useState(0);
  const last = useRef(0);
  useEffect(() => {
    if (!element) return;
    const read = () => {
      const next = Math.round(element.getBoundingClientRect().width);
      if (next > 0) last.current = next;
      setWidth((current) => (current === last.current ? current : last.current));
    };
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return width;
}
