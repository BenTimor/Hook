/**
 * The document dialect: one registry, two renderers.
 *
 * An inline rule is a word typed between a colon and brackets — `:red[text]` —
 * and a block rule is the same word on a fenced line — `:::note[Title]`. A
 * block rule may also only set a direction (`:::rtl`), which is why the entry
 * can carry `dir` instead of a heading, or be a bare marker on one line of its
 * own (`::pagebreak`). Adding a rule is the whole job: the live editor, the
 * read-only renderer, a chat reply and the toolbar all read this table, so a
 * new parser cannot drift between them.
 *
 * Never map a rule to `style`, to a handler or to raw HTML. The read view draws
 * the element and the class below and nothing else, which is what lets documents
 * be shared without a sanitizer.
 */

import { PAGE_BREAK_NAME } from "./pages.ts";

export type RuleScope = "inline" | "block";

/**
 * A block whose body is data for a renderer rather than Markdown: a chart's
 * table, a sketch's commands, a diagram's own text.
 *
 * This is the one place a body is *not* read as Markdown, and it is why these
 * three blocks exist as rules rather than as an embedded web page: the marks a
 * person sees stay data (`packages/markdown/src/{chart,sketch,diagram}.ts` draw
 * it), so nothing in a document is ever executed, printed differently, or
 * unreadable to a machine.
 */
export type DataKind = "chart" | "sketch" | "diagram";

export interface Rule {
  /** Words that select this rule. The first is canonical: the toolbar writes it. */
  names: readonly string[];
  scope: RuleScope;
  /** The element the read view draws. */
  element: "span" | "mark" | "u" | "kbd" | "b" | "small" | "div";
  /** Class on that element, and on the run in the live editor. */
  className: string;
  /** Rules in one family replace each other (`:red` → `:green`) instead of nesting. */
  family: string;
  /** Heading of a block that carries no label. */
  defaultLabel?: string;
  /**
   * A block that sets the text direction of what it wraps, instead of drawing
   * a box. It carries `dir` on the read view and no heading: `:::rtl` … `:::`.
   */
  dir?: "ltr" | "rtl";
  /**
   * A block that sets the alignment of the paragraphs it wraps instead of
   * drawing a box. It carries `data-align` on the read view and no heading:
   * `:::align{at=center}` … `:::`. The value itself is in `align.ts`.
   */
  align?: true;
  /**
   * A marker written on one line of its own — `::pagebreak` — instead of a
   * fence around a body. It has no closing fence, no heading and no label, and
   * the editor draws it as the edge it is.
   */
  bare?: boolean;
  /**
   * The body is data for a renderer, never Markdown: it is handed over exactly
   * as it was typed, and the rule's element draws it.
   */
  data?: DataKind;
  /**
   * The attributes this block accepts, written `{key=value}` after the label.
   * One nobody declares is not read and not drawn, so a block cannot grow a
   * behaviour by being written differently.
   */
  carries?: readonly string[];
}

const COLORS: Rule[] = ["red", "green", "blue", "purple"].map((name) => ({
  names: [name],
  scope: "inline",
  element: "span",
  className: `hook-color-${name}`,
  family: "color",
}));

const CALLOUTS = [
  { name: "note", label: "Note" },
  { name: "tip", label: "Tip" },
  { name: "warning", label: "Warning" },
  { name: "danger", label: "Danger" },
];

const DIRECTIONS = ["rtl", "ltr"] as const;

/**
 * The three blocks that draw data: a chart of a table, a hand-written sketch
 * and a diagram. Their bodies are not Markdown, their renderers ship with Hook,
 * and none of them is interactive — a document stays words a reader could have
 * typed, plus a picture of what those words draw.
 */
const DATA_BLOCKS: Rule[] = [
  {
    names: ["chart"],
    scope: "block",
    element: "div",
    className: "hook-chart",
    family: "chart",
    data: "chart",
    carries: ["type", "height", "unit", "legend", "stacked"],
  },
  {
    names: ["sketch"],
    scope: "block",
    element: "div",
    className: "hook-sketch",
    family: "sketch",
    data: "sketch",
    carries: ["height", "extent", "grid", "style"],
  },
  {
    names: ["diagram"],
    scope: "block",
    element: "div",
    className: "hook-diagram",
    family: "diagram",
    data: "diagram",
    carries: ["height"],
  },
];

export const RULES: readonly Rule[] = [
  ...COLORS,
  { names: ["mark", "highlight"], scope: "inline", element: "mark", className: "hook-mark", family: "mark" },
  { names: ["underline", "u"], scope: "inline", element: "u", className: "hook-underline", family: "underline" },
  { names: ["kbd"], scope: "inline", element: "kbd", className: "hook-kbd", family: "kbd" },
  ...CALLOUTS.map<Rule>(({ name, label }) => ({
    names: [name],
    scope: "block",
    element: "div",
    className: `hook-callout hook-callout-${name}`,
    family: "callout",
    defaultLabel: label,
  })),
  ...DIRECTIONS.map<Rule>((direction) => ({
    names: [direction],
    scope: "block",
    element: "div",
    className: `hook-dir hook-dir-${direction}`,
    family: "direction",
    dir: direction,
  })),
  {
    names: ["align"],
    scope: "block",
    element: "div",
    className: "hook-align",
    family: "alignment",
    align: true,
    carries: ["at"],
  },
  {
    names: [PAGE_BREAK_NAME],
    scope: "block",
    element: "div",
    className: "hook-pagebreak",
    family: "pagebreak",
    bare: true,
  },
  ...DATA_BLOCKS,
];

const BY_NAME = new Map<string, Rule>();
for (const rule of RULES) for (const name of rule.names) BY_NAME.set(name, rule);

/**
 * The rule a word names, if it is registered for that position. A `:note[…]` in
 * a sentence is not a block rule out of place: it stays literal text, and so
 * does `:::red`, because a document must never be reformatted by a typo.
 */
export function ruleFor(name: string | null | undefined, scope: RuleScope): Rule | null {
  if (!name) return null;
  const rule = BY_NAME.get(name);
  return rule && rule.scope === scope ? rule : null;
}

/** The word the toolbar writes and the docs show. */
export function canonical(rule: Rule): string {
  return rule.names[0];
}

/** The rule the toolbar uses for a family, for buttons that apply one thing. */
export function familyRule(family: string): Rule | null {
  return RULES.find((rule) => rule.family === family && rule.scope === "inline") ?? null;
}
