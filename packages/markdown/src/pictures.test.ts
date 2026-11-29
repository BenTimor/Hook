import test from "node:test";
import assert from "node:assert/strict";

import { documentImageSource } from "./images.ts";
import {
  clearPictures,
  documentImageUrl,
  ensurePictures,
  pictureIdsIn,
  pictureMissing,
  pictureRef,
  pictureRefFor,
  rememberPicture,
  setPictureLoader,
  cachedPicture,
} from "./pictures.ts";

/**
 * Pictures by id: the grammar, and the one cache every surface draws from.
 *
 * These are the parts that do not need a window: what counts as a reference,
 * what a page is about to draw, and what happens when the bytes arrive late.
 */

const ID = "pic_0123456789abcdef01234567";
const OTHER = "pic_ffffffffffffffffffffffff";
const MISSING = "pic_000000000000000000000000";

test("only a picture reference is a picture", () => {
  assert.equal(pictureRef(`hook:picture/${ID}`), ID);
  assert.equal(pictureRef(` hook:picture/${ID} `), ID);
  assert.equal(pictureRef(pictureRefFor(ID)), ID);

  // A document may also hold an address or an old embedded picture; those are
  // not Hook's ids and must not be treated as one.
  assert.equal(pictureRef("https://example.com/a.png"), null);
  assert.equal(pictureRef("data:image/png;base64,AAAA"), null);
  assert.equal(pictureRef("hook:picture/"), null);
  assert.equal(pictureRef("hook:picture/pic_ABCDEF0123456789abcdef01"), null);
  assert.equal(pictureRef("hook:picture/pic_0123456789abcdef0123456"), null);
  assert.equal(pictureRef("hook:picture/../../etc/passwd"), null);
});

test("a document image keeps its reference, and refuses everything else", () => {
  // The reference must survive the address filter **as the address**: the
  // element it becomes is what resolves the id. Handing on the bare id left the
  // picture as its caption in every preview panel, the phone and a PDF.
  assert.equal(
    documentImageUrl(`hook:picture/${ID}`, documentImageSource),
    `hook:picture/${ID}`,
  );
  assert.equal(
    documentImageUrl("https://example.com/a.png", documentImageSource),
    "https://example.com/a.png",
  );
  assert.equal(
    documentImageUrl(`data:image/png;base64,${"A".repeat(4)}`, documentImageSource),
    `data:image/png;base64,${"A".repeat(4)}`,
  );
  // An id on its own is not an address, and neither is a scheme the window must
  // never load.
  assert.equal(documentImageUrl(ID, documentImageSource), "");
  assert.equal(documentImageUrl("javascript:alert(1)", documentImageSource), "");
  assert.equal(documentImageUrl("hook:picture/../secret", documentImageSource), "");
});

test("a page says which pictures it is about to draw", () => {
  const markdown = [
    `![A red panda](hook:picture/${ID})`,
    "and again:",
    `![A red panda](hook:picture/${ID})`,
    `![Second](hook:picture/${OTHER})`,
    "![Not one](https://example.com/a.png)",
  ].join("\n");
  assert.deepEqual(pictureIdsIn(markdown), [ID, OTHER]);
  assert.deepEqual(pictureIdsIn("nothing here"), []);
});

test("a picture is asked for once and remembered", async () => {
  clearPictures();
  const asked: string[] = [];
  setPictureLoader(async (id) => {
    asked.push(id);
    return `data:image/png;base64,${id}`;
  });

  // Two surfaces asking at once is one request.
  await Promise.all([ensurePictures([ID]), ensurePictures([ID, OTHER])]);
  assert.deepEqual(asked, [ID, OTHER]);
  assert.equal(cachedPicture(ID), `data:image/png;base64,${ID}`);
  await ensurePictures([ID]);
  assert.deepEqual(asked, [ID, OTHER], "a picture already here is not fetched again");

  // A loader that answers nothing marks the picture as missing rather than
  // asking on every render.
  asked.length = 0;
  setPictureLoader(async () => undefined);
  await ensurePictures([ID]);
  assert.equal(asked.length, 0, "the cache answered");
  assert.equal(pictureMissing(ID), false);
  await ensurePictures([MISSING]);
  assert.equal(pictureMissing(MISSING), true);

  // What a product already has can be kept without asking anyone (a picture a
  // document just uploaded, for instance).
  clearPictures();
  rememberPicture(OTHER, "data:image/png;base64,kept");
  assert.equal(cachedPicture(OTHER), "data:image/png;base64,kept");
  assert.equal(pictureMissing(OTHER), false);

  setPictureLoader(null);
  clearPictures();
});

test("a loader that fails does not break the page", async () => {
  clearPictures();
  setPictureLoader(async () => {
    throw new Error("offline");
  });
  await ensurePictures([ID]);
  assert.equal(cachedPicture(ID), undefined);
  assert.equal(pictureMissing(ID), true);
  setPictureLoader(null);
  clearPictures();
});
