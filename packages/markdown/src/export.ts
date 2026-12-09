import {
  documentLayouts,
  insertPageBreaks,
  isPageBreakLine,
  pageBreakLayout,
  pageMetrics,
  type PageOrientation,
  type PageSize,
} from "./pages.ts";
import { metaLayout } from "./meta.ts";
import { pageStarts } from "./pagination.ts";

/**
 * Choosing which pages leave a document.
 *
 * Pages are a layout, so the list a person types is a list of page numbers, not
 * offsets in the Markdown. Parsing it is one job and naming the file is another;
 * both live here so the Workspace window, the chat panel and the phone cannot
 * disagree about what "1-3, 7" means.
 */
export interface PageSelection {
  /** The selected pages, sorted and unique. */
  pages: number[];
  /** What is wrong with the input, or null when it is a usable selection. */
  error: string | null;
}

/** "3 of 12 pages", the line shown while a person types. */
export function pageSelectionSummary(pages: readonly number[], total: number): string {
  return `${pages.length} of ${total} page${total === 1 ? "" : "s"}`;
}

/**
 * Parse `1`, `1,3`, `1, 3`, `1-3`, `1-3, 7, 9-12`.
 *
 * Whitespace is ignored; every comma starts one token; a range is inclusive.
 * A token that is not a page or a range, a range that runs backwards, a zero
 * and a page past the document are all named instead of dropped.
 */
export function parsePageSelection(text: string, total: number): PageSelection {
  const source = text.replace(/\s+/g, "");
  if (!source) return { pages: [], error: "Enter page numbers, like 1-3, 7." };
  if (total < 1) return { pages: [], error: "This document has no pages to export." };

  const pages = new Set<number>();
  for (const token of source.split(",")) {
    if (!token) return { pages: [], error: "A range is missing on one side of a comma." };
    const match = /^(\d+)(?:-(\d+))?$/.exec(token);
    if (!match) return { pages: [], error: `"${token}" is not a page or a range.` };

    const first = Number(match[1]);
    const last = match[2] === undefined ? first : Number(match[2]);
    if (first < 1 || last < 1) return { pages: [], error: "Pages start at 1." };
    if (last < first) return { pages: [], error: `"${token}" is not a page range.` };
    if (last > total) {
      return {
        pages: [],
        error: `Page ${last} does not exist. The document has ${total} page${total === 1 ? "" : "s"}.`,
      };
    }
    for (let page = first; page <= last; page += 1) pages.add(page);
  }

  return { pages: [...pages].sort((left, right) => left - right), error: null };
}

/** `1-3, 7, 9-12`: the compact form a person reads and a filename carries. */
export function pageList(pages: readonly number[]): string {
  const ordered = [...new Set(pages)].sort((left, right) => left - right);
  const parts: string[] = [];
  for (let index = 0; index < ordered.length; index += 1) {
    const start = ordered[index];
    let end = start;
    while (index + 1 < ordered.length && ordered[index + 1] === end + 1) {
      index += 1;
      end = ordered[index];
    }
    parts.push(start === end ? String(start) : `${start}-${end}`);
  }
  return parts.join(",");
}

/** The PDF's file name; `pages` is null when the whole document goes. */
export function exportFileName(
  title: string,
  pages: readonly number[] | null,
  totalPages: number,
): string {
  const stem = (title.trim() || "Document")
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/\.pdf$/i, "")
    .trim();
  const subset = pages && pages.length > 0 && pages.length < totalPages;
  return `${stem}${subset ? `-p${pageList(pages)}` : ""}.pdf`;
}

/**
 * One page with the document's own top line repeated.
 *
 * The metadata line is the document's direction and paper, not its first
 * paragraph. A page split out of the document would otherwise lose both, and a
 * right-to-left document would print its second page left to right.
 */
export function withDocumentMeta(documentMarkdown: string, pageMarkdown: string): string {
  const first = /^[^\r\n]*/.exec(documentMarkdown)?.[0] ?? "";
  if (!first.startsWith("::meta{") || pageMarkdown.startsWith(first)) return pageMarkdown;
  return `${first}\n${pageMarkdown}`;
}

/** One page of Markdown, with the break that ended it removed. */
export interface MarkdownPage {
  /** The page's number in the document, from 1. */
  number: number;
  markdown: string;
  /** The sheet this page is turned to. */
  layout: PageOrientation;
}

/**
 * The document's pages, by the explicit `::pagebreak` markers it holds.
 *
 * This is the half every surface can know without measuring a window. The
 * editor's automatic starts are written into its export copy by
 * `paginateMarkdown`, so its text has the same markers here.
 *
 * A page is rendered by itself, so a block that crosses a cut is closed at the
 * bottom of one page and reopened at the top of the next. Without that, a
 * `:::align` or a code fence cut in half reaches the page as raw `:::` text.
 */
export function splitMarkdownPages(markdown: string): MarkdownPage[] {
  const lines = markdown.split(/\r?\n/);
  const pages: MarkdownPage[] = [];
  let body: string[] = [];
  let layout: PageOrientation = metaLayout(lines[0] ?? "") ?? "portrait";
  const open: { line: string; close: string; fence: number; kind: "directive" | "code" }[] = [];
  let code: { line: string; close: string; char: string; size: number } | null = null;

  const push = (next: boolean, nextLayout = layout) => {
    if (next) {
      for (let index = open.length - 1; index >= 0; index -= 1) body.push(open[index].close);
    }
    pages.push({ number: pages.length + 1, markdown: body.join("\n"), layout });
    layout = nextLayout;
    body = next ? open.map((container) => container.line) : [];
  };

  for (const line of lines) {
    if (isPageBreakLine(line) && !code) {
      push(true, pageBreakLayout(line) ?? layout);
      continue;
    }

    if (code) {
      body.push(line);
      const close = CODE_CLOSE.exec(line);
      if (close && close[2][0] === code.char && close[2].length >= code.size) {
        code = null;
        open.pop();
      }
      continue;
    }

    const codeOpen = CODE_OPEN.exec(line);
    if (codeOpen) {
      const container = {
        line,
        close: `${codeOpen[1]}${codeOpen[2][0].repeat(codeOpen[2].length)}`,
        fence: codeOpen[2].length,
        kind: "code" as const,
      };
      open.push(container);
      code = { line, close: container.close, char: codeOpen[2][0], size: codeOpen[2].length };
      body.push(line);
      continue;
    }

    const directive = DIRECTIVE_OPEN.exec(line);
    if (directive) {
      open.push({
        line,
        close: `${directive[1]}${":".repeat(directive[2].length)}`,
        fence: directive[2].length,
        kind: "directive",
      });
      body.push(line);
      continue;
    }

    const close = DIRECTIVE_CLOSE.exec(line);
    if (close) {
      while (open.length > 0) {
        const top = open[open.length - 1];
        if (top.kind === "directive" && top.fence <= close[2].length) open.pop();
        else break;
      }
    }
    body.push(line);
  }

  push(false);
  return pages;
}

const CONTAINER_PREFIX = "(?:(?: {0,3}> ?)* {0,3})";
const CODE_OPEN = new RegExp(`^(${CONTAINER_PREFIX})(\`{3,}|~{3,})(.*)$`);
const CODE_CLOSE = new RegExp(`^(${CONTAINER_PREFIX})(\`{3,}|~{3,})\\s*$`);
const DIRECTIVE_OPEN = new RegExp(
  `^(${CONTAINER_PREFIX})(:{3,})([A-Za-z][\\w-]*)(?:\\[[^\\]\\n]*\\])?\\s*(?:\\{[^}\\n]*\\})?\\s*$`,
);
const DIRECTIVE_CLOSE = new RegExp(`^(${CONTAINER_PREFIX})(:{3,})\\s*$`);

/** `pagebreak` lines before every start the editor measured. Never a reformat. */
export function paginateMarkdown(markdown: string, size: PageSize): string {
  const lines = markdown.split(/\r?\n/);
  const layouts = documentLayouts(markdown);
  const doc = {
    lines: lines.length,
    line: (number: number) => ({
      from: 0,
      to: 0,
      text: lines[number - 1] ?? "",
    }),
  };
  const forced: number[] = [];
  for (let number = 1; number < lines.length; number += 1) {
    if (isPageBreakLine(lines[number - 1])) forced.push(number + 1);
  }
  const fill = pageStarts({
    doc,
    height: (number) => readLineHeight(lines[number - 1] ?? ""),
    pageHeight: (start) => pageMetrics(size, layouts[start - 1] ?? "portrait").contentHeightPx,
    forced,
  });
  return insertPageBreaks(markdown, fill.starts);
}

/**
 * The height a read-view line takes on the page, in CSS pixels.
 *
 * In a paginated print copy every block margin is removed (`index.css`), so a
 * line is its own font size times its own line height. The numbers are the
 * read view's `.hook-doc` ones; the editor measures the same lines much more
 * exactly, and its answer is the one a Workspace export uses.
 */
function readLineHeight(text: string): number {
  if (isPageBreakLine(text)) return 9;
  const heading = /^ {0,3}(#{1,6})[ \t]+/.exec(text);
  if (heading) {
    const level = heading[1].length;
    if (level === 1) return 26 * 1.3;
    if (level === 2) return 21 * 1.35;
    if (level === 3) return 17 * 1.4;
    if (level >= 6) return 14 * 1.7;
  }
  return 15 * 1.7;
}
