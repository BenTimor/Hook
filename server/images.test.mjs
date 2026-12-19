/**
 * Making pictures is an account request, not a build-time secret.
 *
 * These tests pin the rules that make that safe: no token, no picture; an
 * account on the free tier is told the feature is coming soon and nothing is
 * spent; an account above it gets a picture, made with **the server's** key and
 * never the caller's; and a deployment with no key says so instead of failing
 * halfway through.
 *
 * The plan is read here and nowhere else, as a rollout switch (`PICTURES_PLANS`
 * in `server/images.mjs`). A test that changes it is testing a launch decision,
 * not a tier system — see `docs/credits.md`.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import express from "express";
import { createPlatform } from "./platform.mjs";
import { hashToken } from "./tokens.mjs";

const PAID_TOKEN = "hk_paid_pictures_token_0123456789abcd";
const FREE_TOKEN = "hk_free_pictures_token_0123456789abcd";
const UPSTREAM_KEY = "sk-or-v1-not-a-real-key";

/** A 4x4 PNG, base64: what the endpoint sends back for a picture. */
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAFUlEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC";

async function setup(t, { env = {}, seen = {} } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "hook-images-test-"));
  const dbPath = join(directory, "signups.sqlite");

  // A stub for the image endpoint. It records what the service asked for, so
  // the tests can check the body and the credential the request carried.
  const upstreamApp = express();
  upstreamApp.use(express.json({ limit: "1mb" }));
  upstreamApp.post("/api/v1/images", (req, res) => {
    seen.calls = (seen.calls ?? 0) + 1;
    seen.body = req.body;
    seen.authorization = req.get("authorization");
    res.json({
      created: 1_700_000_000,
      data: [{ b64_json: PNG_B64, media_type: "image/png" }],
    });
  });
  const upstream = createServer(upstreamApp);
  await new Promise((done) => upstream.listen(0, "127.0.0.1", done));
  seen.upstreamPort = upstream.address().port;

  const app = express();
  const server = createServer(app);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const api = createPlatform(
    {
      WAITLIST_ORIGIN: `http://127.0.0.1:${server.address().port}`,
      WAITLIST_DB_PATH: dbPath,
      GOOGLE_CLIENT_ID: "hook-images.apps.googleusercontent.com",
      GOOGLE_CLIENT_SECRET: "fixture",
      WAITLIST_SESSION_SECRET: "s".repeat(48),
      OPENROUTER_BASE_URL: `http://127.0.0.1:${seen.upstreamPort}/api/v1`,
      OPENROUTER_API_KEY: UPSTREAM_KEY,
      ...env,
    },
    { verifyGoogle: async () => ({ sub: "nobody", email: "n@example.test" }) },
  );
  app.use("/api", api.router);

  const db = new DatabaseSync(dbPath);
  // One `free` row and one `pro` row: the launch switch is the only difference.
  for (const [subject, email, plan] of [
    ["paid-1", "paid@example.test", "pro"],
    ["free-1", "free@example.test", "free"],
  ]) {
    db.prepare(
      `INSERT INTO waitlist_signups
         (google_subject, email, waitlist_status, plan, approved_at)
       VALUES (?, ?, 'approved', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
    ).run(subject, email, plan);
  }
  for (const [token, subject] of [
    [PAID_TOKEN, "paid-1"],
    [FREE_TOKEN, "free-1"],
  ]) {
    db.prepare(
      `INSERT INTO api_tokens (token_hash, google_subject, label, scope, device_id)
       VALUES (?, ?, 'test', 'app', 'device-one')`,
    ).run(hashToken(token), subject);
  }
  db.close();

  t.after(() => {
    upstream.close();
    server.close();
    // The platform owns the sqlite handle; Windows will not unlink a file that
    // is still open, so it goes first and the retry covers the socket close.
    api.close?.();
    rmSync(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  });

  return { origin: `http://127.0.0.1:${server.address().port}`, dbPath, seen };
}

function ask(origin, body, token = PAID_TOKEN, headers = {}) {
  return fetch(`${origin}/api/v1/images`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

test("no token, no picture", async (t) => {
  const { origin, seen } = await setup(t);
  const response = await ask(origin, { prompt: "a red fox" }, null);
  assert.equal(response.status, 401);
  assert.equal(seen.calls, undefined, "the endpoint was never asked");
});

test("the free tier is told pictures are coming soon, and nothing is spent", async (t) => {
  const { origin, seen } = await setup(t);
  const response = await ask(origin, { prompt: "a red fox", n: 2 }, FREE_TOKEN);
  assert.equal(response.status, 403);
  const body = await response.json();
  assert.equal(body.error.code, "image_unavailable");
  assert.match(body.error.message, /coming soon/i);
  // The refusal comes before the key, before the body and before the endpoint.
  assert.equal(seen.calls, undefined);
});

test("an account above free gets the picture, made with the server's key", async (t) => {
  const { origin, seen } = await setup(t);
  const response = await ask(
    origin,
    { prompt: "a red fox", aspect_ratio: "16:9", n: 1 },
    PAID_TOKEN,
  );
  assert.equal(response.status, 200);

  const body = await response.json();
  assert.equal(body.data.length, 1);
  assert.equal(body.data[0].b64_json, PNG_B64);
  assert.equal(body.data[0].media_type, "image/png");

  // The endpoint saw the deployment's credential, never the caller's token, and
  // the shape the app's request turned into.
  assert.equal(seen.calls, 1);
  assert.equal(seen.authorization, `Bearer ${UPSTREAM_KEY}`);
  assert.equal(seen.body.prompt, "a red fox");
  assert.equal(seen.body.aspect_ratio, "16:9");
  assert.equal(seen.body.response_format, "b64_json");
});

test("a deployment with no picture key says so instead of failing later", async (t) => {
  const { origin, seen } = await setup(t, { env: { OPENROUTER_API_KEY: "" } });
  const response = await ask(origin, { prompt: "a red fox" }, PAID_TOKEN);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, "image_unavailable");
  assert.equal(seen.calls, undefined);
});
