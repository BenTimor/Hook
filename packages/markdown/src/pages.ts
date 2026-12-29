/**
 * Pages: the paper a document can be laid out on, and the marker that starts a
 * new one.
 *
 * A document is one endless column unless its metadata line says otherwise
 * (`::meta{pages=a4}`, see `meta.ts`). Pages are a layout over the same
 * Markdown, never a second storage format: the text is untouched by the switch,
 * and a `::pagebreak` on its own line is what says "the next thing is on a new
 * page" — the word a person places by hand and an agent can write.
 *
 * The numbers live here because four things have to agree about them: the
 * editor's page frame, the print stylesheet, the PDF writer and the read view
 * that draws the seam. Millimetres in, CSS pixels out: paper is measured in
 * millimetres and a window in pixels at 96 dpi, which is also the unit the PDF
 * writer speaks once it is divided by 25.4.
 */

export type PageSize = "a4" | "letter";

/** Which way a sheet is turned. Paper is always named in portrait. */
export type PageOrientation = "portrait" | "landscape";

/** A sheet of paper, in the units paper comes in. */
export interface Paper {
  key: PageSize;
  /** What a person calls it, on the switch that turns pages on. */
  label: string;
  widthMm: number;
  heightMm: number;
}

/**
 * The two papers Hook offers. A4 is the default because it is what the rest of
 * the world prints on (Word's default everywhere except the US, Canada and a
 * few others): 210 × 297 mm against Letter's 216 × 279 mm, which is the same
 * width and a shorter page. Letter stays for the people who print on it.
 */
export const PAPERS: Record<PageSize, Paper> = {
  a4: { key: "a4", label: "A4", widthMm: 210, heightMm: 297 },
  letter: { key: "letter", label: "Letter", widthMm: 215.9, heightMm: 279.4 },
};

/** The margin a page keeps top and bottom, and the one it keeps at its sides. */
export const PAGE_MARGIN_BLOCK_MM = 18;
export const PAGE_MARGIN_INLINE_MM = 16;

/**
 * The strip of canvas between two sheets, in CSS pixels: everything a reader
 * sees of the gap. The margins either side of it are paper, so a page looks as
 * tall as it prints instead of as tall as its words.
 */
export const PAGE_SEAM_PX = 26;

/** CSS pixels in a millimetre: 96 dpi, which is what a `mm` in CSS means. */
export const PX_PER_MM = 96 / 25.4;

/** A page as the editor, the stylesheet and the writer all need it. */
export interface PageMetrics {
  size: PageSize;
  orientation: PageOrientation;
  /** The sheet, paper and all. */
  widthPx: number;
  heightPx: number;
  /** The column the words get on that sheet. */
  contentWidthPx: number;
  contentHeightPx: number;
  /**
   * Everything between one page's last line and the next page's first: the two
   * margins (paper) and the seam between the sheets (canvas). The editor's
   * bands are this tall, and its measurements take this much back off, so a
   * page boundary never depends on the bands above it.
   */
  bandPx: number;
  /** The visible gap: the canvas strip between two sheets. */
  seamPx: number;
  marginBlockPx: number;
  marginInlinePx: number;
}

/** The pixel numbers for one paper. Whole pixels: a half pixel of gap repeats. */
export function pageMetrics(
  size: PageSize,
  orientation: PageOrientation = "portrait",
): PageMetrics {
  const paper = PAPERS[size];
  const widthMm = orientation === "landscape" ? paper.heightMm : paper.widthMm;
  const heightMm = orientation === "landscape" ? paper.widthMm : paper.heightMm;
  const marginBlockPx = Math.round(PAGE_MARGIN_BLOCK_MM * PX_PER_MM);
  const marginInlinePx = Math.round(PAGE_MARGIN_INLINE_MM * PX_PER_MM);
  return {
    size,
    orientation,
    widthPx: Math.round(widthMm * PX_PER_MM),
    heightPx: Math.round(heightMm * PX_PER_MM),
    contentWidthPx: Math.round(widthMm * PX_PER_MM - 2 * PAGE_MARGIN_INLINE_MM * PX_PER_MM),
    contentHeightPx: Math.round(heightMm * PX_PER_MM - 2 * PAGE_MARGIN_BLOCK_MM * PX_PER_MM),
    bandPx: 2 * marginBlockPx + PAGE_SEAM_PX,
    seamPx: PAGE_SEAM_PX,
    marginBlockPx,
    marginInlinePx,
  };
}

/** The word the dialect uses for a break, and the editor writes. */
export const PAGE_BREAK_NAME = "pagebreak";

/** A line that is nothing but a page break, as the dialect writes it. */
const BREAK_LINE = /^ {0,3}::pagebreak(?:\{[^}\n]*\})?[ \t]*$/;
const BREAK_LAYOUT = /\blayout\s*=\s*"?([A-Za-z]+)"?/;
const META_LAYOUT = /\blayout\s*=\s*"?([A-Za-z]+)"?/;

/** Whether a line on its own is the page break marker. */
export function isPageBreakLine(text: string): boolean {
  return BREAK_LINE.test(text);
}

/**
 * The marker itself, for the editor to write and the docs to show. A marker
 * with no layout carries the sheet in force above it; one with a layout turns
 * the page it starts.
 */
export function pageBreakLine(orientation?: PageOrientation | null): string {
  return orientation ? `::${PAGE_BREAK_NAME}{layout=${orientation}}` : `::${PAGE_BREAK_NAME}`;
}

/** The orientation a break names, or null when it carries the one above it. */
export function pageBreakLayout(text: string): PageOrientation | null {
  if (!isPageBreakLine(text)) return null;
  const value = BREAK_LAYOUT.exec(text)?.[1]?.toLowerCase();
  return value === "landscape" ? "landscape" : value === "portrait" ? "portrait" : null;
}

/** The orientation the document's top line names, or null for the default. */
export function metaLayout(text: string): PageOrientation | null {
  if (!text.trimStart().startsWith("::meta{")) return null;
  const value = META_LAYOUT.exec(text)?.[1]?.toLowerCase();
  return value === "landscape" ? "landscape" : value === "portrait" ? "portrait" : null;
}

/**
 * The sheet in force on each line of a document: the top line's layout, turned
 * by every `::pagebreak{layout=…}` after it. A marker belongs to the page it
 * ends, so its own line still reports the old sheet.
 */
export function documentLayouts(markdown: string): PageOrientation[] {
  const lines = markdown.split(/\r?\n/);
  const layouts: PageOrientation[] = [];
  let current: PageOrientation = metaLayout(lines[0] ?? "") ?? "portrait";
  for (const line of lines) {
    layouts.push(current);
    if (isPageBreakLine(line)) current = pageBreakLayout(line) ?? current;
  }
  return layouts;
}

/** The container prefix a fenced line can carry: blockquote markers and indent. */
export const CONTAINER_PREFIX = "(?:(?: {0,3}> ?)* {0,3})";

/** The line that opens a fenced code block, with its prefix, marks and info. */
export const CODE_OPEN = new RegExp(`^(${CONTAINER_PREFIX})(\`{3,}|~{3,})(.*)$`);
/** The line that closes one: the same marks, at least as many, nothing after. */
export const CODE_CLOSE = new RegExp(`^(${CONTAINER_PREFIX})(\`{3,}|~{3,})\\s*$`);
/** The line that opens a directive block, `:::note[Title]{attr=value}`. */
export const DIRECTIVE_OPEN = new RegExp(
  `^(${CONTAINER_PREFIX})(:{3,})([A-Za-z][\\w-]*)(?:\\[[^\\]\\n]*\\])?\\s*(?:\\{[^}\\n]*\\})?\\s*$`,
);
/** The line that closes one: colons alone. */
export const DIRECTIVE_CLOSE = new RegExp(`^(${CONTAINER_PREFIX})(:{3,})\\s*$`);

/** The fenced code block a line is inside of, as the print copy has to reopen it. */
interface OpenFence {
  /** The opening line, written again where the next page continues the block. */
  open: string;
  /** The fence that closes it: same prefix, same marks. */
  close: string;
  char: string;
  size: number;
}

function fenceOf(line: string): OpenFence | null {
  const open = CODE_OPEN.exec(line);
  if (!open) return null;
  return {
    open: line,
    close: `${open[1]}${open[2][0].repeat(open[2].length)}`,
    char: open[2][0],
    size: open[2].length,
  };
}

function closesFence(fence: OpenFence, line: string): boolean {
  const close = CODE_CLOSE.exec(line);
  return Boolean(close && close[2][0] === fence.char && close[2].length >= fence.size);
}

/**
 * The document with a `::pagebreak` before every automatic page start.
 *
 * The editor knows where a page filled up; a read view and a PDF do not. This
 * turns the measured starts into the one thing those surfaces understand, so
 * they cut at the same line instead of guessing from a different layout. A
 * start that already has a marker above it is left alone, and a start past the
 * last line (the empty page a final marker opens) needs nothing added.
 *
 * A start inside a fenced code block closes the fence above the marker and
 * opens it again (same marks, same language) below it: a marker written inside
 * the fence would be code, and the printed page would show the marker's words
 * instead of ending the page.
 *
 * `starts` are 1-based Markdown line numbers, the same numbering the dialect's
 * own `pageBreakMarks` uses. The text is only ever given a line the dialect
 * already defines; nothing a reader sees changes but the page boundary.
 */
export function insertPageBreaks(markdown: string, starts: readonly number[]): string {
  if (starts.length === 0) return markdown;
  const lines = markdown.split(/\r?\n/);
  const startsAt = new Set(starts);
  const out: string[] = [];
  // The fence the print copy is inside of, and whether the last thing above
  // this line is a break: a marker already in the text, or one written here.
  // A blank line under a marker belongs to the same break. A `::pagebreak`
  // inside a code fence is code, never a break — and a marker written there is
  // exactly what this function must not leave behind, because the reader would
  // print it as a line of the program.
  const state: { fence: OpenFence | null; breakAbove: boolean } = {
    fence: null,
    breakAbove: false,
  };

  const emit = (line: string) => {
    out.push(line);
    const open = state.fence;
    if (open) {
      if (closesFence(open, line)) {
        state.fence = null;
        state.breakAbove = false;
      }
      return;
    }
    const next = fenceOf(line);
    if (next) {
      state.fence = next;
      state.breakAbove = false;
    } else if (isPageBreakLine(line)) {
      state.breakAbove = true;
    } else if (line.trim()) {
      state.breakAbove = false;
    }
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (startsAt.has(index + 1) && !state.breakAbove) {
      const open = state.fence;
      if (!open) {
        emit(pageBreakLine());
      } else if (closesFence(open, line)) {
        // A start on the closing fence itself: the block ends on the page
        // above and the break follows it, instead of opening an empty block
        // at the top of the next page.
        emit(line);
        emit(pageBreakLine());
        continue;
      } else {
        // A measured start inside a fenced block: the fence closes above the
        // marker and opens again below it, with the same language, so both
        // pages hold code instead of one holding the literal marker text.
        out.push(open.close);
        out.push(pageBreakLine());
        out.push(open.open);
        state.breakAbove = false;
      }
    }
    emit(line);
  }
  // A start beyond the last line is a page the document already opens with a
  // trailing marker: there is no text line to put anything in front of.
  if (starts.some((line) => line > lines.length) && !state.breakAbove) {
    if (state.fence) {
      out.push(state.fence.close);
      state.fence = null;
    }
    emit(pageBreakLine());
  }
  return out.join("\n");
}

/**
 * The page breaks a document holds, as a person or an agent reading the text
 * sees them: the line number of each marker, and the first words under it.
 *
 * Nothing here is a guess about layout — this is the explicit half. The breaks
 * a page fills up with by itself are the editor's business, and never written
 * into the document.
 */
export function pageBreakMarks(
  markdown: string,
): { line: number; startsWith: string; layout?: PageOrientation }[] {
  const lines = markdown.split(/\r?\n/);
  const marks: { line: number; startsWith: string; layout?: PageOrientation }[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!isPageBreakLine(lines[index])) continue;
    let next = index + 1;
    while (next < lines.length && !lines[next].trim()) next += 1;
    const layout = pageBreakLayout(lines[index]);
    marks.push({
      line: index + 1,
      startsWith: (lines[next] ?? "").trim().slice(0, 80),
      ...(layout ? { layout } : {}),
    });
  }
  return marks;
}
