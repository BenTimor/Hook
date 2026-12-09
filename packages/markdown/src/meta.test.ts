import test from "node:test";
import assert from "node:assert/strict";

import {
  declaredDirection,
  declaredLayout,
  declaredPages,
  isMetaLine,
  metaDirection,
  metaLayout,
  metaLine,
  readDocumentMeta,
} from "./meta.ts";
import {
  documentLayouts,
  pageBreakLayout,
  pageBreakLine,
  pageBreakMarks,
  pageMetrics,
  PAPERS,
} from "./pages.ts";

/**
 * The document's metadata line: the one line at the very top that says what the
 * document is. Direction and the paper it is laid out on are what it carries,
 * and the format has room for more — a reader that does not know a key ignores
 * it.
 */

test("the top line names the direction", () => {
  assert.deepEqual(readDocumentMeta("::meta{direction=rtl}\n# שלום"), { direction: "rtl", pages: null, layout: "portrait" });
  assert.deepEqual(readDocumentMeta("::meta{direction=ltr}\n# Hello"), { direction: "ltr", pages: null, layout: "portrait" });
});

test("no line, or no direction in it, is left to right", () => {
  assert.deepEqual(readDocumentMeta("# Hello"), { direction: "ltr", pages: null, layout: "portrait" });
  assert.deepEqual(readDocumentMeta(""), { direction: "ltr", pages: null, layout: "portrait" });
  assert.deepEqual(readDocumentMeta("::meta{}\n# Hello"), { direction: "ltr", pages: null, layout: "portrait" });
  assert.deepEqual(readDocumentMeta("::meta{direction=sideways}\n# Hello"), { direction: "ltr", pages: null, layout: "portrait" });
});

test("only the top line is metadata", () => {
  assert.deepEqual(readDocumentMeta("# Hello\n::meta{direction=rtl}"), { direction: "ltr", pages: null, layout: "portrait" });
});

test("the line survives CRLF, quotes and indentation", () => {
  assert.deepEqual(readDocumentMeta("::meta{direction=rtl}\r\nbody"), { direction: "rtl", pages: null, layout: "portrait" });
  assert.deepEqual(readDocumentMeta('  ::meta{direction="rtl"}  \nbody'), { direction: "rtl", pages: null, layout: "portrait" });
});

test("a line of ordinary prose is not metadata", () => {
  assert.equal(isMetaLine("::sidebar{direction=rtl}"), false);
  assert.equal(isMetaLine("see ::meta{direction=rtl} above"), false);
  assert.equal(metaDirection("::meta{title=x}"), null);
  assert.equal(isMetaLine("::meta{direction=rtl}"), true);
});

test("the toolbar writes the line it reads", () => {
  assert.equal(metaLine({ direction: "rtl" }), "::meta{direction=rtl}");
  assert.deepEqual(readDocumentMeta(`${metaLine({ direction: "rtl" })}\ntext`), {
    direction: "rtl",
    pages: null,
    layout: "portrait",
  });
});

test("the line carries the paper as well as the direction", () => {
  assert.equal(metaLine({ pages: "a4" }), "::meta{pages=a4}");
  assert.equal(metaLine({ direction: "rtl", pages: "letter" }), "::meta{direction=rtl pages=letter}");
  const page = readDocumentMeta("::meta{pages=a4}\n# Hello");
  assert.equal(page.pages, "a4");
  assert.equal(page.direction, "ltr");
  assert.equal(readDocumentMeta("::meta{direction=rtl pages=letter}\nbody").pages, "letter");
  // One line, two settings, and each is read on its own.
  assert.equal(declaredPages("::meta{direction=rtl}\nbody"), null);
  assert.equal(declaredDirection("::meta{pages=a4}\nbody"), null);
  assert.equal(declaredPages("::meta{direction=rtl pages=a4}\nbody"), "a4");
});

test("an unknown paper is no pages at all, not a broken document", () => {
  assert.equal(readDocumentMeta("::meta{pages=a3}\nbody").pages, null);
  // A paper below the top line is body text, not the document's setting.
  assert.equal(readDocumentMeta("# Hi\n::meta{pages=a4}").pages, null);
});

test("the paper is a real measure, and the two agree with @page", () => {
  const a4 = pageMetrics("a4");
  assert.equal(PAPERS.a4.widthMm, 210);
  assert.equal(a4.widthPx, 794);
  assert.equal(a4.contentWidthPx, 673);
  // A4 is the taller, narrower sheet; Letter the wider, shorter one.
  assert.ok(pageMetrics("letter").heightPx < a4.heightPx);
  assert.ok(pageMetrics("letter").widthPx > a4.widthPx);
  assert.equal(a4.bandPx, 2 * a4.marginBlockPx + a4.seamPx);
  // The visible gap is the seam alone: the margins either side of it are paper.
  assert.equal(a4.seamPx, 26);
});

test("a page break is a line of its own, and says what follows it", () => {
  assert.equal(pageBreakLine(), "::pagebreak");
  const marks = pageBreakMarks("# One\n::pagebreak\n\n## Two\n::pagebreak\ntext");
  assert.deepEqual(marks, [
    { line: 2, startsWith: "## Two" },
    { line: 5, startsWith: "text" },
  ]);
  // A marker inside a sentence is the words it is, not a break.
  assert.deepEqual(pageBreakMarks("see ::pagebreak here"), []);
});

test("a sheet can be turned, for the document or for one page", () => {
  assert.equal(metaLine({ pages: "a4", layout: "landscape" }), "::meta{pages=a4 layout=landscape}");
  assert.equal(metaLine({ layout: "portrait" }), "::meta{}");
  assert.equal(metaLayout("::meta{pages=a4 layout=landscape}"), "landscape");
  assert.equal(metaLayout("::meta{pages=a4 layout=portrait}"), "portrait");
  assert.equal(metaLayout("::meta{pages=a4}"), null);
  assert.equal(declaredLayout("::meta{layout=landscape}\nbody"), "landscape");
  assert.equal(declaredLayout("# body\n::meta{layout=landscape}"), null);
  assert.equal(readDocumentMeta("::meta{pages=letter layout=landscape}\nbody").layout, "landscape");

  // A4's two sides swap; the printable column swaps with them.
  const portrait = pageMetrics("a4");
  const landscape = pageMetrics("a4", "landscape");
  assert.equal(landscape.widthPx, portrait.heightPx);
  assert.equal(landscape.heightPx, portrait.widthPx);
  assert.ok(landscape.contentWidthPx > landscape.contentHeightPx);
});

test("a break carries its sheet into every line under it", () => {
  const markdown = [
    "::meta{pages=a4}",
    "one",
    "::pagebreak{layout=landscape}",
    "two",
    "::pagebreak",
    "three",
    "::pagebreak{layout=portrait}",
    "four",
  ].join("\n");
  assert.equal(pageBreakLine("landscape"), "::pagebreak{layout=landscape}");
  assert.equal(pageBreakLayout("::pagebreak{layout=portrait}"), "portrait");
  assert.equal(pageBreakLayout("::pagebreak"), null);
  assert.deepEqual(documentLayouts(markdown), [
    "portrait",
    "portrait",
    "portrait",
    "landscape",
    "landscape",
    "landscape",
    "landscape",
    "portrait",
  ]);
  assert.deepEqual(pageBreakMarks(markdown)[0], {
    line: 3,
    startsWith: "two",
    layout: "landscape",
  });
});

test("a message that names no direction is left to its own text", () => {
  // A document falls back to left to right; a reply asks the browser instead,
  // so "no line" and "a line that says ltr" must be told apart.
  assert.equal(declaredDirection("# Hello"), null);
  assert.equal(declaredDirection("::meta{}\nHello"), null);
  assert.equal(declaredDirection("::meta{direction=ltr}\nHello"), "ltr");
  assert.equal(declaredDirection("::meta{direction=rtl}\r\nHello"), "rtl");
});

test("the editor's maths is the page's maths", async () => {
  const { renderMath } = await import("./math.ts");
  const inline = renderMath("x^2", false);
  assert.ok(inline && inline.includes("<math"), "inline maths renders as MathML");
  assert.equal(renderMath("\frac{1", true), null, "TeX that does not parse is refused, not thrown");
});
