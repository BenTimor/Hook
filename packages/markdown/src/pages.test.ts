import test from "node:test";
import assert from "node:assert/strict";

import { insertPageBreaks } from "./pages.ts";

test("an automatic page start becomes a marker in the print copy", () => {
  assert.equal(
    insertPageBreaks("one\ntwo\nthree", [2]),
    "one\n::pagebreak\ntwo\nthree",
  );
  // Two automatic starts are two markers, in line order.
  assert.equal(
    insertPageBreaks("one\ntwo\nthree\nfour", [2, 4]),
    "one\n::pagebreak\ntwo\nthree\n::pagebreak\nfour",
  );
});

test("a marker that is already there is not written twice", () => {
  assert.equal(
    insertPageBreaks("one\n::pagebreak\ntwo", [3]),
    "one\n::pagebreak\ntwo",
  );
  // A blank line under the marker is part of the same break.
  assert.equal(
    insertPageBreaks("one\n::pagebreak\n\ntwo", [4]),
    "one\n::pagebreak\n\ntwo",
  );
});

test("a start past the last line needs no second marker", () => {
  // The trailing marker is already the empty page the editor shows.
  assert.equal(
    insertPageBreaks("one\n::pagebreak", [3]),
    "one\n::pagebreak",
  );
});

test("the original text is untouched when there are no starts", () => {
  assert.equal(insertPageBreaks("one\ntwo", []), "one\ntwo");
});

test("a start inside a fenced code block closes and reopens the fence", () => {
  // A marker written inside a fence is code, not a page break: the fence has
  // to end above the marker and open again under it, with the same language,
  // or the marker is printed as a line of the program.
  assert.equal(
    insertPageBreaks("```python\none\ntwo\n```", [3]),
    "```python\none\n```\n::pagebreak\n```python\ntwo\n```",
  );
  // A blockquote's prefix stays on both fences.
  assert.equal(
    insertPageBreaks("> ```\n> one\n> two\n> ```", [3]),
    "> ```\n> one\n> ```\n::pagebreak\n> ```\n> two\n> ```",
  );
});

test("a start on a fence's closing line breaks after the block", () => {
  // Ending the fence on the page above is what the reader shows; opening an
  // empty block at the top of the next page is not.
  assert.equal(
    insertPageBreaks("```\none\n```\nafter", [3]),
    "```\none\n```\n::pagebreak\nafter",
  );
});

test("a marker inside a fenced block is code, not the break above a start", () => {
  // The text holds a literal `::pagebreak` inside the code; the measured
  // start below it still needs its own marker outside the fence.
  assert.equal(
    insertPageBreaks("```\n::pagebreak\ncode\n```", [3]),
    "```\n::pagebreak\n```\n::pagebreak\n```\ncode\n```",
  );
});
