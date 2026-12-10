import test from "node:test";
import assert from "node:assert/strict";
import { chatDockWidth, DEFAULT_CHAT_WIDTH, MAX_CHAT_WIDTH, MIN_CHAT_WIDTH, MIN_WORK_WIDTH } from "./chatDockLayout.ts";

test("chat width preserves working room when a wide preference meets a smaller window", () => {
  assert.equal(chatDockWidth(600, 1208), 600);
  assert.equal(chatDockWidth(760, 1000), 640);
  assert.equal(chatDockWidth(760, 721), 361);
  for (const available of [721, 768, 1000, 1208, 2000]) {
    for (const preferred of [-100, 320, 380, 600, 760, 9999]) {
      const width = chatDockWidth(preferred, available);
      assert.ok(width >= MIN_CHAT_WIDTH);
      assert.ok(width <= MAX_CHAT_WIDTH);
      assert.ok(available - width >= MIN_WORK_WIDTH);
    }
  }
});

test("the drawer fits narrow windows without losing a valid saved width", () => {
  assert.equal(chatDockWidth(600, 720), 600);
  assert.equal(chatDockWidth(600, 326), 326);
  assert.equal(chatDockWidth(380, 250), 250);
  assert.equal(chatDockWidth(600, 1208), 600);
});

test("missing geometry and invalid stored widths have a bounded default", () => {
  assert.equal(chatDockWidth(NaN, 1208), DEFAULT_CHAT_WIDTH);
  assert.equal(chatDockWidth(Infinity, 1208), DEFAULT_CHAT_WIDTH);
  assert.equal(chatDockWidth(380, 0), DEFAULT_CHAT_WIDTH);
  assert.equal(chatDockWidth(380, NaN), DEFAULT_CHAT_WIDTH);
});
