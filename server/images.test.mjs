/**
 * Making pictures is an account request, not a build-time secret.
 *
 * **Pictures are not launched.** `server/images.mjs` answers every account with
 * "it's coming soon" before it looks at the key, the plan or the body, and this
 * file pins that: a server that happens to have an endpoint key configured must
 * not be the difference between a feature being on for some people and off for
 * others. The endpoint is never asked, so nothing is spent.
 *
 * The implementation behind `PICTURES_ENABLED` keeps its own rules — `n` is
 * clamped, references travel inline, a prompt is cleaned up — and those tests
 * belong here again on the day that one constant flips. Until then the useful
 * assertions are the ones below: closed for everyone, identical answer, no
 * upstream call.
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

/** A 4x4 PNG, base64: what the endpoint would send back for a picture. */
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAFUlEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC";

async function setup(t, { env = {}, seen = {} } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "hook-images-test-"));
  const dbPath = join(directory, "signups.sqlite");

  // A stub for the image endpoint. Nothing may reach it while pictures are
  // off, which is the assertion this fixture exists to make possible.
  const upstreamApp = express();
  upstreamApp.use(express.json({ limit: "1mb" }));
  upstreamApp.post("/api/v1/images", (req, res) => {
    seen.calls = (seen.calls ?? 0) + 1;
    seen.body = req.body;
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
  // One `free` row and one `pro` row: the answer must not depend on the label.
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

test("every account is told the same thing, and nothing is spent", async (t) => {
  const { origin, seen } = await setup(t);

  for (const token of [FREE_TOKEN, PAID_TOKEN]) {
    const response = await ask(origin, { prompt: "a red fox", n: 2 }, token);
    assert.equal(response.status, 403);
    const body = await response.json();
    assert.equal(body.error.code, "image_unavailable");
    assert.match(body.error.message, /coming soon/i);
  }

  // The whole point of the refusal being first: no key was spent, on any plan.
  assert.equal(seen.calls, undefined);
});

test("a deployment with no picture key gives the same answer, not a worse one", async (t) => {
  // The flag comes before the key check on purpose: otherwise whether the
  // feature exists would depend on how a server was configured.
  const { origin, seen } = await setup(t, { env: { OPENROUTER_API_KEY: "" } });
  const response = await ask(origin, { prompt: "a red fox" });
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error.code, "image_unavailable");
  assert.equal(seen.calls, undefined);
});
