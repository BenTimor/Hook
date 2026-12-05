/**
 * Alignment is a paragraph property carried by the document itself.
 *
 * The value is written in the `at` attribute of an `:::align{at=…}` fence,
 * never in an HTML attribute or a CSS class: the Markdown stays readable, and
 * every renderer reads the same word. `start` and `end` are logical, while
 * `left` and `right` are accepted as the physical spellings older documents may
 * already have; Hook only ever writes the four canonical values.
 */
export type Align = "start" | "end" | "center" | "justify" | "left" | "right";

/** The values the toolbar writes and the docs teach. */
export const ALIGN_VALUES = ["start", "end", "center", "justify"] as const;
export type WritableAlign = (typeof ALIGN_VALUES)[number];

const ACCEPTED = new Set<string>([...ALIGN_VALUES, "left", "right"]);

/** The value an `at` attribute names, or null when it names none we know. */
export function readAlign(value: string | null | undefined): Align | null {
  const word = value?.trim().toLowerCase();
  return word && ACCEPTED.has(word) ? (word as Align) : null;
}

/** The word the toolbar writes; the physical aliases are read-only. */
export function writeAlign(value: WritableAlign): WritableAlign {
  return value;
}

/** The CSS or data value for a fence: aliases stay as written for a reader. */
export function alignValue(value: Align): Align {
  return value;
}
