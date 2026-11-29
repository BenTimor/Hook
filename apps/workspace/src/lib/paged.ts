/**
 * Pages in the formatted editor.
 *
 * The document is still one buffer of lines — pages are a layout over it, never
 * a second copy of the text. The layout is drawn with one block widget per page
 * boundary: the two margins it stands in for, in paper, with a thin strip of
 * canvas between the sheets. Every page is therefore a whole sheet, as tall as
 * it prints; the last one too, because the paper it is short of is the content's
 * own bottom padding (`--page-tail`, set when the page is measured). Nothing is
 * written to the Markdown, so turning pages off puts the document back together
 * and leaves every `::pagebreak` where the person (or the agent) put it.
 *
 * Where a page fills up is measured from CodeMirror's own line geometry — the
 * height of each line's block, added up — so the bands the editor draws can
 * never move their own boundaries: measuring again gives the same answer.
 *
 * The exception, deliberately, is `::pagebreak`: it is a rule, not a
 * measurement, so the line under it always starts a page.
 */

import { StateEffect, StateField } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type ViewUpdate,
} from "@codemirror/view";

import { isPageBreakLine, pageStarts, type PageSize } from "@hook/markdown";

/** The paper one document is drawn on, as the editor needs to know it. */
export interface PagedPaper {
  size: PageSize;
  /** The column the words get on a page. */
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
 */
class PageBand extends WidgetType {
  constructor(readonly paper: PagedPaper) {
    super();
  }

  eq(other: PageBand) {
    return (
      other.paper.size === this.paper.size &&
      other.paper.marginPx === this.paper.marginPx &&
      other.paper.seamPx === this.paper.seamPx
    );
  }

  toDOM() {
    const band = document.createElement("div");
    band.className = "cm-page-band";
    // The page's own edges, inline and exact: these are the heights the
    // measurement takes back off, so the two cannot drift apart in a stylesheet.
    const piece = (className: string, height: number) => {
      const element = document.createElement("div");
      element.className = className;
      element.style.height = `${height}px`;
      return element;
    };
    band.append(
      piece("cm-page-band-margin", this.paper.marginPx),
      piece("cm-page-band-seam", this.paper.seamPx),
      piece("cm-page-band-margin", this.paper.marginPx),
    );
    band.setAttribute("aria-hidden", "true");
    return band;
  }

  get estimatedHeight() {
    return this.paper.bandPx;
  }
}

/** The pages the editor has measured: where each one starts, and its shape. */
export interface PageBreaks {
  lines: number[];
  paper: PagedPaper;
}

const setPageBreaks = StateEffect.define<PageBreaks>();

/** The paper the document is not laid out as. Never drawn. */
export const noPaper: PagedPaper = {
  size: "a4",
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
  create: () => ({ lines: [], paper: noPaper }),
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
      for (const raw of value.lines) {
        // Clamped to a line start: a mapped position can land inside a line
        // after an edit, and a band belongs between two lines, not in one.
        const from = doc.lineAt(Math.min(Math.max(raw, 0), doc.length)).from;
        if (from <= last) continue;
        ranges.push(
          Decoration.widget({
            widget: new PageBand(value.paper),
            block: true,
            side: -1,
          }).range(from),
        );
        last = from;
      }
      return Decoration.set(ranges, true);
    }),
});

/** The pages extension for one paper. */
export function pagedEditor(paper: PagedPaper) {
  const plugin = ViewPlugin.fromClass(
    class {
      private frame: number | null = null;
      private attempts = 0;

      constructor(private view: EditorView) {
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
        this.view.dom.style.removeProperty("--page-tail");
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
        const applied = view.state.field(pageBreaks, false) ?? { lines: [], paper };
        const next = measure(view, applied.lines, paper);
        // The paper the last page is short of is the content's own bottom
        // padding: a document that stops three lines into a sheet still shows a
        // whole sheet, the way its PDF does.
        view.dom.style.setProperty("--page-tail", `${next.tail}px`);
        const same =
          next.lines.length === applied.lines.length &&
          next.lines.every((from, index) => from === applied.lines[index]);
        if (same) {
          this.attempts = 0;
          return;
        }
        // Two measurements that disagree with no edit in between would draw one
        // set of bands and measure the next forever. The second answer is the
        // one that sees the bands it is about to replace, so it wins.
        if (this.attempts >= 6) return;
        this.attempts += 1;
        view.dispatch({ effects: setPageBreaks.of({ lines: next.lines, paper }) });
      }
    },
  );
  return [pageBreaks, plugin];
}

/**
 * Where the pages start, and how much of the last one is still paper.
 *
 * Each line's height is its own block's, so a page boundary is a sum of
 * heights: the bands the editor draws between pages never enter the arithmetic,
 * and measuring the document again cannot move the answer it gave last time.
 */
export interface PageMeasure {
  /** The first line of every page after the first, as document positions. */
  lines: number[];
  /** The paper the last page is short of, in pixels. */
  tail: number;
}

export function measure(
  view: EditorView,
  applied: readonly number[],
  paper: PagedPaper,
): PageMeasure {
  const doc = view.state.doc;
  // A band is drawn at the start of the line that begins a page, and the block
  // CodeMirror reports there is the band *and* the line under it — so that one
  // height is taken back off. Only that line: a page boundary is the sum of the
  // heights above it, which is what the bands themselves can never move.
  const banded = new Set(applied.map((from) => doc.lineAt(from).from));
  const height = (lineNumber: number) => {
    const line = doc.line(lineNumber);
    const block = view.lineBlockAt(line.from);
    return block.bottom - block.top - (banded.has(line.from) ? paper.bandPx : 0);
  };

  // The line under a marker must start the page. The marker is a rule to a page
  // and a line of text to CodeMirror, so it is found in the document, not in
  // the geometry.
  const forced: number[] = [];
  for (let number = 1; number <= doc.lines; number += 1) {
    if (!isPageBreakLine(doc.line(number).text)) continue;
    let next = number + 1;
    while (next <= doc.lines && !doc.line(next).text.trim()) next += 1;
    if (next <= doc.lines) forced.push(next);
  }

  const fill = pageStarts({ doc, height, pageHeight: paper.contentHeightPx, forced });
  return {
    lines: fill.starts.map((line) => doc.line(line).from),
    tail: Math.max(
      0,
      Math.min(paper.contentHeightPx, Math.round(paper.contentHeightPx - fill.used)),
    ),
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
