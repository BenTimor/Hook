/**
 * The account-level preferences every product reads, and the personal model
 * endpoints a paid account syncs between its devices.
 *
 * An endpoint is a credential, so these tests also pin the storage rule: the
 * key is ciphertext at rest, it is absent from the metadata route, a free or
 * sync-off account is refused, a clear removes that one everywhere, and a
 * deployment without `HOOK_PROVIDER_SECRET` stores nothing. Every endpoint has
 * its own row and its own stamp, so a device never has to know the whole list
 * to change one entry in it.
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

const APP_TOKEN = "hk_app_provider_token_0123456789abcdef";
const SECOND_TOKEN = "hk_app_provider_two_0123456789abcdefgh";
const FREE_TOKEN = "hk_free_provider_token_0123456789abcdef";
const OTHER_TOKEN = "hk_other_provider_token_0123456789abcdef";
const SECRET = "p".repeat(48);
const API_KEY = "sk-live-0123456789-not-a-real-key";

async function setup(t, overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), "hook-provider-test-"));
  const dbPath = join(directory, "signups.sqlite");
  const app = express();
  const server = createServer(app);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = createPlatform({
    WAITLIST_ORIGIN: origin,
    WAITLIST_DB_PATH: dbPath,
    GOOGLE_CLIENT_ID: "hook-provider.apps.googleusercontent.com",
    GOOGLE_CLIENT_SECRET: "fixture",
    WAITLIST_SESSION_SECRET: "s".repeat(48),
    HOOK_PROVIDER_SECRET: SECRET,
    ...overrides,
  });
  app.use("/api", api.router);

  const db = new DatabaseSync(dbPath);
  for (const [subject, email, plan, cloudSync] of [
    ["provider-a", "a@example.test", "pro", 1],
    ["provider-b", "b@example.test", "pro", 0],
    ["provider-free", "free@example.test", "free", 1],
  ]) {
    db.prepare(
      `INSERT INTO waitlist_signups
         (google_subject, email, waitlist_status, plan, cloud_sync, approved_at)
       VALUES (?, ?, 'approved', ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
    ).run(subject, email, plan, cloudSync);
  }
  for (const [token, subject] of [
    [APP_TOKEN, "provider-a"],
    [SECOND_TOKEN, "provider-a"],
    [FREE_TOKEN, "provider-free"],
    [OTHER_TOKEN, "provider-b"],
  ]) {
    db.prepare(
      `INSERT INTO api_tokens (token_hash, google_subject, label, scope, device_id)
       VALUES (?, ?, 'test', 'app', 'device-one')`,
    ).run(hashToken(token), subject);
  }
  db.close();

  async function request(path, { method = "GET", token = APP_TOKEN, body } = {}) {
    const response = await fetch(`${origin}/api${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json(), headers: response.headers };
  }

  /** The raw rows, so a test can assert what a database leak would contain. */
  function query(sql, ...params) {
    const read = new DatabaseSync(dbPath);
    const value = /^\s*select/i.test(sql)
      ? read.prepare(sql).all(...params)
      : read.prepare(sql).run(...params);
    read.close();
    return value;
  }

  t.after(async () => {
    await new Promise((done) => server.close(done));
    api.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, origin, request, query };
}

/** One endpoint, as the app sends it. An empty `apiKey` keeps the stored one. */
function endpoint(overrides = {}) {
  return {
    baseUrl: "https://api.example.test/v1",
    apiKey: API_KEY,
    model: "gpt-4o-mini",
    ...overrides,
  };
}

function save(id, updatedAt, provider = endpoint()) {
  return { id, updatedAt, provider };
}

test("an endpoint saved on one device reaches another without the key in metadata", async (t) => {
  const { request, query } = await setup(t);
  const saved = await request("/provider", {
    method: "PUT",
    body: save("groq", 1000, endpoint({ baseUrl: " https://api.example.test/v1/ " })),
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.provider.id, "groq");
  assert.equal(saved.body.provider.baseUrl, "https://api.example.test/v1");
  assert.equal(saved.body.provider.model, "gpt-4o-mini");
  assert.equal(saved.body.provider.hasKey, true);

  // The other device sees what it needs and never the secret itself.
  const meta = await request("/provider", { token: SECOND_TOKEN });
  assert.equal(meta.status, 200);
  assert.equal(meta.headers.get("cache-control"), "no-store");
  assert.equal(meta.body.providers.length, 1);
  assert.equal(meta.body.providers[0].id, "groq");
  assert.equal(meta.body.providers[0].baseUrl, "https://api.example.test/v1");
  assert.equal(meta.body.providers[0].hasKey, true);
  assert.equal(meta.body.providers[0].apiKey, undefined);
  assert.equal(meta.body.updatedAt, 1000);
  assert.ok(!JSON.stringify(meta.body).includes(API_KEY));

  const secret = await request("/provider/secret", { token: SECOND_TOKEN });
  assert.equal(secret.status, 200);
  assert.equal(secret.headers.get("cache-control"), "no-store");
  assert.equal(secret.body.providers[0].id, "groq");
  assert.equal(secret.body.providers[0].apiKey, API_KEY);

  // At rest the key is ciphertext, and no column carries it.
  const [row] = query("SELECT * FROM account_providers");
  assert.ok(row.key_cipher);
  assert.notEqual(row.key_cipher, API_KEY);
  for (const column of Object.values(row)) {
    assert.ok(!String(column).includes(API_KEY), "no column may hold the key");
  }

  // Editing the endpoint without the key keeps the stored one, which is what a
  // window that never reads the secret back sends.
  const edited = await request("/provider", {
    method: "PUT",
    body: save("groq", 2000, endpoint({ apiKey: "", model: "gpt-4o" })),
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.provider.model, "gpt-4o");
  const kept = await request("/provider/secret");
  assert.equal(kept.body.providers[0].apiKey, API_KEY);
});

test("every endpoint an account has is kept, each with its own stamp", async (t) => {
  const { request, query } = await setup(t);
  const first = await request("/provider", {
    method: "PUT",
    body: save("groq", 1000, endpoint({ name: "Groq", models: ["llama-3.3-70b", "qwen-2.5"] })),
  });
  assert.equal(first.body.provider.name, "Groq");
  assert.deepEqual(first.body.provider.models, ["llama-3.3-70b", "qwen-2.5"]);

  await request("/provider", {
    method: "PUT",
    body: save(
      "openrouter",
      2000,
      endpoint({ baseUrl: "https://openrouter.example.test/v1", model: "glm-5.1" }),
    ),
  });

  // Two rows, both readable, sorted by id so two devices list them alike.
  const list = await request("/provider");
  assert.deepEqual(
    list.body.providers.map((entry) => entry.id),
    ["groq", "openrouter"],
  );
  assert.equal(list.body.updatedAt, 2000);
  assert.deepEqual(
    (await request("/provider/secret")).body.providers.map((entry) => entry.apiKey),
    [API_KEY, API_KEY],
  );
  assert.equal(query("SELECT * FROM account_providers").length, 2);

  // Editing one does not need to know about the other, and an older push for
  // the other one still loses on its own stamp.
  const edited = await request("/provider", {
    method: "PUT",
    body: save("groq", 3000, endpoint({ apiKey: "", model: "llama-3.3-70b" })),
  });
  assert.equal(edited.body.provider.model, "llama-3.3-70b");
  const stale = await request("/provider", {
    method: "PUT",
    body: save("openrouter", 1500, endpoint({ apiKey: "sk-old", model: "old" })),
  });
  assert.equal(stale.body.unchanged, true);
  assert.equal(stale.body.provider.model, "glm-5.1");

  // Clearing one leaves the other alone, and leaves a tombstone the other
  // devices can see — an absence could not tell them it was deleted.
  const cleared = await request("/provider", {
    method: "PUT",
    body: { id: "groq", updatedAt: 4000, provider: null },
  });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.provider.deleted, true);
  const after = await request("/provider");
  assert.deepEqual(
    after.body.providers.map((entry) => [entry.id, entry.deleted]),
    [["groq", true], ["openrouter", false]],
  );
  assert.deepEqual(
    (await request("/provider/secret")).body.providers.map((entry) => entry.id),
    ["openrouter"],
  );
  const tombstone = query("SELECT * FROM account_providers WHERE provider_id = 'groq'")[0];
  assert.equal(tombstone.deleted, 1);
  assert.equal(tombstone.key_cipher, "");
  assert.equal(tombstone.base_url, "");
});

test("the endpoint follows the sync switch, whatever the plan label says", async (t) => {
  const { request } = await setup(t);
  // A free-plan account may read and write its endpoint: the key is its own
  // credential and syncing it is what makes a second machine useful.
  assert.equal((await request("/provider", { token: FREE_TOKEN })).status, 200);

  // Only the switch can refuse it, and it refuses for every account.
  const read = await request("/provider", { token: OTHER_TOKEN });
  assert.equal(read.status, 403);
  assert.equal(read.body.error.code, "sync_disabled");
  const write = await request("/provider", {
    method: "PUT",
    token: OTHER_TOKEN,
    body: save("groq", 1000),
  });
  assert.equal(write.status, 403);
  const secret = await request("/provider/secret", { token: OTHER_TOKEN });
  assert.equal(secret.status, 403);
});

test("an older push loses, and a clear reaches every device", async (t) => {
  const { request, query } = await setup(t);
  assert.equal(
    (await request("/provider", { method: "PUT", body: save("groq", 2000, endpoint({ model: "newest" })) })).status,
    200,
  );

  const stale = await request("/provider", {
    method: "PUT",
    token: SECOND_TOKEN,
    body: save("groq", 1000, endpoint({ apiKey: "sk-old", model: "old" })),
  });
  assert.equal(stale.status, 200);
  assert.equal(stale.body.unchanged, true);
  assert.equal(stale.body.provider.model, "newest");

  const cleared = await request("/provider", {
    method: "PUT",
    token: SECOND_TOKEN,
    body: { id: "groq", updatedAt: 3000, provider: null },
  });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.provider.deleted, true);
  assert.equal((await request("/provider")).body.providers[0].deleted, true);
  assert.deepEqual((await request("/provider/secret")).body.providers, []);

  // A device that had not seen the clear cannot resurrect the old endpoint.
  const resurrect = await request("/provider", { method: "PUT", body: save("groq", 2500) });
  assert.equal(resurrect.body.unchanged, true);
  assert.equal(resurrect.body.provider.deleted, true);
  assert.deepEqual((await request("/provider/secret")).body.providers, []);
  assert.equal(query("SELECT * FROM account_providers WHERE deleted = 0").length, 0);
});

test("a ciphertext copied to another account cannot be read", async (t) => {
  const { request, query } = await setup(t);
  await request("/provider", { method: "PUT", body: save("groq", 1000) });
  const [row] = query("SELECT * FROM account_providers");

  // The subject is the GCM additional data, so a row moved between accounts is
  // exactly what this produces. Give the other account sync so the route runs.
  query("UPDATE waitlist_signups SET cloud_sync = 1 WHERE google_subject = 'provider-b'");
  query(
    `INSERT INTO account_providers
       (google_subject, provider_id, name, base_url, model, models,
        key_cipher, key_iv, key_tag, updated_at, deleted)
     VALUES ('provider-b', 'groq', '', ?, ?, '[]', ?, ?, ?, 1000, 0)`,
    row.base_url,
    row.model,
    row.key_cipher,
    row.key_iv,
    row.key_tag,
  );

  const stolen = await request("/provider/secret", { token: OTHER_TOKEN });
  assert.equal(stolen.status, 503);
  assert.equal(stolen.body.error.code, "provider_unreadable");
  assert.ok(!JSON.stringify(stolen.body).includes(API_KEY));
});

test("without a deployment secret the service refuses to store a key", async (t) => {
  const { request, query } = await setup(t, { HOOK_PROVIDER_SECRET: "" });
  const refused = await request("/provider", { method: "PUT", body: save("groq", 1000) });
  assert.equal(refused.status, 503);
  assert.equal(refused.body.error.code, "provider_sync_unavailable");
  assert.equal(query("SELECT * FROM account_providers").length, 0);
});

test("a body that forgets the provider does not count as a clear", async (t) => {
  const { request } = await setup(t);
  await request("/provider", { method: "PUT", body: save("groq", 1000) });
  const bad = await request("/provider", { method: "PUT", body: { id: "groq", updatedAt: 2000 } });
  assert.equal(bad.status, 400);
  // The stored endpoint is untouched, so a malformed request cannot delete a key.
  const kept = await request("/provider");
  assert.equal(kept.body.providers[0].model, "gpt-4o-mini");
  assert.equal(kept.body.updatedAt, 1000);

  // A body with no id names nothing, so it cannot be stored either.
  const nameless = await request("/provider", {
    method: "PUT",
    body: { updatedAt: 3000, provider: endpoint() },
  });
  assert.equal(nameless.status, 400);
  assert.equal(nameless.body.error.code, "invalid_id");
});

test("an endpoint from before the list existed is carried over", async (t) => {
  const { directory, request, query } = await setup(t);
  // What a database from before this change holds: one row per account.
  query(
    `INSERT INTO account_provider
       (google_subject, base_url, model, key_cipher, key_iv, key_tag, updated_at, deleted)
     VALUES ('provider-a', 'https://old.example.test/v1', 'old-model', 'c', 'i', 't', 700, 0)`,
  );
  // The migration runs when the database is opened, which is what a restart is.
  const reopened = createPlatform({
    WAITLIST_DB_PATH: join(directory, "signups.sqlite"),
    GOOGLE_CLIENT_ID: "hook-provider.apps.googleusercontent.com",
    GOOGLE_CLIENT_SECRET: "fixture",
    WAITLIST_SESSION_SECRET: "s".repeat(48),
    HOOK_PROVIDER_SECRET: SECRET,
  });
  const carried = reopened.db
    .prepare("SELECT * FROM account_providers WHERE google_subject = 'provider-a'")
    .all();
  assert.equal(carried.length, 1);
  // The id that device already used for it, so a chat naming it keeps working.
  assert.equal(carried[0].provider_id, "custom");
  assert.equal(carried[0].base_url, "https://old.example.test/v1");
  assert.equal(carried[0].updated_at, 700);

  // It is read through the routes like any other entry.
  const list = await request("/provider");
  assert.equal(list.body.providers[0].id, "custom");
  // Closed here rather than in an after hook: the file cannot be removed while
  // a second connection has it open.
  reopened.close();
});

test("advanced mode and cloud sync are both account preferences", async (t) => {
  const { request } = await setup(t);

  // A display preference is a boolean, not content: the phone must be able to
  // follow the desktop.
  const free = await request("/auth/preferences", {
    method: "POST",
    token: FREE_TOKEN,
    body: { advancedMode: true },
  });
  assert.equal(free.status, 200);
  assert.equal(free.body.user.advancedMode, true);
  assert.equal(free.body.user.cloudSync, true);

  const me = await request("/auth/me", { token: FREE_TOKEN });
  assert.equal(me.status, 200);
  assert.equal(me.body.user.advancedMode, true);

  const off = await request("/auth/preferences", {
    method: "POST",
    token: FREE_TOKEN,
    body: { advancedMode: false },
  });
  assert.equal(off.body.user.advancedMode, false);

  // The sync switch is a choice about the account's own data, not a thing that
  // is sold: every account may turn it off, and the endpoint route follows it.
  const paidOnly = await request("/auth/preferences", {
    method: "POST",
    token: FREE_TOKEN,
    body: { cloudSync: false },
  });
  assert.equal(paidOnly.status, 200);
  assert.equal(paidOnly.body.user.cloudSync, false);

  const provider = await request("/provider", { token: FREE_TOKEN });
  assert.equal(provider.status, 403);
  assert.equal(provider.body.error.code, "sync_disabled");

  // And a paid account may flip it back on.
  const paid = await request("/auth/preferences", {
    method: "POST",
    body: { cloudSync: true },
  });
  assert.equal(paid.status, 200);
  assert.equal(paid.body.user.cloudSync, true);

  // The body is validated rather than half-applied.
  for (const body of [{}, { advancedMode: "yes" }, { unknown: true }]) {
    const bad = await request("/auth/preferences", { method: "POST", body });
    assert.equal(bad.status, 400);
  }
});

test("an account that never set advanced mode reports null", async (t) => {
  const { request } = await setup(t);
  const me = await request("/auth/me");
  assert.equal(me.status, 200);
  assert.equal(me.body.user.advancedMode, null);
  // The same for the compaction preferences: a device that predates them keeps
  // its own answer until one of the account's devices sets one.
  assert.equal(me.body.user.compactAuto, null);
  assert.equal(me.body.user.compactAt, null);
  assert.equal(me.body.user.compactSelf, null);
});

test("compaction preferences travel with the account", async (t) => {
  const { request } = await setup(t);

  // How a conversation is folded is a preference about work, not content, so a
  // phone and a computer fold the same conversation the same way.
  const set = await request("/auth/preferences", {
    method: "POST",
    token: FREE_TOKEN,
    body: { compactAuto: true, compactAt: 70, compactSelf: true },
  });
  assert.equal(set.status, 200);
  assert.equal(set.body.user.compactAuto, true);
  assert.equal(set.body.user.compactAt, 70);
  assert.equal(set.body.user.compactSelf, true);

  const me = await request("/auth/me", { token: FREE_TOKEN });
  assert.equal(me.body.user.compactAuto, true);
  assert.equal(me.body.user.compactAt, 70);
  assert.equal(me.body.user.compactSelf, true);

  // Auto-compaction off, self-compaction still on: the three are independent.
  const partial = await request("/auth/preferences", {
    method: "POST",
    token: FREE_TOKEN,
    body: { compactAuto: false },
  });
  assert.equal(partial.body.user.compactAuto, false);
  assert.equal(partial.body.user.compactAt, 70);
  assert.equal(partial.body.user.compactSelf, true);

  // `null` clears the account's answer rather than storing "off".
  const cleared = await request("/auth/preferences", {
    method: "POST",
    token: FREE_TOKEN,
    body: { compactAt: null, compactAuto: null, compactSelf: null },
  });
  assert.equal(cleared.body.user.compactAuto, null);
  assert.equal(cleared.body.user.compactAt, null);
  assert.equal(cleared.body.user.compactSelf, null);

  // A percentage outside the range the slider offers is refused, not clamped.
  for (const body of [
    { compactAt: 10 },
    { compactAt: 100 },
    { compactAt: 62.5 },
    { compactAt: "70" },
    { compactAuto: "yes" },
    { compactSelf: 1 },
  ]) {
    const bad = await request("/auth/preferences", { method: "POST", body });
    assert.equal(bad.status, 400, JSON.stringify(body));
  }
});
