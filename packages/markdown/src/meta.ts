/**
 * The document's own metadata: the line at the very top that says what the
 * whole document is, `::meta{direction=rtl}`.
 *
 * It is a leaf directive, so micromark already parses it; this module is the
 * one definition of which line that is, so the read view, the live editor and
 * the tests cannot disagree about what counts as metadata. The line is never
 * drawn: `remark.ts` drops the node and `live.ts` hides it.
 *
 * Direction lives here rather than in a column on the document, so the text is
 * the whole story: copy the Markdown somewhere else and it reads the same way.
 * A document with no line, or with `direction=ltr`, is left to right.
 *
 * The same line says whether the document is laid out as pages, and on what
 * paper (`pages=a4`, `pages=letter`; `pages.ts`). It is one line for the same
 * reason: a reader, an export and an agent all learn how the document is meant
 * to be shown from the text itself, and the switch changes nothing but this
 * line.
 */

import { PAPERS, type PageOrientation, type PageSize } from "./pages.ts";

export type TextDirection = "ltr" | "rtl";

export interface DocumentMeta {
  direction: TextDirection;
  /** The paper it is laid out as, or null for one endless column. */
  pages: PageSize | null;
  /** How the paper is turned everywhere a page does not say otherwise. */
  layout: PageOrientation;
}

/** The directive word the line uses, so the parser and the editor share it. */
export const META_NAME = "meta";

/** `::meta{...}` as a whole line. Indented up to three spaces, like a block. */
const LINE = /^ {0,3}::meta\{[^}\n]*\}[ \t]*$/;
const DIRECTION = /\bdirection\s*=\s*"?([A-Za-z]+)"?/;
const PAGES = /\bpages\s*=\s*"?([A-Za-z0-9]+)"?/;
const LAYOUT = /\blayout\s*=\s*"?([A-Za-z]+)"?/;

/** Whether a single line is the metadata line. */
export function isMetaLine(text: string): boolean {
  return LINE.test(text);
}

/**
 * The metadata line, written from the settings it carries. A setting that is
 * left out is not written at all, so a document that only turns pages on has
 * `::meta{pages=a4}` and nothing about a direction it never chose.
 */
export function metaLine(meta: {
  direction?: TextDirection | null;
  pages?: PageSize | null;
  layout?: PageOrientation | null;
}): string {
  const parts: string[] = [];
  if (meta.direction) parts.push(`direction=${meta.direction}`);
  if (meta.pages) parts.push(`pages=${meta.pages}`);
  if (meta.layout === "landscape") parts.push("layout=landscape");
  return `::meta{${parts.join(" ")}}`;
}

/** The direction a metadata line names, or null when it names none. */
export function metaDirection(text: string): TextDirection | null {
  if (!isMetaLine(text)) return null;
  const value = DIRECTION.exec(text)?.[1]?.toLowerCase();
  return value === "rtl" ? "rtl" : value === "ltr" ? "ltr" : null;
}

/**
 * What a document says about itself, from its first line only: a metadata line
 * below the top is body text someone wrote, not the document's setting.
 */
export function readDocumentMeta(markdown: string): DocumentMeta {
  return {
    direction: declaredDirection(markdown) ?? "ltr",
    pages: declaredPages(markdown),
    layout: declaredLayout(markdown) ?? "portrait",
  };
}

/**
 * The paper a metadata line names, or null when it names none — which includes
 * a paper Hook does not know: an unknown word is not a reason to draw a
 * document it was never meant to be drawn as.
 */
export function metaPages(text: string): PageSize | null {
  if (!isMetaLine(text)) return null;
  const value = PAGES.exec(text)?.[1]?.toLowerCase();
  return value && value in PAPERS ? (value as PageSize) : null;
}

/** The orientation a metadata line names, or null when it names none. */
export function metaLayout(text: string): PageOrientation | null {
  if (!isMetaLine(text)) return null;
  const value = LAYOUT.exec(text)?.[1]?.toLowerCase();
  return value === "landscape" ? "landscape" : value === "portrait" ? "portrait" : null;
}

/**
 * The direction a piece of Markdown names for itself, or null when it names
 * none — which is not the same as naming `ltr`: a document falls back to left
 * to right, while a chat reply is left to its own text (`dir="auto"`).
 *
 * Only the first line counts, here and in `readDocumentMeta`.
 */
export function declaredDirection(markdown: string): TextDirection | null {
  return metaDirection(firstLine(markdown));
}

/** The paper a piece of Markdown names for itself, or null. Top line only. */
export function declaredPages(markdown: string): PageSize | null {
  return metaPages(firstLine(markdown));
}

/** The orientation a piece of Markdown names for itself, or null. Top line only. */
export function declaredLayout(markdown: string): PageOrientation | null {
  return metaLayout(firstLine(markdown));
}

function firstLine(markdown: string): string {
  const end = markdown.search(/[\r\n]/);
  return end === -1 ? markdown : markdown.slice(0, end);
}
