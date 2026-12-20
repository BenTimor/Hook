import test from "node:test";
import assert from "node:assert/strict";

import {
  contextLevel,
  contextPercent,
  contextTitle,
  exactCount,
  formatStreamTime,
  formatTps,
  shortTokens,
  tokensPerSecond,
  turnStatsTitle,
} from "./usage.ts";

/**
 * The turn's speed line and the context meter, from the numbers to the words.
 * The rules are pinned here because every product (chat window, dock, phone and
 * the browser tab) prints them through these functions.
 */

test("tokensPerSecond divides output tokens by streaming seconds only", () => {
  // 600 tokens over 12 s of streaming, whatever else the turn did.
  assert.equal(tokensPerSecond({ promptTokens: 999, completionTokens: 600, streamMs: 12_000 }), 50);
  // No stream time, or no output: nothing to claim.
  assert.equal(tokensPerSecond({ promptTokens: 10, completionTokens: 0, streamMs: 5_000 }), null);
  assert.equal(tokensPerSecond({ promptTokens: 10, completionTokens: 5, streamMs: 0 }), null);
  assert.equal(tokensPerSecond({ promptTokens: 10, completionTokens: 5 }), null);
  assert.equal(tokensPerSecond(undefined), null);
  assert.equal(tokensPerSecond(null), null);
});

test("formatTps shows a decimal only below 100 tokens per second", () => {
  assert.equal(formatTps(42.27), "42.3 tok/s");
  assert.equal(formatTps(42), "42.0 tok/s");
  assert.equal(formatTps(99.94), "99.9 tok/s");
  assert.equal(formatTps(100), "100 tok/s");
  assert.equal(formatTps(210.4), "210 tok/s");
  assert.equal(formatTps(0), "");
  assert.equal(formatTps(Number.NaN), "");
});

test("shortTokens keeps the figures short and honest", () => {
  assert.equal(shortTokens(820), "820");
  assert.equal(shortTokens(1240), "1.2k");
  assert.equal(shortTokens(29_400), "29.4k");
  assert.equal(shortTokens(100_000), "100k");
  assert.equal(shortTokens(131_072), "131k");
  assert.equal(shortTokens(1_048_576), "1.05M");
  assert.equal(shortTokens(200_000), "200k");
  assert.equal(exactCount(1240), "1,240");
});

test("formatStreamTime reads seconds under a minute and minutes above it", () => {
  assert.equal(formatStreamTime(800), "0.8s");
  assert.equal(formatStreamTime(9_400), "9.4s");
  assert.equal(formatStreamTime(29_400), "29s");
  assert.equal(formatStreamTime(95_000), "1m 35s");
});

test("turnStatsTitle says the arithmetic the line leaves out", () => {
  const title = turnStatsTitle({ promptTokens: 100, completionTokens: 600, streamMs: 12_000 });
  assert.match(title, /600 output tokens in 12s of streaming/);
  assert.match(title, /50\.0 tok\/s average/);
  assert.match(title, /Script time is not counted/);
});

test("contextPercent clamps and survives a zero window", () => {
  assert.equal(contextPercent(50, 200), 25);
  assert.equal(contextPercent(0, 0), 0);
  assert.equal(contextPercent(500, 200), 100);
  assert.equal(contextPercent(-5, 200), 0);
});

test("contextLevel is calm below the fold mark and warns at it", () => {
  const base = { windowTokens: 100_000, thresholdPercent: 70, auto: true };
  assert.equal(contextLevel({ ...base, usedTokens: 10_000 }), "ok");
  assert.equal(contextLevel({ ...base, usedTokens: 69_000 }), "ok");
  assert.equal(contextLevel({ ...base, usedTokens: 70_000 }), "near");
  assert.equal(contextLevel({ ...base, usedTokens: 100_000 }), "full");
  // With folding off the mark means nothing; 90% still warns.
  const manual = { ...base, auto: false };
  assert.equal(contextLevel({ ...manual, usedTokens: 80_000 }), "ok");
  assert.equal(contextLevel({ ...manual, usedTokens: 91_000 }), "near");
});

test("contextTitle names the used share and the fold mark", () => {
  const title = contextTitle({
    usedTokens: 70_000,
    windowTokens: 100_000,
    thresholdPercent: 70,
    auto: true,
  });
  assert.match(title, /70,000 of 100,000 tokens in context \(70%\)/);
  assert.match(title, /fold into a summary at 70% \(70,000 tokens\)/);
  const off = contextTitle({ usedTokens: 1_000, windowTokens: 10_000, auto: false });
  assert.match(off, /Automatic folding is off/);
});