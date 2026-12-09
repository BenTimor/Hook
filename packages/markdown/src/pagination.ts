/**
 * Where one page ends and the next begins.
 *
 * This is the automatic half of pages: a document whose pages are laid out
 * rather than written. It is a pure function over heights, so the editor feeds
 * it its own line geometry and the tests feed it numbers — there is nothing
 * here that knows about a browser.
 *
 * It adds up lines and starts a page when the next one does not fit, which is
 * how text flows onto paper: a paragraph is cut between two of its lines
 * exactly as it would be on a printed page. A line that runs past the foot of
 * the page (a heading, a table, a picture) does not fit, so the page ends above
 * it. `::pagebreak` is the other half: the line after one always starts a page,
 * full or not.
 *
 * Heights, never positions: a page boundary is the sum of the blocks above it,
 * which is the one thing the gaps the editor draws between pages cannot move.
 *
 * The breaks are recomputed, never stored. Nothing here writes to the document:
 * the Markdown is untouched by being laid out as pages.
 */
import { isPageBreakLine } from "./pages.ts";

/** The little of a CodeMirror document this needs, so a test can stand in. */
export interface PageSource {
  lines: number;
  line(number: number): { from: number; to: number; text: string };
}

export interface PagePlan {
  doc: PageSource;
  /** How tall one line's block is on the page, in pixels. */
  height: (line: number) => number;
  /**
   * How tall the words on one page may be, or a function of the line the page
   * starts at. A mixed-orientation document gives each start its own sheet.
   */
  pageHeight: number | ((start: number) => number);
  /** Line numbers that must start a page: the line under a `::pagebreak`. */
  forced?: readonly number[];
}

export interface PageFill {
  /** The first line of every page after the first. */
  starts: number[];
  /** How much of the last page is taken, in pixels: what an export would print. */
  used: number;
  /**
   * How much of every page is taken, oldest first. A page that was cut early
   * by a `::pagebreak` is short here, and its missing paper is what the editor
   * adds to the gap before the next sheet. There is one entry more than there
   * are starts: the last page has no start of its own.
   */
  pages: number[];
  /** How tall each page was, oldest first: the sheet the page used. */
  limits: number[];
}

export function pageStarts({ doc, height, pageHeight, forced = [] }: PagePlan): PageFill {
  const forcedSet = new Set(forced);
  const limitFor = (start: number) =>
    typeof pageHeight === "function" ? pageHeight(start) : pageHeight;
  const starts: number[] = [];
  const pages: number[] = [];
  const limits: number[] = [];
  let limit = limitFor(1);
  let used = 0;
  let started = false;

  for (let number = 1; number <= doc.lines; number += 1) {
    const text = doc.line(number).text;
    const tall = height(number);

    // A marker is a rule, not content: it takes its space on the page it ends,
    // and the line after it starts the next one (the caller names that line).
    if (isPageBreakLine(text)) {
      used += tall;
      continue;
    }

    // A blank line is content with no words. It counts toward the sheet like
    // any other line, so pressing Enter past the foot of a page opens the next
    // page instead of growing the one on screen.
    if (!started) {
      started = true;
      used = tall;
      continue;
    }

    // A break the page already starts at would be a page holding nothing.
    const asked = forcedSet.has(number);
    if (asked || used + tall > limit) {
      pages.push(used);
      limits.push(limit);
      starts.push(number);
      used = tall;
      limit = limitFor(number);
      continue;
    }
    used += tall;
  }

  pages.push(used);
  limits.push(limit);
  if (started && isPageBreakLine(doc.line(doc.lines).text)) {
    // A final marker has no line after it to carry the break, so its empty
    // sheet is a start past the last line. It is still one whole page.
    starts.push(doc.lines + 1);
    pages.push(0);
    limits.push(limitFor(doc.lines + 1));
  }

  return { starts, used, pages, limits };
}
