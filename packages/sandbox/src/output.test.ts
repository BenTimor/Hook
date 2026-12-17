/**
 * The same three cases as `crates/hook-code/src/output.rs`.
 *
 * Which lines survive a cap is something a model reads back and reasons about,
 * so it must not depend on which machine ran the script.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { Output, utf8Length } from "./output.ts";

test("keeps whole lines until the byte budget", () => {
  const out = new Output(20, 10);
  out.line("12345678");
  out.line("12345678");
  out.line("12345678");
  const { text, truncated } = out.snapshot();
  assert.ok(truncated);
  assert.ok(utf8Length(text) <= 20, text);
  assert.equal(text, "12345678\n12345678\n1\n");
});

test("counts a multi-line value as lines", () => {
  const out = new Output(100, 2);
  out.line("a\nb\nc");
  const { text, truncated } = out.snapshot();
  assert.equal(text, "a\nb\n");
  assert.ok(truncated);
});

test("cuts on a character boundary", () => {
  const out = new Output(6, 10);
  out.line("ééé");
  const { text, truncated } = out.snapshot();
  assert.ok(truncated);
  assert.ok([...text].every((character) => character === "é" || character === "\n"), text);
  assert.ok(utf8Length(text) <= 6, text);
});
