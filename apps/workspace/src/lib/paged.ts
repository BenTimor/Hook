/**
 * Pages in the formatted editor.
 *
 * The document is still one buffer of lines — pages are a layout over it, never
 * a second copy of the text. The layout is drawn with one block widget per page
 * boundary: the paper the page above is short of, its bottom margin, a thin
 * strip of canvas, and the next page's top margin. Every page is therefore a
 * whole sheet, as tall as it prints; the last one too, because the paper it is
 * short of is the content's own bottom padding (`--page-tail`, set when the
 * page is measured). Nothing is written to the Markdown, so turning pages off
 * puts the document back together and leaves every `::pagebreak` where the
 * person (or the agent) put it.
 *
 * Where a page fills up is measured from CodeMirror's own line geometry — the
 * height of each line's block, added up — so the bands the editor draws can
 * never move their own boundaries: the height a band adds is taken back off the
 * line it sits above. A page cut early by a `::pagebreak` gets the missing
 * paper in that band, which is what stops a short page from looking half a
 * sheet tall.
 *
 * The exception, deliberately, is `::pagebreak`: it is a rule, not a
 * measurement, so the line under it always starts a page. A marker with a
 * `layout` also turns the sheet the next page is drawn on, which is how one
 * landscape page sits inside a portrait document.
 */

import { StateEffect, StateField } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";

import {
  documentLayouts,
  isPageBreakLine,
  pageBreakLayout,
  pageMetrics,
  pageStarts,
  type PageOrientation,
  type PageSize,
} from "@hook/markdown";

/** The paper one document is drawn on, as the editor needs to know it. */
export interface PagedPaper {
  size: PageSize;
  /** The layout the document starts on, from its top line. */
  orientation: PageOrientation;
  /** The column the words get on a page, in the default orientation. */
  contentHeightPx: number;
  /** One page's margins, top and bottom, in pixels. */
  marginPx: number;
  /** The canvas strip between two sheets. */
  seamPx: number;
  /** Everything between one page's last line and the next page's first. */
  bandPx: number;
}

/**
 * The gap between two sheets: one margin of paper above, the seam, one margin
 * of paper below. Paper above and below is the whole point — a page is as tall
 * as the sheet it prints on, not as tall as the words on it — so the band is
 * laid out as three pieces and only the middle one is canvas.
 *
 * The pieces carry their page's own width because the two sheets either side
 * of a seam can be turned differently: the bottom margin belongs to the page
 * above, the top margin to the page below.
 */
class PageBand extends WidgetType {
  /**
   * `tail` is the paper the page above is short of. A page cut early by a
   * `::pagebreak` still has to end at the foot of its sheet, so the gap before
   * the next page is the unused content plus the two margins and the seam. The
   * measurement adds the same number back, which is why the band can grow
   * without moving the page boundary it sits on.
   */
  constructor(
    readonly paper: PagedPaper,
    readonly scale: number,
    readonly above: PageOrientation,
    readonly below: PageOrientation,
    readonly tail: number,
  ) {
    super();
  }

  eq(other: PageBand) {
    return (
      other.paper.size === this.paper.size &&
      other.paper.marginPx === this.paper.marginPx &&
      other.paper.seamPx === this.paper.seamPx &&
      other.scale === this.scale &&
      other.above === this.above &&
      other.below === this.below &&
      other.tail === this.tail
    );
  }

  toDOM() {
    const band = document.createElement("div");
    band.className = "cm-page-band";
    // The page's own edges, inline and exact: these are the heights the
    // measurement takes back off, so the two cannot drift apart in a stylesheet.
    const piece = (className: string, height: number, layout: PageOrientation) => {
      const element = document.createElement("div");
      element.className = className;
      element.dataset.pageLayout = layout;
      element.style.height = `${height}px`;
      return element;
    };
    const wider = this.above === "landscape" || this.below === "landscape" ? "landscape" : "portrait";
    band.append(
      piece(
        "cm-page-band-margin",
        this.paper.marginPx * this.scale + this.tail,
        this.above,
      ),
      piece("cm-page-band-seam", this.paper.seamPx * this.scale, wider),
      piece("cm-page-band-margin", this.paper.marginPx * this.scale, this.below),
    );
    band.setAttribute("aria-hidden", "true");
    return band;
  }

  get estimatedHeight() {
    return this.paper.bandPx * this.scale + this.tail;
  }
}

/** The pages the editor has measured: where each one starts, and its shape. */
export interface PageBreaks {
  lines: number[];
  /** The band before each start, in the same order as `lines`. */
  bands: number[];
  /** The sheet of every page, oldest first (one more than `lines`). */
  layouts: PageOrientation[];
  paper: PagedPaper;
  scale: number;
}

const setPageBreaks = StateEffect.define<PageBreaks>();

/** The paper the document is not laid out as. Never drawn. */
export const noPaper: PagedPaper = {
  size: "a4",
  orientation: "portrait",
  contentHeightPx: 0,
  marginPx: 0,
  seamPx: 0,
  bandPx: 0,
};

/**
 * The page starts the editor last measured, with the paper under them. It is a
 * field rather than plugin state so the bands are decorations of a value, and so
 * anything else (the page number under the caret) can read the same thing.
 */
export const pageBreaks = StateField.define<PageBreaks>({
  create: () => ({ lines: [], bands: [], layouts: ["portrait"], paper: noPaper, scale: 1 }),
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setPageBreaks)) return effect.value;
    }
    if (!transaction.docChanged) return value;
    // The bands are where the page boundaries were, not where they belong now:
    // an edit is followed by a measurement a frame later. Mapping them keeps a
    // decoration inside the document in between, which is the one thing that
    // must never be out of range.
    return { ...value, lines: value.lines.map((from) => transaction.changes.mapPos(from)) };
  },
  // A facet computed from the state, not a plugin: a block widget is not
  // something a plugin may specify, and the document a decoration is placed in
  // is the state's — there is no window to ask.
  provide: (field) =>
    EditorView.decorations.compute([field], (state) => {
      const value = state.field(field);
      const doc = state.doc;
      const ranges: ReturnType<Decoration["range"]>[] = [];
      let last = -1;
      for (let index = 0; index < value.lines.length; index += 1) {
        const raw = value.lines[index];
        // Clamped to a line start: a mapped position can land inside a line
        // after an edit, and a band belongs between two lines, not in one. A
        // start at the end of the document is the empty page a final
        // `::pagebreak` opened, and belongs after the last line, not on it.
        const from = raw >= doc.length
          ? doc.length
          : doc.lineAt(Math.min(Math.max(raw, 0), doc.length)).from;
        if (from < last) continue;
        const above = value.layouts[index] ?? value.paper.orientation;
        const below = value.layouts[index + 1] ?? above;
        const band = value.bands[index] ?? value.paper.bandPx * value.scale;
        ranges.push(
          Decoration.widget({
            widget: new PageBand(
              value.paper,
              value.scale,
              above,
              below,
              Math.max(0, band - value.paper.bandPx * value.scale),
            ),
            block: true,
            side: -1,
          }).range(from),
        );
        last = from;
      }
      return Decoration.set(ranges, true);
    }),
});

/** Each line is paper: its own width and margins, even next to a turned page. */
function lineDecorations(view: EditorView): DecorationSet {
  const text = view.state.doc.toString();
  const layouts = documentLayouts(text);
  const ranges: ReturnType<Decoration["range"]>[] = [];
  for (let number = 1; number <= view.state.doc.lines; number += 1) {
    const line = view.state.doc.line(number);
    ranges.push(
      Decoration.line({
        class: "cm-page-line",
        attributes: { "data-page-layout": layouts[number - 1] ?? "portrait" },
      }).range(line.from),
    );
  }
  return Decoration.set(ranges, true);
}

const pageLines = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = lineDecorations(view);
    }

    update(update: ViewUpdate) {
      if (update.docChanged) this.decorations = lineDecorations(update.view);
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

/** The pages extension for one paper. */
export function pagedEditor(paper: PagedPaper) {
  const plugin = ViewPlugin.fromClass(
    class {
      private frame: number | null = null;
      private attempts = 0;
      private resize: ResizeObserver | null = null;
      /** The horizontal overflow the last measurement saw, in CSS pixels. */
      private overflow = 0;

      constructor(private view: EditorView) {
        this.resize = new ResizeObserver(() => this.schedule(1));
        this.resize.observe(view.scrollDOM);
        this.schedule(3);
      }

      update(update: ViewUpdate) {
        if (update.docChanged) {
          this.attempts = 0;
          this.schedule(2);
          return;
        }
        // The editor lays the new bands out a frame or two after they are
        // dispatched, which is why the answer is measured again after them, and
        // why a geometry change (a font finishing, a picture arriving) is worth
        // another look. `attempts` is what keeps either of those from running
        // away: a measurement that keeps disagreeing settles on the last one.
        const measured = update.transactions.some((transaction) =>
          transaction.effects.some((effect) => effect.is(setPageBreaks)),
        );
        if (measured) this.schedule(2);
        else if (update.geometryChanged) this.schedule(1);
      }

      destroy() {
        if (this.frame !== null) window.cancelAnimationFrame(this.frame);
        this.resize?.disconnect();
        this.view.dom.style.removeProperty("--page-tail");
        this.view.dom.style.removeProperty("--page-scale");
      }

      /** A frame later is after the editor has laid the document out. */
      private schedule(frames: number) {
        if (this.frame !== null) window.cancelAnimationFrame(this.frame);
        const wait = (left: number) => {
          this.frame = window.requestAnimationFrame(() => {
            this.frame = null;
            if (left > 1) {
              wait(left - 1);
              return;
            }
            this.measure();
          });
        };
        wait(frames);
      }

      private measure() {
        const view = this.view;
        if (!view.dom.isConnected) return;
        const applied =
          view.state.field(pageBreaks, false) ??
          { lines: [], bands: [], layouts: [paper.orientation], paper, scale: 1 };
        const fit = fitScale(view, paper);
        const scaleChanged = view.dom.style.getPropertyValue("--page-scale") !== `${fit.scale}`;
        view.dom.style.setProperty("--page-scale", `${fit.scale}`);
        if (scaleChanged) {
          // A DOM reflow does not refresh CodeMirror's cached line heights.
          // Let its measurement pass see the new width and type size before
          // using lineBlockAt to decide where the sheets end.
          this.attempts = 0;
          view.requestMeasure();
          this.schedule(2);
          return;
        }
        const next = measure(view, applied, paper, fit.scale);
        // The paper the last page is short of is the content's own bottom
        // padding: a document that stops three lines into a sheet still shows a
        // whole sheet, the way its PDF does.
        view.dom.style.setProperty("--page-tail", `${next.tail}px`);
        // Align a sheet that is wider than the pane once, when it starts to
        // overflow: a reader zoomed in and scrolled sideways must not be put
        // back at the start by every measurement that follows.
        const scroller = view.scrollDOM;
        const overflow = scroller.scrollWidth - scroller.clientWidth;
        if (overflow > 0 && this.overflow <= 0) {
          scroller.scrollLeft =
            getComputedStyle(view.contentDOM).direction === "rtl" ? overflow : 0;
        }
        this.overflow = overflow;
        const same =
          next.lines.length === applied.lines.length &&
          next.lines.every((from, index) => from === applied.lines[index]) &&
          next.bands.length === applied.bands.length &&
          next.bands.every((height, index) => height === applied.bands[index]) &&
          next.layouts.length === applied.layouts.length &&
          next.layouts.every((layout, index) => layout === applied.layouts[index]) &&
          next.scale === applied.scale &&
          applied.paper === paper;
        if (same) {
          this.attempts = 0;
          return;
        }
        // Two measurements that disagree with no edit in between would draw one
        // set of bands and measure the next forever. The second answer is the
        // one that sees the bands it is about to replace, so it wins.
        if (this.attempts >= 6) return;
        this.attempts += 1;
        view.dispatch(
          view.state.update({
            effects: setPageBreaks.of({
              lines: next.lines,
              bands: next.bands,
              layouts: next.layouts,
              paper,
              scale: next.scale,
            }),
          }),
        );
      }
    },
  );
  return [
    pageBreaks,
    pageLines,
    // Let CodeMirror own these attributes. Imperative writes would be put
    // back to the document's default on its next update, shrinking a mixed
    // document's canvas underneath its landscape pages.
    EditorView.editorAttributes.of((view) => {
      const layouts = documentLayouts(view.state.doc.toString());
      const lastLine = view.state.doc.line(view.state.doc.lines).text;
      const last = (isPageBreakLine(lastLine) ? pageBreakLayout(lastLine) : null) ??
        layouts[layouts.length - 1] ?? paper.orientation;
      return {
        "data-page-max": `${paper.size}-${layouts.includes("landscape") || last === "landscape" ? "landscape" : "portrait"}`,
        "data-page-first": layouts[0] ?? paper.orientation,
        "data-page-last": last,
      };
    }),
    plugin,
  ];
}

/**
 * The widest sheet and the scale that keeps it whole inside the pane.
 *
 * The pane is measured in the window's own pixels, not the editor's zoomed
 * ones: a reader who zooms in sees the sheet grow and scroll sideways (the way
 * a PDF reader does), so the scale that fits the pane at 100% stays the same
 * at every zoom. `--page-scale` itself is in the editor's zoomed CSS pixels.
 */
function fitScale(view: EditorView, paper: PagedPaper): {
  scale: number;
  widest: PageOrientation;
} {
  const layouts = documentLayouts(view.state.doc.toString());
  const lastLine = view.state.doc.line(view.state.doc.lines).text;
  const widest = layouts.includes("landscape") || pageBreakLayout(lastLine) === "landscape"
    ? "landscape"
    : "portrait";
  const width = pageMetrics(paper.size, widest).widthPx;
  // `clientWidth` is in the editor's own (zoomed) CSS pixels, so the pane's
  // real width is it times the zoom CodeMirror measured (`view.scaleY`).
  const available = Math.max(0, view.scrollDOM.clientWidth * view.scaleY - 48);
  const scale = available > 0 ? Math.min(1, available / width) : 1;
  return { scale, widest };
}

/**
 * Where the pages start, and how much of the last one is still paper.
 *
 * Each line's height is its own block's, so a page boundary is a sum of
 * heights: the band the editor draws before a page is taken back off that
 * line, and measuring the document again cannot move the answer it gave last
 * time. `bands` is the paper every page is short of plus its margins and seam.
 */
export interface PageMeasure {
  /** The first line of every page after the first, as document positions. */
  lines: number[];
  /** The band before each start, in the same order as `lines`. */
  bands: number[];
  /** The sheet of every page, oldest first. */
  layouts: PageOrientation[];
  /** The scale the measurement was taken at. */
  scale: number;
  /** The paper the last page is short of, in pixels. */
  tail: number;
}

export function measure(
  view: EditorView,
  applied: PageBreaks,
  paper: PagedPaper,
  scale = applied.scale,
): PageMeasure {
  const doc = view.state.doc;
  const layouts = documentLayouts(doc.toString());
  const bandPx = paper.bandPx * scale;
  const finalLayout =
    layouts[doc.lines - 1] ??
    paper.orientation;
  const layoutOfLast = isPageBreakLine(doc.line(doc.lines).text)
    ? pageBreakLayout(doc.line(doc.lines).text) ?? finalLayout
    : finalLayout;
  const layoutAt = (lineNumber: number) =>
    lineNumber > doc.lines
      ? layoutOfLast
      : layouts[lineNumber - 1] ?? paper.orientation;

  // A band is drawn at the start of the line that begins a page, and the block
  // CodeMirror reports there is the band *and* the line under it — so that one
  // height is taken back off. Only that line: a page boundary is the sum of the
  // heights above it, which is what the bands themselves can never move.
  const bandByLine = new Map<number, number>();
  for (let index = 0; index < applied.lines.length; index += 1) {
    const raw = applied.lines[index];
    const start = raw >= doc.length
      ? doc.length
      : doc.lineAt(Math.min(Math.max(raw, 0), doc.length)).from;
    bandByLine.set(start, applied.bands[index] ?? bandPx);
  }
  // A replaced block - a table drawn as one widget - reports the same height
  // from every line it covers. Count it once, or a three-line table is three
  // tables tall and the page breaks early.
  //
  // CodeMirror measures in the window's pixels, so on a zoomed document every
  // height is the zoom factor too tall. Dividing it back gives the editor's
  // own CSS pixels, which is what the paper, the bands and `--page-scale` use.
  const zoom = view.scaleY || 1;
  const counted = new Set<string>();
  const height = (lineNumber: number) => {
    const line = doc.line(lineNumber);
    const block = view.lineBlockAt(line.from);
    const key = `${block.from}:${block.to}`;
    if (counted.has(key)) return 0;
    counted.add(key);
    return (block.bottom - block.top) / zoom - (bandByLine.get(line.from) ?? 0);
  };

  // The line after a marker must start the page, even when it is blank: a
  // person pressing Enter on a fresh page is still on that page. The marker is
  // a rule to a page and a line of text to CodeMirror, so it is found in the
  // document, not in the geometry.
  const forced: number[] = [];
  for (let number = 1; number < doc.lines; number += 1) {
    if (isPageBreakLine(doc.line(number).text)) forced.push(number + 1);
  }

  const fill = pageStarts({
    doc,
    height,
    pageHeight: (start) =>
      pageMetrics(paper.size, layoutAt(start)).contentHeightPx * scale,
    forced,
  });
  const pageLayouts = [layoutAt(1), ...fill.starts.map((line) => layoutAt(line))];
  const paperShort = (used: number, limit: number) =>
    Math.max(0, Math.min(limit, Math.round(limit - used)));
  return {
    lines: fill.starts.map((line) => line > doc.lines ? doc.length : doc.line(line).from),
    bands: fill.starts.map((_line, index) => {
      const limit = fill.limits[index] ?? 0;
      return bandPx + paperShort(fill.pages[index] ?? limit, limit);
    }),
    layouts: pageLayouts,
    scale,
    tail: (() => {
      const index = fill.pages.length - 1;
      const limit = fill.limits[index] ?? 0;
      return paperShort(fill.pages[index] ?? limit, limit);
    })(),
  };
}

/** The page a position is on, and how many pages the document has. */
export function pageOf(breaks: PageBreaks | undefined, position: number): { page: number; total: number } {
  const lines = breaks?.lines ?? [];
  return {
    page: lines.filter((from) => from <= position).length + 1,
    total: lines.length + 1,
  };
}

/** The sheet the page under a position is turned to. */
export function pageLayoutOf(
  breaks: PageBreaks | undefined,
  position: number,
): PageOrientation {
  if (!breaks) return "portrait";
  let page = 0;
  for (let index = 0; index < breaks.lines.length; index += 1) {
    if (breaks.lines[index] <= position) page = index + 1;
  }
  return breaks.layouts[page] ?? breaks.paper.orientation;
}
