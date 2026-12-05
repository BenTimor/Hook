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
