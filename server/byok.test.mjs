/**
 * Hook's BYOK relay: a tab's own model endpoint, called through our server.
 *
 * The rules pinned here are the ones that make it safe to expose: only Hook's
 * own origins may call it, no account is needed, it never calls a private
 * address, it forwards the caller's key and nothing else, and it relays a
 * streamed answer byte for byte.
 */

import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import express from "express";
import { createByokRouter, targetUrl } from "./byok.mjs";
import { byokOrigins } from "./cors.mjs";
import { createPlatform } from "./platform.mjs";

const ORIGIN = "http://localhost:1432";
const PRODUCTION = { WAITLIST_ORIGIN: "https://hookcode.io" };

async function upstream(t) {
  const seen = [];
  const app = express();
  app.use(express.json());
  app.post("/v1/chat/completions", (req, res) => {
    seen.push({
      path: req.path,
      authorization: req.get("authorization") ?? null,
      session: req.get("x-opencode-session") ?? null,
      names: Object.keys(req.headers),
      body: req.body,
    });
    res.set({
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
    });
    res.write("data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n");
    res.write("data: [DONE]\n\n");
    res.end();
  });
  app.get("/v1/models", (req, res) => {
    seen.push({ path: req.path, authorization: req.get("authorization") ?? null });
    res.json({ object: "list", data: [{ id: "model-one" }] });
  });
  app.post("/broken/chat/completions", (_req, res) => {
    res.status(401).json({ error: { message: "that key is not valid" } });
  });
  const server = createServer(app);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise((done) => server.close(done)));
  return { port: server.address().port, seen };
}

async function relay(t, env = {}) {
  const app = express();
  app.use(
    "/api/byok/v1",
    createByokRouter({ env: { WAITLIST_ORIGIN: "http://localhost:5173", ...env } }),
  );
  const server = createServer(app);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise((done) => server.close(done)));
  return `http://127.0.0.1:${server.address().port}/api/byok`;
}

test("only Hook's pages may call the relay", async (t) => {
  const root = await relay(t);

  const preflight = await fetch(`${root}/v1/chat/completions`, {
    method: "OPTIONS",
    headers: {
      origin: ORIGIN,
      "access-control-request-method": "POST",
      "access-control-request-headers": "authorization, content-type, x-hook-upstream",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), ORIGIN);
  assert.match(preflight.headers.get("access-control-allow-headers"), /x-hook-upstream/);
  assert.match(preflight.headers.get("access-control-allow-headers"), /x-opencode-session/);
  assert.equal(preflight.headers.get("access-control-allow-credentials"), null);

  // A page the allowlist does not name is refused outright, not merely left
  // without headers: the relay is not an open gateway.
  const stranger = await fetch(`${root}/v1/models`, {
    headers: { origin: "https://evil.example", "x-hook-upstream": "https://api.example.test/v1" },
  });
  assert.equal(stranger.status, 403);
  assert.equal(stranger.headers.get("access-control-allow-origin"), null);

  // No origin at all is not a browser: the relay refuses it too.
  const bare = await fetch(`${root}/v1/models`, {
    headers: { "x-hook-upstream": "https://api.example.test/v1" },
  });
  assert.equal(bare.status, 403);

  // A deployment's allowlist is the site, its tabs, and nothing local.
  const production = byokOrigins(PRODUCTION);
  assert.ok(production.has("https://chat.hookcode.io"));
  assert.ok(production.has("https://workspace.hookcode.io"));
  assert.ok(!production.has("http://localhost:1432"));
});

test("a chat request is relayed to the named endpoint with the caller's key", async (t) => {
  const up = await upstream(t);
  const root = await relay(t);
  const response = await fetch(`${root}/v1/chat/completions`, {
    method: "POST",
    headers: {
      origin: ORIGIN,
      authorization: "Bearer sk-person-123",
      "content-type": "application/json",
      // The base the person typed, without the route: the relay appends it, the
      // same rule the chat side applies to a direct request.
      "x-hook-upstream": `http://127.0.0.1:${up.port}/v1`,
      // OpenCode's conversation session, as the tab derives it from the chat id.
      "x-opencode-session": "hook-session-for-chat-a",
      // Anything else a page might try to add is not forwarded.
      cookie: "session=not-ours",
      "x-other": "not-forwarded",
    },
    body: JSON.stringify({
      model: "model-one",
      stream: true,
      messages: [{ role: "user", content: "hello" }],
    }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), ORIGIN);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const text = await response.text();
  assert.match(text, /"content":"hi"/);
  assert.match(text, /\[DONE\]/);

  assert.equal(up.seen.length, 1);
  assert.equal(up.seen[0].path, "/v1/chat/completions");
  assert.equal(up.seen[0].authorization, "Bearer sk-person-123");
  assert.equal(up.seen[0].body.model, "model-one");
  // The provider's session header crosses the relay; a cookie or an unnamed
  // header does not — the whitelist is the whole of what a page may send on.
  assert.equal(up.seen[0].session, "hook-session-for-chat-a");
  assert.ok(!up.seen[0].names.includes("cookie"), "no cookie reaches the provider");
  assert.ok(!up.seen[0].names.includes("x-other"), "no arbitrary header is forwarded");

  // A full chat-completions URL is not doubled.
  assert.equal(
    targetUrl("https://api.example.test/v1/chat/completions", "chat").toString(),
    "https://api.example.test/v1/chat/completions",
  );
  assert.equal(
    targetUrl("https://api.example.test/v1/chat/completions", "models").toString(),
    "https://api.example.test/v1/models",
  );
});

test("model discovery is relayed too, and an upstream refusal keeps its status", async (t) => {
  const up = await upstream(t);
  const root = await relay(t);
  const models = await fetch(`${root}/v1/models`, {
    headers: {
      origin: ORIGIN,
      authorization: "Bearer sk-person-123",
      "x-hook-upstream": `http://127.0.0.1:${up.port}/v1`,
    },
  });
  assert.equal(models.status, 200);
  const listed = await models.json();
  assert.deepEqual(listed.data, [{ id: "model-one" }]);
  assert.equal(up.seen.at(-1).authorization, "Bearer sk-person-123");

  const refused = await fetch(`${root}/v1/chat/completions`, {
    method: "POST",
    headers: {
      origin: ORIGIN,
      authorization: "Bearer sk-wrong",
      "content-type": "application/json",
      "x-hook-upstream": `http://127.0.0.1:${up.port}/broken/chat/completions`,
    },
    body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
  });
  // The person's own key was refused by their provider: that is their answer to
  // see, not a 502 of ours.
  assert.equal(refused.status, 401);
  assert.match((await refused.json()).error.message, /not valid/);
});

test("the relay refuses an endpoint it must not call", async (t) => {
  const root = await relay(t, PRODUCTION);
  const call = (upstreamUrl) =>
    fetch(`${root}/v1/models`, {
      headers: {
        origin: "https://chat.hookcode.io",
        "x-hook-upstream": upstreamUrl,
      },
    });

  // No header at all.
  const missing = await fetch(`${root}/v1/models`, { headers: { origin: "https://chat.hookcode.io" } });
  assert.equal(missing.status, 400);
  // Loopback, private ranges and plain http on a deployed relay.
  for (const [url, code] of [
    ["http://127.0.0.1:11434/v1", "private_upstream"],
    ["http://localhost:5173/v1", "private_upstream"],
    ["http://api.example.test/v1", "insecure_upstream"],
    ["https://127.0.0.1/v1", "private_upstream"],
    ["https://10.0.0.5/v1", "private_upstream"],
    ["https://192.168.1.2/v1", "private_upstream"],
    ["https://localhost/v1", "private_upstream"],
    ["https://169.254.169.254/latest", "private_upstream"],
    ["https://[::1]/v1", "private_upstream"],
    ["https://metadata.google.internal/v1", "private_upstream"],
    ["not a url", "invalid_upstream"],
  ]) {
    const response = await call(url);
    assert.equal(response.status, 400, url);
    assert.equal((await response.json()).error.code, code, url);
  }
});

test("the container serves the relay at the root, as byok.hookcode.io reaches it", async (t) => {
  // `waitlist.mjs` mounts the same router at `/v1` for the relay's own host;
  // `infra/byok.caddy` proxies `/v1/*` there with no rewrite.
  const up = await upstream(t);
  const app = express();
  app.use("/v1", createByokRouter({ env: { WAITLIST_ORIGIN: "http://localhost:5173" } }));
  const server = createServer(app);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise((done) => server.close(done)));
  const root = `http://127.0.0.1:${server.address().port}`;

  const response = await fetch(`${root}/v1/models`, {
    headers: {
      origin: ORIGIN,
      authorization: "Bearer sk-person-123",
      "x-hook-upstream": `http://127.0.0.1:${up.port}/v1`,
    },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), ORIGIN);
  assert.deepEqual((await response.json()).data, [{ id: "model-one" }]);
});

test("the platform serves the relay without an account", async (t) => {
  // No database: a deployment without Google credentials still relays a tab's
  // own endpoint.
  const api = createPlatform({ WAITLIST_ORIGIN: "http://localhost:5173" });
  t.after(() => api.close());
  const app = express();
  app.use("/api", api.router);
  const server = createServer(app);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise((done) => server.close(done)));
  const root = `http://127.0.0.1:${server.address().port}`;

  const preflight = await fetch(`${root}/api/byok/v1/chat/completions`, {
    method: "OPTIONS",
    headers: { origin: ORIGIN, "access-control-request-method": "POST" },
  });
  // Its own allowlist answers the preflight, with the header the bearer API's
  // CORS does not name.
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), ORIGIN);
  assert.match(preflight.headers.get("access-control-allow-headers"), /x-hook-upstream/);

  const refused = await fetch(`${root}/api/byok/v1/models`, {
    headers: { origin: ORIGIN },
  });
  assert.equal(refused.status, 400);
  assert.equal((await refused.json()).error.code, "missing_upstream");
});
