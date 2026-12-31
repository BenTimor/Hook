import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type CSSProperties, type Ref } from "react";
import { createPortal } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { Dialog, TextFieldDialog } from "@hook/ui";
import {
  MARK_FORMATS,
  activeFormats,
  applyRule,
  automaticTextDirection,
  documentDirection,
  documentLayout,
  documentPages,
  enterHeading,
  enterInline,
  formatAssist,
  insertPageBreak,
  insertPageBreaks,
  imageWidthTitle,
  isPageBreakLine,
  linkAt,
  pageBreakLayout,
  pageBreakLine,
  livePreview,
  nativePointerSelection,
  pageMetrics,
  parseImageWidth,
  parsePageSelection,
  readDocumentMeta,
  renderMath,
  ruleFor,
  ruleFormat,
  setAlignment,
  setBlockDirection,
  setDocumentLayout,
  setDocumentPages,
  setPageLayouts,
  toggleDirection,
  toggleInline,
  toggleLinePrefix,
  wrapBlock,
  type InlineFormat,
  type LinePrefix,
  type PageOrientation,
  type PageLayoutStart,
  type PageSize,
  type Rule,
  type TextDirection,
  type WritableAlign,
} from "@hook/markdown";
import {
  Annotation,
  Compartment,
  EditorState,
  RangeSetBuilder,
  StateField,
  Transaction,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  WidgetType,
  drawSelection,
  hoverTooltip,
  keymap,
  placeholder,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import { history, historyKeymap, indentWithTab, defaultKeymap, undo, redo } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { ArrowLeftRight, AlignCenter, AlignJustify, AlignLeft, AlignRight, Bold, Italic, Underline, Highlighter, Heading1, Heading2, Heading3, Info, Link, List, ListOrdered, ListTodo, Quote, Code, CodeXml, Strikethrough, Minus, Table2, Undo2, Redo2, ALargeSmall, ImagePlus, SeparatorHorizontal, RectangleHorizontal, RectangleVertical, RemoveFormatting } from "lucide-react";

import { openExternal } from "../lib/bridge";
import { documentImageSource, embedDocumentImage, prepareDocumentImage } from "../lib/documentImages";
import { measure, pageBreaks, pageLayoutOf, pageOf, pagedEditor } from "../lib/paged";
import { DataBlockView, cachedPicture, ensurePictures, pictureRef, pictureRefFor, rememberPicture, type DataBlock } from "@hook/markdown";
import { isTauri } from "@hook/ui";
import { pictureUpload } from "../lib/bridge";
import { documentTextChange } from "../lib/documentUpdates";

/**
 * The document editor.
 *
 * The Markdown buffer is the document — there is no rich-text representation to
 * convert to and from, so what an agent writes is exactly what a person sees.
 * "Live preview" is a layer of decorations over that buffer: headings, bold,
 * inline code and links are styled, with their markup hidden in the formatted
 * editor. Source mode removes the layer; the text is untouched.
 *
 * **The model is "markers hidden", not "markers shown".** The formatted view
 * hides the markers of every construct the buffer really holds, the way a word
 * processor does; it never writes a partial marker (an empty `****`, a lone
 * `-`). A format with no selection arms the format for the next typed text, and
 * pressing it again finishes that run instead of taking the words already
 * written out of it; a selection applies or removes the whole construct. Each
 * edit is one transaction. Source mode is the deliberate exception, where the
 * raw Markdown is the text on screen.
 */

export interface DocumentEditorHandle {
  /** The buffer as it is right now, unsaved edits included. */
  markdown: () => string;
  /** Includes the debounce and an in-flight save, before React has rendered. */
  isDirty: () => boolean;
  /** A deliberate conflict resolution must not leave the old debounce running. */
  cancelPendingSave: () => void;
  /**
   * The buffer as a read view or a PDF should cut it: every automatic page
   * start becomes a `::pagebreak` in the copy, so the export breaks where the
   * screen does instead of paginating the read view's different layout. The
   * editor's own text is untouched.
   */
  printMarkdown: () => string;
  /** How many pages the editor has measured, or 1 for one scrolling column. */
  pageCount: () => number;
  /**
   * Lay the document out as pages on this paper, or back into one column. It is
   * an edit like any other — the metadata line — so it saves itself.
   */
  setPages: (size: PageSize | null) => void;
  /** Turn every sheet the same way; per-page breaks are made to follow it. */
  setLayout: (layout: PageOrientation) => void;
  /**
   * Remember the document point under a viewport point, so the next zoom
   * change can keep that point under the cursor instead of jumping away.
   */
  rememberZoomPoint: (x: number, y: number) => void;
}

const MAX_MARKDOWN_BYTES = 512 * 1024;

function transferredImages(transfer: DataTransfer | null | undefined): File[] {
  if (!transfer) return [];
  const files = Array.from(transfer.files).filter((file) => file.type.startsWith("image/"));
  if (files.length) return files;
  return Array.from(transfer.items)
    .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
}

function imageMarkdown(source: string, description: string, width?: number | null): string {
  const alt = (description || "Image").replace(/[\r\n]/g, " ").replace(/[\\\[\]]/g, "\\$&");
  const destination = source.replace(/\(/g, "%28").replace(/\)/g, "%29");
  const title = width ? ` "${imageWidthTitle(width)}"` : "";
  return `![${alt}](${destination}${title})`;
}

function imageSizeError() {
  return new Error("These images would exceed the 512 KB text limit. Try smaller files or use links.");
}

export function DocumentEditor({
  ref,
  document,
  raw,
  readOnly,
  forceSave = 0,
  onChange,
  onSave,
  onPages,
  compact = false,
  minimal = false,
  zoom = 1,
}: {
  /** Reaches the buffer for a copy nothing else can take: "Export as PDF". */
  ref?: Ref<DocumentEditorHandle>;
  /** The document; `projectId` is what a new picture is uploaded into. */
  document: { id: string; projectId?: string; markdown?: string };
  raw: boolean;
  readOnly: boolean;
  /** Increment to save the current buffer now (used after a conflict choice). */
  forceSave?: number;
  onChange: (dirty: boolean) => void;
  onSave: (markdown: string) => Promise<boolean>;
  /** The paper the document was just laid out as, or null for one column. */
  onPages?: (size: PageSize | null, layout: PageOrientation) => void;
  compact?: boolean;
  /** Bold, italic, underline and direction only: a description, not a page. */
  minimal?: boolean;
  /**
   * The reader's zoom, 1 for 100%. It scales the page and its words (a reader
   * preference of this window), never the Markdown: see `documentZoom.ts`.
   * The compact editors (a task description, a milestone note) leave it at 1.
   */
  zoom?: number;
}) {
  const host = useRef<HTMLDivElement>(null);
  // The document's own text direction, from its `::meta{direction=…}` line: it
  // is part of the Markdown, so it is saved with it and needs no column.
  const [direction, setDirection] = useState<TextDirection>("ltr");
  // The paper it is laid out on, from the same line — `null` is one column.
  const [pages, setPages] = useState<PageSize | null>(null);
  // How the paper is turned everywhere a `::pagebreak` does not say otherwise.
  const [layout, setLayout] = useState<PageOrientation>("portrait");
  const [pageLayout, setPageLayout] = useState<PageOrientation>("portrait");
  const [pageLabel, setPageLabel] = useState("");
  const [layoutMenu, setLayoutMenu] = useState<{ top: number; left: number } | null>(null);
  const [draftLayout, setDraftLayout] = useState<PageOrientation>("portrait");
  const [layoutRange, setLayoutRange] = useState("");
  const [layoutPageCount, setLayoutPageCount] = useState(1);
  const layoutButton = useRef<HTMLButtonElement>(null);
  const layoutPopover = useRef<HTMLFormElement>(null);
  /** The page button belongs to the foot of the document, not the viewport. */
  const [nearEnd, setNearEnd] = useState(false);
  // What the toolbar should draw as pressed, from the caret and any armed
  // format. A string key keeps a keystroke that changes nothing from
  // re-rendering the editor.
  const [active, setActive] = useState("");
  const activeKey = useRef("");
  const [imageOpen, setImageOpen] = useState(false);
  const [imageUrl, setImageUrl] = useState("");
  const [imageAlt, setImageAlt] = useState("");
  const [imageFile, setImageFile] = useState<File | null>(null);
  const [imageError, setImageError] = useState("");
  const [imageBusy, setImageBusy] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState("");
  const [colorMenu, setColorMenu] = useState<{ top: number; left: number } | null>(null);
  const colorButton = useRef<HTMLButtonElement>(null);
  const colorPopover = useRef<HTMLDivElement>(null);
  const [alignMenu, setAlignMenu] = useState<{ top: number; left: number } | null>(null);
  const alignButton = useRef<HTMLButtonElement>(null);
  const alignPopover = useRef<HTMLDivElement>(null);
  const linkSelection = useRef<{ from: number; to: number; label?: string } | null>(null);
  const view = useRef<EditorView | null>(null);
  const pendingImages = useRef<{ editor: EditorView; position: number } | null>(null);
  // The point a zoom change is holding still (`rememberZoomPoint`), and the
  // zoom it is coming from.
  const zoomPoint = useRef<{ pos: number; x: number; y: number; dx: number; dy: number } | null>(null);
  const previousZoom = useRef(zoom);
  const rawCompartment = useRef(new Compartment());
  const pageCompartment = useRef(new Compartment());
  const saveRef = useRef(onSave);
  const changeRef = useRef(onChange);
  const pagesCallback = useRef(onPages);
  const directionRef = useRef(direction);
  const pagesRef = useRef(pages);
  const layoutRef = useRef(layout);
  const rawRef = useRef(raw);
  saveRef.current = onSave;
  changeRef.current = onChange;
  pagesCallback.current = onPages;
  directionRef.current = direction;
  pagesRef.current = pages;
  layoutRef.current = layout;
  rawRef.current = raw;

  // A document swap replaces the whole state; the same document re-rendering
  // must not reset the cursor.
  const documentId = document.id;
  const initial = useRef(document.markdown ?? "");
  const acceptedText = useRef(initial.current);
  const mountedId = useRef(documentId);
  const localDirty = useRef(false);

  // The document as it stands, for a copy taken from outside the editor (the
  // PDF export): the buffer is the document, and it may hold a keystroke the
  // 900 ms save has not sent yet.
  useImperativeHandle(ref, () => ({
    markdown: () => view.current?.state.doc.toString() ?? initial.current,
    isDirty: () => localDirty.current,
    cancelPendingSave: () => {
      if (scheduleTimer.current !== null) window.clearTimeout(scheduleTimer.current);
      scheduleTimer.current = null;
      editVersion.current += 1;
      localDirty.current = false;
    },
    printMarkdown: () => {
      const editor = view.current;
      if (!editor) return initial.current;
      const breaks = editor.state.field(pageBreaks, false);
      if (!breaks?.lines.length) return editor.state.doc.toString();
      const doc = editor.state.doc;
      const starts = breaks.lines.map((from) =>
        from >= doc.length ? doc.lines + 1 : doc.lineAt(from).number,
      );
      return insertPageBreaks(doc.toString(), starts);
    },
    pageCount: () => {
      const breaks = view.current?.state.field(pageBreaks, false);
      return (breaks?.lines.length ?? 0) + 1;
    },
    setPages: (size: PageSize | null) => {
      const editor = view.current;
      if (!editor || editor.state.readOnly) return;
      editor.dispatch(setDocumentPages(editor.state, size));
      editor.focus();
    },
    setLayout: (next: PageOrientation) => {
      const editor = view.current;
      if (!editor || editor.state.readOnly) return;
      editor.dispatch(setDocumentLayout(editor.state, next));
      editor.focus();
    },
    rememberZoomPoint: (x, y) => {
      const editor = view.current;
      if (!editor) return;
      const pos = editor.posAtCoords({ x, y }, false);
      if (pos == null) return;
      const at = editor.coordsAtPos(pos);
      if (!at) return;
      zoomPoint.current = { pos, x, y, dx: x - at.left, dy: y - at.top };
    },
  }), []);

  // Reader zoom: after the new zoom is in the DOM, put the remembered point
  // back under the cursor and let CodeMirror measure the new scale. CodeMirror
  // reports heights and coordinates in the window's pixels, so it has to be
  // told (through its own measure pass) that its CSS scale changed.
  useLayoutEffect(() => {
    const editor = view.current;
    const before = previousZoom.current;
    previousZoom.current = zoom;
    if (!editor || before === zoom) return;
    const point = zoomPoint.current;
    zoomPoint.current = null;
    if (!point) {
      editor.requestMeasure();
      return;
    }
    // Ask for the measure, then read it through coordsAtPos: a scheduled
    // measure is run synchronously there, so the coordinates below are the
    // zoomed ones and the scroll adjustment lands before the frame paints.
    editor.requestMeasure();
    const at = editor.coordsAtPos(point.pos);
    if (!at) return;
    const ratio = zoom / before;
    const targetX = point.x - point.dx * ratio;
    const targetY = point.y - point.dy * ratio;
    editor.scrollDOM.scrollBy({
      left: (at.left - targetX) / zoom,
      top: (at.top - targetY) / zoom,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoom]);

  useEffect(() => {
    const next = document.markdown ?? "";
    const previous = acceptedText.current;
    initial.current = next;
    acceptedText.current = next;
    const instance = view.current;
    if (!instance || mountedId.current !== documentId || localDirty.current || previous === next) return;
    const before = instance.state.doc.toString();
    if (before === next) return;
    instance.dispatch({
      changes: documentTextChange(before, next),
      annotations: [externalChange.of(true), Transaction.addToHistory.of(false)],
    });
  }, [documentId, document.markdown]);
  useEffect(() => {
    if (!colorMenu) return;
    const close = (event: PointerEvent) => {
      if (!colorButton.current?.contains(event.target as Node) && !colorPopover.current?.contains(event.target as Node)) setColorMenu(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") { setColorMenu(null); colorButton.current?.focus(); }
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", escape);
    return () => { window.removeEventListener("pointerdown", close); window.removeEventListener("keydown", escape); };
  }, [colorMenu]);
  useEffect(() => {
    if (!alignMenu) return;
    const close = (event: PointerEvent) => {
      if (!alignButton.current?.contains(event.target as Node) && !alignPopover.current?.contains(event.target as Node)) setAlignMenu(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") { setAlignMenu(null); alignButton.current?.focus(); }
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", escape);
    return () => { window.removeEventListener("pointerdown", close); window.removeEventListener("keydown", escape); };
  }, [alignMenu]);
  useEffect(() => {
    if (!layoutMenu) return;
    const close = (event: PointerEvent) => {
      if (!layoutButton.current?.contains(event.target as Node) && !layoutPopover.current?.contains(event.target as Node)) setLayoutMenu(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") { setLayoutMenu(null); layoutButton.current?.focus(); }
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", escape);
    const resize = () => setLayoutMenu(null);
    window.addEventListener("resize", resize);
    layoutPopover.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", escape);
      window.removeEventListener("resize", resize);
    };
  }, [layoutMenu]);

  /** Save after a pause; the parent owns the revision the write is based on. */
  const scheduleTimer = useRef<number | null>(null);
  const editVersion = useRef(0);
  const schedule = (text: string, immediately = false) => {
    const version = ++editVersion.current;
    if (scheduleTimer.current !== null) window.clearTimeout(scheduleTimer.current);
    if (immediately) {
      void saveRef.current(text).then((saved) => {
        if (saved && version === editVersion.current) {
          localDirty.current = false;
          changeRef.current(false);
        }
      });
      return;
    }
    scheduleTimer.current = window.setTimeout(() => {
      scheduleTimer.current = null;
      void saveRef.current(text).then((saved) => {
        if (saved && version === editVersion.current) {
          localDirty.current = false;
          changeRef.current(false);
        }
      });
    }, 900);
  };

  const refreshActive = (state: EditorState) => {
    const next = [...activeFormats(state)].sort().join(" ");
    if (next === activeKey.current) return;
    activeKey.current = next;
    setActive(next);
  };

  /**
   * Whether the reader is at the foot of the scrolling area. The page button
   * is a "continue at the end" action, so it appears only when the end is in
   * reach; a page halfway up the scroll has no use for it.
   */
  const refreshNearEnd = () => {
    const editor = view.current;
    if (!editor) return;
    const scroller = editor.scrollDOM;
    const remaining = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    setNearEnd(remaining <= 160);
  };

  useEffect(() => {
    if (!host.current) return;
    const setup = readDocumentMeta(initial.current);
    const state = EditorState.create({
      doc: initial.current,
      extensions: [
        history(),
        // A bidi boundary has two visual caret positions for one text offset.
        // Chromium's native caret can choose the opposite side from the one
        // CodeMirror hit-tested. Its built-in layer preserves the association.
        drawSelection(),
        nativePointerSelection(),
        formatAssist(),
        keymap.of([
          { key: "Mod-b", run: (target) => runFormat(target, MARK_FORMATS.bold) },
          { key: "Mod-i", run: (target) => runFormat(target, MARK_FORMATS.italic) },
          { key: "Mod-k", run: (target) => { openLink(target); return true; } },
          { key: "Mod-u", run: (target) => runRuleFormat(target, "underline") },
          { key: "Mod-e", run: (target) => runAlignment(target, "center") },
          { key: "Mod-l", run: (target) => runAlignment(target, "start") },
          { key: "Mod-r", run: (target) => runAlignment(target, "end") },
          { key: "Mod-j", run: (target) => runAlignment(target, "justify") },
          { key: "Mod-Shift-e", run: (target) => runAlignment(target, null) },
          ...defaultKeymap,
          ...historyKeymap,
          indentWithTab,
        ]),
        EditorView.lineWrapping,
        // Read direction from the buffer in the same transaction as a paste,
        // undo or metadata edit, before measuring the new page layout.
        // This is the fallback for neutral/empty paragraphs; line decorations
        // use native `dir="auto"` unless the document declares a direction.
        EditorView.contentAttributes.of((editor) => ({ dir: documentDirection(editor.state) })),
        pageCompartment.current.of(
          pagedExtensions(raw || !setup.pages ? null : setup.pages, setup.layout),
        ),
        EditorView.editable.of(!readOnly),
        EditorState.readOnly.of(readOnly),
        placeholder(readOnly ? "This document is empty." : compact ? "Add a description…" : "Start writing your document…"),
        markdown({ base: markdownLanguage, addKeymap: false }),
        rawCompartment.current.of(raw ? automaticTextDirection() : formattedExtensions),
        EditorView.domEventHandlers({
          mousedown(event, editor) {
            if (event.button !== 0 || editor.state.readOnly ||
                (event.target !== editor.contentDOM && event.target !== editor.scrollDOM)) return false;
            const end = editor.state.doc.length;
            let endsWithTable = false;
            editor.state.field(tablePreview, false)?.between(end, end, (_from, to) => {
              if (to === end) endsWithTable = true;
            });
            const tables = editor.contentDOM.querySelectorAll(".cm-table-preview");
            const lastTable = tables.item(tables.length - 1);
            if (!endsWithTable || !lastTable || event.clientY <= lastTable.getBoundingClientRect().bottom) return false;
            event.preventDefault();
            editor.dispatch({ changes: { from: end, insert: "\n" }, selection: { anchor: end + 1 } });
            editor.focus();
            return true;
          },
        }),
        EditorView.updateListener.of((update: ViewUpdate) => {
          // A dispatch can be an arming effect with no text and no selection,
          // so any transaction refreshes the pressed state — a scroll does not.
          if (update.transactions.length > 0) refreshActive(update.state);
          const pending = pendingImages.current;
          if (update.docChanged && pending?.editor === update.view) {
            pending.position = update.changes.mapPos(pending.position, 1);
          }
          const edited = update.transactions.some((transaction) =>
            transaction.docChanged && !transaction.annotation(externalChange),
          );
          if (edited) {
            localDirty.current = true;
            changeRef.current(true);
            schedule(update.state.doc.toString());
          }
          // An undo, or a paste carrying a metadata line, can change the
          // document's direction under the editor; follow it.
          const next = documentDirection(update.state);
          if (next !== directionRef.current) setDirection(next);
          // The scroller runs the document's way too, not the window's. Only
          // `dir` on the content leaves the scroller left-to-right, its
          // vertical scrollbar on the right, and CodeMirror's drawn caret and
          // selection layer assumes a right-to-left scroller puts that
          // scrollbar on the left: every drawn caret and highlight then sits a
          // scrollbar-width (about 16px) left of its text.
          if (update.view.dom.dir !== next) {
            update.view.dom.dir = next;
            update.view.requestMeasure();
          }
          // The same line says whether it is pages, and on what paper. The
          // layout travels with it, and is independent of pages: a scrolling
          // document can be landscape for its PDF and writing width.
          const nextPages = documentPages(update.state);
          const nextLayout = documentLayout(update.state);
          const layoutChanged = nextLayout !== layoutRef.current;
          if (layoutChanged) {
            layoutRef.current = nextLayout;
            setLayout(nextLayout);
          }
          if (nextPages !== pagesRef.current || layoutChanged) {
            pagesRef.current = nextPages;
            setPages(nextPages);
            setPageLabel("");
            pagesCallback.current?.(nextPages, nextLayout);
          }
          if (pagesRef.current && !rawRef.current) {
            const breaks = update.state.field(pageBreaks, false);
            const at = pageOf(breaks, update.state.selection.main.head);
            const sheet = pageLayoutOf(breaks, update.state.selection.main.head);
            setPageLayout(sheet);
            setPageLabel(`Page ${at.page} of ${at.total} · ${sheet === "landscape" ? "Landscape" : "Portrait"}`);
          } else {
            setPageLayout(nextLayout);
          }
        }),
        EditorView.theme({
          "&": { height: "100%", fontSize: "15px" },
          ".cm-scroller": {
            fontFamily: "var(--font-sans)",
            lineHeight: "1.7",
            padding: "48px 0 56px",
          },
          // A description sits inside a label (`font-weight: 650`), so the
          // content sets its own weight: otherwise every typed word looks
          // bold and the Bold button has nothing to show.
          ".cm-content": {
            padding: "0 24px",
            maxWidth: "760px",
            margin: "0 auto",
            userSelect: "text",
            fontWeight: "400",
          },
          ".cm-line": { padding: "0 4px" },
          "&.cm-focused": { outline: "none" },
          ".cm-cursor": {
            borderLeftColor: "var(--ink)",
            borderLeftWidth: "2px",
          },
          "&.cm-focused .cm-selectionBackground, ::selection": {
            background: "rgba(var(--accent-rgb), 0.28)",
          },
        }),
      ],
    });
    const instance = new EditorView({ state, parent: host.current });
    // The scroller's direction is the document's from the first frame; see the
    // update listener for why it may not stay the window's.
    instance.dom.dir = documentDirection(state);
    view.current = instance;
    mountedId.current = documentId;
    localDirty.current = false;
    acceptedText.current = initial.current;
    refreshActive(state);
    // A document swap brings its own direction with it.
    directionRef.current = documentDirection(state);
    setDirection(directionRef.current);
    pagesRef.current = setup.pages;
    setPages(setup.pages);
    layoutRef.current = setup.layout;
    setLayout(setup.layout);
    setPageLayout(setup.layout);
    const onScroll = () => refreshNearEnd();
    instance.scrollDOM.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    const nearFrame = window.requestAnimationFrame(refreshNearEnd);
    return () => {
      window.cancelAnimationFrame(nearFrame);
      instance.scrollDOM.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      if (compact && scheduleTimer.current !== null) {
        window.clearTimeout(scheduleTimer.current);
        scheduleTimer.current = null;
        void saveRef.current(instance.state.doc.toString());
      }
      instance.destroy();
      view.current = null;
    };
    // A new document must start from a fresh state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [documentId, readOnly]);

  // A development hot update can replace the host while preserving the editor.
  // Move the existing view into the current host so its unsaved buffer survives.
  useEffect(() => {
    const instance = view.current;
    if (instance && host.current && instance.dom.parentElement !== host.current) {
      host.current.appendChild(instance.dom);
      instance.requestMeasure();
    }
  });

  // "Keep mine" after a conflict: save the buffer again against the revision
  // the server just handed back.
  useEffect(() => {
    if (!forceSave) return;
    const instance = view.current;
    if (instance) schedule(instance.state.doc.toString(), true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [forceSave]);

  // Toggling raw mode swaps only the decoration layer.
  useEffect(() => {
    const instance = view.current;
    if (!instance) return;
    instance.dispatch({
      effects: rawCompartment.current.reconfigure(raw ? automaticTextDirection() : formattedExtensions),
    });
  }, [raw]);

  // Turning pages on or off replaces the paper under the document: the bands
  // between pages, the page's own measure, and the measurement that puts one
  // where the last page filled up. The text is not touched — and the source
  // view is the text, so it has no paper under it at all.
  useEffect(() => {
    const instance = view.current;
    if (!instance) return;
    // Metadata edits update React from the view's update listener. Apply the
    // resulting configuration after that transaction has finished.
    const timer = window.setTimeout(() => {
      instance.dispatch({
        effects: pageCompartment.current.reconfigure(pagedExtensions(raw ? null : pages, layout)),
      });
      if (raw) setPageLabel("");
      refreshNearEnd();
    }, 0);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pages, layout, raw]);

  // Page bands change the scroll height without a scroll event. The label is
  // refreshed by every measurement, so it is also the cue to ask again whether
  // the bottom is now in reach.
  useEffect(() => {
    const frame = window.requestAnimationFrame(refreshNearEnd);
    return () => window.cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageLabel]);

  const openLink = (editor: EditorView) => {
    if (editor.state.readOnly) return;
    const { from, to } = editor.state.selection.main;
    const line = editor.state.doc.lineAt(from);
    const nested = /\[\[([^\]]+)\]\(([^)]*)\)\]\(([^)]*)\)/g;
    const links = /\[([^\[\]]+)\]\(([^)]*)\)/g;
    const match = [...line.text.matchAll(nested), ...line.text.matchAll(links)].find((item) => {
      const start = line.from + item.index!;
      return from >= start && to <= start + item[0].length;
    });
    if (match) {
      const start = line.from + match.index!;
      linkSelection.current = { from: start, to: start + match[0].length, label: match[1] };
      setLinkUrl(match[2] === "url" ? "" : match[2]);
    } else {
      linkSelection.current = { from, to };
      setLinkUrl("");
    }
    setLinkOpen(true);
  };

  const tools: {
    label: string;
    Icon: typeof Undo2;
    /** The `activeFormats` key this button draws as pressed. */
    format?: string;
    run: (editor: EditorView) => boolean;
  }[] = [
    { label: "Undo", Icon: Undo2, run: undo },
    { label: "Redo", Icon: Redo2, run: redo },
    { label: "Heading 1", Icon: Heading1, format: "heading1", run: runLine("heading1") },
    { label: "Heading 2", Icon: Heading2, format: "heading2", run: runLine("heading2") },
    { label: "Heading 3", Icon: Heading3, format: "heading3", run: runLine("heading3") },
    { label: "Bold", Icon: Bold, format: "bold", run: (editor) => runFormat(editor, MARK_FORMATS.bold) },
    { label: "Italic", Icon: Italic, format: "italic", run: (editor) => runFormat(editor, MARK_FORMATS.italic) },
    { label: "Underline", Icon: Underline, format: "underline", run: (editor) => runRuleFormat(editor, "underline") },
    { label: "Highlight", Icon: Highlighter, format: "mark", run: (editor) => runRuleFormat(editor, "mark") },
    { label: "Strikethrough", Icon: Strikethrough, format: "strike", run: (editor) => runFormat(editor, MARK_FORMATS.strike) },
    { label: "Link", Icon: Link, format: "link", run: (editor: EditorView) => { openLink(editor); return true; } },
    { label: "Bulleted list", Icon: List, format: "bullet", run: runLine("bullet") },
    { label: "Numbered list", Icon: ListOrdered, format: "number", run: runLine("number") },
    { label: "Checklist", Icon: ListTodo, format: "check", run: runLine("check") },
    { label: "Quote", Icon: Quote, format: "quote", run: runLine("quote") },
    { label: "Inline code", Icon: Code, format: "code", run: (editor) => runFormat(editor, MARK_FORMATS.code) },
    { label: "Code block", Icon: CodeXml, run: insertCodeBlock },
    { label: "Divider", Icon: Minus, run: (editor: EditorView) => insertBlock(editor, "---") },
    { label: "Page break", Icon: SeparatorHorizontal, run: (editor: EditorView) => { editor.dispatch(insertPageBreak(editor.state)); return true; } },
    { label: "Table", Icon: Table2, run: (editor: EditorView) => insertBlock(editor, "| Column 1 | Column 2 |\n| --- | --- |\n|  |  |") },
    { label: "Callout", Icon: Info, run: insertCallout },
  ];
  const addImages = async (editor: EditorView, position: number, files: File[], url = "", alt = "", fromDialog = false) => {
    if (editor.state.readOnly || pendingImages.current?.editor === editor) return;
    const pending = { editor, position };
    pendingImages.current = pending;
    setImageError("");
    setImageBusy(true);
    try {
      const blocks: string[] = [];
      if (files.length) {
        // A picture goes to the document's project and the Markdown keeps its
        // id, so the text stays text and the picture is one picture everywhere.
        // Without a project (a build with no account) the old inline data URL
        // is still the only place to put it.
        const projectId = document.projectId;
        let embeddedLength = 0;
        for (const file of files) {
          let source: string;
          if (projectId && isTauri()) {
            const dataUrl = await prepareDocumentImage(file);
            if (view.current !== editor) return;
            try {
              const picture = await pictureUpload(projectId, dataUrl);
              // The widget draws it on the next frame: the bytes are already in
              // this window, so there is nothing to fetch by id.
              rememberPicture(picture.id, dataUrl);
              source = pictureRefFor(picture.id);
            } catch {
              // No picture store to put it in — an account service older than
              // this app, or no connection. The document keeps the picture the
              // way it always did rather than refusing to add it, and the next
              // add against a current service writes an id again.
              source = await embedDocumentImage(file);
              if (view.current !== editor) return;
              embeddedLength += source.length;
              if (embeddedLength > MAX_MARKDOWN_BYTES) throw imageSizeError();
            }
          } else {
            source = await embedDocumentImage(file);
            if (view.current !== editor) return;
            embeddedLength += source.length;
            if (embeddedLength > MAX_MARKDOWN_BYTES) throw imageSizeError();
          }
          blocks.push(imageMarkdown(source, alt || file.name));
        }
      } else {
        const source = documentImageSource(url.trim());
        if (!source || !/^https?:/i.test(source)) {
          throw new Error("Enter a full image URL starting with https:// or http://.");
        }
        blocks.push(imageMarkdown(source, alt));
      }
      const { state } = editor;
      let pos = state.doc.lineAt(pending.position).to;
      state.field(tablePreview, false)?.between(pos, pos, (_from, to) => {
        pos = Math.max(pos, to);
      });
      const insert = `${pos ? "\n\n" : ""}${blocks.join("\n\n")}\n\n`;
      if (new TextEncoder().encode(insert).length + new TextEncoder().encode(state.doc.toString()).length > MAX_MARKDOWN_BYTES) {
        throw imageSizeError();
      }
      editor.dispatch({ changes: { from: pos, insert }, selection: { anchor: pos + insert.length } });
      if (fromDialog) {
        setImageOpen(false);
        requestAnimationFrame(() => { if (view.current === editor) editor.focus(); });
      }
    } catch (error) {
      if (view.current === editor) setImageError(error instanceof Error ? error.message : "Could not add the image.");
    } finally {
      if (pendingImages.current === pending) {
        pendingImages.current = null;
        setImageBusy(false);
      }
    }
  };

  /**
   * Add a sheet after the last one. The marker is the whole edit — nothing
   * visible is written — and the caret lands on the new page before the editor
   * scrolls it into view. If a final marker already opened an empty page, the
   * button brings the caret to that page instead of writing a second marker the
   * layout would not make into a third sheet.
   */
  const createPage = (orientation: PageOrientation = layoutRef.current) => {
    const editor = view.current;
    if (!editor || editor.state.readOnly) return;
    const { state } = editor;
    const doc = state.doc;
    let last = doc.lines;
    while (last > 1 && !doc.line(last).text.trim()) last -= 1;
    const emptyPage = isPageBreakLine(doc.line(last).text);
    const marker = pageBreakLine(orientation);
    const insert = emptyPage ? "" : doc.length ? `\n\n${marker}\n\n` : `${marker}\n\n`;
    const changes: { from: number; to?: number; insert: string }[] = [];
    if (emptyPage) {
      const line = doc.line(last);
      if ((pageBreakLayout(line.text) ?? layoutRef.current) !== orientation) {
        changes.push({ from: line.from, to: line.to, insert: marker });
      }
    } else if (insert) {
      changes.push({ from: doc.length, insert });
    }
    const changeSet = state.changes(changes);
    editor.dispatch({
      changes: changeSet,
      selection: { anchor: changeSet.mapPos(doc.length, 1) },
      scrollIntoView: true,
    });
    editor.focus();
  };

  /** Read page numbers before changing widths, so a range is one atomic edit. */
  const measuredPages = (): PageLayoutStart[] => {
    const editor = view.current;
    if (!editor) return [{ from: 0, layout: layoutRef.current }];
    const { state } = editor;
    const breaks = state.field(pageBreaks, false);
    if (!breaks) return [{ from: 0, layout: documentLayout(state) }];
    const size = pagesRef.current ?? "a4";
    const current = pageMetrics(size, layoutRef.current);
    const paper = {
      size,
      orientation: layoutRef.current,
      contentHeightPx: current.contentHeightPx,
      marginPx: current.marginBlockPx,
      seamPx: current.seamPx,
      bandPx: current.bandPx,
    };
    const scale =
      Number.parseFloat(getComputedStyle(editor.dom).getPropertyValue("--page-scale")) || 1;
    const fresh = measure(editor, breaks, paper, scale);
    return [0, ...fresh.lines].map((from, index) => ({
      from,
      layout: fresh.layouts[index] ?? layoutRef.current,
    }));
  };

  const enteredLayoutRange = Boolean(layoutRange.trim());
  const layoutSelection = enteredLayoutRange ? parsePageSelection(layoutRange, layoutPageCount) : null;
  const layoutError = layoutSelection?.error ?? null;
  const applyLayoutLabel = !enteredLayoutRange
    ? "Apply to all pages"
    : layoutSelection?.pages.length === 1
      ? `Apply to page ${layoutSelection.pages[0]}`
      : layoutSelection?.pages.length
        ? `Apply to ${layoutSelection.pages.length} pages`
        : "Apply";

  const applyPageLayout = () => {
    const editor = view.current;
    if (!editor || editor.state.readOnly) return;
    const starts = measuredPages();
    const selection = enteredLayoutRange ? parsePageSelection(layoutRange, starts.length) : null;
    if (selection?.error) { setLayoutPageCount(starts.length); return; }
    editor.dispatch(selection
      ? setPageLayouts(editor.state, draftLayout, selection.pages, starts)
      : setDocumentLayout(editor.state, draftLayout));
    setLayoutMenu(null);
    editor.focus();
  };

  // A description is not a document: it keeps the four formats it needs, and
  // nothing that would ask a reader of the milestone to think in pages, lists,
  // colours or callouts.
  const described = tools.filter((tool) =>
    ["Bold", "Italic", "Underline"].includes(tool.label),
  );
  const shown = minimal
    ? described
    : compact
      ? tools.filter((tool) => tool.label !== "Page break")
      : tools;
  const pressed = new Set(active.split(" ").filter(Boolean));

  const physical = direction === "rtl" ? { start: "right", end: "left" } : { start: "left", end: "right" };
  const alignOptions: { value: WritableAlign; label: string; Icon: typeof AlignLeft }[] = [
    { value: "start", label: `Start (${physical.start})`, Icon: physical.start === "right" ? AlignRight : AlignLeft },
    { value: "center", label: "Center", Icon: AlignCenter },
    { value: "end", label: `End (${physical.end})`, Icon: physical.end === "right" ? AlignRight : AlignLeft },
    { value: "justify", label: "Justify", Icon: AlignJustify },
  ];
  const activeAlign = alignOptions.find((option) => pressed.has(`align-${option.value}`))?.value;

  const changeAlignment = (value: WritableAlign | null) => {
    const editor = view.current;
    if (!editor || editor.state.readOnly) return;
    editor.dispatch(setAlignment(editor.state, value));
    editor.focus();
    setAlignMenu(null);
  };

  return (
    <div className={`ws-editor-shell${compact ? " ws-editor-compact" : ""}${minimal ? " ws-editor-minimal" : ""}`}>
      <div className="ws-editor-toolbar" role="toolbar" aria-label="Document formatting">
        <div className="ws-editor-format-tools">
        {shown.map(({ label, Icon, format, run }) => (
          <button key={label} className={`ws-editor-tool${format && pressed.has(format) ? " is-active" : ""}`} type="button" title={label} aria-label={label} aria-pressed={format ? pressed.has(format) : undefined} disabled={readOnly}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => { if (view.current) { run(view.current); if (label !== "Link") view.current.focus(); } }}>
            <Icon aria-hidden="true" />
          </button>
        ))}
        {minimal ? (
          (["rtl", "ltr"] as const).map((value) => (
            <button
              key={value}
              type="button"
              className={`ws-editor-tool ws-editor-direction${pressed.has(`dir-${value}`) ? " is-active" : ""}`}
              aria-label={`${value.toUpperCase()} direction`}
              title={
                value === "rtl"
                  ? "Right to left · select a paragraph to keep the page left to right"
                  : "Left to right · select a paragraph to keep a Hebrew page left to right"
              }
              aria-pressed={pressed.has(`dir-${value}`)}
              disabled={readOnly}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                const editor = view.current;
                if (!editor) return;
                editor.dispatch(setBlockDirection(editor.state, value));
                editor.focus();
              }}
            >
              <span dir="ltr">{value.toUpperCase()}</span>
            </button>
          ))
        ) : !compact ? (
          <button
            type="button"
            className="ws-editor-tool ws-editor-direction"
            aria-label={direction === "rtl" ? "Right-to-left document" : "Left-to-right document"}
            title={
              direction === "rtl"
                ? "Right-to-left document · select text to mark a passage left-to-right"
                : "Left-to-right document · select text to mark a passage right-to-left"
            }
            disabled={readOnly}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              const editor = view.current;
              if (!editor) return;
              editor.dispatch(toggleDirection(editor.state));
              editor.focus();
            }}
          >
            <ArrowLeftRight aria-hidden="true" />
            <span>{direction === "rtl" ? "RTL" : "LTR"}</span>
          </button>
        ) : null}
        {!minimal ? (
          <button
            ref={alignButton}
            type="button"
            className={`ws-editor-tool${activeAlign ? " is-active" : ""}`}
            aria-label="Paragraph alignment"
            title="Paragraph alignment"
            aria-expanded={Boolean(alignMenu)}
            aria-pressed={Boolean(activeAlign)}
            disabled={readOnly}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              if (alignMenu) { setAlignMenu(null); return; }
              const rect = alignButton.current?.getBoundingClientRect();
              if (rect) setAlignMenu({ top: rect.bottom + 7, left: Math.max(8, Math.min(rect.left, window.innerWidth - 230)) });
            }}
          >
            <AlignCenter aria-hidden="true" />
          </button>
        ) : null}
        {!minimal ? (
          <button ref={colorButton} type="button" className={`ws-editor-tool ws-color-trigger${pressed.has("color") ? " is-active" : ""}`} aria-label="Text color" title="Text color" aria-expanded={Boolean(colorMenu)} aria-pressed={pressed.has("color")} disabled={readOnly}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              if (colorMenu) { setColorMenu(null); return; }
              const rect = colorButton.current?.getBoundingClientRect();
              if (rect) setColorMenu({ top: rect.bottom + 7, left: Math.max(8, Math.min(rect.left, window.innerWidth - 240)) });
            }}><ALargeSmall aria-hidden="true" /><span /></button>
        ) : null}
        {!minimal ? (
          <button type="button" className="ws-editor-tool" title="Add image" aria-label="Add image" disabled={readOnly || imageBusy}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              setImageUrl("");
              setImageAlt("");
              setImageFile(null);
              setImageError("");
              setImageOpen(true);
            }}><ImagePlus aria-hidden="true" /></button>
        ) : null}
        </div>
        {!minimal ? (
          <div className="ws-editor-page-tools">
            {pages && pageLabel ? (
              <span className="ws-editor-pages" aria-live="polite" title="The page the caret is on">
                {pageLabel}
              </span>
            ) : null}
            <button
              ref={layoutButton}
              type="button"
              className={`ws-editor-tool ws-orientation-trigger${layoutMenu ? " is-active" : ""}`}
              aria-label="Page orientation"
              title={pages ? "Page orientation" : layout === "portrait" ? "Switch to landscape" : "Switch to portrait"}
              aria-expanded={pages ? Boolean(layoutMenu) : undefined}
              aria-haspopup={pages ? "dialog" : undefined}
              disabled={readOnly}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                const editor = view.current;
                if (!editor) return;
                if (!pages) {
                  editor.dispatch(setDocumentLayout(editor.state, layout === "portrait" ? "landscape" : "portrait"));
                  editor.focus();
                  return;
                }
                if (layoutMenu) { setLayoutMenu(null); return; }
                const starts = measuredPages();
                const pageIndex = starts.slice(1).filter((start) => start.from <= editor.state.selection.main.head).length;
                setDraftLayout(starts[pageIndex]?.layout ?? layout);
                setLayoutRange("");
                setLayoutPageCount(starts.length);
                const rect = layoutButton.current?.getBoundingClientRect();
                if (rect) setLayoutMenu({ top: Math.max(8, Math.min(rect.bottom + 7, window.innerHeight - 270)), left: Math.max(8, Math.min(rect.right - 264, window.innerWidth - 272)) });
              }}
            >
              {pageLayout === "landscape" ? <RectangleHorizontal aria-hidden="true" /> : <RectangleVertical aria-hidden="true" />}
            </button>
          </div>
        ) : null}
        {readOnly && <span className="ws-editor-readonly">View only</span>}
      </div>
      {colorMenu && createPortal(
        <div ref={colorPopover} className="ws-color-popover" role="group" aria-label="Choose text color" style={{ top: colorMenu.top, left: colorMenu.left }}>
          <div className="ws-color-popover-title">Text color</div>
          <div className="ws-color-options">
            {[
              { name: "Default", color: "" },
              { name: "Green", color: "green" },
              { name: "Blue", color: "blue" },
              { name: "Red", color: "red" },
              { name: "Purple", color: "purple" },
            ].map(({ name, color }) => (
              <button key={name} type="button" aria-label={name} title={name} className={`ws-color-swatch ${color ? `hook-color-${color}` : ""}`}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  const editor = view.current;
                  if (editor) {
                    markColor(editor, color);
                    editor.focus();
                  }
                  setColorMenu(null);
                }}><span aria-hidden="true">A</span></button>
            ))}
          </div>
        </div>, window.document.body
      )}
      {alignMenu && createPortal(
        <div ref={alignPopover} className="ws-align-popover" role="group" aria-label="Paragraph alignment" style={{ top: alignMenu.top, left: alignMenu.left }}>
          <div className="ws-align-popover-title">Paragraph alignment</div>
          <div className="ws-align-options">
            {alignOptions.map(({ value, label, Icon }) => (
              <button key={value} type="button" className={`ws-align-option${activeAlign === value ? " is-active" : ""}`}
                aria-label={label} title={label} aria-pressed={activeAlign === value}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => changeAlignment(value)}>
                <Icon aria-hidden="true" />
                <span>{label}</span>
              </button>
            ))}
            <button type="button" className="ws-align-option ws-align-clear" aria-label="Clear alignment" title="Clear alignment (Ctrl/Cmd+Shift+E)"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => changeAlignment(null)}>
              <RemoveFormatting aria-hidden="true" />
              <span>Clear alignment</span>
            </button>
          </div>
        </div>, window.document.body
      )}
      {layoutMenu && createPortal(
        <form ref={layoutPopover} className="ws-layout-popover" role="dialog" aria-label="Page orientation" style={{ top: layoutMenu.top, left: layoutMenu.left }}
          onSubmit={(event) => { event.preventDefault(); applyPageLayout(); }}>
          <div className="ws-layout-title">Page orientation</div>
          <div className="ws-layout-options">
            {(["portrait", "landscape"] as PageOrientation[]).map((value) => (
              <button key={value} type="button" className={`ws-layout-option${draftLayout === value ? " is-active" : ""}`}
                aria-pressed={draftLayout === value}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setDraftLayout(value)}>
                {value === "landscape" ? <RectangleHorizontal aria-hidden="true" /> : <RectangleVertical aria-hidden="true" />}
                <span>{value === "landscape" ? "Landscape" : "Portrait"}</span>
              </button>
            ))}
          </div>
          <label className="ws-layout-pages-label" htmlFor={`ws-layout-pages-${documentId}`}>Pages</label>
          <input id={`ws-layout-pages-${documentId}`} className="text-input ws-layout-pages-input" value={layoutRange}
            placeholder="All pages" autoComplete="off" dir="ltr" aria-invalid={Boolean(layoutError)}
            aria-describedby={`ws-layout-pages-hint-${documentId}`}
            onChange={(event) => setLayoutRange(event.target.value)} />
          <div id={`ws-layout-pages-hint-${documentId}`} className={`ws-layout-hint${layoutError ? " is-error" : ""}`} aria-live="polite">
            {layoutError ?? "Leave empty for all pages. Example: 1, 3-5."}
          </div>
          <button type="submit" className="btn btn-primary ws-layout-apply" disabled={Boolean(layoutError)}>{applyLayoutLabel}</button>
        </form>, window.document.body
      )}
      {!imageOpen && imageError && <p className="ws-image-error" role="alert">{imageError}</p>}
      <div className="ws-editor-frame">
      {pages && nearEnd && !raw && !readOnly && !compact ? (
        <div className="ws-new-page-group">
          <button
            type="button"
            className="ws-new-page"
            title="Add a portrait page at the end of the document"
            onClick={() => createPage("portrait")}
          >
            <RectangleVertical aria-hidden="true" />
            <span>Portrait page</span>
          </button>
          <button
            type="button"
            className="ws-new-page"
            title="Add a landscape page at the end of the document"
            onClick={() => createPage("landscape")}
          >
            <RectangleHorizontal aria-hidden="true" />
            <span>Landscape page</span>
          </button>
        </div>
      ) : null}
      <div
        className="ws-editor"
        data-source={raw}
        data-layout={layout}
        data-zoom={zoom === 1 ? "false" : "true"}
        style={zoom === 1 ? undefined : ({ "--doc-zoom": zoom } as CSSProperties)}
        ref={host}
        onPasteCapture={(event) => {
          const editor = view.current;
          if (!editor || editor.state.readOnly || !editor.contentDOM.contains(event.target as Node)) return;
          const files = transferredImages(event.clipboardData);
          if (!files.length) return;
          event.preventDefault();
          event.stopPropagation();
          void addImages(editor, editor.state.selection.main.to, files);
        }}
        onDragOverCapture={(event) => {
          if (readOnly || !event.dataTransfer.types.includes("Files")) return;
          const items = Array.from(event.dataTransfer.items);
          if (items.length && !items.some((item) => item.kind === "file" && (!item.type || item.type.startsWith("image/")))) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = imageBusy ? "none" : "copy";
        }}
        onDropCapture={(event) => {
          const editor = view.current;
          if (!editor || editor.state.readOnly) return;
          const files = transferredImages(event.dataTransfer);
          if (!files.length) return;
          event.preventDefault();
          event.stopPropagation();
          const position = editor.posAtCoords({ x: event.clientX, y: event.clientY }, false);
          editor.focus();
          void addImages(editor, position ?? editor.state.doc.length, files);
        }}
        onKeyDownCapture={(event) => {
          const editor = view.current;
          if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey ||
              event.altKey || event.nativeEvent.isComposing || !editor ||
              event.target !== editor.contentDOM) return;
          const formatted = raw ? null : enterInline(editor.state);
          if (formatted) {
            event.preventDefault();
            event.stopPropagation();
            editor.dispatch(formatted);
            return;
          }
          const heading = raw ? null : enterHeading(editor.state);
          if (heading) {
            event.preventDefault();
            event.stopPropagation();
            editor.dispatch(heading);
            return;
          }
          if (continueList(editor)) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
        onPointerDownCapture={(event) => {
          // Read Ctrl as the button goes down, before CodeMirror handles selection.
          if (event.button !== 0 || !(event.ctrlKey || event.metaKey)) return;
          const target = event.target instanceof Element
            ? event.target.closest(".cm-link[data-link-url]")
            : null;
          if (!target || !view.current?.contentDOM.contains(target)) return;
          const url = webLinkUrl(target.getAttribute("data-link-url") ?? "");
          if (!url) return;
          event.preventDefault();
          event.stopPropagation();
          void openExternal(url.href).catch((error) => {
            console.error("Could not open link", error);
            window.alert("Could not open this link. Please check your browser settings and try again.");
          });
        }}
      />
      </div>
      <Dialog open={imageOpen} title="Add an image" onClose={() => { if (!imageBusy) setImageOpen(false); }}
        footer={<>
          <button type="button" className="btn btn-ghost" disabled={imageBusy} onClick={() => setImageOpen(false)}>Cancel</button>
          <button type="submit" className="btn btn-primary" form={`ws-image-${document.id}`}
            disabled={imageBusy || (!imageFile && !imageUrl.trim())}>{imageBusy ? "Preparing…" : "Insert image"}</button>
        </>}>
        <form id={`ws-image-${document.id}`} className="ws-image-form" onSubmit={(event) => {
          event.preventDefault();
          const editor = view.current;
          if (editor) void addImages(editor, editor.state.selection.main.to, imageFile ? [imageFile] : [], imageUrl, imageAlt.trim(), true);
        }}>
          <label className="dlg-field">
            <span>Image link</span>
            <input className="text-input" value={imageUrl} placeholder="https://example.com/image.png"
              disabled={imageBusy || !!imageFile} onChange={(event) => setImageUrl(event.target.value)} />
          </label>
          <label className="dlg-field">
            <span>Or choose a file</span>
            <input type="file" accept="image/png,image/jpeg,image/gif,image/webp" disabled={imageBusy}
              onChange={(event) => setImageFile(event.target.files?.[0] ?? null)} />
          </label>
          {imageFile && <button className="btn btn-ghost" type="button" disabled={imageBusy} onClick={(event) => {
            const input = event.currentTarget.form?.querySelector<HTMLInputElement>('input[type="file"]');
            if (input) input.value = "";
            setImageFile(null);
          }}>Clear file</button>}
          <label className="dlg-field">
            <span>Image description (optional)</span>
            <input className="text-input" value={imageAlt} disabled={imageBusy} onChange={(event) => setImageAlt(event.target.value)} />
          </label>
          {imageError && <p role="alert">{imageError}</p>}
        </form>
      </Dialog>
      <TextFieldDialog open={linkOpen} title="Add a link" label="Web address" placeholder="https://example.com" value={linkUrl} onChange={setLinkUrl} confirm="Add link" onClose={() => setLinkOpen(false)} onConfirm={() => {
        const editor = view.current;
        const selection = linkSelection.current;
        const input = linkUrl.trim();
        if (!editor || !selection || !input) return;
        const url = /^(?:https?:|mailto:)/i.test(input) ? input : `https://${input}`;
        const label = selection.label ?? (editor.state.sliceDoc(selection.from, selection.to) || input);
        const safeUrl = url.replace(/\s/g, "%20").replace(/\(/g, "%28").replace(/\)/g, "%29");
        const insert = `[${label.replace(/\]/g, "\\]")}](${safeUrl})`;
        editor.dispatch({ changes: { ...selection, insert }, selection: { anchor: selection.from + insert.length } });
        setLinkOpen(false);
        editor.focus();
      }} />
    </div>
  );
}


// ── Widgets ──────────────────────────────────────────────────────────────────

/**
 * A chart, a sketch or a diagram, drawn inside the editor.
 *
 * The workspace is where a document is written, and it is the only view of one
 * there is, so a block cannot be source-only there: away from the caret it is
 * the drawing, and it is the source again as soon as the caret comes into it.
 * The drawing itself is the same component a read view uses (`BlockElement`), so
 * the editor cannot show something the page does not.
 */
class BlockWidget extends WidgetType {
  constructor(readonly block: DataBlock) {
    super();
  }

  eq(other: BlockWidget) {
    return (
      this.block.kind === other.block.kind &&
      this.block.caption === other.block.caption &&
      this.block.body === other.block.body &&
      JSON.stringify(this.block.attrs) === JSON.stringify(other.block.attrs)
    );
  }

  toDOM(view: EditorView) {
    const dom = document.createElement("div");
    dom.className = "cm-block-drawing";
    const root = createRoot(dom);
    root.render(<DataBlockView block={this.block} />);
    // A chart loads its library and a diagram lays itself out after the first
    // frame, so CodeMirror measured a block of no height until then: measure
    // again whenever the drawing changes size.
    const observer = new ResizeObserver(() => view.requestMeasure());
    observer.observe(dom);
    blocks.set(dom, { root, observer });
    return dom;
  }

  destroy(dom: HTMLElement) {
    const mounted = blocks.get(dom);
    blocks.delete(dom);
    mounted?.observer.disconnect();
    mounted?.root.unmount();
  }
}

const blocks = new WeakMap<HTMLElement, { root: Root; observer: ResizeObserver }>();

class DocumentImageWidget extends WidgetType {
  /**
   * `picture` is set for a reference; `source` for an address or an old data
   * URL. `address` is the destination as written, which is what a resize has to
   * put back; `size` is the share of the column its title asks for, if any;
   * `from`/`to` are the image's range, so the drag can rewrite it.
   */
  constructor(
    readonly address: string,
    readonly alt: string,
    readonly source: string,
    readonly picture: string | null,
    readonly size: number | null,
    readonly from: number,
    readonly to: number,
  ) {
    super();
  }

  eq(other: DocumentImageWidget) {
    return (
      this.address === other.address &&
      this.alt === other.alt &&
      this.source === other.source &&
      this.picture === other.picture &&
      this.size === other.size &&
      this.from === other.from &&
      this.to === other.to
    );
  }

  toDOM(view: EditorView) {
    const wrapper = document.createElement("span");
    wrapper.className = "ws-document-image";
    if (this.size) {
      wrapper.dataset.width = String(this.size);
      wrapper.style.width = `${this.size}%`;
    }

    const image = document.createElement("img");
    image.alt = this.alt;
    image.decoding = "async";
    image.referrerPolicy = "no-referrer";
    if (this.size) {
      image.style.width = "100%";
      image.style.height = "auto";
      image.style.maxHeight = "none";
    }

    const handle = this.resizeHandle(view, wrapper, image);
    const show = (child: Node) => wrapper.replaceChildren(child, handle);
    const showText = (text: string) => {
      const span = document.createElement("span");
      span.className = "ws-document-image-missing";
      span.textContent = text;
      show(span);
    };
    image.addEventListener("error", () => {
      showText(this.alt ? `Image unavailable: ${this.alt}` : "Image unavailable");
    });

    const picture = this.picture;
    if (!picture) {
      show(image);
      image.src = this.source;
      return wrapper;
    }
    // A picture by id: draw it from the cache, and fill this widget in when it
    // arrives. The widget owns its element, so nothing has to redraw the
    // document to show it.
    const known = cachedPicture(picture);
    if (known) {
      image.src = known;
      show(image);
      return wrapper;
    }
    showText(this.alt || "Loading picture…");
    void ensurePictures([picture]).then(() => {
      if (!wrapper.isConnected) return;
      const source = cachedPicture(picture);
      if (source) {
        image.src = source;
        show(image);
      } else {
        showText(this.alt ? `Image unavailable: ${this.alt}` : "Image unavailable");
      }
    });
    return wrapper;
  }

  /**
   * The corner a person drags, Word-style. The image scales with the pointer as
   * it moves; on release the new share of the column is written into the
   * Markdown title (`images.ts`), so the size travels with the document.
   */
  private resizeHandle(view: EditorView, wrapper: HTMLElement, image: HTMLImageElement): HTMLElement {
    const handle = document.createElement("span");
    handle.className = "ws-image-resize";
    handle.setAttribute("aria-hidden", "true");
    handle.title = "Drag to resize";
    if (view.state.readOnly) {
      handle.style.display = "none";
      return handle;
    }
    handle.addEventListener("pointerdown", (event) => {
      if (view.state.readOnly) return;
      event.preventDefault();
      event.stopPropagation();
      const pointerId = event.pointerId;
      try {
        handle.setPointerCapture(pointerId);
      } catch {
        // Pointer capture is a convenience; the drag still works without it.
      }
      wrapper.dataset.resizing = "true";
      const line = wrapper.closest(".cm-line");
      const style = line ? getComputedStyle(line) : null;
      const rect = wrapper.getBoundingClientRect();
      // Which edge stays put as the picture grows: its start side, so a picture
      // in a right-to-left document grows to the left.
      const rtl = (style?.direction ?? getComputedStyle(wrapper).direction) === "rtl";
      const anchor = rtl ? rect.right : rect.left;
      // The column the image is a share of: the line's content box, which is
      // the page's text column in pages view and the pane's in Scroll.
      const basis = line && style
        ? line.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
        : wrapper.parentElement?.clientWidth ?? rect.width;
      if (basis <= 0) return;

      const apply = (percent: number) => {
        wrapper.dataset.width = String(percent);
        wrapper.style.width = `${percent}%`;
        image.style.width = "100%";
        image.style.height = "auto";
        image.style.maxHeight = "none";
      };
      const move = (pointer: PointerEvent) => {
        const width = Math.max(24, rtl ? anchor - pointer.clientX : pointer.clientX - anchor);
        apply(Math.max(5, Math.min(100, Math.round((width / basis) * 100))));
      };
      const finish = (pointer: PointerEvent) => {
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", finish);
        handle.removeEventListener("pointercancel", finish);
        try {
          handle.releasePointerCapture(pointer.pointerId);
        } catch {
          // Nothing to release.
        }
        delete wrapper.dataset.resizing;
        const percent = Number(wrapper.dataset.width);
        if (!percent || percent === (this.size ?? 0)) return;
        // The document may have moved under a reused widget; only rewrite the
        // range if it still holds this image.
        const current = view.state.doc.sliceString(this.from, this.to);
        if (!current.includes(this.address)) return;
        view.dispatch({
          changes: { from: this.from, to: this.to, insert: imageMarkdown(this.address, this.alt, percent) },
        });
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", finish);
      handle.addEventListener("pointercancel", finish);
    });
    return handle;
  }
}

/** A hand-written `:::note` with no label still needs a heading to show. */
/**
 * A formula in the formatted editor: the maths the page draws, as a widget, so
 * writing a document with `$x^2$` in it does not mean looking at TeX until a
 * preview is opened. The TeX shows instead while the caret is inside the run
 * (`live.ts` decides), so it can always be edited by hand.
 */
class MathWidget extends WidgetType {
  constructor(
    readonly tex: string,
    readonly display: boolean,
  ) {
    super();
  }

  eq(other: MathWidget) {
    return other.tex === this.tex && other.display === this.display;
  }

  toDOM() {
    const html = renderMath(this.tex, this.display);
    const element = document.createElement(this.display ? "div" : "span");
    element.className = this.display ? "cm-math-widget cm-math-display" : "cm-math-widget";
    if (html) element.innerHTML = html;
    else element.textContent = this.display ? `$$${this.tex}$$` : `$${this.tex}$`;
    return element;
  }

  ignoreEvent() {
    return false;
  }
}

class CalloutTitleWidget extends WidgetType {
  constructor(readonly label: string) { super(); }
  eq(other: CalloutTitleWidget) { return this.label === other.label; }
  toDOM() {
    const title = document.createElement("span");
    title.className = "cm-callout-title";
    title.textContent = this.label;
    return title;
  }
}

function imageWidget({
  src,
  alt,
  title,
  from,
  to,
}: {
  src: string;
  alt: string;
  title: string;
  from: number;
  to: number;
}) {
  const size = parseImageWidth(title);
  // A picture Hook holds is addressed by id; anything else is an address or a
  // data URL an older document embedded. The raw address is kept so a resize can
  // write the same image back with only its width changed.
  const id = pictureRef(src);
  if (id) return new DocumentImageWidget(src, alt, "", id, size, from, to);
  const source = documentImageSource(src);
  return source ? new DocumentImageWidget(src, alt, source, null, size, from, to) : null;
}

const linkHover = hoverTooltip((editor, position) => {
  const link = linkAt(editor.state, position);
  if (!link) return null;
  return {
    pos: link.from,
    end: link.to,
    above: false,
    create() {
      const card = document.createElement("div");
      card.className = "ws-link-preview";
      const details = document.createElement("div");
      details.className = "ws-link-preview-details";
      const site = document.createElement("strong");
      site.textContent = link.hostname;
      const address = document.createElement("span");
      address.className = "ws-link-preview-address";
      address.textContent = link.href;
      details.append(site, address);
      const button = document.createElement("button");
      button.type = "button";
      button.className = "ws-link-preview-open";
      button.textContent = "Open link ↗";
      button.addEventListener("click", () => {
        void openExternal(link.href).catch(() => { address.textContent = "Could not open this link"; });
      });
      card.append(details, button);
      return { dom: card };
    },
  };
}, { hoverTime: 350, hideOnChange: true });

// Table cells edit the Markdown buffer directly while keeping the table visible.

function tableCells(text: string): string[] {
  const cells: string[] = [];
  let cell = "", ticks = 0;
  const line = text.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\" && i + 1 < line.length) {
      cell += line[i] + line[++i];
    } else if (line[i] === "`") {
      let end = i;
      while (line[end] === "`") end++;
      const count = end - i;
      ticks = ticks === count ? 0 : ticks || count;
      cell += line.slice(i, end);
      i = end - 1;
    } else if (line[i] === "|" && !ticks) {
      cells.push(cell.trim());
      cell = "";
    } else cell += line[i];
  }
  cells.push(cell.trim());
  return cells;
}

class TableWidget extends WidgetType {
  constructor(readonly rows: string[][], readonly align: string[], readonly from: number, readonly readOnly: boolean) { super(); }
  eq(other: TableWidget) { return this.from === other.from && this.readOnly === other.readOnly && JSON.stringify(this.rows) === JSON.stringify(other.rows) && JSON.stringify(this.align) === JSON.stringify(other.align); }
  toDOM(view: EditorView) {
    const wrapper = document.createElement("div");
    wrapper.className = "cm-table-preview";
    wrapper.dataset.from = String(this.from);
    const table = document.createElement("table");
    table.setAttribute("aria-label", "Markdown table");
    const head = document.createElement("thead");
    const body = document.createElement("tbody");
    this.rows.forEach((row, rowIndex) => {
      const tr = document.createElement("tr");
      for (let i = 0; i < this.align.length; i++) {
        const cell = document.createElement(rowIndex === 0 ? "th" : "td");
        cell.textContent = (row[i] ?? "").replace(/\\\|/g, "|");
        cell.style.textAlign = this.align[i];
        if (!this.readOnly) {
          cell.contentEditable = "true";
          cell.setAttribute("role", "textbox");
          cell.setAttribute("aria-label", `${rowIndex === 0 ? "Column heading" : `Row ${rowIndex}, column`} ${i + 1}`);
          cell.addEventListener("input", (event) => {
            event.stopPropagation();
            const start = Number(wrapper.dataset.from);
            const header = view.state.doc.lineAt(start);
            const lineNumber = header.number + (rowIndex === 0 ? 0 : rowIndex + 1);
            if (lineNumber > view.state.doc.lines) return;
            const line = view.state.doc.line(lineNumber);
            const cells = tableCells(line.text);
            while (cells.length < this.align.length) cells.push("");
            cells[i] = (cell.textContent ?? "").replace(/\r?\n/g, " ").replace(/(?<!\\)\|/g, "\\|");
            view.dispatch({ changes: { from: line.from, to: line.to, insert: `| ${cells.join(" | ")} |` } });
          });
          cell.addEventListener("keydown", (event) => {
            event.stopPropagation();
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
              event.preventDefault();
              const range = document.createRange();
              range.selectNodeContents(cell);
              const selection = window.getSelection();
              selection?.removeAllRanges();
              selection?.addRange(range);
            }
            if (event.key === "Enter") event.preventDefault();
          });
          cell.addEventListener("beforeinput", (event) => event.stopPropagation());
          cell.addEventListener("paste", (event) => {
            event.preventDefault();
            event.stopPropagation();
            const text = event.clipboardData?.getData("text/plain").replace(/\r?\n/g, " ") ?? "";
            document.execCommand("insertText", false, text);
          });
        }
        tr.appendChild(cell);
      }
      (rowIndex === 0 ? head : body).appendChild(tr);
    });
    table.append(head, body);
    wrapper.appendChild(table);
    return wrapper;
  }
  updateDOM(dom: HTMLElement) {
    if ((dom.querySelectorAll("tr").length !== this.rows.length) ||
      dom.querySelector("tr")?.children.length !== this.align.length) return false;
    dom.dataset.from = String(this.from);
    dom.querySelectorAll("tr").forEach((tr, rowIndex) => {
      tr.querySelectorAll<HTMLElement>("th, td").forEach((cell, index) => {
        const text = (this.rows[rowIndex][index] ?? "").replace(/\\\|/g, "|");
        if (cell !== document.activeElement && cell.textContent !== text) cell.textContent = text;
        cell.style.textAlign = this.align[index];
      });
    });
    return true;
  }
}

const tablePreview = StateField.define<DecorationSet>({
  create(state) { return buildTables(state); },
  update(value, transaction) { return transaction.docChanged ? buildTables(transaction.state) : value; },
  provide: (field) => EditorView.decorations.from(field),
});

const formattedExtensions = [
  livePreview({
    image: imageWidget,
    math: (math) => new MathWidget(math.tex, math.display),
    calloutTitle: (rule) => new CalloutTitleWidget(rule.defaultLabel ?? ""),
    block: (block) => new BlockWidget(block),
  }),
  tablePreview,
  linkHover,
];

/**
 * The paper under the document, or nothing at all for one scrolling column.
 *
 * The size is a CSS concern (`.cm-editor[data-pages]` in `index.css`), so the
 * attribute and the measuring extension are the whole of it here; the text is
 * untouched either way.
 */
function pagedExtensions(size: PageSize | null, orientation: PageOrientation) {
  if (!size) return [];
  const paper = pageMetrics(size, orientation);
  return [
    pagedEditor({
      size,
      orientation,
      contentHeightPx: paper.contentHeightPx,
      marginPx: paper.marginBlockPx,
      seamPx: paper.seamPx,
      bandPx: paper.bandPx,
    }),
    EditorView.editorAttributes.of({
      "data-pages": size,
    }),
  ];
}

function buildTables(state: EditorState): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const doc = state.doc;
  const tree = ensureSyntaxTree(state, doc.length, 100) ?? syntaxTree(state);
  for (let number = 1; number < doc.lines; number++) {
    const header = doc.line(number), divider = doc.line(number + 1);
    if (!header.text.includes("|") || !divider.text.includes("|")) continue;
    let node = tree.resolveInner(header.from, 1);
    while (node.parent && node.name !== "FencedCode" && node.name !== "CodeBlock") node = node.parent;
    if (node.name === "FencedCode" || node.name === "CodeBlock") continue;
    const columns = tableCells(header.text), rules = tableCells(divider.text);
    if (columns.length !== rules.length || !rules.every((rule) => /^:?-{3,}:?$/.test(rule))) continue;
    const rows = [columns];
    let last = number + 1;
    while (last < doc.lines && doc.line(last + 1).text.trim() && doc.line(last + 1).text.includes("|")) {
      rows.push(tableCells(doc.line(++last).text));
    }
    const end = doc.line(last).to;
    const align = rules.map((rule) => rule.startsWith(":") && rule.endsWith(":") ? "center" : rule.endsWith(":") ? "right" : "left");
    builder.add(header.from, end, Decoration.replace({ block: true, widget: new TableWidget(rows, align, header.from, state.readOnly) }));
    number = last;
  }
  return builder.finish();
}

// ── Shortcuts ────────────────────────────────────────────────────────────────

/** A toolbar action: the selection becomes a rule, or an existing rule goes. */
function applyToSelection(editor: EditorView, rule: Rule | null, family: string): boolean {
  if (editor.state.readOnly) return false;
  const spec = applyRule(editor.state, rule, family);
  if (!spec) return false;
  editor.dispatch(spec);
  return true;
}

function runFormat(view: EditorView, format: InlineFormat): boolean {
  if (view.state.readOnly) return false;
  view.dispatch(toggleInline(view.state, format));
  return true;
}

function runRuleFormat(view: EditorView, family: string): boolean {
  const rule = ruleFor(family, "inline");
  return rule ? runFormat(view, ruleFormat(rule)) : false;
}

/** A line-format button: headings, lists and quotes. */
function runLine(kind: LinePrefix) {
  return (view: EditorView): boolean => {
    if (view.state.readOnly) return false;
    view.dispatch(toggleLinePrefix(view.state, kind));
    return true;
  };
}

/** A paragraph-alignment shortcut. */
function runAlignment(view: EditorView, align: WritableAlign | null): boolean {
  if (view.state.readOnly) return false;
  view.dispatch(setAlignment(view.state, align));
  return true;
}

function markColor(editor: EditorView, color: string): boolean {
  return applyToSelection(editor, color ? ruleFor(color, "inline") : null, "color");
}

function insertCallout(editor: EditorView): boolean {
  if (editor.state.readOnly) return false;
  const rule = ruleFor("note", "block");
  if (!rule) return false;
  editor.dispatch(wrapBlock(editor.state, rule));
  return true;
}

function webLinkUrl(destination: string): URL | null {
  try {
    const url = new URL(destination);
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

function continueList(view: EditorView): boolean {
  if (view.state.readOnly || view.state.selection.ranges.length !== 1) return false;
  const { from, to } = view.state.selection.main;
  const line = view.state.doc.lineAt(from);
  if (view.state.doc.lineAt(to).number !== line.number) return false;
  let node = syntaxTree(view.state).resolveInner(line.from, 1);
  while (node.parent && node.name !== "FencedCode" && node.name !== "CodeBlock") node = node.parent;
  if (node.name === "FencedCode" || node.name === "CodeBlock") return false;
  const match = /^(\s*)(?:(\d+)([.)])\s+|([-*+])\s+)(\[[ xX]\]\s+)?/.exec(line.text);
  if (!match || from < line.from + match[0].length) return false;
  if (!line.text.slice(match[0].length).trim() && from === to) {
    view.dispatch({ changes: { from: line.from, to: line.to, insert: match[1] }, selection: { anchor: line.from + match[1].length }, scrollIntoView: true });
    return true;
  }
  const marker = match[2] ? `${Number(match[2]) + 1}${match[3]}` : match[4];
  const insert = `\n${match[1]}${marker} ${match[5] ? "[ ] " : ""}`;
  view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length }, scrollIntoView: true });
  return true;
}

function insertBlock(view: EditorView, block: string): boolean {
  if (view.state.readOnly) return false;
  const pos = view.state.doc.lineAt(view.state.selection.main.to).to;
  const before = pos ? "\n\n" : "";
  const insert = `${before}${block}\n`;
  view.dispatch({ changes: { from: pos, insert }, selection: { anchor: pos + insert.length } });
  return true;
}

function insertCodeBlock(view: EditorView): boolean {
  if (view.state.readOnly) return false;
  const { from, to } = view.state.selection.main;
  const selected = view.state.sliceDoc(from, to);
  const longest = Math.max(2, ...(selected.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const before = from && view.state.sliceDoc(from - 1, from) !== "\n" ? "\n\n" : "";
  const after = to < view.state.doc.length && view.state.sliceDoc(to, to + 1) !== "\n" ? "\n\n" : "\n";
  const prefix = `${before}${fence}\n`;
  view.dispatch({ changes: { from, to, insert: `${prefix}${selected}\n${fence}${after}` }, selection: { anchor: from + prefix.length, head: from + prefix.length + selected.length } });
  return true;
}

/** Unused but useful when the editor grows collaboration support. */
export const externalChange = Annotation.define<boolean>();
export const revField = StateField.define<number>({
  create: () => 0,
  update: (value) => value,
});
