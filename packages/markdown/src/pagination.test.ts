import test from "node:test";
import assert from "node:assert/strict";

import { pageStarts, type PageSource } from "./pagination.ts";

/**
 * Where a page fills up. The numbers are trivial on purpose — one line is ten
 * pixels tall and a page holds a hundred — so the case that matters is visible
 * in the assertion: which line starts the next page.
 */

function source(text: string): PageSource {
  const lines = text.split("\n");
  const starts: number[] = [];
  let at = 0;
  for (const line of lines) {
    starts.push(at);
    at += line.length + 1;
  }
  return {
    lines: lines.length,
    line(number: number) {
      const index = number - 1;
      return { from: starts[index], to: starts[index] + lines[index].length, text: lines[index] };
    },
  };
}

/** Ten pixels a line, and `tall` for the lines a test names. */
function plan(text: string, pageHeight = 100, forced: number[] = [], tall: Record<number, number> = {}) {
  return pageStarts({
    doc: source(text),
    height: (line) => tall[line] ?? 10,
    pageHeight,
    forced,
  }).starts;
}

const lines = (count: number, text = "line") =>
  Array.from({ length: count }, (_, index) => `${text} ${index + 1}`).join("\n");

test("a document that fits is one page", () => {
  assert.deepEqual(plan(lines(5)), []);
  assert.deepEqual(plan(""), []);
});

test("a page starts where the measure runs out", () => {
  // Ten lines of ten pixels fill a hundred, so the eleventh starts the next.
  assert.deepEqual(plan(lines(20)).slice(0, 1), [11]);
  assert.deepEqual(plan(lines(30)), [11, 21]);
});

test("a line that starts on the page but runs past it does not fit on it", () => {
  // Nine short lines leave ten pixels of page; the tenth line is a tall one (a
  // table, a picture, a wrapped paragraph) and takes the break with it.
  const starts = plan(lines(12), 100, [], { 10: 30 });
  assert.deepEqual(starts.slice(0, 1), [10]);
});

test("a paragraph flows onto the next page between two of its lines", () => {
  // Twenty one-line paragraphs of ten pixels: a page holds ten of them.
  const text = Array.from({ length: 20 }, () => "same paragraph").join("\n");
  assert.deepEqual(plan(text).slice(0, 1), [11]);
});

test("a blank line that does not fit starts the next page", () => {
  const text = `${lines(9)}\n\n${lines(3, "after")}`;
  // Line 10 is blank: it is still the line that ran past the foot of page one,
  // so it starts page two. Entering empty lines must not stretch the sheet.
  const starts = pageStarts({
    doc: source(text),
    height: () => 10,
    pageHeight: 95,
  }).starts;
  assert.deepEqual(starts, [10]);
});

test("a page break starts a page whether the page is full or not", () => {
  const text = ["one", "::pagebreak", "two", "three"].join("\n");
  // The caller names the line after the marker: line 3 is `two`.
  assert.deepEqual(plan(text, 1000, [3]), [3]);
  // A break the page already starts at does not make an empty page: a marker
  // on the document's first line leaves one page, not two.
  const leading = ["::pagebreak", "one", "two"].join("\n");
  assert.deepEqual(plan(leading, 1000, [2]), []);
});

test("the line after a marker starts the page even when it is blank", () => {
  const text = ["one", "::pagebreak", "", "two"].join("\n");
  const fill = pageStarts({
    doc: source(text),
    height: () => 10,
    pageHeight: 1000,
    forced: [3],
  });
  // The blank line is page two's first line; the words after it stay there.
  assert.deepEqual(fill.starts, [3]);
  assert.deepEqual(fill.pages, [20, 20]);
});

test("the last page reports how much of it is taken", () => {
  // Borrowed for the editor's tail: the paper a page is short of is the sheet
  // minus what the page used.
  const filled = pageStarts({ doc: source(lines(4)), height: () => 10, pageHeight: 100 });
  assert.equal(filled.used, 40);
  assert.equal(filled.starts.length, 0);
  const two = pageStarts({ doc: source(lines(12)), height: () => 10, pageHeight: 100 });
  assert.equal(two.used, 20);
});

test("every page reports how much of its own paper is used", () => {
  // Two lines and the marker take page one to 30; the forced line three (line
  // four in the text) then uses only 10 of the second sheet.
  const text = ["one", "two", "::pagebreak", "three"].join("\n");
  const fill = pageStarts({ doc: source(text), height: () => 10, pageHeight: 100, forced: [4] });
  assert.deepEqual(fill.starts, [4]);
  assert.deepEqual(fill.pages, [30, 10]);
  assert.equal(fill.used, 10);
});

test("a page can be taller than the one before it", () => {
  // Twenty short lines fit the first (100px) sheet; the forced line starts a
  // 200px landscape sheet, which holds twenty more before the next page.
  const text = ["one", "::pagebreak", ...Array.from({ length: 20 }, (_, index) => `line ${index}`)].join("\n");
  const fill = pageStarts({
    doc: source(text),
    height: () => 10,
    pageHeight: (start) => (start === 3 ? 200 : 100),
    forced: [3],
  });
  assert.deepEqual(fill.starts, [3]);
  assert.deepEqual(fill.limits, [100, 200]);
  assert.deepEqual(fill.pages, [20, 200]);
});

test("a final page break opens a full empty page", () => {
  // With a newline after the marker there is a line for the next page to
  // start on, even though it is blank.
  const text = ["one", "two", "::pagebreak", ""].join("\n");
  const filled = pageStarts({ doc: source(text), height: () => 10, pageHeight: 100, forced: [4] });
  assert.deepEqual(filled.starts, [4]);
  assert.deepEqual(filled.pages, [30, 10]);

  // A marker with nothing after it has no line to carry the break; the page
  // still exists, and `paged.ts` gives it the whole sheet.
  const end = pageStarts({
    doc: source(["one", "two", "::pagebreak"].join("\n")),
    height: () => 10,
    pageHeight: 100,
  });
  assert.deepEqual(end.starts, [4]);
  assert.deepEqual(end.pages, [30, 0]);
});
