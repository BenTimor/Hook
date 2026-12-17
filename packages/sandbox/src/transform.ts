/**
 * TypeScript to JavaScript, with the types thrown away.
 *
 * The native runtime does this with `oxc` inside `hook-code`. The model writes
 * TypeScript because that is what the generated API declarations are written in,
 * so the browser has to strip it too. `sucrase` is the one that keeps **line
 * numbers**, which is what makes a stack frame in a Worker point at the line the
 * model wrote: it replaces a type with whitespace instead of reprinting the
 * program. A parser that reformatted the script would need a source map on both
 * sides of the wire, and the position is the part a model acts on.
 */

import { transform } from "sucrase";

export function stripTypes(source: string): string {
  return transform(source, {
    transforms: ["typescript"],
    // Keep the JavaScript as written: the browser is modern, and a class or an
    // object spread rewritten here would move the columns a stack trace reports.
    disableESTransforms: true,
    filePath: "script.ts",
  }).code;
}
