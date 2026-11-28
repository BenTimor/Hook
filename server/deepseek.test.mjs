import assert from "node:assert/strict";
import test from "node:test";

import { searchUrl } from "./deepseek.mjs";

/**
 * The search tool is a second upstream. A deployment can point the chat at one
 * gateway and keep search where it is, so the two bases are resolved apart.
 */
test("web search follows the chat provider unless it is given its own", () => {
  // DeepSeek everywhere: the chat base is the search base.
  assert.equal(
    searchUrl({ DEEPSEEK_BASE_URL: "https://api.deepseek.com" }),
    "https://api.deepseek.com/v1/tools/search",
  );
  assert.equal(
    searchUrl({ DEEPSEEK_BASE_URL: "https://api.deepseek.com/v1" }),
    "https://api.deepseek.com/v1/tools/search",
  );
  // The default when nothing is configured at all.
  assert.equal(searchUrl({}), "https://api.deepseek.com/v1/tools/search");
});

test("a chat gateway without a search API does not move the search tool", () => {
  const env = {
    DEEPSEEK_BASE_URL: "https://opencode.ai/zen/go/v1",
    DEEPSEEK_SEARCH_BASE_URL: "https://api.deepseek.com",
  };
  assert.equal(searchUrl(env), "https://api.deepseek.com/v1/tools/search");
});

test("a search base pasted as the full endpoint still resolves", () => {
  for (const base of [
    "https://api.deepseek.com/",
    "https://api.deepseek.com/v1/tools/search",
  ]) {
    assert.equal(
      searchUrl({ DEEPSEEK_SEARCH_BASE_URL: base }),
      "https://api.deepseek.com/v1/tools/search",
      base,
    );
  }
});
