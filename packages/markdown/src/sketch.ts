import { blockHeight, readAttributes, type DataBlock } from "./blocks.ts";

/**
 * A sketch: a drawing written as commands, drawn as SVG.
 *
 * Not SVG and not HTML in the document, on purpose. A body of commands can be
 * *checked* — an unknown word is an error with a name in it, a force with no
 * angle is a message rather than a blank box — and the renderer owns the parts
 * that have to be right: an arrowhead that points along its vector, an angle
 * arc drawn between two directions, tick marks on an axis, a unit written where
 * the reader expects it. A free-body diagram is then geometrically correct
 * rather than approximately hand-drawn, which is the difference between a
 * physics answer that can be marked and one that looks plausible.
 *
 * Coordinates are world coordinates with **y up**, the way a graph is drawn and
 * the way the equations are written. Angles are degrees, counter-clockwise from
 * +x. The renderer flips y once, in `map`, and nothing else knows about it.
 *
 * Everything in this file is pure: a scene in, shapes in pixels out, so the
 * geometry is tested without a browser.
 */

export interface SketchPoint {
  x: number;
  y: number;
}

export interface SketchRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export type SketchItem =
  | { kind: "line"; from: SketchPoint; to: SketchPoint; dash?: number; label?: string }
  | { kind: "arrow"; from: SketchPoint; to: SketchPoint; label?: string }
  | { kind: "force"; at: SketchPoint; angle: number; size: number; label?: string }
  | { kind: "particle"; at: SketchPoint; label?: string }
  | { kind: "angle"; at: SketchPoint; from: number; to: number; radius: number; label?: string }
  | { kind: "dimension"; from: SketchPoint; to: SketchPoint; label?: string }
  | { kind: "rect"; from: SketchPoint; to: SketchPoint; label?: string }
  | { kind: "circle"; at: SketchPoint; radius: number; label?: string }
  | { kind: "text"; at: SketchPoint; text: string }
  | { kind: "ground"; y: number }
  | { kind: "slope"; from: SketchPoint; angle: number; length: number };

export interface SketchScene {
  items: SketchItem[];
  axes: boolean;
  grid: boolean;
  /** The world rectangle to draw, when the block asked for one. */
  extent: SketchRect | null;
  /** A hand-drawn waver on the strokes (`style=hand`). */
  hand: boolean;
  /** Why the body could not be read; a scene with a problem draws nothing else. */
  problem?: string;
}

/** Every word the language has. The reference spells each one with an example. */
export const SKETCH_COMMANDS = [
  "axes",
  "grid",
  "ground",
  "line",
  "arrow",
  "force",
  "slope",
  "particle",
  "angle",
  "dimension",
  "rect",
  "circle",
  "text",
] as const;

/** The settings each command accepts, besides `label`, which all of them take. */
const SETTINGS: Record<string, readonly string[]> = {
  line: ["dash", "label"],
  arrow: ["label"],
  force: ["angle", "size", "label"],
  slope: ["angle", "length", "label"],
  particle: ["label"],
  angle: ["between", "radius", "label"],
  dimension: ["label"],
  rect: ["label"],
  circle: ["radius", "label"],
  text: [],
  ground: [],
  axes: [],
  grid: [],
};

const POINT = /\b(at|from|to)\s*\(\s*(-?\d*\.?\d+)\s*,\s*(-?\d*\.?\d+)\s*\)/g;
const ATTRIBUTE = /([A-Za-z][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s]+))/g;
const QUOTED = /"([^"]*)"|'([^']*)'/;
const BARE_NUMBER = /(-?\d*\.?\d+)/;

export function parseSketch(block: DataBlock): SketchScene {
  const scene: SketchScene = {
    items: [],
    axes: false,
    grid: false,
    extent: readExtent(block.attrs.extent),
    hand: /^(?:hand|sketchy|loose)$/i.test(block.attrs.style ?? ""),
  };

  const lines = block.body.split("\n");
  for (let number = 0; number < lines.length; number += 1) {
    const line = stripComment(lines[number]).trim();
    if (!line) continue;
    const problem = readLine(line, scene);
    if (problem) return { ...scene, items: [], problem: `line ${number + 1}: ${problem}` };
  }

  return scene;
}

/** One command. Returns what is wrong with it, or null. */
function readLine(line: string, scene: SketchScene): string | null {
  const name = (/^[A-Za-z]+/.exec(line)?.[0] ?? "").toLowerCase();
  if (!name) return `“${line}” starts no command.`;
  if (!(SKETCH_COMMANDS as readonly string[]).includes(name)) {
    return `“${name}” is not a sketch command. The commands are: ${SKETCH_COMMANDS.join(", ")}.`;
  }

  const { points, settings, quoted, rest } = readArguments(line.slice(name.length));
  // A `text` command with no quotes is the mistake to name first: every word
  // after the point would otherwise read as a setting called `hello`.
  if (name === "text" && !quoted) {
    return 'needs the words in quotes, for example text at (2,3) "μ = 0.2".';
  }
  const allowed = SETTINGS[name] ?? [];
  const unknown = Object.keys(settings).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    return `“${unknown[0]}” is not a setting of ${name}. It takes ${allowed.length ? allowed.join(", ") : "no settings"}.`;
  }

  const at = points.at ?? points.from;
  const num = (key: string, fallback?: number) => {
    const raw = settings[key];
    if (raw === undefined) return fallback;
    const value = Number(raw);
    return Number.isFinite(value) ? value : undefined;
  };
  const odd = (key: string) => num(key) === undefined;

  switch (name) {
    case "axes":
      scene.axes = true;
      return null;
    case "grid":
      scene.grid = true;
      return null;
    case "ground": {
      const bare = BARE_NUMBER.exec(rest)?.[1];
      scene.items.push({ kind: "ground", y: bare ? Number(bare) : (at?.y ?? 0) });
      return null;
    }
    case "line": {
      if (!points.from || !points.to) return "needs from (x,y) to (x,y).";
      scene.items.push({ kind: "line", from: points.from, to: points.to, dash: num("dash"), label: settings.label });
      return null;
    }
    case "arrow": {
      if (!points.from || !points.to) return "needs from (x,y) to (x,y).";
      scene.items.push({ kind: "arrow", from: points.from, to: points.to, label: settings.label });
      return null;
    }
    case "force": {
      if (!at) return "needs at (x,y).";
      if (odd("angle")) return "needs angle=<degrees> (0 is +x, counter-clockwise).";
      if (odd("size")) return "needs size=<length in world units>.";
      scene.items.push({
        kind: "force",
        at,
        angle: num("angle", 0) ?? 0,
        size: num("size", 1) ?? 1,
        label: settings.label,
      });
      return null;
    }
    case "slope": {
      if (!at) return "needs from (x,y).";
      if (odd("angle")) return "needs angle=<degrees>.";
      scene.items.push({
        kind: "slope",
        from: at,
        angle: num("angle", 0) ?? 0,
        length: num("length", 4) ?? 4,
      });
      return null;
    }
    case "particle": {
      if (!at) return "needs at (x,y).";
      scene.items.push({ kind: "particle", at, label: settings.label });
      return null;
    }
    case "angle": {
      if (!at) return "needs at (x,y).";
      const between = (settings.between ?? "").split(",").map((part) => Number(part.trim()));
      if (between.length !== 2 || between.some((value) => !Number.isFinite(value))) {
        return "needs between=<from>,<to> in degrees, for example between=-90,120.";
      }
      scene.items.push({
        kind: "angle",
        at,
        from: between[0],
        to: between[1],
        radius: num("radius", 1) ?? 1,
        label: settings.label,
      });
      return null;
    }
    case "dimension": {
      if (!points.from || !points.to) return "needs from (x,y) to (x,y).";
      scene.items.push({ kind: "dimension", from: points.from, to: points.to, label: settings.label });
      return null;
    }
    case "rect": {
      if (!points.from || !points.to) return "needs from (x,y) to (x,y).";
      scene.items.push({ kind: "rect", from: points.from, to: points.to, label: settings.label });
      return null;
    }
    case "circle": {
      if (!at) return "needs at (x,y).";
      if (odd("radius")) return "needs radius=<world units>.";
      scene.items.push({ kind: "circle", at, radius: num("radius", 0.5) ?? 0.5, label: settings.label });
      return null;
    }
    case "text": {
      if (!at) return "needs at (x,y).";
      if (!quoted) return 'needs the words in quotes, for example text at (2,3) "μ = 0.2".';
      scene.items.push({ kind: "text", at, text: quoted });
      return null;
    }
    default:
      return `“${name}” is not a sketch command.`;
  }
}

interface Arguments {
  points: Partial<Record<"at" | "from" | "to", SketchPoint>>;
  settings: Record<string, string>;
  quoted: string | null;
  rest: string;
}

function readArguments(text: string): Arguments {
  const points: Arguments["points"] = {};
  for (const match of text.matchAll(POINT)) {
    points[match[1] as "at" | "from" | "to"] = { x: Number(match[2]), y: Number(match[3]) };
  }
  const bare = text.replace(POINT, " ");
  const settings = readAttributes(bare);
  const unset = bare.replace(ATTRIBUTE, " ");
  // The one quoted run that no setting claimed is a `text` command's words.
  const free = QUOTED.exec(unset);
  return {
    points,
    settings,
    quoted: free ? (free[1] ?? free[2] ?? null) : null,
    rest: unset.replace(QUOTED, " ").trim(),
  };
}

/**
 * A line with its `#` comment taken off.
 *
 * A `#` inside quotes is text — a label reading "sphere #2" is a label, not a
 * comment — so the quotes are walked before the hash is.
 */
function stripComment(line: string): string {
  let quote: string | null = null;
  for (let at = 0; at < line.length; at += 1) {
    const character = line[at];
    if (quote) {
      if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") quote = character;
    else if (character === "#") return line.slice(0, at);
  }
  return line;
}

function readExtent(text: string | undefined): SketchRect | null {  if (!text) return null;
  const match = /^\s*(-?\d*\.?\d+)\s*\.\.\s*(-?\d*\.?\d+)\s*,\s*(-?\d*\.?\d+)\s*\.\.\s*(-?\d*\.?\d+)\s*$/.exec(text);
  if (!match) return null;
  const [x0, x1, y0, y1] = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
  if (![x0, x1, y0, y1].every(Number.isFinite) || x1 <= x0 || y1 <= y0) return null;
  return { x0, y0, x1, y1 };
}

// ── Geometry ─────────────────────────────────────────────────────────────────

const PADDING = 14;

/** The world rectangle the drawing needs: the block's own, or one around it all. */
export function sketchBounds(scene: SketchScene): SketchRect {
  if (scene.extent) return scene.extent;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  const see = (x: number, y: number) => {
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  };
  const tip = (at: SketchPoint, angle: number, size: number) =>
    see(at.x + size * Math.cos(radians(angle)), at.y + size * Math.sin(radians(angle)));

  for (const item of scene.items) {
    switch (item.kind) {
      case "line":
      case "arrow":
      case "dimension":
      case "rect":
        see(item.from.x, item.from.y);
        see(item.to.x, item.to.y);
        break;
      case "force":
        see(item.at.x, item.at.y);
        tip(item.at, item.angle, item.size);
        break;
      case "slope":
        see(item.from.x, item.from.y);
        tip(item.from, item.angle, item.length);
        break;
      case "particle":
      case "text":
      case "circle":
        see(item.at.x, item.at.y);
        if (item.kind === "circle") see(item.at.x + item.radius, item.at.y + item.radius);
        break;
      case "angle":
        see(item.at.x - item.radius, item.at.y - item.radius);
        see(item.at.x + item.radius, item.at.y + item.radius);
        break;
      case "ground":
        see(0, item.y);
        break;
    }
  }
  if (scene.axes) see(0, 0);
  if (!Number.isFinite(x0)) return { x0: 0, y0: 0, x1: 1, y1: 1 };

  const pad = (value: number, fallback: number) => (value > 0 ? value : fallback);
  const wide = pad(x1 - x0, Math.max(1, Math.abs(x1)) * 0.5);
  const tall = pad(y1 - y0, Math.max(1, Math.abs(y1)) * 0.5);
  return {
    x0: x0 - wide * 0.12,
    x1: x1 + wide * 0.12,
    y0: y0 - tall * 0.12,
    y1: y1 + tall * 0.12,
  };
}

export interface SketchFrame {
  x: (world: number) => number;
  y: (world: number) => number;
  point: (at: SketchPoint) => [number, number];
  /** Pixels per world unit. */
  scale: number;
}

export function sketchFrame(bounds: SketchRect, width: number, height: number): SketchFrame {
  const room = Math.max(1, width - PADDING * 2);
  const tall = Math.max(1, height - PADDING * 2);
  const scale = Math.min(room / (bounds.x1 - bounds.x0), tall / (bounds.y1 - bounds.y0));
  const left = PADDING + (room - (bounds.x1 - bounds.x0) * scale) / 2;
  const top = PADDING + (tall - (bounds.y1 - bounds.y0) * scale) / 2;
  const x = (world: number) => left + (world - bounds.x0) * scale;
  // y is flipped here and nowhere else: world y grows up, pixels grow down.
  const y = (world: number) => top + (bounds.y1 - world) * scale;
  return { x, y, scale, point: (at) => [x(at.x), y(at.y)] };
}

export type SketchShape =
  | { kind: "line"; x1: number; y1: number; x2: number; y2: number; className: string; dash?: string }
  | { kind: "path"; d: string; className: string; dash?: string }
  | { kind: "polygon"; points: string; className: string }
  | { kind: "circle"; cx: number; cy: number; r: number; className: string }
  | { kind: "text"; x: number; y: number; text: string; className: string; anchor: "start" | "middle" | "end" };

/** Everything the drawing is made of, in pixels. */
export function sketchShapes(scene: SketchScene, width: number, height: number): SketchShape[] {
  const bounds = sketchBounds(scene);
  const frame = sketchFrame(bounds, width, height);
  const shapes: SketchShape[] = [];
  const label = (x: number, y: number, text: string | undefined, anchor: "start" | "middle" | "end" = "middle") => {
    if (!text) return;
    shapes.push({ kind: "text", x, y, text, className: "hook-sketch-label", anchor });
  };

  if (scene.grid || scene.axes) {
    const step = niceStep(Math.max(bounds.x1 - bounds.x0, bounds.y1 - bounds.y0));
    if (scene.grid) {
      for (let x = Math.ceil(bounds.x0 / step) * step; x <= bounds.x1; x += step) {
        shapes.push({ kind: "line", x1: frame.x(x), y1: frame.y(bounds.y0), x2: frame.x(x), y2: frame.y(bounds.y1), className: "hook-sketch-grid" });
      }
      for (let y = Math.ceil(bounds.y0 / step) * step; y <= bounds.y1; y += step) {
        shapes.push({ kind: "line", x1: frame.x(bounds.x0), y1: frame.y(y), x2: frame.x(bounds.x1), y2: frame.y(y), className: "hook-sketch-grid" });
      }
    }
    if (scene.axes) {
      const originY = frame.y(clamp(0, bounds.y0, bounds.y1));
      const originX = frame.x(clamp(0, bounds.x0, bounds.x1));
      shapes.push({ kind: "line", x1: frame.x(bounds.x0), y1: originY, x2: frame.x(bounds.x1), y2: originY, className: "hook-sketch-axis" });
      shapes.push({ kind: "line", x1: originX, y1: frame.y(bounds.y0), x2: originX, y2: frame.y(bounds.y1), className: "hook-sketch-axis" });
      for (let x = Math.ceil(bounds.x0 / step) * step; x <= bounds.x1; x += step) {
        if (Math.abs(x) < step / 2) continue;
        shapes.push({ kind: "text", x: frame.x(x), y: originY + 12, text: trim(x), className: "hook-sketch-tick", anchor: "middle" });
      }
      for (let y = Math.ceil(bounds.y0 / step) * step; y <= bounds.y1; y += step) {
        if (Math.abs(y) < step / 2) continue;
        shapes.push({ kind: "text", x: originX - 6, y: frame.y(y) + 3, text: trim(y), className: "hook-sketch-tick", anchor: "end" });
      }
    }
  }

  for (const item of scene.items) {
    switch (item.kind) {
      case "line": {
        const [x1, y1] = frame.point(item.from);
        const [x2, y2] = frame.point(item.to);
        shapes.push({ kind: "line", x1, y1, x2, y2, className: "hook-sketch-line", dash: item.dash ? `${item.dash} ${item.dash * 0.75}` : undefined });
        if (item.label) {
          const [mx, my] = perpendicular(x1, y1, x2, y2, 12);
          label(mx, my, item.label);
        }
        break;
      }
      case "arrow": {
        const [x1, y1] = frame.point(item.from);
        const [x2, y2] = frame.point(item.to);
        shapes.push({ kind: "line", x1, y1, x2, y2, className: "hook-sketch-line" });
        shapes.push({ kind: "polygon", points: head(x1, y1, x2, y2), className: "hook-sketch-head" });
        if (item.label) {
          const [mx, my] = perpendicular(x1, y1, x2, y2, 12);
          label(mx, my, item.label);
        }
        break;
      }
      case "force": {
        const [x1, y1] = frame.point(item.at);
        const [x2, y2] = frame.point({
          x: item.at.x + item.size * Math.cos(radians(item.angle)),
          y: item.at.y + item.size * Math.sin(radians(item.angle)),
        });
        shapes.push({ kind: "line", x1, y1, x2, y2, className: "hook-sketch-force" });
        shapes.push({ kind: "polygon", points: head(x1, y1, x2, y2), className: "hook-sketch-force-head" });
        if (item.label) {
          const beyond = 10;
          const length = Math.hypot(x2 - x1, y2 - y1) || 1;
          label(x2 + ((x2 - x1) / length) * beyond, y2 + ((y2 - y1) / length) * beyond + 4, item.label);
        }
        break;
      }
      case "slope": {
        const [x1, y1] = frame.point(item.from);
        const [x2, y2] = frame.point({
          x: item.from.x + item.length * Math.cos(radians(item.angle)),
          y: item.from.y + item.length * Math.sin(radians(item.angle)),
        });
        shapes.push({ kind: "line", x1, y1, x2, y2, className: "hook-sketch-slope" });
        break;
      }
      case "particle": {
        const [cx, cy] = frame.point(item.at);
        shapes.push({ kind: "circle", cx, cy, r: 4, className: "hook-sketch-particle" });
        label(cx + 9, cy + 4, item.label, "start");
        break;
      }
      case "angle": {
        const [cx, cy] = frame.point(item.at);
        const radius = Math.max(10, item.radius * frame.scale);
        const from = radians(item.from);
        const to = radians(item.to);
        const start = [cx + radius * Math.cos(from), cy - radius * Math.sin(from)];
        const end = [cx + radius * Math.cos(to), cy - radius * Math.sin(to)];
        const sweep = normalize(item.to - item.from) > 180 ? 1 : 0;
        shapes.push({
          kind: "path",
          d: `M ${round(start[0])} ${round(start[1])} A ${round(radius)} ${round(radius)} 0 ${sweep} 0 ${round(end[0])} ${round(end[1])}`,
          className: "hook-sketch-angle",
        });
        const middle = radians((item.from + item.to) / 2);
        label(cx + (radius + 12) * Math.cos(middle), cy - (radius + 12) * Math.sin(middle) + 4, item.label);
        break;
      }
      case "dimension": {
        const [x1, y1] = frame.point(item.from);
        const [x2, y2] = frame.point(item.to);
        shapes.push({ kind: "line", x1, y1, x2, y2, className: "hook-sketch-dimension" });
        shapes.push({ kind: "polygon", points: head(x2, y2, x1, y1), className: "hook-sketch-dimension-head" });
        shapes.push({ kind: "polygon", points: head(x1, y1, x2, y2), className: "hook-sketch-dimension-head" });
        if (item.label) {
          const [mx, my] = perpendicular(x1, y1, x2, y2, 14);
          label(mx, my, item.label);
        }
        break;
      }
      case "rect": {
        const [x1, y1] = frame.point(item.from);
        const [x2, y2] = frame.point(item.to);
        shapes.push({
          kind: "polygon",
          points: `${round(x1)},${round(y1)} ${round(x2)},${round(y1)} ${round(x2)},${round(y2)} ${round(x1)},${round(y2)}`,
          className: "hook-sketch-rect",
        });
        label((x1 + x2) / 2, (y1 + y2) / 2 + 4, item.label);
        break;
      }
      case "circle": {
        const [cx, cy] = frame.point(item.at);
        const radius = Math.max(2, item.radius * frame.scale);
        shapes.push({ kind: "circle", cx, cy, r: radius, className: "hook-sketch-circle" });
        label(cx, cy - radius - 6, item.label);
        break;
      }
      case "text": {
        const [x, y] = frame.point(item.at);
        label(x, y + 4, item.text, "start");
        break;
      }
      case "ground": {
        const y = frame.y(item.y);
        const x1 = frame.x(bounds.x0);
        const x2 = frame.x(bounds.x1);
        shapes.push({ kind: "line", x1, y1: y, x2, y2: y, className: "hook-sketch-ground" });
        // Hatched underneath, the way a floor is drawn.
        for (let x = x1; x < x2; x += 14) {
          shapes.push({ kind: "line", x1: x, y1: y + 8, x2: x + 8, y2: y, className: "hook-sketch-hatch" });
        }
        break;
      }
    }
  }

  return shapes;
}

/** An SVG path for an arrowhead pointing from (x1,y1) to (x2,y2). */
function head(x1: number, y1: number, x2: number, y2: number, size = 9): string {
  const length = Math.hypot(x2 - x1, y2 - y1) || 1;
  const ux = (x2 - x1) / length;
  const uy = (y2 - y1) / length;
  const baseX = x2 - ux * size;
  const baseY = y2 - uy * size;
  const half = size * 0.42;
  return [
    `${round(x2)},${round(y2)}`,
    `${round(baseX - uy * half)},${round(baseY + ux * half)}`,
    `${round(baseX + uy * half)},${round(baseY - ux * half)}`,
  ].join(" ");
}

/** A point `distance` beside the middle of a segment, on the upper side. */
function perpendicular(x1: number, y1: number, x2: number, y2: number, distance: number): [number, number] {
  const length = Math.hypot(x2 - x1, y2 - y1) || 1;
  const nx = -(y2 - y1) / length;
  const ny = (x2 - x1) / length;
  // Keep the label above the line rather than under it.
  const side = ny > 0 ? -1 : 1;
  return [(x1 + x2) / 2 + nx * distance * side, (y1 + y2) / 2 + ny * distance * side + 4];
}

/** A tick step a person would have chosen: 1, 2 or 5 times a power of ten. */
export function niceStep(span: number, target = 6): number {
  if (!Number.isFinite(span) || span <= 0) return 1;
  const raw = span / target;
  const power = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / power;
  const step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  return step * power;
}

function radians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

function normalize(degrees: number): number {
  return ((degrees % 360) + 360) % 360;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function trim(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

/** The height a sketch gets when the block does not say. */
export function sketchHeight(block: DataBlock): number {
  return blockHeight(block, 220, 100, 900);
}
