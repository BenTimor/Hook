/**
 * Container fences: the `:::` lines a callout, a direction wrapper, an
 * alignment wrapper or a data block is written with.
 *
 * The parser underneath (`micromark`'s container directives) closes a fence of
 * N colons at the first line of at least N colons — and that line closes every
 * open container it is long enough for. Nesting therefore requires the outer
 * fence to carry more colons than the inner one, and the shape a Hebrew reply
 * takes all the time — a `:::rtl` wrapping a `:::warning[…]` — ends the wrapper
 * at the callout's own closer: the lines after it fall out of the wrapper and
 * the wrapper's own `:::` is drawn as literal text.
 *
 * `normalizeContainerFences` repairs that before parsing, without touching a
 * saved document: fences are paired the way a writer reads them — a closing
 * fence closes the block it was written for — and then renumbered by nesting
 * depth, so the outer fence gets the one extra colon it needs. Markdown that
 * was written with distinct fences is left byte for byte as it was. The live
 * editor pairs the same way (`closesCount`, in `live.ts`), so the page and the
 * editor agree on what a block holds.
 */

import { ruleFor } from "./rules.ts";

const OPEN = /^( {0,3})(:{3,})([A-Za-z][\w-]*)(?:\[([^\]\n]*)\])?\s*(?:\{([^}\n]*)\})?\s*$/;
const CLOSE = /^( {0,3})(:{3,})\s*$/;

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

/**
 * How many open containers a closing line of `colons` closes, innermost first.
 *
 * `fences` are the open containers' opening lengths, innermost last. A closer
 * closes the innermost block it is long enough for; it goes on to the blocks
 * around it only while they were written with steadily more colons (the valid
 * nesting) or while the closer itself is longer than anything open. Two blocks
 * opened with the same number of colons nest one closer each — the mistake is
 * repaired instead of ending both at once.
 */
export function closesCount(fences: readonly number[], colons: number): number {
  let count = 0;
  let last = 0;
  for (let index = fences.length - 1; index >= 0; index -= 1) {
    const fence = fences[index];
    if (fence > colons) break;
    if (count > 0 && fence <= last && colons <= last) break;
    count += 1;
    last = fence;
  }
  return count;
}

interface Span {
  line: number;
  at: number;
  colons: number;
  data: boolean;
  children: Span[];
  closeLine: number;
  closeAt: number;
  closeColons: number;
}

/**
 * Renumber container fences so that same-length nesting parses as the writer
 * meant it. Returns the source unchanged when every fence is already clear.
 */
export function normalizeContainerFences(source: string): string {
  if (!source.includes(":::")) return source;
  const lines = source.split("\n");
  const spans: Span[] = [];
  const open: Span[] = [];
  let code: { char: string; length: number } | null = null;

  for (let line = 0; line < lines.length; line += 1) {
    const raw = lines[line];
    const quote = quotePrefix(raw);
    const inner = raw.slice(quote);

    // A code fence at the top level hides whatever looks like a directive in
    // its sample; inside a container a colon line still closes it (micromark
    // ignores the code fence there), so only the root is skipped.
    if (open.length === 0) {
      if (code) {
        const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(inner);
        if (close && close[1][0] === code.char && close[1].length >= code.length) code = null;
        continue;
      }
      const fence = /^ {0,3}(`{3,}|~{3,})/.exec(inner);
      if (fence) {
        code = { char: fence[1][0], length: fence[1].length };
        continue;
      }
    }

    const closer = CLOSE.exec(inner);
    if (closer) {
      if (open.length === 0) continue;
      const count = closesCount(open.map((span) => span.colons), closer[2].length);
      for (let popped = 0; popped < count; popped += 1) {
        const span = open.pop() as Span;
        span.closeLine = line;
        span.closeAt = quote + closer[1].length;
        span.closeColons = closer[2].length;
      }
      continue;
    }

    // A data block's body is not Markdown: only its closing fence counts.
    if (open.length > 0 && open[open.length - 1].data) continue;
    const opener = OPEN.exec(inner);
    if (!opener) continue;
    const rule = ruleFor(opener[3], "block");
    const span: Span = {
      line,
      at: quote + opener[1].length,
      colons: opener[2].length,
      data: Boolean(rule?.data),
      children: [],
      closeLine: -1,
      closeAt: 0,
      closeColons: 0,
    };
    if (open.length > 0) open[open.length - 1].children.push(span);
    open.push(span);
    spans.push(span);
  }

  if (spans.length === 0) return source;

  // A block never loses colons: extra ones are there on purpose (a code sample
  // with a colon line inside a callout needs them), so a fence only grows, and
  // only when a block it holds needs it to be longer than they are.
  const widths = new Map<Span, number>();
  const width = (span: Span): number => {
    const known = widths.get(span);
    if (known !== undefined) return known;
    let inner = 0;
    for (const child of span.children) inner = Math.max(inner, width(child));
    const next = Math.max(span.colons, 3, inner + 1);
    widths.set(span, next);
    return next;
  };

  const out = lines.slice();
  let changed = false;
  const rewrite = (line: number, at: number, length: number, next: number) => {
    if (next === length) return;
    const text = out[line];
    out[line] = text.slice(0, at) + ":".repeat(next) + text.slice(at + length);
    changed = true;
  };

  for (const span of spans) {
    rewrite(span.line, span.at, span.colons, width(span));
  }

  // One closing line can close several blocks (a closer written longer than
  // every fence inside it): it takes the count of the outermost block it closed.
  const closerWanted = new Map<number, { at: number; colons: number; next: number }>();
  for (const span of spans) {
    if (span.closeLine < 0) continue;
    const wanted = width(span);
    const known = closerWanted.get(span.closeLine);
    if (known) known.next = Math.max(known.next, wanted);
    else closerWanted.set(span.closeLine, { at: span.closeAt, colons: span.closeColons, next: wanted });
  }
  for (const [line, wanted] of closerWanted) rewrite(line, wanted.at, wanted.colons, wanted.next);

  return changed ? out.join("\n") : source;
}
