import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import express from "express";
import { createPlatform } from "./platform.mjs";
import { ADMIN_SUBJECTS } from "./admin.mjs";
import { hashToken } from "./tokens.mjs";

const secret = "hook-admin-test-secret-with-at-least-32-chars";
const clientId = "hook-admin.apps.googleusercontent.com";
const [OWNER, OTHER_OWNER] = [...ADMIN_SUBJECTS];

function receiptFor(subject) {
  const payload = Buffer.from(
    JSON.stringify({ joined: true, subject, expires: Date.now() + 60_000 }),
  ).toString("base64url");
  const signature = createHmac("sha256", secret).update(payload).digest("base64url");
  return `hook_joined=${payload}.${signature}`;
}

test("the analytics overview is for the two owner accounts only", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "hook-admin-test-"));
  const dbPath = join(directory, "signups.sqlite");
  const api = createPlatform(
    {
      WAITLIST_ORIGIN: "http://127.0.0.1:5173",
      WAITLIST_DB_PATH: dbPath,
      GOOGLE_CLIENT_ID: clientId,
      GOOGLE_CLIENT_SECRET: "fixture",
      WAITLIST_SESSION_SECRET: secret,
    },
    { verifyGoogle: async () => { throw new Error("unused"); } },
  );
  const app = express();
  app.use("/api", api.router);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
  const origin = `http://127.0.0.1:${server.address().port}`;

  const db = api.db;
  assert.ok(db, "the database is open with Google credentials present");
  const insert = db.prepare(
    `INSERT INTO waitlist_signups (google_subject, email, name, waitlist_status, plan, approved_at)
     VALUES (?, ?, ?, 'approved', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
  );
  insert.run(OWNER, "owner@example.test", "Owner", "pro");
  insert.run(OTHER_OWNER, "other-owner@example.test", "Other Owner", "pro");
  insert.run("other-1", "other1@example.test", "Other One", "free");
  insert.run("other-2", "other2@example.test", "Other Two", "free");

  const now = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
  db.prepare(
    `INSERT INTO devices (google_subject, device_id, name, platform, app_version)
     VALUES ('other-1', 'device-other-1', 'Phone', 'android', '0.1.1')`,
  ).run();
  db.prepare(
    `INSERT INTO usage_events (google_subject, status, prompt_tokens, completion_tokens)
     VALUES ('other-1', 200, 1000, 50)`,
  ).run();
  db.prepare(
    `INSERT INTO client_events (google_subject, kind, plan, product, app_version, detail)
     VALUES ('other-1', 'turn_refused', 'free', 'mobile', '0.1.1', 'no_provider')`,
  ).run();
  db.prepare(
    `INSERT INTO anonymous_events (anonymous_id, mode, kind, product, app_version)
     VALUES ('anon_guest_test_0001', 'guest', 'app_opened', 'mobile', '0.1.1')`,
  ).run();

  async function overview(note) {
    return fetch(`${origin}/api/admin/overview`, {
      headers: note === null ? {} : { cookie: note },
    });
  }

  try {
    await t.test("without an account it refuses like every API route", async () => {
      const response = await overview(null);
      assert.equal(response.status, 401);
      assert.equal((await response.json()).error.code, "missing_token");
    });

    await t.test("an ordinary signed-in account is refused", async () => {
      const response = await overview(receiptFor("other-1"));
      assert.equal(response.status, 403);
      assert.equal((await response.json()).error.code, "not_admin");
    });

    await t.test("either owner sees the summary", async () => {
      for (const subject of [OWNER, OTHER_OWNER]) {
        const response = await overview(receiptFor(subject));
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.accounts.total, 4);
        assert.equal(body.devices.total, 1);
        assert.equal(body.usage.requests, 1);
        // The funnel is everyone except the two owner accounts.
        assert.equal(body.funnel.accounts, 2);
        assert.equal(body.funnel.installed, 1);
        assert.equal(body.funnel.model_users, 1);
        assert.equal(body.funnel.with_client_events, 1);
        assert.equal(body.clientEvents[0].kind, "turn_refused");
        assert.equal(body.clientEvents[0].detail, "no_provider");
        assert.equal(body.clientEvents[0].people, 1);
        assert.equal(body.anonymousEvents[0].kind, "app_opened");
        assert.equal(body.anonymousEvents[0].devices, 1);
        assert.equal(body.recentAccounts.length, 4);
        assert.ok(body.recentAccounts.some((row) => row.email === "other2@example.test"));
      }
    });

    await t.test("a bearer token of an owner is accepted too", async () => {
      const token = "hk_admin_test_token_0123456789abcdefghij";
      db.prepare(
        `INSERT INTO api_tokens (token_hash, google_subject, label, scope)
         VALUES (?, ?, 'admin test', 'app')`,
      ).run(hashToken(token), OWNER);
      const response = await fetch(`${origin}/api/admin/overview`, {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(response.status, 200);
    });
  } finally {
    await new Promise((done) => server.close(done));
    api.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
