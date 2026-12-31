import {
  EditorSelection,
  EditorState,
  MapMode,
  StateEffect,
  StateField,
  Transaction,
  type Extension,
  type Range,
  type Text,
  type TransactionSpec,
} from "@codemirror/state";
import {
  Decoration,
  Direction,
  EditorView,
  ViewPlugin,
  type DecorationSet,
  type WidgetType,
  type ViewUpdate,
} from "@codemirror/view";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";

import { canonical, ruleFor, type Rule } from "./rules.ts";
import { parseInline, type Construct } from "./parse.ts";
import {
  isMetaLine,
  metaDirection,
  metaLayout,
  metaLine,
  metaPages,
  type TextDirection,
} from "./meta.ts";
import {
  isPageBreakLine,
  pageBreakLayout,
  pageBreakLine,
  type PageOrientation,
  type PageSize,
} from "./pages.ts";
import { readAttributes, type DataBlock } from "./blocks.ts";
import { readAlign, type Align, type WritableAlign } from "./align.ts";
import { closesCount } from "./fences.ts";

/**
 * The live editor's half of the dialect.
 *
 * Every inline construct — markdown's own emphasis, a link, an image, a
 * `:red[…]` run — arrives as three spans: the whole thing, the opening markup
 * and the closing markup. Decorations hide the markup and style the content;
 * the deletion repair uses the same spans, which is why a new rule gets both for
 * free and why removing formatted text can never leave half a tag behind.
 */

export interface LiveOptions {
  /**
   * The drawing for a chart, a sketch or a diagram, while the caret is outside
   * it. The editor shows the block as the picture it is, and the source again
   * the moment the caret comes into it — a drawing is not editable in place,
   * and its body is not Markdown, so the source is the only honest way in.
   */
  block?: (block: DataBlock) => WidgetType | null;
  /** A widget for an embedded or linked image; without one the markdown shows. */
  image?: (image: {
    src: string;
    alt: string;
    /** The Markdown title, which the dialect spends on the width (`images.ts`). */
    title: string;
    /** The image's range in the document, so the widget can rewrite its width. */
    from: number;
    to: number;
  }) => WidgetType | null;
  /**
   * A widget for a formula. The maths is drawn while the caret is elsewhere and
   * the TeX shows while it is inside, so a formula can still be edited by hand
   * without a separate source mode.
   */
  math?: (math: { tex: string; display: boolean }) => WidgetType | null;
  /** A widget that gives a hand-written `:::note` (no label) its heading. */
  calloutTitle?: (rule: Rule) => WidgetType | null;
}

export interface LiveDecorations {
  all: DecorationSet;
  /** The hidden markup, as atomic ranges so a selection takes it along. */
  hidden: DecorationSet;
  /**
   * The runs that show their own source and are isolated left to right — a
   * formula showing its TeX. They are published to the editor's
   * `bidiIsolatedRanges` facet, so its idea of the line's order matches the
   * CSS's.
   */
  sources: DecorationSet;
}

const hide = Decoration.replace({});

/**
 * A formula's TeX, isolated from the sentence around it: the run reads left to
 * right whatever the paragraph's direction is. `bidiIsolate` is the same fact
 * for CodeMirror, which measures the caret by its own copy of the line's order
 * (`EditorView.bidiIsolatedRanges`) — the class alone would move the characters
 * on screen while the arrows still counted in the document's direction.
 */
const SOURCE = Decoration.mark({ class: "cm-math-source", bidiIsolate: Direction.LTR });

const HEADING = /^( {0,3})(#{1,6})[ \t]+/;
const DIVIDER = /^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/;
/**
 * A list item: its indentation, its marker, and an optional GFM task box.
 * Indentation is part of the match because it is what makes one item a child
 * of the one above it, and because the formatted editor hides all of it.
 */
const LIST = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)(\[[ xX]\](?:[ \t]+|$))?/;
const FENCE = /^ {0,3}:{3,}/;
/** A marker rule written on one line of its own: `::pagebreak{layout=...}`. */
const MARKER = /^ {0,3}::([A-Za-z][\w-]*)(?:\{[^}\n]*\})?[ \t]*$/;
const BLOCK_OPEN = /^( {0,3})(:{3,})([A-Za-z][\w-]*)(?:\[([^\]\n]*)\])?\s*(?:\{([^}\n]*)\})?\s*$/;
const BLOCK_CLOSE = /^( {0,3})(:{3,})\s*$/;

type LineKind = "blank" | "divider" | "heading" | "list" | "fence" | "marker" | "plain";

interface ListShape {
  /** Width of the indentation before the marker, a tab counted to the stop. */
  indent: number;
  /** `-`, `*`, `+`, or the digits and punctuation of an ordered item. */
  marker: string;
  ordered: boolean;
  /** A GFM task box, open or done. */
  task: "open" | "done" | null;
}

interface LineShape {
  /** Length of the leading `>` markers, so a quoted paragraph joins up. */
  quote: number;
  kind: LineKind;
  /** Where the inline content starts, within the line. */
  content: number;
  /** Heading level, when it is one. */
  level: number;
  /** What kind of list item this is, when it is one. */
  list?: ListShape;
}

/** A tab counts to the next four-column stop, so nested items line up. */
function indentWidth(text: string): number {
  let width = 0;
  for (const character of text) width += character === "\t" ? 4 - (width % 4) : 1;
  return width;
}

/** Strip the blockquote markers the way CommonMark does, up to three spaces in. */
function quotePrefix(text: string): number {
  let at = 0;
  for (;;) {
    let probe = at;
    let spaces = 0;
    while (probe < text.length && text[probe] === " " && spaces < 3) {
      probe += 1;
      spaces += 1;
    }
    if (text[probe] !== ">") return at;
    probe += 1;
    if (text[probe] === " ") probe += 1;
    at = probe;
  }
}

function shape(text: string): LineShape {
  const quote = quotePrefix(text);
  const inner = text.slice(quote);
  if (!inner.trim()) return { quote, kind: "blank", content: text.length, level: 0 };
  // A bare marker is a block of its own, never a line of the paragraph above it.
  if (markerRule(inner)) return { quote, kind: "marker", content: text.length, level: 0 };
  if (DIVIDER.test(inner)) return { quote, kind: "divider", content: quote, level: 0 };
  const heading = HEADING.exec(inner);
  if (heading) return { quote, kind: "heading", content: quote + heading[0].length, level: heading[2].length };
  if (FENCE.test(inner)) return { quote, kind: "fence", content: quote, level: 0 };
  const list = LIST.exec(inner);
  if (list) {
    const box = list[4];
    return {
      quote,
      kind: "list",
      content: quote + list[0].length,
      level: 0,
      list: {
        indent: indentWidth(list[1]),
        marker: list[2],
        ordered: /^\d/.test(list[2]),
        task: box ? (/[xX]/.test(box) ? "done" : "open") : null,
      },
    };
  }
  return { quote, kind: "plain", content: quote, level: 0 };
}

/**
 * The nesting level of every list item in a document.
 *
 * A level is a place in the stack of indents above an item, not the number of
 * spaces: two documents can indent by two spaces and four and still nest the
 * same way. A blank line keeps the stack (a loose list is still one list), and
 * anything that is not a list ends it.
 */
const listCache = new WeakMap<Text, Map<number, number>>();

function listLevels(doc: Text): Map<number, number> {
  const cached = listCache.get(doc);
  if (cached) return cached;
  const levels = new Map<number, number>();
  const stack: number[] = [];
  for (let number = 1; number <= doc.lines; number += 1) {
    const info = shape(doc.line(number).text);
    if (info.kind === "blank") continue;
    if (info.kind !== "list" || !info.list) {
      stack.length = 0;
      continue;
    }
    const indent = info.list.indent;
    while (stack.length > 0 && indent < stack[stack.length - 1]) stack.pop();
    if (stack.length === 0 || indent > stack[stack.length - 1]) stack.push(indent);
    levels.set(number, stack.length - 1);
  }
  listCache.set(doc, levels);
  return levels;
}

/** The words a bulleted item draws at each nesting level, cycling. */
const BULLETS = ["•", "◦", "▪"] as const;

/** What a list item draws instead of its Markdown marker. */
function listMarker(item: ListShape, level: number): string {
  if (item.task) return item.task === "done" ? "☑" : "☐";
  if (item.ordered) return item.marker;
  return BULLETS[level % BULLETS.length];
}

/** The indentation width of a line, for the bullet marker its level uses. */
function bulletMarkerAt(indent: number): string {
  return ["-", "*", "+"][Math.floor(indent / 2) % 3];
}

function continues(previous: string, next: string): boolean {
  const before = shape(previous);
  if (before.kind !== "plain") return false;
  const after = shape(next);
  return after.kind === "plain" && after.quote === before.quote;
}

// ── Inline blocks ────────────────────────────────────────────────────────────

/**
 * A run of lines the inline parser reads as one block: a paragraph, or a
 * heading, list item or fenced line on its own. `segments` maps parsed offsets
 * back to the document, so a construct may cross a line break.
 */
interface Unit {
  first: number;
  last: number;
  text: string;
  segments: { textFrom: number; docFrom: number; length: number }[];
}

function readUnit(doc: Text, start: number): Unit {
  const line = doc.line(start);
  const head = shape(line.text);
  const segments: Unit["segments"] = [];
  let text = "";
  let number = start;

  const append = (source: string, content: number, from: number) => {
    const part = source.slice(content);
    if (segments.length > 0) text += "\n";
    segments.push({ textFrom: text.length, docFrom: from + content, length: part.length });
    text += part;
  };

  append(line.text, head.content, line.from);
  if (head.kind !== "plain") return { first: start, last: number, text, segments };

  while (number < doc.lines && continues(doc.line(number).text, doc.line(number + 1).text)) {
    number += 1;
    const next = doc.line(number);
    append(next.text, shape(next.text).content, next.from);
  }
  return { first: start, last: number, text, segments };
}

function toDoc(unit: Unit, offset: number): number {
  for (const segment of unit.segments) {
    if (offset <= segment.textFrom + segment.length) return segment.docFrom + offset - segment.textFrom;
  }
  const last = unit.segments[unit.segments.length - 1];
  return last.docFrom + last.length;
}

/** Constructs that touch a document range, in document coordinates. */
export function constructsBetween(state: EditorState, from: number, to: number): Construct[] {
  const doc = state.doc;
  const start = Math.min(Math.max(from, 0), doc.length);
  const end = Math.min(Math.max(to, start), doc.length);
  const firstLine = doc.lineAt(start).number;
  const lastLine = doc.lineAt(end).number;
  const found: Construct[] = [];

  let number = firstLine;
  while (number <= lastLine) {
    const unit = readUnit(doc, number);
    for (const construct of parseInline(unit.text)) {
      const mapped: Construct = {
        ...construct,
        from: toDoc(unit, construct.from),
        to: toDoc(unit, construct.to),
        openTo: toDoc(unit, construct.openTo),
        closeFrom: toDoc(unit, construct.closeFrom),
      };
      const touches =
        start === end
          ? mapped.from < start && start < mapped.to
          : mapped.from < end && start < mapped.to;
      if (touches) found.push(mapped);
    }
    number = unit.last + 1;
  }
  return found;
}

/**
 * Whether the caret is on the run itself: inside it, or at either end of it.
 *
 * A formula is drawn while this is false and shown as its own TeX while it is
 * true, and the deletion repair follows the same answer — a formula you can
 * read as source is text you edit, not a unit that vanishes whole.
 *
 * The ends count because that is where a click on the drawn maths lands: the
 * widget takes no clicks of its own (`pointer-events: none`), so the caret
 * arrives at the edge of the run and the source has to appear there or the
 * formula could never be opened. What does *not* count is a character beside
 * it — on a display formula that character is the end of the line above or the
 * start of the line below — so walking the caret past a formula does not flash
 * TeX that is not being edited, and Backspace on the line under a block
 * removes the character it is aimed at.
 */
function touchesRange(
  from: number,
  to: number,
  selection: { from: number; to: number },
): boolean {
  return selection.from >= from && selection.to <= to;
}

// ── Blocks ──────────────────────────────────────────────────────────────────

interface BlockSpan {
  rule: Rule;
  /** How many colons open it; a closer needs at least as many. */
  fence: number;
  openLine: number;
  openFrom: number;
  /** Start and end of the rule's word, `:::note` without the colons. */
  nameFrom: number;
  nameTo: number;
  /** Start of the label, or the end of the name when there is none. */
  labelFrom: number;
  labelTo: number;
  /** Where the label's `]` sits, or `labelTo` when there are no brackets. */
  labelEnd: number;
  closeLine: number;
  closeFrom: number;
  closeTo: number;
  /** The `{…}` settings written after the label. */
  attrs: Record<string, string>;
}

const blockCache = new WeakMap<Text, BlockSpan[]>();

/**
 * Every `:::name` block, innermost closers applied first. This scan deliberately
 * does not know about fenced code: `micromark` closes a container at a line of
 * colons whatever surrounds it, and the editor has to draw what the page shows.
 */
function blockSpans(doc: Text): BlockSpan[] {
  const cached = blockCache.get(doc);
  if (cached) return cached;
  const spans: BlockSpan[] = [];
  const open: BlockSpan[] = [];

  for (let number = 1; number <= doc.lines; number += 1) {
    const line = doc.line(number);
    // A block may sit inside a quote, where its fence is written after the
    // `>` prefix. The prefix is structure too, so every offset below is measured
    // from the line's beginning and the quote is added back in.
    const quote = shape(line.text).quote;
    const inner = line.text.slice(quote);

    const opener = BLOCK_OPEN.exec(inner);
    if (opener) {
      const rule = ruleFor(opener[3], "block");
      if (!rule) continue;
      const indent = opener[1].length;
      const nameFrom = quote + indent + opener[2].length;
      const nameEnd = nameFrom + opener[3].length;
      const label = opener[4];
      const span: BlockSpan = {
        rule,
        fence: opener[2].length,
        openLine: number,
        openFrom: line.from + quote + indent,
        nameFrom: line.from + nameFrom,
        nameTo: line.from + nameEnd,
        labelFrom: line.from + (label === undefined ? nameEnd : nameEnd + 1),
        labelTo: line.from + (label === undefined ? nameEnd : nameEnd + 1 + label.length),
        labelEnd: line.from + (label === undefined ? nameEnd : nameEnd + 2 + label.length),
        closeLine: 0,
        closeFrom: 0,
        closeTo: 0,
        attrs: readAttributes(opener[5]),
      };
      spans.push(span);
      open.push(span);
      continue;
    }

    const closer = BLOCK_CLOSE.exec(inner);
    if (!closer) continue;
    // The same pairing the read view repairs toward: a closer written for the
    // innermost block closes one block per equal fence, not every one at once.
    const pops = closesCount(open.map((span) => span.fence), closer[2].length);
    for (let popped = 0; popped < pops; popped += 1) {
      const span = open.pop() as BlockSpan;
      span.closeLine = number;
      span.closeFrom = line.from + quote + closer[1].length;
      span.closeTo = line.to;
    }
  }

  blockCache.set(doc, spans);
  return spans;
}

/** The innermost block covering a line, fences included. */
function spanAt(spans: readonly BlockSpan[], number: number): BlockSpan | null {
  let found: BlockSpan | null = null;
  for (const span of spans) {
    const end = span.closeLine === 0 ? Number.MAX_SAFE_INTEGER : span.closeLine;
    if (number >= span.openLine && number <= end) found = span;
  }
  return found;
}

/** The alignment an align fence names, or null for a missing/unknown value. */
function spanAlign(span: BlockSpan): Align | null {
  return span.rule.align ? readAlign(span.attrs.at) : null;
}

/**
 * The block a span holds, as the renderer wants it: the caption, the body as it
 * was typed, and the settings the rule declares.
 *
 * The same shape `blocks.ts::dataBlockFrom` builds from the read view's
 * element, so a chart in the editor and a chart on the page are one thing.
 */
function blockOf(doc: Text, span: BlockSpan): DataBlock {
  const open = doc.line(span.openLine);
  const close = span.closeLine === 0 ? null : doc.line(span.closeLine);
  const bodyFrom = Math.min(open.to + 1, doc.length);
  const bodyTo = close ? Math.max(bodyFrom, close.from - 1) : doc.length;
  // The settings are the `{…}` after the label on the opening fence.
  const fence = doc.sliceString(open.from, open.to);
  const braces = /\{([^}]*)\}\s*$/.exec(fence);
  return {
    kind: span.rule.data ?? "chart",
    caption: doc.sliceString(span.labelFrom, span.labelTo).trim(),
    body: doc.sliceString(bodyFrom, bodyTo),
    attrs: readAttributes(braces?.[1]),
  };
}

/** The bare marker rule a line is, if it is one: `::pagebreak`. */
function markerRule(text: string): Rule | null {
  const marker = MARKER.exec(text);
  const rule = marker ? ruleFor(marker[1], "block") : null;
  return rule?.bare ? rule : null;
}

// ── Decorations ──────────────────────────────────────────────────────────────

/** Native paragraph direction for the source editor, which has no preview. */
export function automaticTextDirection(): Extension {
  const line = Decoration.line({ attributes: { dir: "auto" } });
  const decorate = (view: EditorView) => {
    const positions = new Set<number>();
    for (const range of view.visibleRanges) {
      const last = view.state.doc.lineAt(range.to).number;
      for (let number = view.state.doc.lineAt(range.from).number; number <= last; number += 1) {
        positions.add(view.state.doc.line(number).from);
      }
    }
    return Decoration.set([...positions].map((from) => line.range(from)), true);
  };
  return [
    EditorView.perLineTextDirection.of(true),
    ViewPlugin.fromClass(class {
      decorations: DecorationSet;
      constructor(view: EditorView) { this.decorations = decorate(view); }
      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged) this.decorations = decorate(update.view);
      }
    }, { decorations: (value) => value.decorations }),
  ];
}

/**
 * The browser's insertion position, with the visual side kept for drawSelection.
 * A click outside an opposite-direction run must keep the paragraph boundary
 * the browser returns. Choosing the nearest character instead changes where
 * newly typed Hebrew goes, even if the drawn caret initially looks identical.
 */
export function nativeCaretAtCoords(view: EditorView, coords: { x: number; y: number }) {
  const doc = view.contentDOM.ownerDocument;
  const caret = doc.caretPositionFromPoint?.(coords.x, coords.y);
  const range = caret ? null : doc.caretRangeFromPoint?.(coords.x, coords.y);
  const node = caret?.offsetNode ?? range?.startContainer;
  const offset = caret?.offset ?? range?.startOffset;
  if (!node || offset === undefined || !view.contentDOM.contains(node)) return null;
  const pos = view.posAtDOM(node, offset);
  const distance = (side: -1 | 1) => {
    const rect = view.coordsAtPos(pos, side);
    if (!rect) return Infinity;
    const dy = Math.max(rect.top - coords.y, 0, coords.y - rect.bottom);
    return Math.abs(coords.x - rect.left) + dy * 4;
  };
  return { pos, assoc: distance(-1) < distance(1) ? -1 : 1 };
}

interface CaretAnchor {
  pos: number;
  assoc: number;
}

/** Horizontal padding keeps the insertion edge; another word or paragraph doesn't. */
function atCaretPadding(doc: Text, from: number | null, to: number): boolean {
  return from !== null && from <= to && /^[\t\p{Zs}]*$/u.test(doc.sliceString(from, to));
}

// Keep the last deliberate visual side while its insertion point survives.
// Typed text maps the anchor to before that text. Erasing the text can then
// return to that side, including while horizontal padding remains, instead of
// binding the caret to the last survivor.
const caretAnchor = StateField.define<CaretAnchor | null>({
  create(state) {
    const range = state.selection.main;
    return range.empty && range.assoc ? { pos: range.head, assoc: range.assoc } : null;
  },
  update(value, transaction) {
    if (transaction.docChanged) {
      if (!value) return null;
      const pos = transaction.changes.mapPos(value.pos, -1, MapMode.TrackDel);
      return pos === null ? null : { ...value, pos };
    }
    if (!transaction.selection) return value;
    const range = transaction.newSelection.main;
    if (transaction.newSelection.ranges.length !== 1) return null;
    if (!range.empty) return value && (range.to === value.pos || atCaretPadding(transaction.newDoc, value.pos, range.from)) ? value : null;
    return range.assoc ? { pos: range.head, assoc: range.assoc } : null;
  },
});

function restoreCaretSide(transaction: Transaction): Transaction | readonly TransactionSpec[] {
  if (!transaction.docChanged || !transaction.isUserEvent("delete")) return transaction;
  const anchor = transaction.startState.field(caretAnchor, false);
  const selection = transaction.newSelection;
  const range = selection.main;
  if (!anchor || selection.ranges.length !== 1 || !range.empty || range.assoc === anchor.assoc) return transaction;
  const pos = transaction.changes.mapPos(anchor.pos, -1, MapMode.TrackDel);
  if (!atCaretPadding(transaction.newDoc, pos, range.head)) return transaction;
  return [transaction, {
    selection: EditorSelection.create([EditorSelection.cursor(range.head, anchor.assoc)]),
    sequential: true,
  }];
}

/** Native text hit testing; CodeMirror still owns dragging and transactions. */
export function nativePointerSelection(): Extension {
  const mouseSelection = EditorView.mouseSelectionStyle.of((view, event) => {
    // Preserve CodeMirror's word/line selection and multiple-cursor gestures.
    if (event.button !== 0 || event.detail > 1 || event.altKey || event.ctrlKey || event.metaKey) return null;
    const target = event.target;
    if (!(target instanceof Node) || !view.contentDOM.contains(target)) return null;
    const element = target instanceof Element ? target : target.parentElement;
    if (element?.closest(".cm-table-preview, .cm-math-widget, .cm-block-drawing, .ws-document-image")) return null;
    const at = (click: MouseEvent) => nativeCaretAtCoords(view, { x: click.clientX, y: click.clientY });
    const start = at(event);
    if (!start) return null;
    let selection = view.state.selection;
    return {
      update(update: ViewUpdate) {
        if (!update.docChanged) return;
        start.pos = update.changes.mapPos(start.pos);
        selection = selection.map(update.changes);
      },
      get(click: MouseEvent, extend: boolean) {
        // Outside the content (for example while dragging beyond the viewport),
        // CodeMirror provides the scrolling/estimated position as usual.
        const point = at(click) ?? { pos: view.posAtCoords({ x: click.clientX, y: click.clientY }, false) ?? start.pos, assoc: start.assoc };
        if (extend) return selection.replaceRange(selection.main.extend(point.pos, point.pos, point.assoc));
        return EditorSelection.create([
          EditorSelection.range(start.pos, point.pos, undefined, undefined, point.assoc),
        ]);
      },
    };
  });
  return [caretAnchor, EditorState.transactionFilter.of(restoreCaretSide), mouseSelection];
}

function isCode(state: EditorState, position: number): boolean {
  const line = state.doc.lineAt(position);
  // An indented code block starts after its indentation, so the line's own
  // start resolves to the Document above it. Probe the first real character
  // as well, and the line's start for a fence.
  const indent = /^[ \t]*/.exec(line.text)?.[0].length ?? 0;
  const probes = [
    line.from + indent,
    Math.min(line.from + indent + 1, line.to),
    Math.min(line.from + 1, line.to),
    position,
  ];
  for (const probe of probes) {
    let node = syntaxTree(state).resolveInner(probe, 1);
    while (node.parent && node.name !== "FencedCode" && node.name !== "CodeBlock") node = node.parent;
    if (node.name === "FencedCode" || node.name === "CodeBlock") return true;
  }
  return false;
}

export function decorationsFor(
  state: EditorState,
  ranges: readonly { from: number; to: number }[],
  options: LiveOptions = {},
): LiveDecorations {
  const doc = state.doc;
  const items: Range<Decoration>[] = [];
  const hidden: Range<Decoration>[] = [];
  const sources: Range<Decoration>[] = [];
  const lineClasses = new Map<number, string[]>();
  const lineDirections = new Map<number, string>();
  const lineAttributes = new Map<number, Record<string, string>>();
  const defaultDirection = metaDirection(doc.line(1).text) ?? "auto";

  // Every rendered line is a paragraph, including plain and empty lines that
  // need no Markdown styling. Let the browser find its first strong character;
  // an explicit document or passage direction still takes precedence.
  for (const visible of ranges) {
    const last = doc.lineAt(Math.min(visible.to, doc.length)).number;
    for (let number = doc.lineAt(Math.min(visible.from, doc.length)).number; number <= last; number += 1) {
      lineClasses.set(doc.line(number).from, []);
    }
  }

  const add = (from: number, to: number, decoration: Decoration, replace = false) => {
    if (from < 0 || to > doc.length || from > to) return;
    if (from === to && replace) return;
    const range = decoration.range(from, to);
    items.push(range);
    if (replace) hidden.push(range);
  };
  const mark = (position: number, ...classes: (string | false | undefined)[]) => {
    const list = lineClasses.get(position) ?? [];
    for (const name of classes) if (name) list.push(name);
    lineClasses.set(position, list);
  };

  /**
   * The body of a block. A callout draws a box, a direction wrapper is not one:
   * its lines simply read in the direction it names, through the line's own
   * `dir` attribute. That is the passage's direction; the page's is the
   * document's. Code is left alone (a sample stays left to right).
   */
  const markBody = (position: number, span: BlockSpan, number: number) => {
    if (span.rule.dir) {
      mark(position, "cm-dir-body");
      lineDirections.set(position, span.rule.dir);
      return;
    }
    if (span.rule.align) {
      const align = spanAlign(span);
      if (align) mark(position, `cm-align-${align}`);
      return;
    }
    const end = span.closeLine === 0 ? doc.lines : span.closeLine - 1;
    mark(
      position,
      "cm-callout-body",
      number === span.openLine + 1 && "cm-callout-body-first",
      number === end && "cm-callout-body-last",
    );
  };

  const emit = (constructs: readonly Construct[], map: (offset: number) => number) => {
    for (const construct of constructs) {
      const from = map(construct.from);
      const to = map(construct.to);
      if (construct.kind === "replace") {
        if (construct.math) {
          // A formula is drawn until the caret comes into it, and then it is the
          // TeX again: writing `$x^2$` means editing the source, and a rendered
          // formula you cannot get inside is one you cannot fix. "Into" is the
          // run itself and its two ends, never the line beside it (`touchesRange`).
          const touching = touchesRange(from, to, state.selection.main);
          const widget = !touching && options.math ? options.math(construct.math) : null;
          // Deliberately not in `hidden`: hidden ranges are atomic, and an
          // atomic formula would be one the caret can only jump over.
          if (widget) add(from, to, Decoration.replace({ widget }));
          else {
            // A formula that stands on its own lines is laid out left to right
            // from the left edge while its TeX shows, in a right-to-left
            // document too — the same direction the drawn maths has. Inside a
            // sentence the run is only isolated (`.cm-math-source`), so the
            // words around it keep the paragraph's direction.
            if (construct.math.display) {
              const last = doc.lineAt(to).number;
              for (let number = doc.lineAt(from).number; number <= last; number += 1) {
                mark(doc.line(number).from, "cm-math-source-line");
              }
            }
            const range = SOURCE.range(from, to);
            items.push(range);
            sources.push(range);
          }
          continue;
        }
        const widget = construct.image && options.image ? options.image({ ...construct.image, from, to }) : null;
        if (widget) add(from, to, Decoration.replace({ widget }), true);
        continue;
      }
      const openTo = map(construct.openTo);
      const closeFrom = map(construct.closeFrom);
      add(from, openTo, hide, true);
      add(closeFrom, to, hide, true);
      if (openTo < closeFrom) {
        const attributes = construct.href ? { "data-link-url": construct.href } : undefined;
        add(openTo, closeFrom, Decoration.mark({ class: construct.className ?? "cm-em", attributes }));
      }
    }
  };

  const spans = blockSpans(doc);

  for (const visible of ranges) {
    let number = doc.lineAt(Math.min(visible.from, doc.length)).number;
    const lastLine = doc.lineAt(Math.min(visible.to, doc.length)).number;
    // A paragraph that started above the viewport must still parse as one block.
    while (number > 1 && continues(doc.line(number - 1).text, doc.line(number).text)) number -= 1;

    while (number <= lastLine) {
      const line = doc.line(number);
      const info = shape(line.text);
      const span = spanAt(spans, number);
      if (span?.rule.dir) lineDirections.set(line.from, span.rule.dir);

      // The metadata line is the document's setting, not its text: it is never
      // shown, and the caret never stops on it (see `settle`).
      if (number === 1 && isMetaLine(line.text)) {
        mark(line.from, "cm-meta");
        add(line.from, line.to, hide, true);
        number += 1;
        continue;
      }

      if (isCode(state, line.from)) {
        mark(line.from, "cm-code-block-line");
        number += 1;
        continue;
      }

      // A data block (a chart, a sketch, a diagram) is drawn by its renderer,
      // not line by line: its body is not Markdown, so no line of it is
      // decorated, parsed for emphasis, or given a callout's box. The drawing
      // itself is a block decoration, which CodeMirror only accepts from a state
      // field (`blockDrawings`); what is left here is the source under it, which
      // is what shows the moment the caret comes into the block.
      if (span?.rule.data) {
        if (number === span.openLine) mark(line.from, "cm-data-head");
        else if (number === span.closeLine) mark(line.from, "cm-data-close");
        else mark(line.from, "cm-data-body");
        number += 1;
        continue;
      }

      // A page break is a marker on a line of its own: hidden like the metadata
      // line, drawn as the edge it is. Where the pages are laid out it is the
      // bottom of one page; where they are not, it is a seam in the column.
      if (info.kind === "marker") {
        mark(line.from, "cm-pagebreak");
        add(line.from, line.to, hide, true);
        number += 1;
        continue;
      }

      if (span && span.openLine === number) {
        if (span.rule.align) {
          // The fence is a setting, never a box: hide the whole line, including
          // a quote's `>` prefix, so only the aligned paragraphs show.
          mark(line.from, "cm-align-head");
          add(line.from, line.to, hide, true);
        } else if (span.rule.dir) {
          // A direction wrapper reads as a quiet word, not as a box: the
          // passage below it flips, and that is what says what it does.
          mark(line.from, "cm-dir-head");
          add(span.openFrom, span.nameFrom, hide, true);
          add(span.nameTo, span.labelEnd, hide, true);
          add(span.nameFrom, span.nameTo, Decoration.mark({ class: "cm-dir-label" }));
        } else {
          mark(line.from, "cm-callout-head");
          const empty = span.labelTo === span.labelFrom;
          const widget = empty && options.calloutTitle ? options.calloutTitle(span.rule) : null;
          if (widget) {
            add(span.openFrom, span.labelEnd, Decoration.replace({ widget }), true);
          } else {
            add(span.openFrom, span.labelFrom, hide, true);
            add(span.labelTo, span.labelEnd, hide, true);
            if (!empty) {
              add(span.labelFrom, span.labelTo, Decoration.mark({ class: "cm-callout-title" }));
              emit(parseInline(doc.sliceString(span.labelFrom, span.labelTo)), (offset) => span.labelFrom + offset);
            }
          }
        }
        number += 1;
        continue;
      }

      if (span && span.closeLine === number) {
        if (span.rule.align) {
          mark(line.from, "cm-align-close");
          add(line.from, line.to, hide, true);
        } else {
          mark(line.from, span.rule.dir ? "cm-dir-close" : "cm-callout-close");
          add(span.closeFrom, span.closeTo, hide, true);
        }
        number += 1;
        continue;
      }

      if (info.kind === "divider") {
        mark(line.from, "cm-rule");
        add(line.from, line.to, hide, true);
        number += 1;
        continue;
      }

      if (info.kind === "heading") {
        mark(line.from, `cm-h${info.level}`);
        if (info.quote > 0) mark(line.from, "cm-quote");
        if (span?.rule.align) markBody(line.from, span, number);
        add(line.from, line.from + info.content, hide, true);
        const unit = readUnit(doc, number);
        emit(parseInline(unit.text), (offset) => toDoc(unit, offset));
        number = unit.last + 1;
        continue;
      }

      if (info.kind === "fence") {
        // A line of colons that could not close its callout is body text; it
        // needs the body's edge, not a bare line.
        if (span) markBody(line.from, span, number);
        number += 1;
        continue;
      }

      if (info.kind === "blank") {
        if (span) markBody(line.from, span, number);
        number += 1;
        continue;
      }

      // A plain line or a list item: one inline block, possibly over many lines.
      const unit = readUnit(doc, number);
      if (info.quote > 0) {
        for (let inner = unit.first; inner <= unit.last; inner += 1) mark(doc.line(inner).from, "cm-quote");
      }
      add(line.from, line.from + info.quote, hide, true);
      if (info.list) {
        // The item's own marker is structure, not text: the line draws a real
        // bullet (or number, or checkbox) through `::before`, so the Markdown
        // never shows through. A deeper item draws a different bullet.
        add(line.from + info.quote, line.from + info.content, hide, true);
        const level = listLevels(doc).get(number) ?? 0;
        mark(
          line.from,
          "cm-list",
          `cm-list-level-${level % BULLETS.length}`,
          info.list.task ? "cm-list-task" : info.list.ordered ? "cm-list-number" : "cm-list-bullet",
        );
        const attributes = lineAttributes.get(line.from) ?? {};
        attributes["data-list-marker"] = listMarker(info.list, level);
        lineAttributes.set(line.from, attributes);
      }
      if (span) {
        for (let inner = unit.first; inner <= unit.last; inner += 1) {
          const at = doc.line(inner).from;
          markBody(at, span, inner);
          if (span.rule.dir) lineDirections.set(at, span.rule.dir);
        }
      }
      emit(parseInline(unit.text), (offset) => toDoc(unit, offset));
      number = unit.last + 1;
    }
  }

  for (const [position, classes] of lineClasses) {
    const dir = lineDirections.get(position) ?? defaultDirection;
    const attributes = { ...(lineAttributes.get(position) ?? {}) };
    attributes.dir = dir;
    add(
      position,
      position,
      Decoration.line({
        class: classes.length ? classes.join(" ") : undefined,
        attributes: Object.keys(attributes).length > 0 ? attributes : undefined,
      }),
    );
  }

  return {
    all: Decoration.set(items, true),
    hidden: Decoration.set(hidden, true),
    sources: Decoration.set(sources, true),
  };
}

/**
 * Every data block that is not being edited, drawn as the picture it is.
 *
 * A field, not a plugin: CodeMirror refuses a block decoration from a plugin
 * ("Block decorations may not be specified via plugins"), because a block that
 * changes height cannot be decided during a view update. `create`/`update` read
 * the selection, so a block whose caret is inside it is the source again, and
 * the widget comes back when the caret leaves — the same rule as a formula, for
 * the same reason.
 */
export function blockDrawings(options: LiveOptions) {
  return StateField.define<DecorationSet>({
    create: (state) => blockDecorations(state, options),
    update(value, transaction) {
      if (!transaction.docChanged && !transaction.selection) return value;
      return blockDecorations(transaction.state, options);
    },
    provide: (field) => EditorView.decorations.from(field),
  });
}

/** The drawings a state asks for: every data block the caret is not inside. */
export function blockDecorations(state: EditorState, options: LiveOptions): DecorationSet {
  if (!options.block) return Decoration.none;
  const ranges: Range<Decoration>[] = [];
  let covered = -1;
  for (const span of blockSpans(state.doc)) {
    if (!span.rule.data || span.closeLine === 0) continue;
    const close = state.doc.line(span.closeLine);
    // An unclosed block cannot be drawn, and a block inside another one has no
    // room: decorations may not overlap.
    if (span.openFrom <= covered) continue;
    if (touchesRange(span.openFrom, close.to, state.selection.main)) continue;
    const widget = options.block(blockOf(state.doc, span));
    if (!widget) continue;
    ranges.push(Decoration.replace({ block: true, widget }).range(span.openFrom, close.to));
    covered = close.to;
  }
  return Decoration.set(ranges, true);
}

/** The live preview as an extension: decorations and the deletion repair. */
export function livePreview(options: LiveOptions = {}): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      all: DecorationSet;
      hidden: DecorationSet;
      sources: DecorationSet;
      constructor(view: EditorView) {
        const next = decorationsFor(view.state, view.visibleRanges, options);
        this.all = next.all;
        this.hidden = next.hidden;
        this.sources = next.sources;
      }
      update(update: ViewUpdate) {
        // A selection change matters: it is what turns a drawn formula back into
        // its TeX when the caret arrives.
        if (!update.docChanged && !update.viewportChanged && !update.selectionSet) return;
        const next = decorationsFor(update.view.state, update.view.visibleRanges, options);
        this.all = next.all;
        this.hidden = next.hidden;
        this.sources = next.sources;
      }
    },
    {
      decorations: (value) => value.all,
      provide: (plugin) => [
        EditorView.atomicRanges.of((view) => view.plugin(plugin)?.hidden ?? Decoration.none),
        // The TeX that shows while a formula is edited is isolated left to
        // right in the CSS; the editor has to know that, or its own view of the
        // line's order disagrees with the one on screen.
        EditorView.bidiIsolatedRanges.of((view) => view.plugin(plugin)?.sources ?? Decoration.none),
      ],
    },
  );
  return [
    plugin,
    blockDrawings(options),
    // Read each line's resolved native direction, including `dir="auto"`,
    // explicit passages and LTR formula source. CodeMirror's bidi navigation
    // and mouse hit testing must use the same base direction as the browser.
    EditorView.perLineTextDirection.of(true),
    // Filters run last-added first: the metadata line is settled before the
    // repair measures anything, so no repair is ever computed against a change
    // that moved.
    EditorState.transactionFilter.of((transaction) => settleSelection(transaction)),
    EditorState.transactionFilter.of((transaction) => repairTransaction(transaction)),
    EditorState.transactionFilter.of((transaction) => protectMeta(transaction)),
    // Last added runs first: a block join is decided before the inline repair
    // or the metadata guard sees the line break it was about to delete.
    EditorState.transactionFilter.of((transaction) => repairBlockDelete(transaction)),
  ];
}

// ── Deletion repair ──────────────────────────────────────────────────────────

interface Removed {
  from: number;
  to: number;
}

interface LineLike {
  from: number;
  to: number;
  number: number;
  text: string;
}

const CODE_FENCE = /^ {0,3}(?:```+|~~~+)/;

function isFenceLine(text: string): boolean {
  return CODE_FENCE.test(text);
}

/**
 * Where a block's own text starts, or null when the line has no hidden block
 * marker. A quote's `>` is structure too, so a quoted paragraph is one.
 */
function blockStart(state: EditorState, line: LineLike): number | null {
  if (isCode(state, line.from)) return null;
  const info = shape(line.text);
  if (info.kind === "heading" || info.kind === "list") return line.from + info.content;
  if (info.quote > 0) return line.from + info.quote;
  return null;
}

/** The text a merge carries from the line above, with its block marker gone. */
function blockText(line: LineLike): string {
  const info = shape(line.text);
  if (info.kind === "heading" || info.kind === "list") return line.text.slice(info.content);
  if (info.quote > 0) return line.text.slice(info.quote);
  return line.text;
}

/**
 * Whether the line above is prose a block may absorb. A marked line above is
 * left alone: merging it would silently take its own formatting away, which is
 * the thing this editor never does on a keystroke.
 */
function canMergeAbove(state: EditorState, line: LineLike): boolean {
  if (isCode(state, line.from)) return false;
  const info = shape(line.text);
  return info.quote === 0 && (info.kind === "blank" || info.kind === "plain");
}

/** Whether joining the next line into this one would erase hidden structure. */
function isStructuralLine(state: EditorState, line: LineLike): boolean {
  if (isCode(state, line.from)) return true;
  const info = shape(line.text);
  return (
    info.kind === "heading" ||
    info.kind === "list" ||
    info.kind === "divider" ||
    info.kind === "marker" ||
    info.kind === "fence" ||
    info.quote > 0
  );
}

/**
 * Backspace and Delete must not turn a marked block into a paragraph.
 *
 * The caret rests at the block's *content* edge because `## `, `- ` and `> `
 * are hidden. CodeMirror's delete is still byte-level: Backspace there removes
 * the line break (or, before the atomic ranges are measured, the marker's last
 * space), which leaves the marker in the middle of a line and makes `shape()`
 * read a paragraph. The same delete at the end of the line above pulls a
 * heading's marker up into that line. This filter replaces those joins with one
 * transaction that keeps the current block's marker at the start of the joined
 * line, or does nothing when there is no line above to join. It is a filter,
 * not a key binding, so a virtual keyboard's delete goes through it too.
 *
 * The one written rule: a non-empty marked block absorbs a plain line above it;
 * the current marker wins, the previous line's content is kept, and a marked
 * line above is left alone. A block with no text loses only its marker, the
 * same way Enter on an empty heading does. A block at the top of the document
 * is never merged into the metadata line.
 */
export function repairBlockDelete(
  transaction: Transaction,
): Transaction | readonly TransactionSpec[] {
  if (!transaction.docChanged || !transaction.isUserEvent("delete")) return transaction;
  const event = transaction.annotation(Transaction.userEvent);
  const start = transaction.startState;
  if (start.selection.ranges.length !== 1) return transaction;
  const selection = start.selection.main;
  if (!selection.empty) return transaction;

  const doc = start.doc;
  const caret = selection.head;
  let backward = transaction.isUserEvent("delete.backward");
  let forward = transaction.isUserEvent("delete.forward");
  // A virtual keyboard can report a bare `delete`; the changed range says which
  // side of the caret it came from.
  if (!backward && !forward) {
    transaction.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
      if (fromA === toA || fromB !== toB) return;
      if (toA <= caret) backward = true;
      else if (fromA >= caret) forward = true;
    });
  }
  if (!backward && !forward) return transaction;

  const line = doc.lineAt(caret);

  // An unclosed fence is still a fence: the syntax tree may not have decided
  // that yet, but the line break beside it is never ordinary prose.
  if (isFenceLine(line.text)) return [{ changes: [] }];
  if (backward && caret === line.from && line.number > 1) {
    const previous = doc.line(line.number - 1);
    if (isFenceLine(previous.text)) return [{ changes: [] }];
  }

  if (isCode(start, line.from)) {
    if (backward && caret === line.from) {
      const previous = line.number > 1 ? doc.line(line.number - 1) : null;
      // Only another line of the same block may be joined. Pulling a paragraph
      // into a fence or into an indented block would end the block silently.
      if (
        isFenceLine(line.text) ||
        previous === null ||
        isFenceLine(previous.text) ||
        !isCode(start, previous.from)
      ) {
        return [{ changes: [] }];
      }
    }
    if (forward && caret === line.to) {
      const next = line.number < doc.lines ? doc.line(line.number + 1) : null;
      if (next !== null && (isFenceLine(next.text) || isCode(start, next.from))) {
        return [{ changes: [] }];
      }
    }
    return transaction;
  }

  if (forward) {
    if (caret !== line.to || line.number >= doc.lines) return transaction;
    const next = doc.line(line.number + 1);
    return isStructuralLine(start, next) || isFenceLine(next.text) ? [{ changes: [] }] : transaction;
  }

  const content = blockStart(start, line);
  if (content === null || caret !== content) return transaction;

  const info = shape(line.text);
  const empty = line.text.slice(info.content).trim() === "";
  if (empty) {
    const spec: TransactionSpec = {
      changes: { from: line.from, to: content, insert: "" },
      selection: { anchor: line.from },
      scrollIntoView: true,
      userEvent: event,
    };
    return [spec];
  }

  const previous = line.number > 1 ? doc.line(line.number - 1) : null;
  if (previous === null || isMetaLine(previous.text) || !canMergeAbove(start, previous)) {
    return [{ changes: [] }];
  }

  const prefix = line.text.slice(0, info.content);
  const above = blockText(previous);
  const below = line.text.slice(info.content);
  const spec: TransactionSpec = {
    changes: { from: previous.from, to: line.to, insert: `${prefix}${above}${below}` },
    selection: { anchor: previous.from + prefix.length + above.length },
    scrollIntoView: true,
    userEvent: event,
  };
  return [spec];
}

/**
 * Removing formatted text removes its markup with it.
 *
 * Three rules, the same for every construct and every future rule: delete the
 * whole content and the whole construct goes; delete into the opening or the
 * closing markup and the leftover markup goes too, leaving the text unwrapped;
 * delete inside the content and only the character goes. The result is always
 * valid Markdown, so the formatted editor never reveals half a tag.
 */
export function repairTransaction(transaction: Transaction): Transaction | readonly TransactionSpec[] {
  if (!transaction.docChanged) return transaction;
  if (!transaction.isUserEvent("delete") && !transaction.isUserEvent("input")) return transaction;

  const doc = transaction.startState.doc;
  const next = transaction.state.doc;
  const edits: { from: number; to: number; inserted: number }[] = [];
  let deletions = true;
  transaction.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    // A plain insertion cannot reach hidden markup: it happens between characters.
    if (fromA === toA) return;
    edits.push({ from: fromA, to: toA, inserted: toB - fromB });
    if (fromB !== toB) deletions = false;
  });
  if (edits.length === 0) return transaction;

  const removed: Removed[] = edits
    .filter((edit) => edit.inserted === 0)
    .map((edit) => ({ from: edit.from, to: edit.to }));
  const caret = transaction.startState.selection.main.head;
  const firstLine = doc.lineAt(Math.min(...edits.map((edit) => edit.from)));
  const lastLine = doc.lineAt(Math.min(Math.max(...edits.map((edit) => edit.to)), doc.length));
  const constructs = constructsBetween(transaction.startState, firstLine.from, lastLine.to);

  /** Changes in the document the user's edit produced. */
  const after: { from: number; to: number; insert?: string }[] = [];
  /** Changes in the document the user edited. */
  const before: Removed[] = [];
  const gone: Removed[] = [];

  // Inline markup is invisible, so an edit never changes it: an edit only ever
  // changes the text the markup wraps, and the markers are put back around
  // whatever survived. That is why deleting next to a formatted run removes a
  // character instead of the formatting.
  if (deletions) {
    const inline = constructs
      .filter((construct) => construct.kind === "style")
      .sort((left, right) => right.to - right.from - (left.to - left.from));

    for (const construct of inline) {
      if (gone.some((span) => construct.from >= span.from && construct.to <= span.to)) continue;

      // The whole content went: the run goes too, with both markers.
      if (removed.some((range) => range.from <= construct.openTo && range.to >= construct.closeFrom)) {
        gone.push(construct);
        continue;
      }

      const open = { from: construct.from, to: construct.openTo };
      const close = { from: construct.closeFrom, to: construct.to };
      const touched = removed.filter((range) => overlaps(range, open) || overlaps(range, close));
      if (touched.length === 0) continue;

      const start = transaction.changes.mapPos(construct.openTo, 1);
      const end = transaction.changes.mapPos(construct.closeFrom, -1);
      if (start >= end) {
        gone.push(construct);
        continue;
      }

      const openText = doc.sliceString(construct.from, construct.openTo);
      const closeText = doc.sliceString(construct.closeFrom, construct.to);
      const openAt = transaction.changes.mapPos(construct.from, -1);
      const closeAt = transaction.changes.mapPos(construct.to, 1);
      if (next.sliceString(openAt, start) !== openText) after.push({ from: openAt, to: start, insert: openText });
      if (next.sliceString(end, closeAt) !== closeText) after.push({ from: end, to: closeAt, insert: closeText });

      // A Backspace or Delete that removed nothing but markup removes the
      // character it was aimed at instead, so the key always does something.
      if (!touched.every((range) => range.to - range.from === 1)) continue;
      const backward = caret >= Math.max(...touched.map((range) => range.to));
      const target = visibleCharacter(construct, touched, backward, doc);
      if (target) before.push(target);
    }
  }

  // Block constructs and pictures are units: deleting at their edge removes them.
  for (const span of gone) before.push({ from: span.from, to: span.to });

  // A picture is a unit, and alone on its line it *is* the line: deleting it, or
  // the line break beside it, removes the line rather than leaving an empty one.
  for (const construct of constructs) {
    if (construct.kind !== "replace" || (!construct.image && !construct.math)) continue;
    // A formula whose TeX is on screen is being written: the keystroke is about
    // one character, and treating the run as a unit would delete the formula the
    // person is looking at.
    if (construct.math && touchesRange(construct.from, construct.to, transaction.startState.selection.main))
      continue;
    const line = doc.lineAt(construct.from);
    const alone =
      !doc.sliceString(line.from, construct.from).trim() && !doc.sliceString(construct.to, line.to).trim();
    const touched = removed.some((range) => range.from < construct.to && range.to > construct.from);
    if (!alone) {
      if (touched) before.push({ from: construct.from, to: construct.to });
      continue;
    }
    const lineBefore = line.number > 1 && removed.some((range) => range.from <= line.from - 1 && range.to >= line.from);
    const lineAfter = line.number < doc.lines && removed.some((range) => range.from <= line.to && range.to >= line.to + 1);
    if (touched || lineBefore || lineAfter) before.push({ from: line.from, to: Math.min(line.to + 1, doc.length) });
  }

  for (const span of blockSpans(doc)) {
    const openLine = doc.line(span.openLine);
    const closeStart = span.closeLine === 0 ? doc.length : doc.line(span.closeLine).from;
    const closeEnd = span.closeLine === 0 ? doc.length : doc.line(span.closeLine).to;
    const inside = removed.filter((range) => range.from < closeEnd && range.to > span.openFrom);
    if (inside.length === 0) continue;

    const bodyHit = inside.some((range) => range.from < closeStart && range.to > openLine.to);
    const left = without(doc.sliceString(openLine.to, closeStart), openLine.to, removed);
    if (bodyHit && !left.trim()) {
      before.push({ from: span.openFrom, to: Math.min(closeEnd + 1, doc.length) });
      continue;
    }

    // A data block is a unit with no unwrapped form: a chart's table read as a
    // paragraph of numbers is not a friendlier version of the chart, so a
    // keystroke that reaches either fence takes the whole block.
    if (span.rule.data) {
      const openLineTouched = inside.some(
        (range) => range.from < openLine.to && range.to > openLine.from,
      );
      const closeLineTouched =
        span.closeLine !== 0 &&
        inside.some((range) => range.from < closeEnd && range.to > closeStart);
      if (openLineTouched || closeLineTouched) {
        before.push({ from: span.openFrom, to: Math.min(closeEnd + 1, doc.length) });
      }
      continue;
    }

    const fenceTouched =
      inside.some((range) => range.from < openLine.to && range.to > openLine.from) ||
      (span.closeLine !== 0 && inside.some((range) => range.from < closeEnd && range.to > closeStart)) ||
      inside.some((range) => range.from <= openLine.to && range.to > openLine.to) ||
      (span.closeLine !== 0 && inside.some((range) => range.from < closeStart && range.to >= closeStart));
    if (!fenceTouched) continue;
    // Unwrap: the fences go, whatever the user did not delete stays.
    before.push({ from: span.openFrom, to: span.labelFrom });
    before.push({ from: span.labelTo, to: span.labelEnd });
    if (span.closeLine !== 0) {
      before.push({ from: Math.max(openLine.to, closeStart - 1), to: Math.min(closeEnd + 1, doc.length) });
    }
  }

  const changes: { from: number; to: number; insert?: string }[] = [...after];
  for (const range of before) {
    const from = transaction.changes.mapPos(range.from, -1);
    const to = transaction.changes.mapPos(range.to, 1);
    if (to > from) changes.push({ from, to });
  }
  if (changes.length === 0) return transaction;

  changes.sort((left, right) => left.from - right.from || left.to - right.to);
  const merged: typeof changes = [];
  for (const change of changes) {
    const last = merged[merged.length - 1];
    if (change.from === change.to && !change.insert) continue;
    if (last && change.from < last.to) {
      // Two repairs for the same text: keep the one that covers the other.
      if (change.to > last.to) merged[merged.length - 1] = change;
      continue;
    }
    merged.push(change);
  }
  if (merged.length === 0) return transaction;
  return [transaction, { changes: merged, sequential: true }];
}

function overlaps(range: Removed, span: Removed): boolean {
  return range.from < span.to && range.to > span.from;
}

/** The character a marker-only delete should have removed instead. */
function visibleCharacter(
  construct: Construct,
  touched: readonly Removed[],
  backward: boolean,
  doc: Text,
): Removed | null {
  const closing = touched.some((range) => range.from >= construct.closeFrom);
  const before = (position: number) => (position > 0 ? { from: position - 1, to: position } : null);
  const after = (position: number) =>
    position < doc.length ? { from: position, to: Math.min(position + 1, doc.length) } : null;
  if (backward) return closing ? before(construct.closeFrom) ?? before(construct.from) : before(construct.from);
  return closing ? after(construct.to) : after(construct.openTo) ?? after(construct.to);
}

/**
 * A caret never rests on a marker, and every arrow press moves.
 *
 * A marker is zero-width once it is hidden, so the buffer has two positions at
 * one place on screen — just before `:green[` and just after it, just before `]`
 * and just after it. Stopping on both makes an arrow key look like it did
 * nothing at the edge of a run. The caret stops at the *content* edge instead:
 * leaving the run crosses one visible character, and typing there stays in the
 * run, the way it does in a word processor.
 */
interface Edge {
  /** The caret's stop: the content edge, at the same place on screen. */
  stop: number;
  kind: "open" | "close";
}

function edgeAt(state: EditorState, position: number): Edge | null {
  const doc = state.doc;
  const constructs = constructsBetween(state, Math.max(0, position - 1), Math.min(position + 1, doc.length));
  for (const construct of constructs) {
    if (construct.kind !== "style" || construct.openTo >= construct.closeFrom) continue;
    // The hidden marker, and any position inside it, belong to the ghost side.
    if (position >= construct.from && position < construct.openTo) {
      return { stop: construct.openTo, kind: "open" };
    }
    if (position > construct.closeFrom && position <= construct.to) {
      return { stop: construct.closeFrom, kind: "close" };
    }
  }
  return null;
}

/**
 * A caret never rests before a line's marker either.
 *
 * The heading's `## `, a list item's bullet and a quote's `>` are structure the
 * formatted view hides, so the first stop on the line is the text they mark.
 * Coming from the line above lands there; a left press at that stop crosses to
 * the end of the line above, exactly as it crosses an inline marker.
 */
function settleBlock(state: EditorState, previous: number, next: number): number {
  const doc = state.doc;
  const line = doc.lineAt(next);
  const info = shape(line.text);
  let start: number | null = null;
  if (info.kind === "heading" || info.kind === "list") start = line.from + info.content;
  else if (info.quote > 0) start = line.from + info.quote;
  if (start === null || next >= start) return next;

  const meta = metaEnd(doc);
  const floor = meta === null ? 0 : Math.min(meta + 1, doc.length);
  const within = previous >= line.from && previous <= line.to;
  if (within && previous >= start && line.from - 1 >= floor) return line.from - 1;
  return start;
}

export function settle(state: EditorState, previous: number, next: number): number {
  let position = next;
  // The metadata line has no stops at all: anywhere on or before it is the same
  // place on screen, and it is the document's first real line that a person is
  // aiming at.
  const meta = metaEnd(state.doc);
  if (meta !== null) position = Math.max(position, Math.min(meta + 1, state.doc.length));
  position = settleBlock(state, previous, position);
  for (let guard = 0; guard < 12; guard += 1) {
    const edge = edgeAt(state, position);
    if (!edge) return position;
    if (previous === edge.stop) {
      // The press crossed nothing but the marker: cross one character as well.
      position += edge.kind === "open" ? -1 : 1;
      if (position < 0 || position > state.doc.length) return edge.stop;
      continue;
    }
    position = edge.stop;
  }
  return position;
}

/**
 * Only a selection change settles: an edit keeps the selection it asked for, so
 * a toolbar action still selects the text it wrapped, and typing at the end of a
 * run keeps the caret in the run instead of stepping out of it.
 */
export function settleSelection(transaction: Transaction): Transaction | readonly TransactionSpec[] {
  if (transaction.docChanged || !transaction.selection) return transaction;
  // The toolbar's own move — stepping out of a run so the next word is plain —
  // is a deliberate stop; the caret settles markers for arrows and clicks, not
  // for a toggle that just said "stop here".
  if (transaction.isUserEvent("hook.format")) return transaction;
  const selection = transaction.newSelection;
  if (selection.ranges.length !== 1) return transaction;
  const range = selection.main;
  if (!range.empty) return transaction;
  const before = transaction.startState.selection.main;
  const head = settle(transaction.startState, before.empty ? before.head : -1, range.head);
  if (head === range.head) return transaction;
  // Keep configuration and measurement effects on the original transaction.
  // Replacing it with a selection alone used to discard page reconfiguration
  // when the caret was on the hidden metadata line after a load or paste.
  return [transaction, {
    selection: EditorSelection.create([EditorSelection.cursor(head, range.assoc)]),
    sequential: true,
  }];
}

function without(text: string, offset: number, removed: readonly Removed[]): string {
  let result = "";
  let cursor = 0;
  for (const range of removed) {
    const from = Math.max(0, Math.min(text.length, range.from - offset));
    const to = Math.max(0, Math.min(text.length, range.to - offset));
    if (to <= cursor) continue;
    result += text.slice(cursor, from);
    cursor = Math.max(cursor, to);
  }
  return result + text.slice(cursor);
}

// ── The metadata line ────────────────────────────────────────────────────────

/** The end of the metadata line at the top of the document, or null. */
function metaEnd(doc: Text): number | null {
  const first = doc.line(1);
  return isMetaLine(first.text) ? first.to : null;
}

/** The direction the document itself asks for, from its top line. */
export function documentDirection(state: EditorState): TextDirection {
  return metaDirection(state.doc.line(1).text) ?? "ltr";
}

/** The paper the document is laid out on, or null for one endless column. */
export function documentPages(state: EditorState): PageSize | null {
  return metaPages(state.doc.line(1).text);
}

/** The sheet every page follows unless a `::pagebreak` turns it. */
export function documentLayout(state: EditorState): PageOrientation {
  return metaLayout(state.doc.line(1).text) ?? "portrait";
}

/**
 * Write the metadata line — the top line is the document's whole setting.
 *
 * The line carries what it is told and nothing else, so turning pages on does
 * not invent a direction, and flipping the direction does not turn pages off.
 * With neither setting left the line goes, taking its line break with it, so a
 * document that has gone back to plain left-to-right scrolling keeps its first
 * line as text.
 */
function writeDocumentMeta(
  state: EditorState,
  next: { direction: TextDirection | null; pages: PageSize | null; layout: PageOrientation | null },
): TransactionSpec {
  const doc = state.doc;
  const first = doc.line(1);
  const present = isMetaLine(first.text);
  const text =
    next.direction || next.pages || next.layout === "landscape" ? metaLine(next) : null;

  if (text === null) {
    if (!present) return { changes: [] };
    const to = doc.length > first.to ? first.to + 1 : first.to;
    const removed = to - first.from;
    return {
      changes: { from: first.from, to },
      selection: EditorSelection.cursor(Math.max(0, state.selection.main.head - removed)),
      userEvent: "hook.page-mode",
    };
  }
  if (present) {
    return {
      changes: { from: first.from, to: first.to, insert: text },
      userEvent: "hook.page-mode",
    };
  }
  // Always with a line break after it: the line is invisible, so the caret and
  // the first typed word belong on the line under it.
  const insert = `${text}\n`;
  return {
    changes: { from: 0, insert },
    selection: EditorSelection.cursor(state.selection.main.head + insert.length),
    scrollIntoView: true,
    userEvent: "hook.page-mode",
  };
}

/**
 * Change the document's default direction: the metadata line goes in at the
 * top, or comes out on the way back to left to right.
 *
 * The transaction is its own user event, because the protection below has to
 * tell this deliberate write from a person typing at the start of the document.
 */
export function setDocumentDirection(state: EditorState, direction: TextDirection): TransactionSpec {
  return writeDocumentMeta(state, {
    direction: direction === "rtl" ? "rtl" : null,
    pages: documentPages(state),
    layout: metaLayout(state.doc.line(1).text),
  });
}

/**
 * Lay the document out as pages on `size` paper, or put it back into one
 * scrolling column with `null`.
 *
 * Nothing but the metadata line changes: the words, the paragraphs and every
 * `::pagebreak` stay exactly where they were. What changes is how a reader
 * walks the document — and that is not reversible line for line, because the
 * pages a page fills up with are laid out again from the text each time.
 */
export function setDocumentPages(state: EditorState, size: PageSize | null): TransactionSpec {
  return writeDocumentMeta(state, {
    direction: metaDirection(state.doc.line(1).text),
    pages: size,
    layout: metaLayout(state.doc.line(1).text),
  });
}

/**
 * Turn every sheet the same way, and drop the per-page turns that would
 * override it. The document's own layout applies to a scrolling column too:
 * it is the direction the PDF opens in and how wide the writing column is.
 */
export function setDocumentLayout(
  state: EditorState,
  layout: PageOrientation,
  clearBreaks = true,
): TransactionSpec {
  const doc = state.doc;
  const first = doc.line(1);
  const present = isMetaLine(first.text);
  const next = {
    direction: metaDirection(first.text),
    pages: metaPages(first.text),
    layout: layout === "landscape" ? ("landscape" as const) : null,
  };
  const text = next.direction || next.pages || next.layout ? metaLine(next) : null;
  const changes: { from: number; to: number; insert: string }[] = [];

  if (text === null) {
    if (present) {
      const to = doc.length > first.to ? first.to + 1 : first.to;
      changes.push({ from: first.from, to, insert: "" });
    }
  } else if (present) {
    changes.push({ from: first.from, to: first.to, insert: text });
  } else {
    changes.push({ from: 0, to: 0, insert: `${text}\n` });
  }

  if (clearBreaks) {
    for (let number = 1; number <= doc.lines; number += 1) {
      const line = doc.line(number);
      if (number === 1 && present) continue;
      if (isPageBreakLine(line.text) && pageBreakLayout(line.text)) {
        changes.push({ from: line.from, to: line.to, insert: pageBreakLine() });
      }
    }
  }

  if (changes.length === 0) return { changes: [] };
  changes.sort((left, right) => left.from - right.from || left.to - right.to);
  const changeSet = state.changes(changes);
  return {
    changes: changeSet,
    selection: state.selection.map(changeSet),
    userEvent: "hook.page-mode",
  };
}

/** A measured page start, before any orientation changes reflow the text. */
export interface PageLayoutStart {
  from: number;
  layout: PageOrientation;
}

/** Turn selected, currently numbered pages in one edit, restoring their neighbours. */
export function setPageLayouts(
  state: EditorState,
  layout: PageOrientation,
  pages: readonly number[],
  starts: readonly PageLayoutStart[],
): TransactionSpec {
  if (!pages.length || !starts.length) return { changes: [] };
  if (pages.some((page) => !Number.isInteger(page) || page < 1 || page > starts.length)) {
    throw new RangeError("The selected page does not exist.");
  }
  const selected = new Set(pages);
  const layouts = starts.map((start, index) => selected.has(index + 1) ? layout : start.layout);
  const metadata = state.update(setDocumentLayout(state, layouts[0], false));
  const edits: { from: number; to: number; insert: string }[] = [];
  for (let index = 1; index < starts.length; index += 1) {
    const line = state.doc.lineAt(starts[index].from);
    let number = line.number;
    if (!isPageBreakLine(line.text)) {
      number -= 1;
      while (number > 0 && !state.doc.line(number).text.trim()) number -= 1;
    }
    const marker = number > 0 ? state.doc.line(number) : null;
    const explicit = marker && marker.from >= starts[index - 1].from && isPageBreakLine(marker.text) ? marker : null;
    const changesLayout = layouts[index] !== layouts[index - 1];
    if (explicit) {
      const existing = pageBreakLayout(explicit.text);
      if (existing !== layouts[index] && (existing || changesLayout)) {
        edits.push({ from: explicit.from, to: explicit.to, insert: pageBreakLine(layouts[index]) });
      }
    } else if (changesLayout) {
      edits.push({ from: line.from, to: line.from, insert: `${pageBreakLine(layouts[index])}\n` });
    }
  }
  const mapped = edits.map((edit) => ({
    ...edit,
    from: metadata.changes.mapPos(edit.from, 1),
    to: metadata.changes.mapPos(edit.to, 1),
  }));
  const changes = metadata.changes.compose(metadata.state.changes(mapped));
  return { changes, selection: state.selection.map(changes), userEvent: "hook.page-mode" };
}

/**
 * The toolbar's page break: a marker on a line of its own, where the caret is.
 *
 * The break falls on a line, not inside one: a caret at the start of a line
 * puts the marker above it, so that line begins the next page, and a caret
 * anywhere else puts it after the line, so what follows moves. Nothing already
 * written is moved between paragraphs, so a break can be placed and taken back
 * without touching the words.
 */
export function insertPageBreak(state: EditorState): TransactionSpec {
  const selection = state.selection.main;
  const line = state.doc.lineAt(selection.from);
  if (markerRule(line.text)) return { changes: [] };
  const marker = pageBreakLine();

  let insert: string;
  let at: number;
  if (!line.text.trim()) {
    insert = `${marker}\n`;
    at = line.from;
  } else if (selection.empty && selection.from === line.from && !isMetaLine(line.text)) {
    insert = `${marker}\n\n`;
    at = line.from;
  } else {
    insert = `\n\n${marker}\n`;
    at = line.to;
  }
  return {
    changes: { from: at, insert },
    selection: EditorSelection.cursor(at + insert.length),
    scrollIntoView: true,
    userEvent: "input",
  };
}

/**
 * The metadata line is invisible, so an ordinary edit can never change it.
 *
 * Typing at the very start of the document happens on the line under the
 * metadata line, so the line stays first and is never duplicated; a delete that
 * reaches it stops at its edge, and one that never leaves it does nothing. The
 * key always does something visible, the way a backspace on an invisible inline
 * marker removes the neighbouring character instead.
 */
export function protectMeta(transaction: Transaction): Transaction | readonly TransactionSpec[] {
  if (!transaction.docChanged) return transaction;
  // Only a person's own typing and deleting is steered away from the line:
  // undo, a document load and the toolbar's write all mean what they say.
  if (!transaction.isUserEvent("input") && !transaction.isUserEvent("delete")) return transaction;
  const doc = transaction.startState.doc;
  const end = metaEnd(doc);
  if (end === null) return transaction;
  const hasNext = doc.length > end;
  const after = hasNext ? end + 1 : end;
  const specs: { from: number; to?: number; insert?: string }[] = [];
  let touched = false;
  let caret: number | null = null;

  transaction.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    let text = inserted.toString();
    if (fromA === toA) {
      if (fromA > end) {
        specs.push({ from: fromA, insert: text });
        return;
      }
      // Typing on the invisible line lands under it, and the line stays first.
      const write = hasNext ? text : `\n${text}`;
      specs.push({ from: after, insert: write });
      caret = after + write.length;
      touched = true;
      return;
    }
    // A replacement that started at the top carried the line with it: the copy
    // it brought back would be the duplicate the line must never have.
    if (hasNext && fromA < after) {
      const breakAt = text.search(/[\r\n]/);
      const head = breakAt === -1 ? text : text.slice(0, breakAt);
      text = isMetaLine(head) ? (breakAt === -1 ? "" : text.slice(breakAt + 1)) : text;
    }
    const from = Math.max(fromA, after);
    const to = Math.max(toA, after);
    if (from !== fromA || to !== toA) touched = true;
    if (to > from || text) specs.push({ from, to, insert: text });
  });
  if (!touched) return transaction;
  if (specs.length === 0) return [{ changes: [] }];

  const changes = transaction.startState.changes(specs);
  const firstReal = Math.min(end + 1, changes.newLength);
  const mapped = transaction.selection
    ? EditorSelection.create(
        transaction.selection.ranges.map((range) => {
          const anchor = Math.max(firstReal, changes.mapPos(range.anchor, 1));
          const head = Math.max(firstReal, changes.mapPos(range.head, -1));
          return EditorSelection.range(anchor, head);
        }),
      )
    : undefined;
  // The user event is an annotation, and the filters that run after this one
  // read it: a person typing must still look like a person typing.
  const event = transaction.annotation(Transaction.userEvent);
  return [
    {
      changes: specs,
      selection: caret !== null ? EditorSelection.cursor(caret) : mapped,
      annotations: event ? [Transaction.userEvent.of(event)] : undefined,
      scrollIntoView: transaction.scrollIntoView,
      effects: transaction.effects,
    },
  ];
}

// ── Toolbar ──────────────────────────────────────────────────────────────────

/**
 * What an inline format writes. Markdown's own words (`**`, `*`, `~~`, `` ` ``)
 * and a directive (`:mark[`) are the same thing to the toolbar: a pair of
 * markers that turn a family on, and whose removal turns it off.
 */
export interface InlineFormat {
  /** The family a toggle turns on and off (`bold`, `underline`, `color`, …). */
  family: string;
  /** Markup written before the text. */
  open: string;
  /** Markup written after it. */
  close: string;
  /** The dialect rule this writes, when it is not Markdown's own syntax. */
  rule?: Rule;
}

/** The four formats Markdown itself spells. */
export const MARK_FORMATS = {
  bold: { family: "bold", open: "**", close: "**" },
  italic: { family: "italic", open: "*", close: "*" },
  strike: { family: "strike", open: "~~", close: "~~" },
  code: { family: "code", open: "`", close: "`" },
} as const satisfies Record<string, InlineFormat>;

/** The same shape for a dialect rule, so one toggle serves both grammars. */
export function ruleFormat(rule: Rule): InlineFormat {
  return { family: rule.family, open: `:${canonical(rule)}[`, close: "]", rule };
}

/** Whether a run is the exact format a button writes, not merely its family. */
function sameFormat(construct: Construct, format: InlineFormat): boolean {
  if (!format.rule) return construct.rule === undefined;
  return construct.rule !== undefined && canonical(construct.rule) === canonical(format.rule);
}

/** The family a parsed run belongs to, from its class or its rule. */
const MARKDOWN_FAMILIES: Record<string, string> = {
  "cm-strong": "bold",
  "cm-em": "italic",
  "cm-strike": "strike",
  "cm-code": "code",
};

function constructFamily(construct: Construct): string | null {
  if (construct.rule) return construct.rule.family;
  return construct.className ? MARKDOWN_FAMILIES[construct.className] ?? null : null;
}

/**
 * A position moved off a line's hidden block marker, to the first visible
 * character. A selection that begins before `## ` or `- ` (select-all, a drag
 * from the margin) must not wrap the marker into the run.
 */
function visibleOffset(state: EditorState, position: number): number {
  const line = state.doc.lineAt(position);
  const info = shape(line.text);
  const start =
    info.kind === "heading" || info.kind === "list"
      ? line.from + info.content
      : line.from + info.quote;
  return position < start ? start : position;
}

/**
 * A selection with the space around it left out of the run.
 *
 * Emphasis cannot start or end with a space (`** word**` shows its markers), so
 * selecting a word and the space beside it formats the word, and the space
 * stays plain.
 */
function trimRange(state: EditorState, from: number, to: number): { from: number; to: number } {
  const doc = state.doc;
  let start = from;
  let end = to;
  while (start < end && /\s/.test(doc.sliceString(start, start + 1))) start += 1;
  while (end > start && /\s/.test(doc.sliceString(end - 1, end))) end -= 1;
  return { from: start, to: end };
}

/** Runs of one inline family that touch a range, in document order. */
function familyConstructs(
  state: EditorState,
  from: number,
  to: number,
  family: string,
): Construct[] {
  return constructsBetween(state, from, to)
    .filter((construct) => construct.kind === "style" && constructFamily(construct) === family)
    .sort((left, right) => left.from - right.from || left.to - right.to);
}

/** The innermost run of a family the caret is on (its ends included). */
function familyConstructAt(state: EditorState, position: number, family: string): Construct | null {
  const doc = state.doc;
  let found: Construct | null = null;
  const nearby = familyConstructs(
    state,
    Math.max(0, position - 1),
    Math.min(doc.length, position + 1),
    family,
  );
  for (const construct of nearby) {
    if (construct.openTo <= position && position <= construct.closeFrom) {
      if (!found || construct.from >= found.from) found = construct;
    }
  }
  return found;
}

/** A run of the family that ends exactly where the caret is. */
function familyEndingAt(state: EditorState, position: number, family: string): Construct | null {
  for (const construct of familyConstructs(state, Math.max(0, position - 1), position, family)) {
    if (construct.to === position) return construct;
  }
  return null;
}

/** A run of the family that starts exactly where the caret is. */
function familyStartingAt(state: EditorState, position: number, family: string): Construct | null {
  for (const construct of familyConstructs(state, position, Math.min(state.doc.length, position + 1), family)) {
    if (construct.from === position) return construct;
  }
  return null;
}

/**
 * Whether a range is already entirely inside one family.
 *
 * The content is what counts, not the markers: selecting a word inside
 * `**word**` is selecting the format. A selection that covers a whole run,
 * markers included, is the same answer — the person selected the formatting.
 */
function coveredByFamily(state: EditorState, from: number, to: number, family: string): boolean {
  if (from >= to) return false;
  const constructs = familyConstructs(state, from, to, family);
  if (constructs.some((construct) => from >= construct.from && to <= construct.to)) return true;
  let cursor = from;
  for (const construct of constructs) {
    if (construct.closeFrom <= from) continue;
    if (construct.openTo > cursor) return false;
    cursor = Math.max(cursor, construct.closeFrom);
    if (cursor >= to) return true;
  }
  return cursor >= to;
}

/**
 * Take a family off a range, keeping the formatting around it.
 *
 * A selection that is the whole run loses both markers. A selection inside it
 * closes the run at its start and opens it again at its end, so the words on
 * either side keep what they had; a selection that starts or ends at the run's
 * edge simply loses that edge. The transaction is one edit, so one undo puts it
 * back, and no marker is ever written twice.
 */
function removeInlineFamily(
  state: EditorState,
  family: string,
  from: number,
  to: number,
  caret: number | null,
): TransactionSpec {
  const doc = state.doc;
  const constructs = familyConstructs(state, from, to, family);
  const changes: { from: number; to?: number; insert?: string }[] = [];
  // A marker cannot sit on either side of a space and still mean emphasis:
  // `**hello **` does not close. When a split lands beside whitespace, the
  // whitespace goes with the plain part and the marker moves to the word.
  const closeAt = (position: number, openTo: number) => {
    let at = position;
    while (at > openTo && /\s/.test(doc.sliceString(at - 1, at))) at -= 1;
    return at;
  };
  const openAt = (position: number, closeFrom: number) => {
    let at = position;
    while (at < closeFrom && /\s/.test(doc.sliceString(at, at + 1))) at += 1;
    return at;
  };
  for (const construct of constructs) {
    const openText = doc.sliceString(construct.from, construct.openTo);
    const closeText = doc.sliceString(construct.closeFrom, construct.to);
    if (from <= construct.openTo && to >= construct.closeFrom) {
      changes.push({ from: construct.from, to: construct.openTo });
      changes.push({ from: construct.closeFrom, to: construct.to });
      continue;
    }
    if (from <= construct.openTo) {
      changes.push({ from: construct.from, to: construct.openTo });
    } else {
      const at = closeAt(from, construct.openTo);
      if (at > construct.openTo) changes.push({ from: at, insert: closeText });
      else changes.push({ from: construct.from, to: construct.openTo });
    }
    if (to >= construct.closeFrom) {
      changes.push({ from: construct.closeFrom, to: construct.to });
    } else {
      const at = openAt(to, construct.closeFrom);
      if (at < construct.closeFrom) changes.push({ from: at, insert: openText });
      else changes.push({ from: construct.closeFrom, to: construct.to });
    }
  }
  if (changes.length === 0) return { changes: [] };
  changes.sort(
    (left, right) =>
      left.from - right.from || (left.to ?? left.from) - (right.to ?? right.from),
  );
  const unique = changes.filter((change, index) => {
    const previous = changes[index - 1];
    return (
      !previous ||
      previous.from !== change.from ||
      (previous.to ?? previous.from) !== (change.to ?? change.from)
    );
  });
  const changeSet = state.changes(unique);
  const selection =
    caret === null
      ? EditorSelection.range(changeSet.mapPos(from, -1), changeSet.mapPos(to, -1))
      : EditorSelection.cursor(changeSet.mapPos(caret, -1));
  return { changes: changeSet, selection, scrollIntoView: true, userEvent: "hook.format" };
}

/**
 * The visible slices of a range, one per block.
 *
 * A paragraph is one block even when it spans lines, so emphasis may cross its
 * soft breaks. A heading, a list item and a blank line are blocks of their own,
 * which is why a format applied across them writes one run per block instead of
 * one run spanning a marker: Markdown has no emphasis across a block boundary,
 * and the markers of a run that tried would show as text.
 */
function blockSlices(state: EditorState, from: number, to: number): { from: number; to: number }[] {
  const doc = state.doc;
  const slices: { from: number; to: number }[] = [];
  const lastNumber = doc.lineAt(to).number;
  let number = doc.lineAt(from).number;
  // The metadata line is the document's setting, never text a format wraps.
  if (number === 1 && isMetaLine(doc.line(1).text)) {
    if (doc.lines === 1) return slices;
    number = 2;
  }
  while (number <= lastNumber) {
    const unit = readUnit(doc, number);
    const firstLine = doc.line(unit.first);
    const lastLine = doc.line(unit.last);
    const info = shape(firstLine.text);
    const contentStart =
      info.kind === "heading" || info.kind === "list"
        ? firstLine.from + info.content
        : firstLine.from + info.quote;
    let start = Math.max(from, contentStart);
    let end = Math.min(to, lastLine.to);
    while (start < end && /\s/.test(doc.sliceString(start, start + 1))) start += 1;
    while (end > start && /\s/.test(doc.sliceString(end - 1, end))) end -= 1;
    if (end > start) slices.push({ from: start, to: end });
    number = unit.last + 1;
  }
  return slices;
}

/**
 * Whether a range is already all in one family, across blocks too.
 *
 * A blank line or a list marker between two runs is not inside either one, so
 * the contiguous test alone says no; the visible slices are what the person
 * selected, and if each of them is already formatted the answer is yes.
 */
function fullyCovered(state: EditorState, from: number, to: number, family: string): boolean {
  if (coveredByFamily(state, from, to, family)) return true;
  if (state.doc.lineAt(from).number === state.doc.lineAt(to).number) return false;
  const slices = blockSlices(state, from, to);
  return (
    slices.length > 1 &&
    slices.every((slice) => coveredByFamily(state, slice.from, slice.to, family))
  );
}

/**
 * Put a format on a range as one run.
 *
 * Every run of the same family that the range touches is folded in first, so a
 * second pair can never be nested around an existing one: the words become one
 * run of the format, which is what pressing the button a second time then
 * takes off. The whole edit is one replacement, hence one undo step.
 */
function wrapInline(
  state: EditorState,
  from: number,
  to: number,
  format: InlineFormat,
): TransactionSpec {
  const doc = state.doc;
  // A range across block boundaries is formatted one block at a time; a range
  // inside one block (even a paragraph across several lines) is one run.
  if (doc.lineAt(from).number !== doc.lineAt(to).number) {
    const slices = blockSlices(state, from, to);
    if (slices.length !== 1 || slices[0].from !== from || slices[0].to !== to) {
      const changes: { from: number; to: number; insert: string }[] = [];
      for (const slice of slices) {
        const spec = wrapInline(state, slice.from, slice.to, format);
        const change = spec.changes as { from?: number; to?: number; insert?: string };
        if (typeof change.from !== "number") continue;
        changes.push({
          from: change.from,
          to: change.to ?? change.from,
          insert: change.insert ?? "",
        });
      }
      if (changes.length === 0) return { changes: [] };
      changes.sort((left, right) => left.from - right.from || left.to - right.to);
      const changeSet = state.changes(changes);
      return {
        changes: changeSet,
        selection: EditorSelection.range(changeSet.mapPos(from, -1), changeSet.mapPos(to, -1)),
        scrollIntoView: true,
        userEvent: "hook.format",
      };
    }
  }

  // A format never wraps the document's metadata line.
  if (isMetaLine(doc.lineAt(from).text)) return { changes: [] };

  const targets = familyConstructs(state, from, to, format.family);
  let regionFrom = from;
  let regionTo = to;
  for (const construct of targets) {
    regionFrom = Math.min(regionFrom, construct.from);
    regionTo = Math.max(regionTo, construct.to);
  }
  const cuts: Removed[] = [];
  for (const construct of targets) {
    cuts.push({ from: construct.from, to: construct.openTo });
    cuts.push({ from: construct.closeFrom, to: construct.to });
  }
  cuts.sort((left, right) => left.from - right.from || left.to - right.to);

  let text = "";
  let cursor = regionFrom;
  for (const cut of cuts) {
    if (cut.to <= cursor) continue;
    if (cut.from > cursor) text += doc.sliceString(cursor, cut.from);
    cursor = Math.max(cursor, cut.to);
  }
  if (cursor < regionTo) text += doc.sliceString(cursor, regionTo);

  // Inline code has to be fenced by more backticks than its own text holds, or
  // the first run inside it would close the code and leak the rest as markers.
  let open = format.open;
  let close = format.close;
  if (format.family === "code") {
    const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
    open = "`".repeat(longest + 1);
    close = open;
  }
  const insert = `${open}${text}${close}`;
  return {
    changes: { from: regionFrom, to: regionTo, insert },
    selection: EditorSelection.range(
      regionFrom + open.length,
      regionFrom + open.length + text.length,
    ),
    scrollIntoView: true,
    userEvent: "hook.format",
  };
}

// A format waiting for text, kept by the editor rather than written into the
// buffer: an armed format writes nothing, so no empty marker pair can leak
// before the first character arrives.
interface PendingFormat {
  family: string;
  open: string;
  close: string;
}

export const setPendingFormat = StateEffect.define<readonly PendingFormat[]>();

export const pendingFormats = StateField.define<readonly PendingFormat[]>({
  create: () => [],
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setPendingFormat)) return effect.value;
    }
    // Moving the caret reads the formatting under it; it does not keep a
    // keyboard toggle armed from somewhere else.
    if (transaction.docChanged || transaction.selection) return [];
    return value;
  },
});

/**
 * The transaction filter that writes an armed format around the next typing.
 *
 * The markers and the characters are one transaction, so Undo takes both back
 * in one step, and the live preview hides them from the first frame.
 */
function applyPendingFormat(
  transaction: Transaction,
): Transaction | readonly TransactionSpec[] {
  const pending = transaction.startState.field(pendingFormats, false);
  if (!pending || pending.length === 0 || !transaction.docChanged) return transaction;
  if (!transaction.isUserEvent("input")) return transaction;
  // Another filter (the run-edge one) already decided the format for this edit.
  if (transaction.effects.some((effect) => effect.is(setPendingFormat))) return transaction;

  let from = -1;
  let to = -1;
  let text = "";
  let insertions = 0;
  transaction.changes.iterChanges((_fromA, _toA, fromB, toB, inserted) => {
    insertions += 1;
    from = fromB;
    to = toB;
    text = inserted.toString();
  });
  // A keystroke is one insertion. Anything else (a paste carrying a block, a
  // several-range edit) is left as the person's own text.
  if (insertions !== 1 || !text || from < 0) return transaction;
  // A line break spends the arm: the next line starts plain.
  if (/[\r\n]/.test(text)) return transaction;
  // A space is plain itself, but it does not disarm the format: the person is
  // still writing in it, and the next word is where the markers belong.
  if (!text.trim()) {
    return [transaction, { sequential: true, effects: setPendingFormat.of(pending) }];
  }

  const open = pending.map((item) => item.open).join("");
  const close = [...pending].reverse().map((item) => item.close).join("");
  return [
    transaction,
    {
      sequential: true,
      changes: [
        { from, insert: open },
        { from: to, insert: close },
      ],
      selection: EditorSelection.cursor(to + open.length),
      effects: setPendingFormat.of([]),
      scrollIntoView: true,
    },
  ];
}

/** Families whose delimiter cannot touch a space: Markdown's own emphasis. */
const EMPHASIS_FAMILIES = new Set(["bold", "italic", "strike"]);

/**
 * Whitespace typed at the edge of a bold (or italic, or struck) run.
 *
 * `**x **` is not emphasis: a closing delimiter cannot sit after a space, and
 * the moment a person hits space the markers would flash as text. The space
 * belongs outside the run, and the run stays armed for the next word — so the
 * next word is bold too, without a second pair written beside the first.
 * At the start of a run the space goes before the opening marker instead.
 */
function applyRunEdge(
  transaction: Transaction,
): Transaction | TransactionSpec | readonly TransactionSpec[] {
  if (!transaction.docChanged || !transaction.isUserEvent("input")) return transaction;
  const start = transaction.startState;
  const selection = start.selection.main;
  if (!selection.empty) return transaction;

  let text = "";
  let insertions = 0;
  transaction.changes.iterChanges((_fromA, _toA, _fromB, _toB, inserted) => {
    insertions += 1;
    text = inserted.toString();
  });
  if (insertions !== 1 || !text || /[\r\n]/.test(text) || text.trim()) return transaction;

  const caret = selection.from;
  const nearby = constructsBetween(
    start,
    Math.max(0, caret - 1),
    Math.min(start.doc.length, caret + 1),
  ).filter((construct) => construct.kind === "style");
  const event = transaction.annotation(Transaction.userEvent);
  const annotations = event ? [Transaction.userEvent.of(event)] : undefined;

  // The end first: a run whose closing markup starts exactly at the caret.
  let ending: Construct | null = null;
  for (const construct of nearby) {
    const family = constructFamily(construct);
    if (!family || !EMPHASIS_FAMILIES.has(family)) continue;
    if (construct.closeFrom !== caret) continue;
    if (!ending || construct.from > ending.from) ending = construct;
  }
  if (ending) {
    const family = constructFamily(ending);
    const open = start.doc.sliceString(ending.from, ending.openTo);
    const close = start.doc.sliceString(ending.closeFrom, ending.to);
    const pending = start.field(pendingFormats, false) ?? [];
    const spec: TransactionSpec = {
      changes: { from: ending.to, insert: text },
      selection: EditorSelection.single(ending.to + text.length),
      annotations,
      // An armed format is what the person chose; the run's own family is the
      // fallback when they were simply typing at its end.
      effects: pending.length
        ? [setPendingFormat.of(pending)]
        : family
          ? [setPendingFormat.of([{ family, open, close }])]
          : [],
      scrollIntoView: transaction.scrollIntoView,
    };
    return spec;
  }

  // The start: a run whose opening markup ends exactly at the caret.
  let starting: Construct | null = null;
  for (const construct of nearby) {
    const family = constructFamily(construct);
    if (!family || !EMPHASIS_FAMILIES.has(family)) continue;
    if (construct.openTo !== caret) continue;
    if (!starting || construct.from < starting.from) starting = construct;
  }
  if (starting) {
    const spec: TransactionSpec = {
      changes: { from: starting.from, insert: text },
      // The opening marker moved right by the space; the caret stays inside.
      selection: EditorSelection.single(starting.openTo + text.length),
      annotations,
      scrollIntoView: transaction.scrollIntoView,
    };
    return spec;
  }
  return transaction;
}

/**
 * The editor extension that makes an empty caret's format work: the pending
 * state, the filter that wraps the first typed text, and the one that keeps a
 * space typed at a run's edge from putting a marker next to it. It belongs in
 * source mode too, where the markers are visible by design.
 */
export function formatAssist(): Extension {
  return [
    pendingFormats,
    // The live preview's filters may run first; they only steer a person's own
    // edits, so wrapping the typed text here is still one transaction (and one
    // undo step) either way.
    EditorState.transactionFilter.of(applyPendingFormat),
    // Added last, so it runs first: a space at a run's edge moves before the
    // pending filter decides whether to write a marker pair.
    EditorState.transactionFilter.of(applyRunEdge),
  ];
}

/**
 * What the toolbar should draw as pressed: the format at the caret or in the
 * selection, plus any format armed for the next typing.
 */
export function activeFormats(state: EditorState): ReadonlySet<string> {
  const active = new Set<string>();
  const pending = state.field(pendingFormats, false) ?? [];
  for (const item of pending) active.add(item.family);

  const selection = state.selection.main;
  const start = visibleOffset(state, Math.min(selection.from, selection.to));
  const end = Math.max(start, visibleOffset(state, Math.max(selection.from, selection.to)));
  const visible = trimRange(state, start, end);
  const from = visible.from;
  const to = visible.to;
  const families = new Set<string>();
  for (const construct of constructsBetween(state, from, to)) {
    if (construct.className === "cm-link") {
      active.add("link");
      continue;
    }
    const family = constructFamily(construct);
    if (family) families.add(family);
  }
  // A selection that is only partly formatted is not "bold" for the toolbar:
  // pressing the button would add the format to the rest, not take it off.
  for (const family of families) {
    if (selection.empty || fullyCovered(state, from, to, family)) {
      active.add(family);
    }
  }

  const first = state.doc.lineAt(from);
  const last = state.doc.lineAt(to > from ? to - 1 : to);
  const infos: LineShape[] = [];
  for (let number = first.number; number <= last.number; number += 1) {
    infos.push(shape(state.doc.line(number).text));
  }
  const alignment = alignmentAt(state);
  if (alignment) active.add(`align-${alignment}`);
  // The direction buttons read the passage's setting, or the page's when the
  // caret is outside a `:::rtl`/`:::ltr` wrapper.
  const direction = directionSpan(state);
  active.add(`dir-${direction?.rule.dir ?? documentDirection(state)}`);
  // A line inside a fence or an indented code block is code, whatever it
  // starts with; the line buttons have nothing to say about it.
  if (!isCode(state, from)) {
    if (infos.length > 0 && infos.every((info) => info.kind === "heading")) {
      const level = infos[0].level;
      if (infos.every((info) => info.level === level)) active.add(`heading${level}`);
    }
    if (infos.every((info) => !!info.list && !info.list.ordered && !info.list.task)) {
      active.add("bullet");
    }
    if (infos.every((info) => !!info.list?.ordered && !info.list.task)) active.add("number");
    if (infos.every((info) => !!info.list?.task)) active.add("check");
    if (infos.every((info) => info.quote > 0)) active.add("quote");
  }
  return active;
}

/**
 * Turn a format on or off at an empty caret.
 *
 * A run under the caret is kept: pressing the format there finishes the run,
 * stepping the caret out after its closing marker so the next character is
 * plain. Another rule in the same family is replaced when `replaceDifferent`
 * is set (a colour chosen inside another colour). A caret just outside a run
 * of the exact format moves to its content edge, so typing extends that run
 * instead of writing a second pair. Otherwise the format is armed for the next
 * typed text.
 */
function toggleAtCaret(
  state: EditorState,
  format: InlineFormat,
  replaceDifferent: boolean,
): TransactionSpec {
  const selection = state.selection.main;
  const caret = visibleOffset(state, selection.from);
  const pending = state.field(pendingFormats, false) ?? [];
  if (pending.some((item) => item.family === format.family && item.open === format.open)) {
    return {
      effects: setPendingFormat.of(pending.filter((item) => item.family !== format.family)),
    };
  }

  const enclosing = familyConstructAt(state, caret, format.family);
  if (enclosing) {
    // A caret inside a run toggles the *typing* state, not the words already
    // there: the run stays, and the caret steps out after its closing marker
    // so the next character is plain. Selecting the words is how a person
    // takes the format off them.
    if (sameFormat(enclosing, format)) {
      return {
        selection: EditorSelection.cursor(enclosing.to),
        userEvent: "hook.format",
      };
    }
    if (replaceDifferent) {
      return wrapInline(state, enclosing.openTo, enclosing.closeFrom, format);
    }
    return removeInlineFamily(
      state,
      format.family,
      enclosing.openTo,
      enclosing.closeFrom,
      caret,
    );
  }

  // A caret just outside a run of the same format inherits it by moving to the
  // content edge (the markers are hidden, so the caret looks still). Two pairs
  // written side by side would merge into one run with the middle markers
  // showing as text; there is no reason to write them.
  const ending = familyEndingAt(state, caret, format.family);
  if (ending && sameFormat(ending, format)) {
    return { selection: EditorSelection.cursor(ending.closeFrom) };
  }
  const starting = familyStartingAt(state, caret, format.family);
  if (starting && sameFormat(starting, format)) {
    return { selection: EditorSelection.cursor(starting.openTo) };
  }
  return {
    selection: EditorSelection.cursor(caret),
    effects: setPendingFormat.of([
      ...pending.filter((item) => item.family !== format.family),
      { family: format.family, open: format.open, close: format.close },
    ]),
  };
}

/**
 * Turn an inline format on or off.
 *
 * With a selection: a range already in the family loses it; anything else
 * becomes one run of it. With an empty caret: the run under the caret is
 * finished — its words stay formatted and the next typing is plain — an armed
 * format is disarmed, and otherwise the format waits for the next typed text
 * (`formatAssist` writes it then). Nothing is ever written into the buffer just
 * to be deleted again.
 */
export function toggleInline(state: EditorState, format: InlineFormat): TransactionSpec {
  const selection = state.selection.main;
  if (selection.empty) return toggleAtCaret(state, format, false);
  const start = visibleOffset(state, Math.min(selection.from, selection.to));
  const end = Math.max(start, visibleOffset(state, Math.max(selection.from, selection.to)));
  const visible = trimRange(state, start, end);
  if (visible.from === visible.to) return { changes: [] };
  if (fullyCovered(state, visible.from, visible.to, format.family)) {
    return removeInlineFamily(state, format.family, visible.from, visible.to, null);
  }
  return wrapInline(state, visible.from, visible.to, format);
}

/**
 * Apply a dialect rule, or take its family off.
 *
 * `null` removes the colour (or other family) around the selection; a rule
 * replaces another member of its family instead of nesting. An empty caret arms
 * the format for the next typed text (or finishes the run it is already in)
 * rather than writing `:mark[]` into the document.
 */
export function applyRule(state: EditorState, rule: Rule | null, family: string): TransactionSpec | null {
  const selection = state.selection.main;
  const start = visibleOffset(state, Math.min(selection.from, selection.to));
  const end = Math.max(start, visibleOffset(state, Math.max(selection.from, selection.to)));
  const visible = trimRange(state, start, end);
  const from = visible.from;
  const to = visible.to;
  if (!rule) {
    if (selection.empty) {
      const enclosing = familyConstructAt(state, visibleOffset(state, selection.from), family);
      if (!enclosing) return null;
      return removeInlineFamily(
        state,
        family,
        enclosing.openTo,
        enclosing.closeFrom,
        visibleOffset(state, selection.from),
      );
    }
    if (from === to || familyConstructs(state, from, to, family).length === 0) return null;
    return removeInlineFamily(state, family, from, to, null);
  }

  if (selection.empty) return toggleAtCaret(state, ruleFormat(rule), true);
  if (from === to) return { changes: [] };

  const targets = familyConstructs(state, from, to, family);
  const same =
    targets.length > 0 &&
    fullyCovered(state, from, to, family) &&
    targets.every(
      (construct) =>
        construct.rule !== undefined && canonical(construct.rule) === canonical(rule),
    );
  if (same) return removeInlineFamily(state, family, from, to, null);
  return wrapInline(state, from, to, ruleFormat(rule));
}

// ── Line formats ─────────────────────────────────────────────────────────────

export type LinePrefix =
  | "heading1"
  | "heading2"
  | "heading3"
  | "bullet"
  | "number"
  | "check"
  | "quote";

/**
 * Apply (or take off) a line's format for every line in the selection.
 *
 * A heading, a list item and a quote are one marker at the start of the line;
 * a second press removes exactly that marker and nothing else. A bulleted item
 * writes `-`, `*` or `+` by its nesting depth, so an indented list keeps its
 * levels distinct in the source as well as on screen. Every change is one
 * transaction, so Undo takes the whole list back at once.
 */
export function toggleLinePrefix(state: EditorState, kind: LinePrefix): TransactionSpec {
  const selection = state.selection.main;
  const doc = state.doc;
  const first = doc.lineAt(selection.from);
  const last = doc.lineAt(selection.to > selection.from ? selection.to - 1 : selection.to);
  const lines = [];
  for (let number = first.number; number <= last.number; number += 1) lines.push(doc.line(number));

  const level = kind === "heading1" ? 1 : kind === "heading2" ? 2 : kind === "heading3" ? 3 : 0;
  const has = (info: LineShape): boolean => {
    if (kind === "quote") return info.quote > 0;
    if (kind === "bullet") return !!info.list && !info.list.ordered && !info.list.task;
    if (kind === "number") return !!info.list?.ordered && !info.list.task;
    if (kind === "check") return !!info.list?.task;
    return info.kind === "heading" && info.level === level;
  };
  const remove = lines.every((line) => has(shape(line.text)));

  const changes: { from: number; to?: number; insert?: string }[] = [];
  lines.forEach((line, index) => {
    const info = shape(line.text);
    if (kind === "quote") {
      if (remove) {
        if (info.quote > 0) changes.push({ from: line.from, to: line.from + info.quote });
      } else if (info.quote === 0) {
        changes.push({ from: line.from, insert: "> " });
      }
      return;
    }

    // The marker sits after the quote and the indentation, so a list inside a
    // quote stays inside it and an indented item keeps its depth. A heading is
    // the exception: four spaces of indentation is a code block in Markdown, so
    // a heading written on an indented line drops the indent and stands at the
    // top level of its quote.
    const headingLine = kind === "heading1" || kind === "heading2" || kind === "heading3";
    const base = line.from + info.quote;
    const body = line.text.slice(info.quote);
    const lead = /^[ \t]*/.exec(body)?.[0] ?? "";
    const at = headingLine ? base : base + lead.length;
    const marked = info.kind === "heading" || info.kind === "list";
    const markerEnd = headingLine
      ? marked
        ? Math.max(at, line.from + info.content)
        : base + lead.length
      : marked
        ? Math.max(at, line.from + info.content)
        : at;

    if (remove) {
      if (markerEnd > at) changes.push({ from: at, to: markerEnd });
      return;
    }
    const prefix =
      kind === "bullet"
        ? `${bulletMarkerAt(indentWidth(lead))} `
        : kind === "number"
          ? `${index + 1}. `
          : kind === "check"
            ? "- [ ] "
            : `${"#".repeat(level)} `;
    changes.push({ from: at, to: markerEnd, insert: prefix });
  });

  if (changes.length === 0) return { changes: [] };
  changes.sort((left, right) => left.from - right.from || (left.to ?? left.from) - (right.to ?? right.from));
  const changeSet = state.changes(changes);
  return {
    changes: changeSet,
    selection:
      selection.empty
        ? EditorSelection.cursor(changeSet.mapPos(selection.from, 1))
        : EditorSelection.range(changeSet.mapPos(selection.from, 1), changeSet.mapPos(selection.to, -1)),
    scrollIntoView: true,
    userEvent: "hook.format",
  };
}

/** A line's hidden block prefix, repeated when a line splits in the middle. */
function linePrefix(text: string): string {
  const info = shape(text);
  if (info.kind === "heading" || info.kind === "list") return text.slice(0, info.content);
  if (info.quote > 0) return text.slice(0, info.quote);
  return "";
}

/**
 * Enter inside an inline run, without splitting its markers.
 *
 * The markers are invisible, so the caret at the start of bold text sits after
 * `**`; a plain newline there would move the words away from the opening marker
 * and leave `**` on a line of its own. At the start this opens a line above the
 * run, at the end one below it, and in the middle it closes the run and opens a
 * new one on the next line. A list, quote or heading prefix is repeated, so the
 * line keeps its block as well as its formatting.
 *
 * Returns `null` outside an inline run, so Enter keeps its ordinary meaning.
 */
export function enterInline(state: EditorState): TransactionSpec | null {
  if (state.readOnly) return null;
  if (state.selection.ranges.length !== 1) return null;
  const selection = state.selection.main;
  if (!selection.empty) return null;
  const position = selection.from;
  const doc = state.doc;
  if (isCode(state, position)) return null;

  const construct = constructsBetween(
    state,
    Math.max(0, position - 1),
    Math.min(doc.length, position + 1),
  )
    .filter(
      (candidate) =>
        candidate.kind === "style" &&
        candidate.openTo < candidate.closeFrom &&
        position >= candidate.openTo &&
        position <= candidate.closeFrom,
    )
    .sort((left, right) => left.to - left.from - (right.to - right.from))[0];
  if (!construct) return null;

  const line = doc.lineAt(construct.from);
  const prefix = linePrefix(line.text);
  if (position <= construct.openTo) {
    // Start of the text: open a line above the run, or above its whole block
    // when the run sits after a list/quote/heading marker.
    const at = prefix ? line.from : construct.from;
    return {
      changes: { from: at, insert: "\n" },
      selection: EditorSelection.cursor(at),
      scrollIntoView: true,
      userEvent: "hook.format",
    };
  }
  if (position >= construct.closeFrom) {
    return {
      changes: { from: construct.to, insert: "\n" },
      selection: EditorSelection.cursor(construct.to + 1),
      scrollIntoView: true,
      userEvent: "hook.format",
    };
  }

  const open = doc.sliceString(construct.from, construct.openTo);
  const close = doc.sliceString(construct.closeFrom, construct.to);
  const insert = `${close}\n${prefix}${open}`;
  return {
    changes: { from: position, insert },
    selection: EditorSelection.cursor(position + close.length + 1 + prefix.length + open.length),
    scrollIntoView: true,
    userEvent: "hook.format",
  };
}

/**
 * Enter inside a heading, without losing the heading.
 *
 * At the start a paragraph opens above the heading; at the end one opens below;
 * in the middle the line splits into two headings of the same level, with the
 * marker repeated on the new line; an empty heading becomes a plain paragraph.
 * Returns `null` on every other line, so Enter keeps its ordinary meaning.
 */
export function enterHeading(state: EditorState): TransactionSpec | null {
  if (state.readOnly) return null;
  if (state.selection.ranges.length !== 1) return null;
  const selection = state.selection.main;
  if (!selection.empty) return null;
  const line = state.doc.lineAt(selection.from);
  const info = shape(line.text);
  if (info.kind !== "heading") return null;
  if (isCode(state, line.from)) return null;

  const contentStart = line.from + info.content;
  const text = line.text.slice(info.content);
  if (!text.trim()) {
    // There is no heading to keep: the marker goes and a plain line stays.
    return {
      changes: { from: line.from, to: contentStart, insert: "" },
      selection: EditorSelection.cursor(line.from),
      scrollIntoView: true,
      userEvent: "hook.format",
    };
  }
  if (selection.from <= contentStart) {
    return {
      changes: { from: line.from, insert: "\n" },
      selection: EditorSelection.cursor(line.from),
      scrollIntoView: true,
      userEvent: "hook.format",
    };
  }
  if (selection.from >= line.to) {
    return {
      changes: { from: line.to, insert: "\n" },
      selection: EditorSelection.cursor(line.to + 1),
      scrollIntoView: true,
      userEvent: "hook.format",
    };
  }
  // The same prefix the line already has, quote included: the second half is a
  // heading of the same level, not a paragraph under one.
  const prefix = line.text.slice(0, info.content);
  const insert = `\n${prefix}`;
  return {
    changes: { from: selection.from, insert },
    selection: EditorSelection.cursor(selection.from + insert.length),
    scrollIntoView: true,
    userEvent: "hook.format",
  };
}

/** The alignment the caret is inside, or null for the paragraph's default. */
export function alignmentAt(state: EditorState): Align | null {
  const number = state.doc.lineAt(state.selection.main.head).number;
  let found: BlockSpan | null = null;
  for (const span of blockSpans(state.doc)) {
    if (!span.rule.align || span.closeLine === 0) continue;
    if (number >= span.openLine && number <= span.closeLine) found = span;
  }
  return found ? spanAlign(found) : null;
}

/**
 * Set, change or clear the alignment of the selected paragraphs.
 *
 * Alignment is a paragraph property, so the line range is widened to the whole
 * paragraphs the selection touches before anything is written. An existing
 * align fence in that range is folded in — its fences are removed and the body
 * is fenced once with the new value — so an edit can never nest one alignment
 * inside another. Clearing removes the fence and leaves the body; the paragraph
 * then follows its own text direction again.
 */
export function setAlignment(state: EditorState, align: WritableAlign | null): TransactionSpec {
  if (state.readOnly) return { changes: [] };
  const selection = state.selection.main;
  const doc = state.doc;
  let first = doc.lineAt(selection.from).number;
  let last = doc.lineAt(selection.to > selection.from ? selection.to - 1 : selection.to).number;

  // The metadata line is the document's setting, never a paragraph.
  if (first === 1 && isMetaLine(doc.line(1).text)) {
    if (doc.lines === 1) return { changes: [] };
    first = 2;
    last = Math.max(last, 2);
  }

  // A part of a paragraph is the whole paragraph: alignment is never applied to
  // one line of one.
  while (first > 1 && continues(doc.line(first - 1).text, doc.line(first).text)) first -= 1;
  while (last < doc.lines && continues(doc.line(last).text, doc.line(last + 1).text)) last += 1;

  const spans = blockSpans(doc).filter((span) => span.rule.align && span.closeLine !== 0);
  // Touching an existing fence means the whole fence is in the edit. Repeating
  // this matters for an older document that already nested one alignment in
  // another: both fences go, and the body is fenced once.
  let widened = true;
  while (widened) {
    widened = false;
    for (const span of spans) {
      if (span.openLine > last || span.closeLine < first) continue;
      const nextFirst = Math.min(first, span.openLine);
      const nextLast = Math.max(last, span.closeLine);
      if (nextFirst !== first || nextLast !== last) {
        first = nextFirst;
        last = nextLast;
        widened = true;
      }
    }
  }

  const fenceLines = new Set<number>();
  for (const span of spans) {
    if (span.openLine < first || span.closeLine > last) continue;
    fenceLines.add(span.openLine);
    fenceLines.add(span.closeLine);
  }

  // A table cell has its own alignment; a document fence cannot be put inside
  // one, so an action aimed at a table is left to the table.
  if (selectionTouchesTable(state, first, last)) return { changes: [] };

  const bodyLines: string[] = [];
  for (let number = first; number <= last; number += 1) {
    if (!fenceLines.has(number)) bodyLines.push(doc.line(number).text);
  }
  const body = bodyLines.join("\n");
  const opening = doc.line(first).text;
  const info = shape(opening);
  const prefix = info.quote > 0 ? opening.slice(0, info.quote) : /^[ \t]*/.exec(opening)?.[0] ?? "";
  const head = align ? `${prefix}:::align{at=${align}}` : "";
  const replacement = align
    ? body.trim()
      ? `${head}\n${body}\n${prefix}:::`
      : `${head}\n\n${prefix}:::`
    : body.trim()
      ? body
      : "";

  const from = doc.line(first).from;
  const to = doc.line(last).to;
  if (doc.sliceString(from, to) === replacement) return { changes: [] };
  const bodyStart = from + (align ? head.length + 1 : 0);
  return {
    changes: { from, to, insert: replacement },
    selection: EditorSelection.range(bodyStart, bodyStart + body.length),
    scrollIntoView: true,
    userEvent: "hook.format",
  };
}

/** Whether any selected line belongs to a GFM table. */
function selectionTouchesTable(state: EditorState, first: number, last: number): boolean {
  const tree = ensureSyntaxTree(state, state.doc.length, 100) ?? syntaxTree(state);
  for (let number = first; number <= last; number += 1) {
    let node = tree.resolveInner(state.doc.line(number).from, 1);
    while (node.parent && node.name !== "Table") node = node.parent;
    if (node.name === "Table") return true;
  }
  return false;
}

/**
 * Fence the selected whole lines in a block rule: a callout, or a direction
 * wrapper. An empty body still gets a fence to type in, and the caret goes
 * where the next keystroke belongs — the title of a callout, the body of a
 * direction wrapper.
 */
export function wrapBlock(state: EditorState, rule: Rule): TransactionSpec {
  const selection = state.selection.main;
  const doc = state.doc;
  // The document's own metadata line is never part of what a fence wraps: it
  // is not text a reader sees, so a select-all must not move it into the body.
  const line = doc.lineAt(selection.from);
  const firstLine = line.number === 1 && doc.lines > 1 && isMetaLine(line.text) ? 2 : line.number;
  const from = doc.line(firstLine).from;
  const to = doc.lineAt(selection.to).to;
  const body = doc.sliceString(from, to);
  const name = canonical(rule);
  const title = rule.defaultLabel ?? "Note";
  const head = rule.dir ? `:::${name}` : `:::${name}[${title}]`;
  const text = body.trim() ? `${head}\n${body}\n:::` : `${head}\n\n:::`;
  // A direction wrapper keeps the lines it wrapped selected, so the passage it
  // flipped is the passage the next action sees; a callout selects its title.
  const start = from + head.length + 1;
  const titleFrom = from + 3 + name.length + 1;
  const selectionAfter = rule.dir
    ? { anchor: start, head: start + body.length }
    : { anchor: titleFrom, head: titleFrom + title.length };
  return {
    changes: { from, to, insert: text },
    selection: selectionAfter,
    scrollIntoView: true,
    userEvent: "input",
  };
}

/** The innermost `:::rtl`/`:::ltr` the selection is inside, fences included. */
function directionSpan(state: EditorState): BlockSpan | null {
  const selection = state.selection.main;
  const firstLine = state.doc.lineAt(selection.from).number;
  const lastLine = state.doc.lineAt(selection.to).number;
  let found: BlockSpan | null = null;
  for (const span of blockSpans(state.doc)) {
    if (!span.rule.dir) continue;
    const end = span.closeLine === 0 ? Number.MAX_SAFE_INTEGER : span.closeLine;
    if (firstLine >= span.openLine && lastLine <= end) found = span;
  }
  return found;
}

/** Take the fences off: the lines they held stay, in the page's direction. */
function unwrapBlock(state: EditorState, span: BlockSpan): TransactionSpec {
  const doc = state.doc;
  const open = doc.line(span.openLine);
  // The opening line goes with the break after it.
  const changes = [{ from: open.from, to: Math.min(open.to + 1, doc.length) }];
  if (span.closeLine !== 0) {
    const close = doc.line(span.closeLine);
    // The closing line goes with a break of its own. At the end of the
    // document the break is the one above it, so the last body line is not
    // left ending in an empty one.
    if (close.number < doc.lines) {
      changes.push({ from: close.from, to: close.to + 1 });
    } else if (close.from > open.to) {
      changes.push({ from: Math.max(open.to + 1, close.from - 1), to: close.to });
    }
  }
  return { changes, scrollIntoView: true, userEvent: "hook.direction" };
}

/**
 * Set a direction explicitly, rather than flipping the current one.
 *
 * A selected passage is wrapped in `:::rtl` or `:::ltr`; pressing the same
 * direction again takes the wrapper off. With a caret this is the document's
 * default, exactly like the one-button toggle. It is two transactions' worth of
 * meaning but still one edit, so undo reverses the whole choice.
 */
export function setBlockDirection(
  state: EditorState,
  direction: TextDirection,
): TransactionSpec {
  if (state.readOnly) return { changes: [] };
  const span = directionSpan(state);
  if (span) {
    if (span.rule.dir === direction) return unwrapBlock(state, span);
    return {
      changes: { from: span.nameFrom, to: span.nameTo, insert: direction },
      scrollIntoView: true,
      userEvent: "hook.direction",
    };
  }
  if (state.selection.main.empty) return setDocumentDirection(state, direction);
  const rule = ruleFor(direction, "block");
  return rule ? wrapBlock(state, rule) : { changes: [] };
}

/**
 * The toolbar's direction button.
 *
 * With a caret it changes the document's default: `::meta{direction=rtl}` on
 * the top line, or off again. With a selection it wraps the selected lines in
 * `:::rtl` … `:::`, and a second press inside that wrapper takes it off: the
 * wrapper is the passage's setting, and the button is how it goes away.
 */
export function toggleDirection(state: EditorState): TransactionSpec {
  const span = directionSpan(state);
  if (span) return unwrapBlock(state, span);
  const direction: TextDirection = documentDirection(state) === "rtl" ? "ltr" : "rtl";
  if (state.selection.main.empty) return setDocumentDirection(state, direction);
  const rule = ruleFor(direction, "block");
  return rule ? wrapBlock(state, rule) : { changes: [] };
}

/** The link under a position, for the editor's hover card. */
export function linkAt(
  state: EditorState,
  position: number,
): { from: number; to: number; href: string; hostname: string } | null {
  for (const construct of constructsBetween(state, position, position)) {
    if (construct.className !== "cm-link" || !construct.href) continue;
    try {
      const url = new URL(construct.href);
      return { from: construct.openTo, to: construct.closeFrom, href: construct.href, hostname: url.hostname };
    } catch {
      return null;
    }
  }
  return null;
}
