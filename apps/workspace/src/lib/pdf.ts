/**
 * A document on its way to a PDF.
 *
 * The page that gets written is the page the browser prints, so the export has
 * four steps and each one exists because skipping it writes a bad file:
 *
 * 1. the document is drawn once, on its own, into `.ws-print` — the editor's
 *    own buffer cannot be printed, because CodeMirror only has the lines it is
 *    showing on screen (`App.tsx` mounts it, `index.css` hides the window and
 *    shows only that element in the print media);
 * 2. that copy has to be laid out and its pictures decoded, or the PDF gets a
 *    heading with nothing under it;
 * 3. the same copy is laid out again at the width the page will give it, to
 *    learn how tall one page has to be to hold the whole document — the sheet
 *    leaves as one long page, the way it scrolls in Workspace, instead of a
 *    stack of sheets cut at the fold (`pageHeightIn`);
 * 4. the window writes the file (`bridge.ts::exportPdf`), at that height,
 *    which is one page's height in inches. A platform with no silent writer
 *    falls back to the print dialog, where "Save as PDF" is the operating
 *    system's own choice — and where the sheets are its own too, because a
 *    dialog cannot be told how tall a page is.
 *
 * A document laid out as pages (`::meta{pages=a4}`) is the one case where the
 * height is not measured: the paper is a fixed size, so the writer is told both
 * sides of it. The screen's automatic page starts are written into this copy as
 * `::pagebreak` lines (`markdown::insertPageBreaks`), and `break-after: page`
 * does the cutting; the PDF is then the pages the editor showed, on the paper
 * it named.
 */

import { PAPERS, type PageOrientation, type PageSize } from "@hook/markdown";
import { embedsReady } from "@hook/markdown";

/** CSS pixels in an inch: paper is measured in inches, a window in pixels. */
const PX_PER_INCH = 96;
const MM_PER_INCH = 25.4;

/**
 * The paper the writer draws, in the units paper comes in.
 *
 * One page, as tall as the document — so `widthIn` is the page's width and
 * nothing else is fixed. The margins are `@page`'s in
 * `apps/workspace/src/styles/index.css` (`margin: 18mm 16mm`), and the three
 * have to agree: the writer is told this width, the window measures the sheet
 * at this width minus the margins, and the page's height is the measurement
 * plus the margins back. `crates/hook-core/src/pdf.rs` keeps the same width and
 * its own limits on the height.
 */
export const SHEET = {
  widthIn: 8.5,
  marginBlockMm: 18,
  marginInlineMm: 16,
} as const;

/** The paper a paginated document is written on, in the units the writer takes. */
export function paperSheet(
  size: PageSize,
  orientation: PageOrientation = "portrait",
): { widthIn: number; heightIn: number } {
  const paper = PAPERS[size];
  const widthMm = orientation === "landscape" ? paper.heightMm : paper.widthMm;
  const heightMm = orientation === "landscape" ? paper.widthMm : paper.heightMm;
  return {
    widthIn: widthMm / MM_PER_INCH,
    heightIn: heightMm / MM_PER_INCH,
  };
}

/** The consecutive pages that share a sheet, in document order. */
export function layoutRuns<T extends { layout: PageOrientation }>(
  pages: readonly T[],
): { layout: PageOrientation; pages: T[] }[] {
  const runs: { layout: PageOrientation; pages: T[] }[] = [];
  for (const page of pages) {
    const last = runs[runs.length - 1];
    if (last?.layout === page.layout) last.pages.push(page);
    else runs.push({ layout: page.layout, pages: [page] });
  }
  return runs;
}

function base64Bytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function bytesBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

/**
 * Put the parts of a mixed-orientation export back together.
 *
 * WebView2's writer takes one page size per print, so each run of sheets is
 * written into its own PDF and the pages are copied, in order, into one
 * document, in document order; nothing on a sheet names its number, so the seam
 * between two parts is invisible to a reader.
 */
export async function mergePdfParts(parts: readonly string[]): Promise<string> {
  if (parts.length === 1) return parts[0];
  const { PDFDocument } = await import("pdf-lib");
  const output = await PDFDocument.create();
  for (const part of parts) {
    const source = await PDFDocument.load(base64Bytes(part));
    const pages = await output.copyPages(source, source.getPageIndices());
    for (const page of pages) output.addPage(page);
  }
  return bytesBase64(await output.save());
}

/**
 * The print dialog's paper, for the length of one export.
 *
 * `@page` cannot be scoped to an element, so the page size a document asks for
 * has to be a rule of its own: it goes in while the window prints and comes out
 * again after, and the window's ordinary printing is unchanged. The silent
 * writer is told the same numbers directly (`paperSheet`).
 */
export function withPaper(
  size: PageSize,
  orientation: PageOrientation = "portrait",
): () => void {
  const paper = PAPERS[size];
  const portrait = `${paper.widthMm}mm ${paper.heightMm}mm`;
  const landscape = `${paper.heightMm}mm ${paper.widthMm}mm`;
  const margins = `margin: ${SHEET.marginBlockMm}mm ${SHEET.marginInlineMm}mm;`;
  const style = document.createElement("style");
  style.textContent =
    `@page { size: ${orientation === "landscape" ? landscape : portrait}; ${margins} }\n` +
    `@page hook-portrait { size: ${portrait}; ${margins} }\n` +
    `@page hook-landscape { size: ${landscape}; ${margins} }\n` +
    `.ws-print-page[data-layout="portrait"] { page: hook-portrait; }\n` +
    `.ws-print-page[data-layout="landscape"] { page: hook-landscape; }`;
  document.head.append(style);
  return () => style.remove();
}

/** Two frames: the print copy is in the page and has been laid out. */
export function laidOut(): Promise<void> {
  return new Promise((resolve) => {
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve()));
  });
}

/**
 * Every picture in the print copy has finished loading.
 *
 * The copy is off the page until the print media applies, so its own `<img>`
 * elements have not been asked to paint; this fetches each one into the cache
 * the print is about to read from. A picture that never arrives is not worth
 * holding the export for — the document still goes out without it.
 */
export async function picturesReady(selector = ".ws-print img", timeout = 4000): Promise<void> {
  const sources = Array.from(document.querySelectorAll(selector))
    .map((image) => image.getAttribute("src") ?? "")
    .filter(Boolean);
  if (sources.length === 0) return;
  const loaded = sources.map(
    (source) =>
      new Promise<void>((resolve) => {
        const picture = new Image();
        picture.referrerPolicy = "no-referrer";
        picture.onload = () => resolve();
        picture.onerror = () => resolve();
        picture.src = source;
      }),
  );
  await Promise.race([
    Promise.all(loaded),
    new Promise<void>((resolve) => window.setTimeout(resolve, timeout)),
  ]);
}

/** The column the sheet's words get on paper, in CSS pixels. */
function sheetContentWidth(widthIn: number): number {
  return (widthIn - (2 * SHEET.marginInlineMm) / MM_PER_INCH) * PX_PER_INCH;
}

/**
 * The height of the one page that holds the whole sheet, in inches.
 *
 * Inches, because that is what the writer is told and what paper is measured
 * in (`pdf.rs::page_height`); the measurement itself is the only part that
 * knows about pixels, and the stylesheet's margins are the only part that
 * knows about millimetres.
 *
 * The copy is `display: none` on screen and a hidden box has no height, so it
 * is laid out off screen — `.ws-print[data-measure]` in the stylesheet — at
 * exactly the width the page will give it. That is the only layout that
 * measures what the writer is about to draw, which is why the print copy's own
 * rules (a picture's cap, a chart's height) are not inside the print media.
 *
 * `null` means "no single page": there was nothing on the sheet to measure, so
 * the writer keeps its sheets.
 */
export async function pageHeightIn(sheet: HTMLElement): Promise<number | null> {
  let content = 0;
  await layOutForPrint(sheet, async () => {
    // A chart, a sketch and a diagram draw into a box that only exists once this
    // copy has been laid out. Waiting for them here is what keeps a graph from
    // arriving on paper as an empty rectangle — and it is safe to wait, because
    // a block's height is its own attribute, so the drawing cannot change the
    // height this function is about to return.
    await embedsReady();
    content = Math.ceil(sheet.getBoundingClientRect().height);
  });
  if (content <= 0) return null;
  // The page is the sheet plus the paper above and below it. A few pixels
  // spare: a page one rounding error too short becomes a second page holding
  // nothing, and trailing white is the cheaper mistake.
  return content / PX_PER_INCH + (2 * SHEET.marginBlockMm) / MM_PER_INCH + 4 / PX_PER_INCH;
}

/**
 * The print copy, laid out off screen at the width paper will give it, for as
 * long as `work` needs.
 *
 * `display: none` has no size, so nothing in the copy can measure itself, draw
 * into a canvas, or settle a wrapping line while the window is on screen. Both
 * halves of an export that need a real layout — the height measurement and the
 * drawings the sheet carries — go through here.
 */
export async function layOutForPrint(
  sheet: HTMLElement,
  work: () => Promise<void> | void,
  widthIn: number = SHEET.widthIn,
): Promise<void> {
  sheet.dataset.measure = "";
  sheet.style.width = `${sheetContentWidth(widthIn)}px`;
  try {
    await laidOut();
    await work();
    await laidOut();
  } finally {
    delete sheet.dataset.measure;
    sheet.style.removeProperty("width");
  }
}

/**
 * Open the system print dialog and resolve once it is done with the page.
 *
 * `afterprint` is the reliable half of Chromium's pair, but a runtime that
 * never fires it must not hold the print copy open for the rest of the
 * session, so the wait is bounded.
 */
export function printDialog(): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      window.removeEventListener("afterprint", done);
      resolve();
    };
    window.addEventListener("afterprint", done);
    window.setTimeout(done, 5000);
    window.print();
  });
}
