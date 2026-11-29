import type { DataKind, Rule } from "./rules.ts";

/**
 * The three data blocks: what crosses from the document to a renderer.
 *
 * A block's body is **not** Markdown. It is taken out of the source verbatim —
 * the read view gets it back through three data attributes on an ordinary `div`
 * (`data-block`, `data-caption`, `data-attrs`), and the editor sees the same
 * text through `parse.ts`. One shape, so a chart in a reply and a chart on a
 * page cannot disagree, and so a wrong block is a box that says what is wrong
 * with it rather than raw text nobody drew.
 *
 * Nothing here executes anything: a renderer is chosen from a fixed catalogue by
 * the block's *name*, and the body is read by the reader for that kind. That is
 * the whole reason this is a rule and not an embedded web page.
 */

export interface DataBlock {
  kind: DataKind;
  /** The label in brackets after the name, or "". */
  caption: string;
  /** Everything between the fences, as typed. */
  body: string;
  /** The attributes the rule declared, as written. */
  attrs: Record<string, string>;
}

/**
 * `{type=bar height=240 unit="USD k"}` → `{ type: "bar", height: "240", unit: "USD k" }`.
 *
 * Attributes are space separated. A comma after a value is tolerated because it
 * is the mistake everyone makes (`{type=bar, height=240}`), but quoting is what
 * keeps a value with a space in it whole.
 */
export function readAttributes(text: string | undefined | null): Record<string, string> {
  const found: Record<string, string> = {};
  if (!text) return found;
  let at = 0;
  while (at < text.length) {
    const character = text[at];
    // A quoted run nobody claimed is text, not a setting: a label reading
    // "sphere #2" must not become a setting called `sphere`.
    if (character === '"' || character === "'") {
      const close = text.indexOf(character, at + 1);
      at = close < 0 ? text.length : close + 1;
      continue;
    }
    if (!/[A-Za-z]/.test(character)) {
      at += 1;
      continue;
    }
    let end = at;
    while (end < text.length && /[\w-]/.test(text[end])) end += 1;
    const key = text.slice(at, end);
    let cursor = end;
    while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1;
    let value = "true";
    if (text[cursor] === "=") {
      cursor += 1;
      while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1;
      const open = text[cursor];
      if (open === '"' || open === "'") {
        const close = text.indexOf(open, cursor + 1);
        value = text.slice(cursor + 1, close < 0 ? text.length : close);
        cursor = close < 0 ? text.length : close + 1;
      } else {
        let stop = cursor;
        // A comma is part of a value — `between=-90,120` is one direction pair —
        // so only space ends it. A trailing comma is the mistake it looks like.
        while (stop < text.length && !/[\s}]/.test(text[stop])) stop += 1;
        value = text.slice(cursor, stop).replace(/,+$/, "");
        cursor = stop;
      }
    }
    if (value) found[key] = value;
    at = cursor;
  }
  return found;
}

/** Only the attributes the rule declares: an undeclared one is not a setting. */
export function declaredAttributes(
  rule: Rule,
  attributes: Record<string, string> | undefined | null,
): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const name of rule.carries ?? []) {
    const value = attributes?.[name];
    if (value) kept[name] = value;
  }
  return kept;
}

/** A block node's span, as micromark reports it. */
export interface BlockPosition {
  position?: { start: { offset?: number }; end: { offset?: number } };
}

/**
 * The text between the fences, exactly as it was typed.
 *
 * Taken from the source rather than from the parsed children: a sketch's
 * `label="2 kg"` and a diagram's `A["`x`"]` must survive as the characters they
 * are, and a body of commands read as Markdown would lose every `*` and
 * backtick in it.
 */
export function blockBody(source: string, node: BlockPosition): string {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (typeof start !== "number" || typeof end !== "number") return "";
  const firstBreak = source.indexOf("\n", start);
  if (firstBreak < 0 || firstBreak >= end) return "";

  const lastLineStart = source.lastIndexOf("\n", end - 1) + 1;
  const closed = /^\s*:{3,}\s*$/.test(source.slice(lastLineStart, end));
  const bodyEnd = closed ? Math.max(firstBreak + 1, lastLineStart - 1) : end;
  return source.slice(firstBreak + 1, bodyEnd);
}

/** The block a read-view element carries, or null for every other `div`. */
export function dataBlockFrom(props: Record<string, unknown>): DataBlock | null {
  const kind = props["data-block"];
  if (kind !== "chart" && kind !== "sketch" && kind !== "diagram") return null;

  let attrs: Record<string, string> = {};
  const raw = props["data-attrs"];
  if (typeof raw === "string" && raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        attrs = parsed as Record<string, string>;
      }
    } catch {
      // A block whose attributes cannot be read is drawn without them; its body
      // is still the body.
    }
  }

  return {
    kind,
    caption: typeof props["data-caption"] === "string" ? props["data-caption"] : "",
    body: typeof props["data-body"] === "string" ? props["data-body"] : "",
    attrs,
  };
}

/**
 * A block's own height: the `height` attribute when it names a sane number of
 * pixels, the kind's default when it does not.
 *
 * Fixed rather than measured on purpose. A block that grew with its content
 * would move the page under a reader as it drew, and the PDF export measures a
 * print copy to learn how tall one page has to be — a block of unknown height
 * measured at the wrong moment becomes a sheet cut in the middle of a chart.
 */
export function blockHeight(block: DataBlock, fallback: number, min = 80, max = 1200): number {
  const asked = Number(block.attrs.height);
  if (!Number.isFinite(asked) || asked <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.round(asked)));
}

/**
 * Every data block in a document has finished drawing.
 *
 * The print copy exists in the page before the print media applies, so it is
 * `display: none` on screen: a chart has no box to draw into until `pdf.ts`
 * lays that copy out off screen. Each block marks itself `data-ready` when what
 * it draws is in it, and this is the wait — the same shape as `picturesReady`,
 * for the same reason: a PDF with an empty rectangle where a graph was is worse
 * than one that took a moment longer.
 */
export function embedsReady(
  selector = '.ws-print [data-block]:not([data-ready="true"])',
  timeout = 5000,
): Promise<void> {
  if (typeof document === "undefined") return Promise.resolve();
  const deadline = Date.now() + timeout;
  return new Promise((resolve) => {
    const check = () => {
      if (document.querySelector(selector) === null || Date.now() > deadline) resolve();
      else window.requestAnimationFrame(check);
    };
    window.requestAnimationFrame(check);
  });
}
