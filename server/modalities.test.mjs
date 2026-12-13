import assert from "node:assert/strict";
import test from "node:test";

import { declaredVision, inputModalities, seesImages } from "./modalities.mjs";
import {
  catalogueForClient,
  forgetLiveCapabilities,
  liveCapabilities,
  providers,
} from "./providers.mjs";

/**
 * Capabilities are a fact about a model at an endpoint, and the endpoints publish
 * them in four shapes. Reading only one of them (or the bare word `"image"`) is
 * how a picture came to be sent to a model that could not read it, and withheld
 * from one that could.
 */
test("every shape a model card uses to say it takes pictures", () => {
  // OpenCode's gateways: mime types, not the word "image".
  assert.equal(
    seesImages({
      id: "deepseek-v4.1-flash",
      modalities: { input: ["text", "image/png", "image/jpeg"], output: ["text"] },
    }),
    true,
  );
  // The same gateway, a text-only model — this is the row Hook used to claim.
  assert.equal(
    seesImages({ id: "deepseek-v4-pro", modalities: { input: ["text"], output: ["text"] } }),
    false,
  );
  // Newer OpenAI-compatible APIs, and Hook's own cards.
  assert.equal(seesImages({ id: "x", input_modalities: ["text", "image"] }), true);
  assert.equal(seesImages({ id: "x", input_modalities: ["text"] }), false);
  // OpenRouter.
  assert.equal(
    seesImages({ id: "x", architecture: { input_modalities: ["image", "text"] } }),
    true,
  );
  assert.equal(
    seesImages({ id: "x", architecture: { modality: "text+image->text" } }),
    true,
  );
  // Boolean flags.
  assert.equal(seesImages({ id: "x", capabilities: { vision: true } }), true);
  assert.equal(seesImages({ id: "x", supports_vision: false }), false);
  // Nothing published is not "no": the caller keeps what its file declares.
  assert.equal(seesImages({ id: "x" }), null);
  assert.equal(seesImages({ id: "x", modalities: { input: [] } }), null);
  assert.equal(seesImages(null), null);
});

test("the modalities are readable, not just their verdict", () => {
  assert.deepEqual(inputModalities({ modalities: { input: ["text", "image/webp"] } }), [
    "text",
    "image/webp",
  ]);
  assert.equal(inputModalities({ id: "x" }), null);
});

/**
 * The real failure: `opencode-go/deepseek-v4-pro` was declared vision-capable in
 * its file while the gateway's own card says `modalities.input: ["text"]`. Hook
 * believed the file, sent the picture, and the model answered that it could not
 * see it.
 */
test("the endpoint's answer beats the file's declaration", () => {
  const live = new Map([["opencode-go/deepseek-v4-pro", false]]);
  const catalogue = catalogueForClient({ OPENCODE_GO_API_KEY: "k" }, live);
  const group = catalogue.find((entry) => entry.id === "opencode-go");
  const card = group.models.find((model) => model.id === "deepseek-v4-pro");
  assert.equal(card.vision, false, "the gateway says text-only");
  // A model nobody told us about keeps what its file says.
  const declared = group.models.find((model) => model.id === "deepseek-v4.1-flash");
  assert.equal(declared.vision, true, "declared, and the file agrees");
  // And a live `true` fills in a file that declares nothing.
  assert.equal(declaredVision({ vision: false }, true), true);
  assert.equal(declaredVision({ vision: true }, undefined), true);
  assert.equal(declaredVision({ vision: false }, null), false);
});

/**
 * Discovery must never be able to take the catalogue down: a provider that is
 * down, slow or silent keeps its declared values, and the next refresh tries
 * again.
 */
test("a provider that will not answer does not cost the catalogue its others", async () => {
  forgetLiveCapabilities();
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(url);
    if (url.includes("opencode.ai/zen/go")) {
      return {
        ok: true,
        json: async () => ({
          data: [
            { id: "deepseek-v4.1-flash", modalities: { input: ["text", "image/png"] } },
            { id: "deepseek-v4-pro", modalities: { input: ["text"] } },
          ],
        }),
      };
    }
    throw new Error("connection refused");
  };
  const env = { OPENCODE_GO_API_KEY: "k", OPENCODE_API_KEY: "k", DEEPSEEK_API_KEY: "k" };
  const map = await liveCapabilities(env, { fetchImpl, now: 1 });

  assert.equal(map.get("opencode-go/deepseek-v4.1-flash"), true);
  assert.equal(map.get("opencode-go/deepseek-v4-pro"), false);
  // The two endpoints that failed are simply absent, not "text-only".
  assert.equal(map.has("deepseek/deepseek-flash"), false);
  assert.equal(map.has("opencode/glm-5.1"), false);
  assert.equal(asked.length, providers().filter((entry) => entry.keyEnv).length);

  // Cached: a second call inside the window asks nobody.
  const again = await liveCapabilities(env, {
    fetchImpl: () => assert.fail("a fresh fetch inside the cache window"),
    now: 2,
  });
  assert.equal(again.get("opencode-go/deepseek-v4-pro"), false);

  // Past the window it asks again.
  await liveCapabilities(env, { fetchImpl, now: 1 + 31 * 60 * 1000 });
  forgetLiveCapabilities();
});

test("a provider with no key is never asked", async () => {
  forgetLiveCapabilities();
  const asked = [];
  const map = await liveCapabilities(
    {},
    {
      fetchImpl: async (url) => {
        asked.push(url);
        return { ok: true, json: async () => ({ data: [] }) };
      },
      now: 1,
    },
  );
  assert.equal(asked.length, 0);
  assert.equal(map.size, 0);
});

test("a model whose card publishes nothing keeps its declared value", () => {
  // api.deepseek.com documents `/models` as ids only, so a deployment pointing
  // there relies on the file — and the file has to be right.
  const catalogue = catalogueForClient({ DEEPSEEK_API_KEY: "k" }, new Map());
  const group = catalogue.find((entry) => entry.id === "deepseek");
  assert.ok(group, "the provider is in the catalogue");
  for (const card of group.models) {
    assert.equal(typeof card.vision, "boolean");
  }
});
