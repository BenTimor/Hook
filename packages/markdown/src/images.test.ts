import test from "node:test";
import assert from "node:assert/strict";

import { imageWidthTitle, parseImageWidth } from "./images.ts";

test("an image title sets a width only when it is a w= value", () => {
  assert.equal(parseImageWidth("w=60"), 60);
  assert.equal(parseImageWidth(" W=100 "), 100);
  assert.equal(parseImageWidth("w=1"), 1);
  assert.equal(parseImageWidth("w=0"), null);
  assert.equal(parseImageWidth("w=101"), null);
  assert.equal(parseImageWidth("a tooltip"), null);
  assert.equal(parseImageWidth(""), null);
  assert.equal(parseImageWidth(null), null);
  assert.equal(parseImageWidth(undefined), null);
});

test("a width is written as the title the parser reads back", () => {
  assert.equal(imageWidthTitle(60), "w=60");
  assert.equal(parseImageWidth(imageWidthTitle(33.4)), 33);
  // Out of range is clamped rather than written as an unreadable title.
  assert.equal(imageWidthTitle(0), "w=1");
  assert.equal(imageWidthTitle(500), "w=100");
});
