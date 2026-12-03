import assert from "node:assert/strict";
import test from "node:test";

import { ownGatewayIsDeepseek, ownModel, searchUrl } from "./deepseek.mjs";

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

/**
 * The deployment's own model — what `hook` resolves to for every client that
 * names no model — has to be priced for metering to serve it rather than refuse
 * it. `DEEPSEEK_MODEL` is the id the gateway speaks, which is not the ref the
 * catalogue addresses it by.
 */
test("the deployment's own model is priced through the catalogue", () => {
  const go = ownModel({
    DEEPSEEK_MODEL: "deepseek-v4.1-flash",
    DEEPSEEK_BASE_URL: "https://opencode.ai/zen/go/v1",
  });
  assert.equal(go.ref, "opencode-go/deepseek-v4.1-flash");
  assert.equal(go.provider, "opencode-go");
  assert.equal(go.modelId, "deepseek-v4.1-flash");

  // DeepSeek's own API: the id is the catalogue's too.
  const deepseek = ownModel({ DEEPSEEK_MODEL: "deepseek-flash" });
  assert.equal(deepseek.ref, "deepseek/deepseek-flash");

  // A full ref in the variable is accepted as well.
  const explicit = ownModel({ DEEPSEEK_MODEL: "opencode-go/deepseek-v4-pro" });
  assert.equal(explicit.ref, "opencode-go/deepseek-v4-pro");

  // Two providers sell `deepseek-v4-pro`, so the bare id is not guessed at: it
  // falls back to the DeepSeek-shaped provider, which prices it.
  const shared = ownModel({ DEEPSEEK_MODEL: "deepseek-v4-pro" });
  assert.equal(shared.ref, "deepseek/deepseek-v4-pro");

  // Nothing prices this one, so it is refused rather than billed at a guess.
  assert.equal(ownModel({ DEEPSEEK_MODEL: "not-a-model" }), null);
  // And the compiled-in default is a model the catalogue knows.
  assert.equal(ownModel({}).ref, "deepseek/deepseek-flash");
});

/**
 * `DEEPSEEK_BASE_URL` is the chat upstream. It only means "the DeepSeek rows live
 * here" when the deployment's own model belongs to the DeepSeek provider. Getting
 * this wrong is what sent `deepseek/deepseek-flash` to OpenCode Go, which has
 * never heard of it, and showed the gateway's 400 in the chat.
 */
test("the DeepSeek URL override follows the deployment's own model", () => {
  // A DeepSeek-shaped gateway as the chat upstream: a mock, or a self-hosted
  // server. Its rows go there, with their own ids.
  assert.equal(
    ownGatewayIsDeepseek({
      DEEPSEEK_MODEL: "deepseek-flash",
      DEEPSEEK_BASE_URL: "http://127.0.0.1:9999",
    }),
    true,
  );
  // A deployment whose own model is the Go gateway is not talking to
  // api.deepseek.com at all, so `deepseek/…` must go where its file says.
  assert.equal(
    ownGatewayIsDeepseek({
      DEEPSEEK_MODEL: "deepseek-v4.1-flash",
      DEEPSEEK_BASE_URL: "https://opencode.ai/zen/go/v1",
    }),
    false,
  );
  // A model nothing prices has no provider to follow.
  assert.equal(ownGatewayIsDeepseek({ DEEPSEEK_MODEL: "not-a-model" }), false);
});
