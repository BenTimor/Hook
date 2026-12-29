import type { DataBlock } from "./blocks.ts";

/**
 * A diagram: boxes and arrows, laid out by Hook.
 *
 * Mermaid was the plan, and it is not here: it depends on `elkjs`
 * (`EPL-2.0 OR GPL-3.0-or-later`), and Hook is AGPL-3.0-only with a commercial
 * licence beside it — a copyleft dependency decides Hook's licence for it, so
 * the answer was no. Rather than a second renderer nobody could ship, the
 * diagram takes its own small grammar and draws it with a layered layout of its
 * own: about two hundred lines, no dependency, nothing to sanitise, nothing
 * executed, and it arrives in the browser's dock bundle at no size at all.
 *
 * The body is lines of `A --> B`, an optional ` : label` on the arrow, `A, B` on
 * either side for a fan-in or a fan-out, and `id[Label]` when the words a reader
 * sees are not the id. That is the whole language — and it is a language, not a
 * container for someone else's.
 */

export interface DiagramNode {
  id: string;
  label: string;
}

export interface DiagramEdge {
  from: string;
  to: string;
  label?: string;
}

export interface Diagram {
  nodes: DiagramNode[];
  edges: DiagramEdge[];
  /** Why the body could not be read; a diagram with a problem draws nothing else. */
  problem?: string;
}

/**
 * A box's name in a diagram line.
 *
 * Four spellings name a box, and none of them makes the writer invent an id:
 *
 * - a word: `שער`, `gateway`, `OBD-II` — the word is the id and the words;
 * - `id[Label]`: `esp[ESP32 · Wi-Fi]` — a short id for words that carry a
 *   comma, a colon, brackets or an arrow, or just a shorter name to write;
 * - a quoted label: `"שקע אבחון OBD-II"` — the words are the box, the quotes
 *   only delimit them (a comma, colon or arrow inside is text, not grammar);
 * - a whole phrase: `שקע אבחון OBD-II` — natural writing puts a sentence on a
 *   box, and the phrase itself is its id, so the same words on another line
 *   are the same box.
 *
 * `\p{L}`, not `[A-Za-z]`: a diagram in a Hebrew or Arabic reply names its
 * boxes in the words the reply is about — `מחשב, טלפון --> esp[ESP32]` — and
 * that is the same diagram as `pc, phone --> esp[ESP32]`. A name in ASCII only
 * is what made a good Hebrew diagram fail with `line 1: “מחשב” is not a node`,
 * which is the renderer's rule leaking into what a person may write. A mark is
 * allowed inside a word, so a vocalised Hebrew word is still one word.
 */
const WORD_ID = /^[\p{L}\p{N}_][\p{L}\p{N}\p{M}_-]*$/u;
const BRACKETED = /^([\p{L}\p{N}_][\p{L}\p{N}\p{M}_-]*)\[([^\]]*)\]$/u;
const QUOTED = /^"([^"]*)"$/;
/** What a phrase written bare may not hold: the grammar's own marks and `"`. */
const PHRASE_FORBIDDEN = /[[\]":]|-->|->/;

interface ParsedNode {
  id: string;
  label: string;
  /** Written as `id[Label]` here, which may settle an earlier label. */
  bracketed: boolean;
}

function parseNode(text: string): ParsedNode | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const quoted = QUOTED.exec(trimmed);
  if (quoted) {
    const label = quoted[1].trim();
    return label ? { id: label, label, bracketed: false } : null;
  }
  const bracketed = BRACKETED.exec(trimmed);
  if (bracketed) {
    const id = bracketed[1];
    return { id, label: bracketed[2].trim() || id, bracketed: true };
  }
  if (WORD_ID.test(trimmed)) return { id: trimmed, label: trimmed, bracketed: false };
  // A whole phrase is a box. Its words are the id, so nothing has to be
  // invented to write `שקע אבחון OBD-II --> שער` — and the same phrase on a
  // later line is the same box. The grammar's own marks need a spelling that
  // delimits them: `id[…]` or `"…"`.
  if (!PHRASE_FORBIDDEN.test(trimmed) && /[\p{L}\p{N}]/u.test(trimmed)) {
    return { id: trimmed, label: trimmed, bracketed: false };
  }
  return null;
}

/** One node reference on a line, and where it sits in the line. */
export interface Segment {
  text: string;
  start: number;
  end: number;
}

export function parseDiagram(body: string): Diagram {
  const nodes = new Map<string, DiagramNode>();
  const edges: DiagramEdge[] = [];

  /** An id no box uses yet: the one a suggestion shows. */
  const freshId = () => {
    for (let index = 1; ; index += 1) {
      const candidate = `n${index}`;
      if (!nodes.has(candidate)) return candidate;
    }
  };

  /**
   * How words that could not be a node are written instead: `id[those words]`,
   * or in quotes when they hold a `]` that would close the bracket early.
   */
  const suggested = (text: string, id: string): string | null => {
    if (!text) return null;
    if (!text.includes("]")) return `${id}[${text}]`;
    if (!text.includes('"')) return `"${text}"`;
    return null;
  };

  const node = (segment: Segment, lineNumber: number, line: string): DiagramNode => {
    const text = segment.text.trim();
    const parsed = parseNode(text);
    if (!parsed) {
      const id = freshId();
      const suggestion = suggested(text, id);
      if (!suggestion) {
        throw new LineError(
          lineNumber,
          `“${text}” is not a node. A node is a word, id[Label], a phrase or "a label in quotes".`,
        );
      }
      // The corrected line, not only the rule: the suggestion replaces the
      // words that failed, and the id it invented sits next to them.
      const corrected = `${line.slice(0, segment.start)}${suggestion}${line.slice(segment.end)}`;
      const fix = corrected === suggestion ? suggestion : `${suggestion}: ${corrected}`;
      throw new LineError(lineNumber, `“${text}” is not a node. Write it as ${fix}.`);
    }
    const existing = nodes.get(parsed.id);
    if (existing) {
      // A label written anywhere settles the words; the id is the address.
      if (parsed.bracketed) existing.label = parsed.label;
      return existing;
    }
    const made = { id: parsed.id, label: parsed.label };
    nodes.set(parsed.id, made);
    return made;
  };

  const lines = body.split("\n");
  try {
    for (let index = 0; index < lines.length; index += 1) {
      const line = stripComment(lines[index]).trim();
      if (!line) continue;
      const edge = readEdge(line);
      if (!edge) {
        node({ text: line, start: 0, end: line.length }, index + 1, line);
        continue;
      }
      // Both sides of an arrow are a box: `A -->` with nothing after it is a
      // line with a hole in it, not a box on its own.
      if (edge.from.length === 0 || edge.to.length === 0) {
        const id = freshId();
        const corrected =
          edge.from.length === 0
            ? `${id}[Label] ${line.slice(edge.arrowStart).trimStart()}`
            : `${line.slice(0, edge.arrowEnd).trimEnd()} ${id}[Label]`;
        const side = edge.from.length === 0 ? "left" : "right";
        throw new LineError(
          index + 1,
          `“${line}” has no box on its ${side}. Write ${corrected}.`,
        );
      }
      const from = edge.from.map((segment) => node(segment, index + 1, line));
      const to = edge.to.map((segment) => node(segment, index + 1, line));
      for (const source of from) {
        for (const target of to) {
          edges.push({ from: source.id, to: target.id, label: edge.label });
        }
      }
    }
  } catch (error) {
    if (error instanceof LineError) return { nodes: [], edges: [], problem: error.message };
    throw error;
  }

  if (nodes.size === 0) return { nodes: [], edges: [], problem: "a diagram needs at least one node." };
  return { nodes: [...nodes.values()], edges };
}

class LineError extends Error {
  constructor(line: number, message: string) {
    super(`line ${line}: ${message}`);
  }
}

/** `#` starts a comment, except inside a label or a quoted string. */
function stripComment(line: string): string {
  let quote = false;
  let depth = 0;
  for (let at = 0; at < line.length; at += 1) {
    const character = line[at];
    if (depth > 0) {
      if (character === "[") depth += 1;
      else if (character === "]") depth -= 1;
      continue;
    }
    if (quote) {
      if (character === '"') quote = false;
      continue;
    }
    if (character === '"') quote = true;
    else if (character === "[") depth += 1;
    else if (character === "#") return line.slice(0, at);
  }
  return line;
}

/**
 * One line, split where the line is data rather than a label.
 *
 * A label is prose — `ets[Member list, roles, presence in ETS]` — so a comma in
 * it is a comma, not another node, and a colon in it is a colon, not the words
 * on an arrow. A quoted label is the same kind of text: `"א, ב" --> ג` is one
 * box whose words carry a comma. Everything outside `[...]` and `"..."` is the
 * grammar; everything inside is text. Splitting on the raw characters instead
 * is what made a perfectly good diagram fail with "line 9: is not a node".
 *
 * The node references come back with their offsets in the line, so an error
 * can show the corrected line with only the words that failed replaced.
 */
export function readEdge(line: string): {
  from: Segment[];
  to: Segment[];
  label?: string;
  /** Where the arrow itself sits in the line. */
  arrowStart: number;
  arrowEnd: number;
} | null {
  const arrow = findOutside(line, (at) => line.startsWith("-->", at) || line.startsWith("->", at));
  if (arrow === null) return null;
  const width = line.startsWith("-->", arrow) ? 3 : 2;
  const left = line.slice(0, arrow);
  const rightStart = arrow + width;
  const right = line.slice(rightStart);

  // `A --> B : what it carries`, with the colon outside a label.
  const colon = findOutside(right, (at) => right[at] === ":");
  const target = colon === null ? right : right.slice(0, colon);
  const label = colon === null ? undefined : right.slice(colon + 1).trim() || undefined;

  return {
    from: splitSegments(left, 0),
    to: splitSegments(target, rightStart),
    label,
    arrowStart: arrow,
    arrowEnd: rightStart,
  };
}

/** `A, B[label, with a comma]` → `["A", "B[label, with a comma]"]`. */
export function splitOutside(text: string): string[] {
  return splitSegments(text, 0).map((segment) => segment.text);
}

/** The comma-separated references in `text`, with their offsets plus `offset`. */
function splitSegments(text: string, offset: number): Segment[] {
  const segments: Segment[] = [];
  let depth = 0;
  let quote = false;
  let start = 0;
  const push = (end: number) => {
    const raw = text.slice(start, end);
    const trimmed = raw.trim();
    if (!trimmed) return;
    const lead = raw.length - raw.trimStart().length;
    segments.push({
      text: trimmed,
      start: offset + start + lead,
      end: offset + start + lead + trimmed.length,
    });
  };
  for (let at = 0; at < text.length; at += 1) {
    const character = text[at];
    if (depth > 0) {
      if (character === "[") depth += 1;
      else if (character === "]") depth -= 1;
      continue;
    }
    if (quote) {
      if (character === '"') quote = false;
      continue;
    }
    if (character === '"') quote = true;
    else if (character === "[") depth += 1;
    else if (character === ",") {
      push(at);
      start = at + 1;
    }
  }
  push(text.length);
  return segments;
}

/**
 * The first offset outside a label (or a quoted label) where `wanted` says yes,
 * or null.
 *
 * A node id is a word, so the first colon after the arrow is the arrow's label
 * and a colon inside `[...]` or `"..."` is prose: `a[Key: value] --> b` has no
 * label on its arrow, and `a --> b : what it carries` has one. A comma or an
 * arrow inside quotes is the same kind of prose.
 */
function findOutside(text: string, wanted: (at: number) => boolean): number | null {
  let depth = 0;
  let quote = false;
  for (let at = 0; at < text.length; at += 1) {
    const character = text[at];
    if (depth > 0) {
      if (character === "[") depth += 1;
      else if (character === "]") depth -= 1;
      continue;
    }
    if (quote) {
      if (character === '"') quote = false;
      continue;
    }
    if (character === '"') {
      quote = true;
      continue;
    }
    if (character === "[") {
      depth += 1;
      continue;
    }
    if (wanted(at)) return at;
  }
  return null;
}

// ── Layout ───────────────────────────────────────────────────────────────────

const PADDING = 14;
const GAP_X = 46;
const GAP_Y = 18;
const CHAR_WIDTH = 7.2;
/** The type a box is drawn in before the drawing is scaled to fit. */
const FONT_SIZE = 12.5;
const LINE_HEIGHT = 15;
/** The type on an arrow, as a fraction of a box's. */
export const ARROW_LABEL_RATIO = 0.86;
/** The room one character of an arrow's label takes, before scaling. */
const ARROW_LABEL_CHAR_WIDTH = CHAR_WIDTH * ARROW_LABEL_RATIO;
/** Breathing room on either side of the words in the gap they sit in. */
const ARROW_LABEL_PADDING = 12;
/** How much of a label goes on one line, and how many lines a box takes. */
const LABEL_CHARS = 18;
const MAX_LINES = 3;
const NODE_PADDING = 14;

export interface DiagramBox {
  node: DiagramNode;
  /** The label broken over the lines the box was sized for. */
  lines: string[];
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DiagramArrow {
  from: DiagramBox;
  to: DiagramBox;
  label?: string;
  /** The curve, in pixels. */
  path: string;
  /** The arrowhead, as an SVG polygon's points. */
  head: string;
  labelX: number;
  labelY: number;
  /** The room the label's words take, so a test can see it stays in the gap. */
  labelWidth: number;
}

export interface DiagramLayout {
  width: number;
  height: number;
  boxes: DiagramBox[];
  arrows: DiagramArrow[];
  /** Pixels per pixel before the drawing was scaled to fit its box. */
  scale: number;
  /** The type, scaled with everything else: a 6px label in a 34px box is
      the overlap this used to draw. */
  fontSize: number;
  lineHeight: number;
}

/**
 * Boxes into columns, arrows between them.
 *
 * The shape of it: every node is as far right as its longest incoming path puts
 * it (a layered graph, the way a request flow is drawn), nodes in one column are
 * ordered by where their neighbours are, and a node with nowhere to go is left
 * in the column it already has. Then the whole drawing is scaled down to the
 * width it has to fit — one factor for everything, so a label is never a
 * different size from the box around it.
 */
export function diagramLayout(diagram: Diagram, room: number, maxHeight = 0): DiagramLayout {
  const order = new Map(diagram.nodes.map((node, index) => [node.id, index]));
  const incoming = new Map<string, string[]>(diagram.nodes.map((node) => [node.id, []]));
  const outgoing = new Map<string, string[]>(diagram.nodes.map((node) => [node.id, []]));
  for (const edge of diagram.edges) {
    if (!incoming.has(edge.to) || !outgoing.has(edge.from)) continue;
    incoming.get(edge.to)?.push(edge.from);
    outgoing.get(edge.from)?.push(edge.to);
  }

  // Layering by longest path, not by distance: a box has to sit to the right of
  // *every* box that feeds it, so a funnel — one input from the start, one from
  // the middle — puts its join after both. Edges that would close a loop are
  // found first and left out of the layering, or the loop would push its own
  // nodes rightwards for ever.
  const layer = new Map<string, number>(diagram.nodes.map((node) => [node.id, 0]));
  const state = new Map<string, number>();
  const closes: number[] = [];
  const walk = (id: string) => {
    state.set(id, 1);
    for (const next of outgoing.get(id) ?? []) {
      const seen = state.get(next) ?? 0;
      if (seen === 1) closes.push(diagram.edges.findIndex((edge) => edge.from === id && edge.to === next));
      else if (seen === 0) walk(next);
    }
    state.set(id, 2);
  };
  for (const node of diagram.nodes) if (!state.has(node.id)) walk(node.id);
  for (let pass = 0; pass < diagram.nodes.length; pass += 1) {
    let moved = false;
    diagram.edges.forEach((edge, index) => {
      if (closes.includes(index)) return;
      const want = (layer.get(edge.from) ?? 0) + 1;
      if ((layer.get(edge.to) ?? 0) < want) {
        layer.set(edge.to, want);
        moved = true;
      }
    });
    if (!moved) break;
  }

  const columns: string[][] = Array.from(
    { length: Math.max(0, ...diagram.nodes.map((node) => layer.get(node.id) ?? 0)) + 1 },
    () => [],
  );
  for (const node of diagram.nodes) {
    const column = layer.get(node.id) ?? 0;
    (columns[column] ??= []).push(node.id);
  }

  // Two sweeps of "sit near your neighbours", which is what stops a funnel from
  // being drawn across itself.
  const position = new Map<string, number>();
  const number = () => {
    for (const column of columns) for (let at = 0; at < column.length; at += 1) position.set(column[at], at);
  };
  number();
  const sweep = (edgesOf: Map<string, string[]>) => {
    for (const column of columns) {
      const weight = (id: string) => {
        const neighbours = edgesOf.get(id) ?? [];
        const places = neighbours.map((neighbour) => position.get(neighbour) ?? 0);
        return places.length ? places.reduce((sum, place) => sum + place, 0) / places.length : position.get(id) ?? 0;
      };
      const sorted = [...column].sort((left, right) => {
        const difference = weight(left) - weight(right);
        return difference !== 0 ? difference : (order.get(left) ?? 0) - (order.get(right) ?? 0);
      });
      column.splice(0, column.length, ...sorted);
    }
    number();
  };
  sweep(incoming);
  sweep(outgoing);

  // The words on an arrow sit in the gap between the columns they join, so
  // that gap is at least as wide as the longest label crossing it. Otherwise
  // the label is drawn straight over the boxes on either side of it.
  const columnGaps = columns.slice(0, -1).map(() => GAP_X);
  for (const edge of diagram.edges) {
    if (!edge.label) continue;
    const from = layer.get(edge.from);
    const to = layer.get(edge.to);
    if (from === undefined || to === undefined || to !== from + 1) continue;
    const needed = Math.round(edge.label.length * ARROW_LABEL_CHAR_WIDTH + ARROW_LABEL_PADDING);
    columnGaps[from] = Math.max(columnGaps[from] ?? GAP_X, needed);
  }

  const boxes = new Map<string, DiagramBox>();
  // A label is wrapped, not run on: a box as wide as its sentence is what made
  // eleven boxes in a 640px document collapse on top of each other.
  const shaped = new Map<string, { lines: string[]; width: number; height: number }>();
  for (const node of diagram.nodes) {
    const lines = wrapLabel(node.label);
    const longest = Math.max(0, ...lines.map((line) => line.length));
    shaped.set(node.id, {
      lines,
      width: Math.max(64, Math.round(longest * CHAR_WIDTH + NODE_PADDING * 2)),
      height: Math.max(34, lines.length * LINE_HEIGHT + NODE_PADDING),
    });
  }
  const widthOf = (id: string) => shaped.get(id)?.width ?? 64;
  const columnWidths = columns.map((column) => Math.max(0, ...column.map(widthOf)));
  const columnTops: number[] = [];
  const columnBottoms: number[] = [];
  let x = PADDING;
  for (let column = 0; column < columns.length; column += 1) {
    let y = PADDING;
    for (const id of columns[column]) {
      const node = diagram.nodes.find((candidate) => candidate.id === id);
      const size = shaped.get(id);
      if (!node || !size) continue;
      const box: DiagramBox = {
        node,
        lines: size.lines,
        // Centred in its column, so a narrow box is not left-hugging.
        x: x + (columnWidths[column] - size.width) / 2,
        y,
        width: size.width,
        height: size.height,
      };
      boxes.set(id, box);
      y += size.height + GAP_Y;
    }
    columnTops[column] = PADDING;
    columnBottoms[column] = y - GAP_Y;
    x += columnWidths[column] + (columnGaps[column] ?? GAP_X);
  }

  // Every column is as tall as the tallest, and sits in the middle of it.
  const tallest = Math.max(0, ...columnBottoms.map((bottom) => bottom - PADDING));
  for (let column = 0; column < columns.length; column += 1) {
    const height = columnBottoms[column] - columnTops[column];
    const shift = (tallest - height) / 2;
    for (const id of columns[column]) {
      const box = boxes.get(id);
      if (box) box.y += shift;
    }
  }

  const contentWidth = Math.max(0, x - GAP_X + PADDING);

  // One scale for the drawing, so a wider graph is smaller rather than cut off.
  const roomForWidth = Math.max(40, room - PADDING * 2) / Math.max(1, contentWidth - PADDING * 2);
  const roomForHeight = maxHeight > 0 ? Math.max(40, maxHeight - PADDING * 2) / Math.max(1, tallest) : Infinity;
  const scale = Math.min(1, roomForWidth, roomForHeight);

  const placed: DiagramBox[] = [...boxes.values()].map((box) => ({
    ...box,
    x: PADDING + (box.x - PADDING) * scale,
    y: PADDING + (box.y - PADDING) * scale,
    width: box.width * scale,
    height: box.height * scale,
  }));
  const at = (id: string) => placed.find((box) => box.node.id === id);

  const arrows: DiagramArrow[] = [];
  // One word per fan: `A --> B, C : what it carries` is one label read once,
  // not the same words stamped over each other once per arrow. A label is
  // dropped where an earlier arrow with the same words already left the same
  // box (a fan-out) or already arrived at the same box (a fan-in).
  const labelled: Array<{ label: string; from: DiagramBox; to: DiagramBox }> = [];
  for (const edge of diagram.edges) {
    const from = at(edge.from);
    const to = at(edge.to);
    if (!from || !to) continue;
    const label = edge.label;
    const repeated =
      label !== undefined &&
      labelled.some(
        (earlier) =>
          earlier.label === label && (earlier.from === from || earlier.to === to),
      );
    if (label !== undefined && !repeated) labelled.push({ label, from, to });
    arrows.push(...arrowBetween(from, to, repeated ? undefined : label, scale));
  }

  return {
    width: room,
    height: PADDING * 2 + tallest * scale,
    boxes: placed,
    arrows,
    scale,
    // Exactly proportional, with no floor: a floor makes the type bigger than
    // the box it was sized for, which is the overlap this whole path exists to
    // avoid. A drawing too small to read is a diagram that wants splitting.
    fontSize: FONT_SIZE * scale,
    lineHeight: LINE_HEIGHT * scale,
  };
}

/**
 * A label broken into the lines a box can hold.
 *
 * Longest word first, then as many words as fit: `Member list, roles, presence
 * in ETS` is three lines in a box as wide as a box, not one line 285px wide that
 * scales the whole drawing down to nothing. Words past the last line are cut
 * with an ellipsis, so a reader can see there were more.
 */
export function wrapLabel(label: string, maxChars = LABEL_CHARS, maxLines = MAX_LINES): string[] {
  const words = label.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (!line || candidate.length <= maxChars) {
      line = candidate;
      continue;
    }
    lines.push(line);
    line = word;
    if (lines.length === maxLines) {
      lines[maxLines - 1] = `${lines[maxLines - 1]}…`;
      return lines;
    }
  }
  if (line) lines.push(line);
  return lines.length > 0 ? lines.slice(0, maxLines) : [label];
}

/** One arrow, curved so two boxes that share a row do not overlap it. */
function arrowBetween(from: DiagramBox, to: DiagramBox, label: string | undefined, scale: number): DiagramArrow[] {
  const forward = to.x > from.x + 24;
  const start: [number, number] = [from.x + from.width, from.y + from.height / 2];
  const end: [number, number] = forward
    ? [to.x, to.y + to.height / 2]
    : [to.x + to.width, to.y + to.height / 2];

  let path: string;
  let control: [number, number];
  if (forward) {
    const reach = Math.max(20, (end[0] - start[0]) / 2);
    const c1: [number, number] = [start[0] + reach, start[1]];
    const c2: [number, number] = [end[0] - reach, end[1]];
    path = `M ${round(start[0])} ${round(start[1])} C ${round(c1[0])} ${round(c1[1])}, ${round(c2[0])} ${round(c2[1])}, ${round(end[0])} ${round(end[1])}`;
    control = c2;
  } else {
    // Backwards, or in the same column: out of the right edge, round and in.
    const reach = Math.max(30, from.width * 0.35);
    const dip = Math.max(24, 30 * scale);
    const low = Math.max(start[1], end[1]) + dip;
    const c1: [number, number] = [start[0] + reach, start[1] + dip];
    const c2: [number, number] = [end[0] + reach, end[1] + dip];
    path = `M ${round(start[0])} ${round(start[1])} C ${round(c1[0])} ${round(c1[1])}, ${round(c2[0])} ${round(c2[1])}, ${round(end[0])} ${round(end[1])}`;
    control = [c2[0], low];
  }

  const head = arrowHead(control, end);
  const labelX = (start[0] + end[0]) / 2;
  const labelY = (start[1] + end[1]) / 2 - 6;
  const labelWidth = label ? label.length * ARROW_LABEL_CHAR_WIDTH * scale : 0;
  return [{ from, to, label, path, head, labelX, labelY, labelWidth }];
}

function arrowHead(from: [number, number], to: [number, number], size = 8): string {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const length = Math.hypot(dx, dy) || 1;
  const ux = dx / length;
  const uy = dy / length;
  const baseX = to[0] - ux * size;
  const baseY = to[1] - uy * size;
  const half = size * 0.42;
  return [
    `${round(to[0])},${round(to[1])}`,
    `${round(baseX - uy * half)},${round(baseY + ux * half)}`,
    `${round(baseX + uy * half)},${round(baseY - ux * half)}`,
  ].join(" ");
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

/** The drawing's proportions, for a block with no height of its own. */
export function diagramHeight(block: DataBlock): number {
  const asked = Number(block.attrs.height);
  return Number.isFinite(asked) && asked > 0 ? Math.min(1200, Math.max(80, Math.round(asked))) : 0;
}
