import test from "node:test";
import assert from "node:assert/strict";

import {
  exportFileName,
  pageList,
  pageSelectionSummary,
  paginateMarkdown,
  parsePageSelection,
  splitMarkdownPages,
  withDocumentMeta,
} from "./export.ts";
import { insertPageBreaks } from "./pages.ts";

test("page selections accept every spelling the dialog teaches", () => {
  assert.deepEqual(parsePageSelection("1", 12).pages, [1]);
  assert.deepEqual(parsePageSelection("1,3", 12).pages, [1, 3]);
  assert.deepEqual(parsePageSelection("1, 3", 12).pages, [1, 3]);
  assert.deepEqual(parsePageSelection("1-3", 12).pages, [1, 2, 3]);
  assert.deepEqual(parsePageSelection("1-3, 7, 9-12", 12).pages, [1, 2, 3, 7, 9, 10, 11, 12]);
});

test("page selections collapse duplicates and come back in document order", () => {
  assert.deepEqual(parsePageSelection("3,1-2,2,3", 12).pages, [1, 2, 3]);
  assert.equal(pageSelectionSummary([1, 2, 3], 12), "3 of 12 pages");
});

test("a broken token is named, never dropped", () => {
  assert.equal(parsePageSelection("2-", 12).error, '"2-" is not a page or a range.');
  assert.equal(parsePageSelection("one", 12).error, '"one" is not a page or a range.');
  assert.equal(parsePageSelection("1,,3", 12).error, "A range is missing on one side of a comma.");
  assert.equal(parsePageSelection("5-3", 12).error, '"5-3" is not a page range.');
  assert.equal(parsePageSelection("0", 12).error, "Pages start at 1.");
});

test("a page past the end names the real count", () => {
  assert.equal(
    parsePageSelection("9", 6).error,
    "Page 9 does not exist. The document has 6 pages.",
  );
  assert.equal(
    parsePageSelection("1-7", 6).error,
    "Page 7 does not exist. The document has 6 pages.",
  );
});

test("the compact page list is what a filename carries", () => {
  assert.equal(pageList([1, 2, 3]), "1-3");
  assert.equal(pageList([2, 5]), "2,5");
  assert.equal(pageList([1, 2, 3, 7, 9, 10, 11, 12]), "1-3,7,9-12");
});

test("a subset says so in the filename, the whole document does not", () => {
  assert.equal(exportFileName("report", [1, 2, 3], 12), "report-p1-3.pdf");
  assert.equal(exportFileName("report", [2, 5], 12), "report-p2,5.pdf");
  assert.equal(exportFileName("report", null, 12), "report.pdf");
  assert.equal(exportFileName("report.pdf", null, 12), "report.pdf");
  assert.equal(exportFileName("report", [1, 2, 3, 4, 5, 6], 6), "report.pdf");
});

test("splitting keeps empty pages and removes only the break lines", () => {
  assert.deepEqual(
    splitMarkdownPages("one\n::pagebreak\n\ntwo\n::pagebreak").map((page) => page.markdown),
    ["one", "\ntwo", ""],
  );
  assert.equal(splitMarkdownPages("one\ntwo").length, 1);
});

test("every page carries the sheet it is turned to", () => {
  const pages = splitMarkdownPages(
    "::meta{pages=a4}\none\n::pagebreak{layout=landscape}\ntwo\n::pagebreak\nthree",
  );
  assert.deepEqual(pages.map((page) => page.layout), ["portrait", "landscape", "landscape"]);
  assert.deepEqual(pages.map((page) => page.number), [1, 2, 3]);
});

test("automatic pagination writes the starts the read view can print", () => {
  const long = Array.from({ length: 120 }, (_, index) => `line ${index + 1}`).join("\n");
  const paged = paginateMarkdown(`::meta{pages=a4}\n${long}`, "a4");
  const pages = splitMarkdownPages(paged);
  assert.ok(pages.length > 1);
  assert.equal(pages[0].markdown.split("\n").length < 120, true);
});

test("a page break that is already written is not written twice", () => {
  const paged = paginateMarkdown("one\n::pagebreak\ntwo", "a4");
  assert.equal(paged, "one\n::pagebreak\ntwo");
});

test("a block that crosses a page is closed and reopened, not left as raw text", () => {
  const pages = splitMarkdownPages(":::align{at=center}\none\n::pagebreak\ntwo\n:::");
  assert.equal(pages.length, 2);
  assert.equal(pages[0].markdown, ":::align{at=center}\none\n:::");
  assert.equal(pages[1].markdown, ":::align{at=center}\ntwo\n:::");
});

test("a page break before a closing fence still opens the block on the next page", () => {
  const pages = splitMarkdownPages(":::note[Title]\nbody\n::pagebreak\n:::");
  assert.match(pages[0].markdown, /body\n:::$/);
  assert.match(pages[1].markdown, /^:::note\[Title\]\n:::$/);
});

test("a measured start inside a fenced code block cuts the page, not the marker", () => {
  // The editor's measured breaks can fall inside a long code block. A marker
  // written there is code, so the printed page used to show the literal text
  // `::pagebreak` and keep the page unbroken.
  const pages = splitMarkdownPages(insertPageBreaks("```python\none\ntwo\n```", [3]));
  assert.equal(pages.length, 2);
  assert.equal(pages[0].markdown, "```python\none\n```");
  assert.equal(pages[1].markdown, "```python\ntwo\n```");
});

test("a code block taller than a page prints as pages, never a literal marker", () => {
  const code = Array.from({ length: 120 }, (_, index) => `print(${index + 1})`);
  const markdown = [
    "::meta{pages=a4 direction=rtl}",
    "# Title",
    "",
    "```python",
    ...code,
    "```",
    "",
    "## After",
  ].join("\n");
  const pages = splitMarkdownPages(paginateMarkdown(markdown, "a4"));
  assert.ok(pages.length > 1, "the code block is cut into more than one page");
  for (const page of pages) {
    // No page holds a marker line: those inside the fence are what printed.
    assert.doesNotMatch(page.markdown, /^::pagebreak(?:\{[^}\n]*\})?[ \t]*$/m);
    // Every page's fences balance, so a page opens as code only where it ended as code.
    assert.equal((page.markdown.match(/^```/gm) ?? []).length % 2, 0);
  }
});

test("a cut inside a code fence keeps the sheet in force on both pages", () => {
  const markdown = [
    "::meta{pages=a4 layout=landscape}",
    "```python",
    "one",
    "two",
    "```",
    "::pagebreak{layout=portrait}",
    "three",
  ].join("\n");
  const pages = splitMarkdownPages(insertPageBreaks(markdown, [3]));
  assert.deepEqual(pages.map((page) => page.layout), ["landscape", "landscape", "portrait"]);
  assert.equal(pages[0].markdown.split("\n").at(-1), "```");
  assert.equal(pages[1].markdown, "```python\none\ntwo\n```");
  assert.equal(pages[2].markdown, "three");
});

test("every exported page keeps the document's direction line", () => {
  const markdown = "::meta{direction=rtl pages=a4}\none\n::pagebreak\ntwo";
  const pages = splitMarkdownPages(markdown);
  assert.equal(withDocumentMeta(markdown, pages[0].markdown), pages[0].markdown);
  assert.equal(withDocumentMeta(markdown, pages[1].markdown), "::meta{direction=rtl pages=a4}\ntwo");
  assert.equal(withDocumentMeta("one\n::pagebreak\ntwo", "two"), "two");
});
