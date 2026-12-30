import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { gzipSync } from "node:zlib";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import express from "express";
import { createPlatform } from "./platform.mjs";
import { ADMIN_SUBJECTS } from "./admin.mjs";
import { readProviderActivation } from "./admin-provider-activation.mjs";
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

    await t.test("only owners can read provider activation", async () => {
      const url = `${origin}/api/admin/provider-activation`;
      assert.equal((await fetch(url)).status, 401);
      assert.equal((await fetch(url, { headers: { cookie: receiptFor("other-1") } })).status, 403);
      const response = await fetch(url, { headers: { cookie: receiptFor(OWNER) } });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      const body = await response.json();
      assert.equal(body.weeklyTarget, 0.3);
      assert.deepEqual(Object.keys(body.views), ["daily", "weekly", "monthly"]);
      assert.deepEqual(body.weeklyFunnel, { reached: 0, attempted: 0, failed: 0, failureReasons: [] });
    });

    await t.test("provider activation uses each calendar period's first opening and all earlier history", () => {
      const open = db.prepare(`INSERT INTO client_events
        (google_subject, kind, product, created_at, detail) VALUES (?, ?, ?, ?, ?)`);
      const anonymous = db.prepare(`INSERT INTO anonymous_events
        (anonymous_id, mode, kind, product, created_at) VALUES (?, ?, ?, 'chat', ?)`);
      const iso = (date) => `${date}:00.000Z`;
      const record = (subject, kind, date, product = "chat", detail = null) =>
        open.run(subject, kind, product, iso(date), detail);
      db.prepare("UPDATE anonymous_events SET created_at = ? WHERE anonymous_id = 'anon_guest_test_0001'")
        .run(iso("2026-03-10T00:00"));

      for (const subject of ["existing", "late", "signed-in", "before-open", "boundary", "synced", "draft", "legacy"]) {
        insert.run(subject, `${subject}@example.test`, subject, "free");
      }
      record("other-1", "app_opened", "2026-03-02T08:00");
      record("other-1", "app_opened", "2026-03-02T08:30", "mobile");
      record("other-1", "byok_setup_opened", "2026-03-02T09:00");
      record("other-1", "byok_connect_started", "2026-03-02T09:01");
      record("other-1", "byok_connect_failed", "2026-03-02T09:02", "chat", "auth");
      record("other-1", "byok_connect_failed", "2026-03-02T09:03", "mobile", "auth");
      record("other-1", "byok_saved", "2026-03-03T10:00", "workspace");
      record("other-1", "byok_connect_failed", "2026-03-03T10:01", "workspace", "save_failed");
      record("other-1", "byok_saved", "2026-03-03T11:00");
      record("other-1", "app_opened", "2026-03-04T08:00");

      record("existing", "byok_saved", "2025-01-01T09:00");
      record("existing", "byok_removed", "2026-02-22T10:00");
      record("existing", "app_opened", "2026-03-02T08:00");
      record("existing", "byok_connect_failed", "2026-03-02T08:01", "chat", "unreachable");
      record("existing", "byok_saved", "2026-03-03T09:00");

      record("late", "app_opened", "2026-03-02T08:00");
      record("late", "byok_connect_failed", "2026-03-02T09:02", "web", "auth");
      record("late", "byok_connect_failed", "2026-03-02T09:03", "web", "http");
      record("late", "byok_saved", "2026-03-05T12:00");
      record("signed-in", "sign_in_finished", "2026-03-04T07:00", "mobile");
      record("signed-in", "byok_saved", "2026-03-04T10:00", "mobile");
      record("before-open", "byok_saved", "2026-03-02T00:00");
      record("before-open", "app_opened", "2026-03-02T08:00");
      record("boundary", "app_opened", "2026-03-01T23:59");
      record("boundary", "byok_saved", "2026-03-02T00:00");
      record("boundary", "app_opened", "2026-03-02T08:00");
      record("synced", "app_opened", "2026-03-02T08:00");
      db.prepare(`INSERT INTO account_providers
        (google_subject, provider_id, base_url, model, key_cipher, updated_at)
        VALUES ('synced', 'old', 'https://provider.example.test', 'model', 'fixture', ?)`)
        .run(Date.parse(iso("2026-02-23T10:00")));
      record("draft", "byok_models_loaded", "2026-03-01T12:00");
      record("draft", "app_resumed", "2026-03-04T11:00", "mobile");
      record("draft", "onboarding_step", "2026-03-04T11:05", "mobile", "provider");
      record("legacy", "onboarding_step", "2026-02-21T12:00", "chat", "complete");
      record("legacy", "app_opened", "2026-03-03T08:00");
      record(OWNER, "app_opened", "2026-03-02T08:00");
      record(OWNER, "byok_saved", "2026-03-04T08:00");

      anonymous.run("local-test-install", "guest", "app_opened", iso("2026-03-02T08:00"));
      anonymous.run("local-test-install", "local", "app_opened", iso("2026-03-02T09:00"));
      anonymous.run("local-test-install", "local", "byok_saved", iso("2026-03-02T10:00"));
      anonymous.run("local-existing-install", "local", "byok_saved", iso("2025-04-01T12:00"));
      anonymous.run("local-existing-install", "local", "app_opened", iso("2026-03-02T09:00"));
      anonymous.run("guest-without-provider", "guest", "app_opened", iso("2026-03-03T08:00"));

      const { views, weeklyFunnel } = readProviderActivation(db, ADMIN_SUBJECTS, iso("2026-03-04T12:00"));
      const [week, previousWeek] = views.weekly;
      assert.equal(week.start, iso("2026-03-02T00:00"));
      assert.equal(week.end, iso("2026-03-09T00:00"));
      assert.equal(week.inProgress, true);
      assert.deepEqual(week.accounts, { eligible: 4, connected: 2, rate: 0.5 });
      assert.deepEqual(week.anonymous, { eligible: 2, connected: 1, rate: 0.5 });
      assert.equal(previousWeek.inProgress, false);
      assert.deepEqual(previousWeek.accounts, { eligible: 1, connected: 0, rate: 0 });
      assert.deepEqual(views.daily[0].accounts, { eligible: 2, connected: 1, rate: 0.5 });
      assert.deepEqual(views.daily[1].accounts, { eligible: 0, connected: 0, rate: null });
      assert.deepEqual(views.monthly[0].accounts, { eligible: 5, connected: 3, rate: 0.6 });
      assert.deepEqual(weeklyFunnel, {
        reached: 4, attempted: 3, failed: 2,
        failureReasons: [
          { reason: "auth", accounts: 2, unconnected: 1 },
          { reason: "http", accounts: 1, unconnected: 1 },
        ],
      });
    });
  } finally {
    await new Promise((done) => server.close(done));
    api.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the per-user journey views answer the owners only and show what happened", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "hook-admin-users-test-"));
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
  assert.ok(db);

  const insert = db.prepare(
    `INSERT INTO waitlist_signups (google_subject, email, name, waitlist_status, plan, approved_at)
     VALUES (?, ?, ?, 'approved', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
  );
  insert.run(OWNER, "owner@example.test", "Owner", "pro");
  insert.run("person-1", "person1@example.test", "Person One", "free");
  insert.run("person-2", "person2@example.test", "", "free");

  db.prepare(
    `INSERT INTO devices (google_subject, device_id, name, platform, arch, app_version, product)
     VALUES ('person-1', 'dev-1', 'BMO', 'windows', 'x86_64', '0.6.12', 'chat')`,
  ).run();
  db.prepare(
    `INSERT INTO usage_events (google_subject, status, model, prompt_tokens, completion_tokens, cache_hit_tokens)
     VALUES ('person-1', 200, 'deepseek-chat', 1000, 50, 400)`,
  ).run();
  db.prepare(
    `INSERT INTO client_events (google_subject, kind, plan, product, app_version, detail)
     VALUES ('person-1', 'turn_replied', 'free', 'chat', '0.6.12', 'hook')`,
  ).run();
  db.prepare(
    `INSERT INTO client_events (google_subject, kind, plan, product, app_version)
     VALUES ('person-1', 'app_opened', 'free', 'chat', '0.6.12')`,
  ).run();
  const chatBody = gzipSync(
    Buffer.from(JSON.stringify({ meta: { title: "First chat" }, messages: [{}, {}, {}] })),
  );
  db.prepare(
    `INSERT INTO sync_chats (google_subject, chat_id, seq, updated_at, deleted, hash, body)
     VALUES ('person-1', 'chat-1', 1, ?, 0, 'hash-1', ?)`,
  ).run(Date.now(), chatBody);
  db.prepare(
    `INSERT INTO account_providers (google_subject, provider_id, name, model, models, updated_at)
     VALUES ('person-1', 'prov-1', 'My gateway', 'qwen', '["qwen","llama"]', ?)`,
  ).run(Date.now());
  db.prepare(
    `INSERT INTO credit_ledger (google_subject, delta_micros, kind, note, created_at)
     VALUES ('person-1', 5000000, 'grant', 'welcome credit', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
  ).run();
  db.prepare(
    `INSERT INTO ai_reports (google_subject, reason, content)
     VALUES ('person-1', 'bad_answer', 'the reply') `,
  ).run();

  const call = (path, note) =>
    fetch(`${origin}${path}`, {
      headers: note === null ? {} : { cookie: note },
    });

  const saveExclusions = (exclude, include, subject = OWNER, site = "http://127.0.0.1:5173") =>
    fetch(`${origin}/api/admin/analytics-exclusions`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        origin: site,
        ...(subject ? { cookie: receiptFor(subject) } : {}),
      },
      body: JSON.stringify({ exclude, include }),
    });

  try {
    await t.test("no account and ordinary accounts are refused", async () => {
      assert.equal((await call("/api/admin/users", null)).status, 401);
      assert.equal((await call("/api/admin/users", receiptFor("person-1"))).status, 403);
      assert.equal((await call("/api/admin/user?subject=person-1", null)).status, 401);
      assert.equal((await call("/api/admin/user?subject=person-1", receiptFor("person-1"))).status, 403);
      assert.equal((await call("/api/admin/lately", receiptFor("person-1"))).status, 403);
    });

    await t.test("the users list carries counts and the last activity", async () => {
      const response = await call("/api/admin/users", receiptFor(OWNER));
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.users.length, 3);
      const person = body.users.find((user) => user.email === "person1@example.test");
      assert.ok(person, "person-1 is listed");
      assert.equal(person.devices, 1);
      assert.equal(person.chats, 1);
      assert.equal(person.requests, 1);
      assert.equal(person.events, 2);
      assert.equal(person.providers, 1);
      assert.equal(person.creditsMicros, 5000000);
      assert.equal(person.plan, "free");
      assert.equal(person.isOwner, false);
      assert.ok(person.lastActive, "lastActive is an ISO time");
      assert.ok(body.users.find((user) => user.email === "owner@example.test").isOwner);
    });

    await t.test("one account's journey is a timeline of what it did", async () => {
      const response = await call("/api/admin/user?subject=person-1", receiptFor(OWNER));
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.user.email, "person1@example.test");
      assert.equal(body.devices.length, 1);
      assert.equal(body.devices[0].name, "BMO");
      assert.equal(body.providers[0].name, "My gateway");
      assert.equal(body.providers[0].models, 2);
      assert.equal(body.usage.requests, 1);
      assert.equal(body.usage.byModel[0].model, "deepseek-chat");
      assert.equal(body.usage.byDay.length, 1);
      assert.equal(body.chats[0].title, "First chat");
      assert.equal(body.chats[0].messages, 3);
      assert.equal(body.clientEvents.length, 2);
      assert.equal(body.ledger[0].deltaMicros, 5000000);
      const kinds = new Set(body.timeline.map((item) => item.kind));
      for (const kind of ["signup", "event", "device", "chat", "credit", "provider"]) {
        assert.ok(kinds.has(kind), `the timeline has a ${kind} entry`);
      }
    });

    await t.test("an unknown subject is a plain 404 and a missing one a 400", async () => {
      const missing = await call("/api/admin/user?subject=nobody", receiptFor(OWNER));
      assert.equal(missing.status, 404);
      assert.equal((await missing.json()).error.code, "not_found");
      const unnamed = await call("/api/admin/user", receiptFor(OWNER));
      assert.equal(unnamed.status, 400);
      assert.equal((await unnamed.json()).error.code, "missing_subject");
    });

    await t.test("lately merges events, signups, devices, usage and reports", async () => {
      const response = await call("/api/admin/lately?hours=24", receiptFor(OWNER));
      assert.equal(response.status, 200);
      const body = await response.json();
      const kinds = new Set(body.items.map((item) => item.kind));
      for (const kind of ["event", "signup", "device", "usage", "credit", "report"]) {
        assert.ok(kinds.has(kind), `lately has a ${kind} item`);
      }
      const event = body.items.find((item) => item.kind === "event" && item.event === "turn_replied");
      assert.equal(event.who, "person1@example.test");
      assert.equal(event.detail, "hook");
      const sorted = [...body.items].sort((a, b) => String(b.at).localeCompare(String(a.at)));
      assert.deepEqual(body.items.map((item) => item.at), sorted.map((item) => item.at));
      const narrow = await (await call("/api/admin/lately?hours=1", receiptFor(OWNER))).json();
      assert.ok(Array.isArray(narrow.items));
      assert.ok(narrow.items.length > 0, "the seeded activity is inside the last hour");
    });

    await t.test("owners can exclude an account from all dashboard reports and include it again", async () => {
      insert.run(OTHER_OWNER, "other-owner@example.test", "Other owner", "pro");
      db.prepare(`INSERT INTO client_events (google_subject, kind, product)
                   VALUES ('person-2', 'app_opened', 'chat')`).run();
      db.prepare(`INSERT INTO anonymous_events (anonymous_id, mode, kind, product)
                   VALUES ('anon_admin_fixture', 'guest', 'app_opened', 'chat')`).run();

      const first = ["person1@example.test"];
      assert.equal((await saveExclusions(first, [], null)).status, 401);
      assert.equal((await saveExclusions(first, [], "person-2")).status, 403);
      assert.equal((await saveExclusions(first, [], OWNER, "https://other.example.test")).status, 403);
      assert.equal((await saveExclusions(first, "yes")).status, 400);
      assert.equal((await saveExclusions(first, first)).status, 400);
      assert.equal((await saveExclusions(["not an email"], [])).status, 400);
      assert.equal((await saveExclusions([...first, "unknown@example.test"], [])).status, 404);

      const owner = receiptFor(OTHER_OWNER);
      const read = async (path) => {
        const response = await call(`/api/admin/${path}`, owner);
        assert.equal(response.status, 200);
        return response.json();
      };
      const beforeActivation = await read("provider-activation");
      assert.equal(beforeActivation.views.daily[0].accounts.eligible, 2);

      const change = await saveExclusions(["  PERSON1@EXAMPLE.TEST  ", ...first], []);
      assert.equal(change.status, 200);
      assert.deepEqual((await change.json()).excludedEmails, first);
      assert.equal((await saveExclusions(first, [])).status, 200);

      const [overview, activation, users, lately] = await Promise.all([
        read("overview"),
        read("provider-activation"),
        read("users"),
        read("lately?hours=24"),
      ]);
      assert.deepEqual(overview.excludedEmails, ["person1@example.test"]);
      assert.equal(overview.accounts.total, 3);
      assert.equal(overview.accounts.byPlan.find((row) => row.plan === "free").accounts, 1);
      assert.equal(overview.accounts.signupsByDay.at(-1).accounts, 3);
      assert.equal(overview.devices.total, 0);
      assert.deepEqual(overview.devices.byPlatform, []);
      assert.equal(overview.usage.requests, 0);
      assert.equal(overview.usage.input_tokens, 0);
      assert.equal(overview.funnel.accounts, 1);
      assert.equal(overview.funnel.providers, 0);
      assert.deepEqual(overview.clientEvents.map(({ kind, people }) => [kind, people]), [["app_opened", 1]]);
      assert.equal(overview.anonymousEvents[0].events, 1);
      assert.equal(overview.recentAccounts.some(({ email }) => email === "person1@example.test"), false);
      assert.equal(activation.views.daily[0].accounts.eligible, 1);
      assert.deepEqual(activation.views.daily[0].anonymous, beforeActivation.views.daily[0].anonymous);
      assert.equal(users.users.some(({ subject }) => subject === "person-1"), false);
      assert.ok(lately.items.some(({ subject }) => subject === "person-2"));
      assert.equal(lately.items.some(({ subject }) => subject === "person-1"), false);
      assert.equal((await call("/api/admin/user?subject=person-1", owner)).status, 404);

      const swapped = await saveExclusions(["person2@example.test"], first, OTHER_OWNER);
      assert.equal(swapped.status, 200);
      assert.deepEqual((await swapped.json()).excludedEmails, ["person2@example.test"]);
      const swappedOverview = await read("overview");
      assert.equal(swappedOverview.accounts.total, 3);
      assert.equal(swappedOverview.usage.requests, 1);

      const restored = await saveExclusions([], ["person2@example.test"], OTHER_OWNER);
      assert.equal(restored.status, 200);
      assert.deepEqual((await restored.json()).excludedEmails, []);
      const restoredOverview = await read("overview");
      assert.equal(restoredOverview.accounts.total, 4);
      assert.equal(restoredOverview.usage.requests, 1);
      assert.equal((await call("/api/admin/user?subject=person-1", owner)).status, 200);
    });
  } finally {
    await new Promise((done) => server.close(done));
    api.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

