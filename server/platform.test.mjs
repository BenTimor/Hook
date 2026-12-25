import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import express from "express";
import { balanceMicros, grant } from "./credits.mjs";
import { corsForWeb, webOrigins } from "./cors.mjs";
import { createProxyRouter } from "./deepseek.mjs";
import { createPlatform } from "./platform.mjs";
import { opencodeSession } from "./providers.mjs";
import { hashToken } from "./tokens.mjs";

const secret = "hook-platform-test-secret-with-at-least-32-characters";
const clientId = "hook-platform.apps.googleusercontent.com";

// What the phone's account sheet would hand back. The verifier below looks a
// token up here instead of asking Google; ids must be long enough to pass the
// endpoint's shape check on the raw token.
const googleToken = (name) => `${name}.${"x".repeat(140)}`;
const googleAccounts = new Map([
  [
    googleToken("approved"),
    { sub: "approved-1", email: "approved@example.test", email_verified: true },
  ],
  [
    googleToken("revoked"),
    { sub: "revoked-1", email: "revoked@example.test", email_verified: true },
  ],
  [
    googleToken("unverified"),
    { sub: "approved-1", email: "approved@example.test", email_verified: false },
  ],
  [
    googleToken("stranger"),
    {
      sub: "nobody-1",
      email: "nobody@example.test",
      email_verified: true,
      name: "Nobody Yet",
    },
  ],
]);

function receiptFor(subject) {
  const payload = Buffer.from(
    JSON.stringify({ joined: true, subject, expires: Date.now() + 60_000 }),
  ).toString("base64url");
  const signature = createHmac("sha256", secret)
    .update(payload)
    .digest("base64url");
  return `hook_joined=${payload}.${signature}`;
}

test("approved users can sign in a device, use the proxy, see usage, download and be revoked", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "hook-platform-test-"));
  const dbPath = join(directory, "signups.sqlite");
  const releases = join(directory, "releases");
  mkdirSync(releases, { recursive: true });
  writeFileSync(join(releases, "Hook-setup.exe"), Buffer.from("fake-installer"));
  writeFileSync(
    join(directory, "release.config.json"),
    JSON.stringify({
      minimumVersion: "1.0.0",
      store: {
        productId: "9NX9J93HP25M",
        latest: "1.2.3",
        minimumVersion: "1.0.0",
      },
    }),
  );
  writeFileSync(
    join(releases, "latest.json"),
    JSON.stringify({
      version: "1.2.3",
      commit: "abc1234",
      builtAt: "2026-01-01T00:00:00.000Z",
      sha256: "f".repeat(64),
      size: 14,
    }),
  );

  const upstreamApp = express();
  upstreamApp.use(express.json({ limit: "1mb" }));
  let sawUpstream = null;
  let sawUpstreamHeaders = null;
  let sawSearch = null;
  let upstreamMode = "stream";
  upstreamApp.post("/v1/tools/search", (req, res) => {
    sawSearch = req.body;
    res.json({
      results: [
        {
          title: "Hook docs",
          url: "https://example.com/hook",
          snippet: "Hook is a desktop AI chat app.",
          summary: "Hook connects chat and coding agents to an approved model relay.",
          site_name: "Example",
          date: "2026-11-15T00:00:00+00:00",
          authority: 3,
          rerank_score: 2.4,
        },
      ],
    });
  });
  upstreamApp.post("/chat/completions", (req, res) => {
    sawUpstream = req.body;
    sawUpstreamHeaders = req.headers;
    if (upstreamMode === "auth") {
      res.status(401).json({ error: { message: "invalid upstream key" } });
      return;
    }
    res.status(200);
    res.set({
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
    });
    res.write(
      `data: ${JSON.stringify({ choices: [{ delta: { content: "Hello" } }] })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({ choices: [{ delta: { content: " world" } }] })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: {}, finish_reason: "stop" }],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 7,
          prompt_cache_hit_tokens: 80,
          prompt_cache_miss_tokens: 20,
          completion_tokens_details: { reasoning_tokens: 2 },
        },
      })}\n\n`,
    );
    res.write("data: [DONE]\n\n");
    res.end();
  });
  const upstream = createServer(upstreamApp);
  await new Promise((done) => upstream.listen(0, "127.0.0.1", done));
  const upstreamPort = upstream.address().port;

  const app = express();
  const server = createServer(app);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${server.address().port}`;

  const api = createPlatform(
    {
      WAITLIST_ORIGIN: origin,
      WAITLIST_DB_PATH: dbPath,
      GOOGLE_CLIENT_ID: clientId,
      GOOGLE_CLIENT_SECRET: "fixture",
      WAITLIST_SESSION_SECRET: secret,
      DEEPSEEK_BASE_URL: `http://127.0.0.1:${upstreamPort}`,
      DEEPSEEK_API_KEY: "upstream-secret",
      DEEPSEEK_MODEL: "deepseek-flash",
      // Each catalogue provider names its vendor's key, so the picker offers one
      // group per credential this deployment holds. Both are set here.
      OPENCODE_API_KEY: "opencode-secret",
      OPENCODE_GO_API_KEY: "opencode-go-secret",
      // What an OpenCode Go deployment sets; the upstream routes by this header
      // and answers 400 MissingSessionID without it.
      DEEPSEEK_SESSION_HEADER: "x-opencode-session",
      HOOK_MODEL_ID: "hook",
      DOWNLOAD_DIR: releases,
      RELEASE_CONFIG: join(directory, "release.config.json"),
    },
    {
      // Checking a real ID token means fetching Google's certificates; the
      // suite never leaves the machine, so the verifier is a lookup table.
      verifyGoogle: async (idToken, audience) => {
        assert.equal(audience, clientId);
        const account = googleAccounts.get(idToken);
        if (!account) throw new Error("invalid token");
        return account;
      },
    },
  );
  app.use("/api", api.router);

  const db = new DatabaseSync(dbPath);
  db.prepare(
    `INSERT INTO waitlist_signups
       (google_subject, email, name, waitlist_status, plan, approved_at)
     VALUES (?, ?, ?, 'approved', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
  ).run("approved-1", "approved@example.test", "Approved Person", "pro");
  // A free account: the same sign-in, a different entitlement.
  db.prepare(
    `INSERT INTO waitlist_signups
       (google_subject, email, name, waitlist_status, plan, approved_at)
     VALUES (?, ?, ?, 'approved', 'free', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
  ).run("free-1", "free@example.test", "Free Person");
  const freeToken = "hk_free_test_token_0123456789abcdefghij";
  db.prepare(
    `INSERT INTO api_tokens (token_hash, google_subject, label, scope, device_id)
     VALUES (?, 'free-1', 'test', 'app', 'device-free')`,
  ).run(hashToken(freeToken));
  // An account an admin turned off. Signing up approves an account, so a
  // revocation is the one status that keeps someone out.
  db.prepare(
    `INSERT INTO waitlist_signups
       (google_subject, email, name, waitlist_status)
     VALUES (?, ?, ?, 'revoked')`,
  ).run("revoked-1", "revoked@example.test", "Revoked Person");

  const approvedCookie = receiptFor("approved-1");
  const revokedCookie = receiptFor("revoked-1");

  async function request(path, { method = "GET", body, cookie, token, headers = {} } = {}) {
    return fetch(`${origin}/api${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(cookie ? { cookie } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function startDevice() {
    const response = await request("/auth/device/start", { method: "POST", body: {} });
    assert.equal(response.status, 200);
    return response.json();
  }

  try {
    await t.test("a revoked account cannot approve a device", async () => {
      const device = await startDevice();
      const response = await request("/auth/device/approve", {
        method: "POST",
        cookie: revokedCookie,
        headers: { origin },
        body: { userCode: device.userCode },
      });
      assert.equal(response.status, 403);
      assert.equal((await response.json()).error, "not_approved");
      const polled = await request("/auth/device/poll", {
        method: "POST",
        body: { deviceCode: device.deviceCode },
      });
      assert.equal((await polled.json()).status, "pending");
    });

    const device = await startDevice();
    await t.test("start returns a short code and a browser URL that carries it", () => {
      assert.match(device.userCode, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      assert.match(device.deviceCode, /^[A-Za-z0-9_-]{40,}$/);
      const url = new URL(device.verificationUrl);
      assert.equal(url.origin, origin);
      assert.equal(url.pathname, "/authorize");
      assert.equal(url.searchParams.get("code"), device.userCode);
      assert.equal(device.interval, 2);
    });

    await t.test("poll stays pending until the signed-in user approves", async () => {
      const pending = await request("/auth/device/poll", {
        method: "POST",
        body: { deviceCode: device.deviceCode },
      });
      assert.deepEqual(await pending.json(), { status: "pending" });

      const approved = await request("/auth/device/approve", {
        method: "POST",
        cookie: approvedCookie,
        headers: { origin },
        body: { userCode: device.userCode.toLowerCase() },
      });
      assert.equal(approved.status, 200);
      assert.equal((await approved.json()).approved, true);
    });

    let token = "";
    await t.test("the app receives one token, and that token identifies the user", async () => {      const polled = await request("/auth/device/poll", {
        method: "POST",
        body: { deviceCode: device.deviceCode },
      });
      const payload = await polled.json();
      assert.equal(payload.status, "approved");
      assert.match(payload.token, /^hk_[A-Za-z0-9_-]{40,}$/);
      assert.equal(payload.user.email, "approved@example.test");
      token = payload.token;

      const again = await request("/auth/device/poll", {
        method: "POST",
        body: { deviceCode: device.deviceCode },
      });
      assert.deepEqual(await again.json(), { status: "claimed" });

      const me = await request("/auth/me", { token });
      const mePayload = await me.json();
      assert.equal(mePayload.authenticated, true);
      assert.equal(mePayload.user.subject, "approved-1");
      assert.equal(mePayload.user.plan, "pro");
      assert.equal(mePayload.user.cloudSync, true);
      // No account has a message quota to draw: there is no free window.
      assert.equal(mePayload.quota, undefined);
    });

    await t.test("a revoked account has no plan", () => {
      // Revoking is not a downgrade: the row keeps no entitlement at all.
      const revoked = db
        .prepare("SELECT plan FROM waitlist_signups WHERE google_subject = 'revoked-1'")
        .get();
      assert.equal(revoked.plan, null);
    });

    await t.test("a phone asks which Google client to use, without a session", async () => {
      const response = await request("/auth/config");
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { googleClientId: clientId });
    });

    await t.test("a native Google token signs an approved account in", async () => {
      const response = await request("/auth/google", {
        method: "POST",
        body: { idToken: googleToken("approved") },
      });
      assert.equal(response.status, 200);
      const payload = await response.json();
      assert.match(payload.token, /^hk_[A-Za-z0-9_-]{40,}$/);
      assert.equal(payload.user.email, "approved@example.test");

      // The same token the device flow would have produced: the rest of the
      // API cannot tell which door the account came in by.
      const me = await request("/auth/me", { token: payload.token });
      assert.equal(me.status, 200);
      const row = db
        .prepare(
          "SELECT label, scope FROM api_tokens WHERE google_subject = ? ORDER BY rowid DESC LIMIT 1",
        )
        .get("approved-1");
      assert.equal(row.label, "Hook mobile");
      assert.equal(row.scope, "app");
    });

    await t.test("native sign-in creates an approved free account on first sight", async () => {
      const response = await request("/auth/google", {
        method: "POST",
        body: { idToken: googleToken("stranger") },
      });
      assert.equal(response.status, 200);
      const payload = await response.json();
      assert.match(payload.token, /^hk_[A-Za-z0-9_-]{40,}$/);
      assert.equal(payload.user.subject, "nobody-1");
      assert.equal(payload.user.email, "nobody@example.test");
      assert.equal(payload.user.name, "Nobody Yet");
      assert.equal(payload.user.plan, "free");
      assert.equal(payload.user.cloudSync, true);

      const row = db
        .prepare("SELECT * FROM waitlist_signups WHERE google_subject = 'nobody-1'")
        .get();
      assert.equal(row.waitlist_status, "approved");
      assert.equal(row.plan, "free");
      assert.ok(row.approved_at);
      assert.equal(
        db
          .prepare(
            "SELECT COUNT(*) AS total FROM waitlist_signups WHERE google_subject = 'nobody-1'",
          )
          .get().total,
        1,
      );

      const me = await request("/auth/me", { token: payload.token });
      assert.equal(me.status, 200);
      assert.equal((await me.json()).user.email, "nobody@example.test");

      // Signing in again updates the same row instead of creating a second one.
      const again = await request("/auth/google", {
        method: "POST",
        body: { idToken: googleToken("stranger") },
      });
      assert.equal(again.status, 200);
      assert.equal(
        db
          .prepare(
            "SELECT COUNT(*) AS total FROM waitlist_signups WHERE google_subject = 'nobody-1'",
          )
          .get().total,
        1,
      );
    });

    await t.test("native sign-in refuses a revoked account and an unverified address", async () => {
      const revoked = await request("/auth/google", {
        method: "POST",
        body: { idToken: googleToken("revoked") },
      });
      assert.equal(revoked.status, 403);
      assert.equal((await revoked.json()).error, "not_approved");
      assert.equal(
        db
          .prepare(
            "SELECT waitlist_status FROM waitlist_signups WHERE google_subject = 'revoked-1'",
          )
          .get().waitlist_status,
        "revoked",
      );

      // Google said the address was not verified: no account, whatever the row.
      const unverified = await request("/auth/google", {
        method: "POST",
        body: { idToken: googleToken("unverified") },
      });
      assert.equal(unverified.status, 401);

      const forged = await request("/auth/google", {
        method: "POST",
        body: { idToken: googleToken("forged") },
      });
      assert.equal(forged.status, 401);
      assert.equal((await forged.json()).error, "invalid_token");
    });

    await t.test("native sign-in rejects a token that is not a token", async () => {
      const short = await request("/auth/google", {
        method: "POST",
        body: { idToken: "x" },
      });
      assert.equal(short.status, 400);
      const missing = await request("/auth/google", { method: "POST", body: {} });
      assert.equal(missing.status, 400);
    });

    await t.test("the models endpoint lists the priced models, by ref", async () => {
      const response = await request("/v1/models", { token });
      assert.equal(response.status, 200);
      const payload = await response.json();
      // A model is named `provider/model`: the app sends that ref back, and a
      // model with no published price is not in the list at all.
      assert.equal(payload.data[0].id, "deepseek/deepseek-flash");
      assert.deepEqual(payload.data[0].input_modalities, ["text", "image"]);
      assert.ok(payload.data.every((card) => card.id.includes("/")));
      // Asking for one gets that one, which is what the app does at startup.
      const one = await request("/v1/models?model=opencode/glm-5.1", { token });
      const cards = await one.json();
      assert.equal(cards.data.length, 1);
      assert.equal(cards.data[0].id, "opencode/glm-5.1");
      // A model the catalogue cannot price is not offered.
      const none = await request("/v1/models?model=opencode/not-priced", { token });
      assert.equal((await none.json()).data.length, 0);
    });

    await t.test("the web search tool uses DeepSeek's standalone search API", async () => {
      const response = await request("/v1/search", {
        method: "POST",
        token,
        body: { query: "Hook desktop app", count: 3 },
        headers: {
          "x-hook-surface": "coding",
          "x-hook-chat-id": "chat_1",
          "x-hook-agent-id": "ag_1",
        },
      });
      assert.equal(response.status, 200);
      const payload = await response.json();
      assert.equal(payload.query, "Hook desktop app");
      assert.equal(payload.results[0].title, "Hook docs");
      assert.equal(sawSearch.query, "Hook desktop app");
      assert.equal(sawSearch.count, 3);
    });

    await t.test("a request is charged against the prepaid balance", async () => {
      // Metering is a deployment switch: on, a request must be paid for before
      // it runs and charged after. The ledger is the only record of it.
      process.env.HOOK_CREDITS = "enforce";
      try {
        grant(db, "approved-1", 5_000_000, { note: "test" });
        const before = balanceMicros(db, "approved-1");
        const response = await request("/v1/chat/completions", {
          method: "POST",
          token,
          body: {
            model: "deepseek/deepseek-flash",
            messages: [{ role: "user", content: "hello" }],
            stream: true,
          },
        });
        assert.equal(response.status, 200);
        await response.text();
        const after = balanceMicros(db, "approved-1");
        assert.ok(after < before, "the request cost credits");
        const row = db
          .prepare(
            "SELECT * FROM credit_ledger WHERE google_subject = 'approved-1' AND kind = 'usage' ORDER BY id DESC LIMIT 1",
          )
          .get();
        assert.equal(row.model, "deepseek-flash");
        assert.equal(row.provider, "deepseek");

        // A balance that cannot cover the prompt plus the model's whole output
        // ceiling refuses the request before it is sent.
        db.prepare("DELETE FROM credit_ledger WHERE google_subject = 'approved-1'").run();
        const refused = await request("/v1/chat/completions", {
          method: "POST",
          token,
          body: {
            model: "deepseek/deepseek-flash",
            messages: [{ role: "user", content: "hello" }],
          },
        });
        assert.equal(refused.status, 402);
        assert.equal((await refused.json()).error.code, "insufficient_credits");
      } finally {
        delete process.env.HOOK_CREDITS;
      }
    });

    await t.test("the deployment's own model is served on credits, not refused", async () => {
      // `DEEPSEEK_MODEL` names the id the gateway speaks (`deepseek-v4.1-flash`
      // on OpenCode Go), not the ref the catalogue addresses it by. Resolving it
      // any narrower made `HOOK_CREDITS=enforce` answer the default model — what
      // every client gets when it names no model — with `model_not_priced`, for
      // every account, including one with a balance. A deployment enforcing
      // metering has to be able to charge for the model it serves.
      const own = express();
      own.use(
        "/api/v1",
        createProxyRouter({
          env: {
            DEEPSEEK_BASE_URL: `http://127.0.0.1:${upstreamPort}`,
            DEEPSEEK_API_KEY: "upstream-secret",
            DEEPSEEK_MODEL: "deepseek-v4.1-flash",
            // The gateway's own key: the row this model belongs to names it, and
            // the default route has to use that one rather than the DeepSeek
            // key that happens to sit in `DEEPSEEK_API_KEY`.
            OPENCODE_GO_API_KEY: "opencode-go-secret",
            HOOK_MODEL_ID: "hook",
          },
          db,
        }),
      );
      const ownServer = createServer(own);
      await new Promise((done) => ownServer.listen(0, "127.0.0.1", done));
      process.env.HOOK_CREDITS = "enforce";
      try {
        grant(db, "approved-1", 5_000_000, { note: "test" });
        const before = balanceMicros(db, "approved-1");
        const response = await fetch(
          `http://127.0.0.1:${ownServer.address().port}/api/v1/chat/completions`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${token}`,
            },
            // No model at all: the app's own default, which is what a window
            // that never opened the picker sends.
            body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
          },
        );
        assert.equal(response.status, 200);
        await response.text();
        assert.equal(sawUpstream.model, "deepseek-v4.1-flash");
        assert.equal(
          sawUpstreamHeaders.authorization,
          "Bearer opencode-go-secret",
          "the own route uses its provider's key, not the DeepSeek one",
        );
        const row = db
          .prepare(
            "SELECT * FROM credit_ledger WHERE google_subject = 'approved-1' AND kind = 'usage' ORDER BY id DESC LIMIT 1",
          )
          .get();
        assert.equal(row.provider, "opencode-go");
        assert.equal(row.model, "deepseek-v4.1-flash");
        assert.ok(balanceMicros(db, "approved-1") < before);
      } finally {
        delete process.env.HOOK_CREDITS;
        await new Promise((done) => ownServer.close(done));
      }
    });

    await t.test("a non-streaming request sends no stream_options", async () => {
      // DeepSeek answers `stream_options should be set along with stream = true`,
      // so the usage flag belongs to a stream only. The client's own copy is
      // dropped too, not just the one the proxy would add.
      const response = await request("/v1/chat/completions", {
        method: "POST",
        token,
        body: {
          model: "deepseek/deepseek-flash",
          messages: [{ role: "user", content: "hello" }],
          stream: false,
          stream_options: { include_usage: true },
        },
      });
      assert.equal(response.status, 200);
      await response.text();
      assert.equal(sawUpstream.stream, false);
      assert.equal(sawUpstream.stream_options, undefined);
    });

    await t.test("the proxy routes an upstream call by the conversation's id", async () => {
      const response = await request("/v1/chat/completions", {
        method: "POST",
        token,
        body: { messages: [{ role: "user", content: "hello" }] },
        headers: {
          "x-hook-chat-id": "chat_routed",
          "x-hook-agent-id": "ag_1",
        },
      });
      assert.equal(response.status, 200);
      // The chat wins over the agent: one gateway session per conversation, or
      // the upstream loses its routing and its prompt cache. The value is the
      // derived one the clients send directly (`opencode_session` in
      // `crates/hook-engine/src/request.rs`), so a chat is one session whether it
      // was served from credits or from a personal key — and the raw chat id
      // does not reach the provider.
      assert.equal(
        sawUpstreamHeaders["x-opencode-session"],
        opencodeSession("chat_routed"),
      );
      assert.ok(!sawUpstreamHeaders["x-opencode-session"].includes("chat_routed"));
      await response.text();
    });

    await t.test("the proxy relays the stream and records per-chat/agent usage", async () => {
      const response = await request("/v1/chat/completions", {
        method: "POST",
        token,
        body: {
          // A ref from the catalogue: the proxy routes it to the gateway that
          // serves it, and bills the request at that model's price.
          model: "deepseek/deepseek-flash",
          messages: [{ role: "user", content: "hello" }],
          stream: true,
        },
        headers: {
          "x-hook-chat-id": "chat_1",
          "x-hook-agent-id": "ag_1",
          "x-hook-surface": "coding",
        },
      });
      assert.equal(response.status, 200);
      const text = await response.text();
      assert.match(text, /Hello/);
      assert.match(text, /world/);
      assert.match(text, /"prompt_cache_hit_tokens":80/);

      assert.equal(sawUpstream.model, "deepseek-flash");
      assert.equal(sawUpstream.stream, true);
      assert.equal(sawUpstream.stream_options.include_usage, true);

      const usage = db
        .prepare(
          `SELECT * FROM usage_events
           WHERE google_subject = 'approved-1' ORDER BY id DESC LIMIT 1`,
        )
        .get();
      assert.equal(usage.chat_id, "chat_1");
      assert.equal(usage.agent_id, "ag_1");
      assert.equal(usage.surface, "coding");
      assert.equal(usage.prompt_tokens, 100);
      assert.equal(usage.completion_tokens, 7);
      assert.equal(usage.cache_hit_tokens, 80);
      assert.equal(usage.cache_miss_tokens, 20);
      assert.equal(usage.reasoning_tokens, 2);
      assert.equal(usage.status, 200);
    });

    await t.test("a free-plan account is served like any other", async () => {
      // The plan is a label. Nothing is metered by it: the proxy counts
      // nothing here, and 100 previous messages do not stop the next one.
      const seed = db.prepare(
        `INSERT INTO usage_events (google_subject, surface, status, message_id, plan)
         VALUES ('free-1', 'chat', 200, ?, 'free')`,
      );
      for (let i = 0; i < 100; i += 1) seed.run(`free-message-${i}`);

      const metered = await request("/v1/chat/completions", {
        method: "POST",
        token: freeToken,
        body: { messages: [{ role: "user", content: "hi" }] },
      });
      assert.equal(metered.status, 200);
      await metered.text();

      // A coding surface is a model request like any other: the model has to
      // be paid for, and that is the balance's job, not the label's.
      const coding = await request("/v1/chat/completions", {
        method: "POST",
        token: freeToken,
        body: { messages: [{ role: "user", content: "hi" }] },
        headers: { "x-hook-surface": "coding" },
      });
      assert.equal(coding.status, 200);
      await coding.text();

      const sync = await request("/sync/status", { token: freeToken });
      assert.equal(sync.status, 200);

      // Search is not a conversation and is not metered.
      const search = await request("/v1/search", {
        method: "POST",
        token: freeToken,
        body: { query: "hook" },
      });
      assert.equal(search.status, 200);

      const view = await (await request("/auth/me", { token: freeToken })).json();
      assert.equal(view.user.plan, "free");
      assert.equal(view.quota, undefined);

      // A free-plan account may turn sync off and back on like any other.
      const refused = await request("/auth/preferences", {
        method: "POST",
        token: freeToken,
        body: { cloudSync: true },
      });
      assert.equal(refused.status, 200);
      assert.equal((await refused.json()).user.cloudSync, true);
    });

    await t.test("a paid account can switch cloud sync off for every product", async () => {
      const off = await request("/auth/preferences", {
        method: "POST",
        token,
        body: { cloudSync: false },
      });
      assert.equal(off.status, 200);
      assert.equal((await off.json()).user.cloudSync, false);

      const status = await request("/sync/status", { token });
      assert.equal(status.status, 403);
      assert.equal((await status.json()).error.code, "sync_disabled");

      // Account state, not product state: a second product's token reads it too.
      const me = await (await request("/auth/me", { token })).json();
      assert.equal(me.user.cloudSync, false);

      const on = await request("/auth/preferences", {
        method: "POST",
        token,
        body: { cloudSync: true },
      });
      assert.equal((await on.json()).user.cloudSync, true);
    });

    await t.test("the app can report what the proxy cannot see, and only that", async () => {
      for (const kind of ["byok_saved", "model_chosen"]) {
        const ok = await request("/events", {
          method: "POST",
          token: freeToken,
          body: { kind, product: "chat" },
          headers: { "x-hook-app-version": "1.2.3" },
        });
        assert.equal(ok.status, 204);
        const row = db
          .prepare("SELECT * FROM client_events ORDER BY id DESC LIMIT 1")
          .get();
        assert.equal(row.kind, kind);
        assert.equal(row.plan, "free");
        assert.equal(row.product, "chat");
        assert.equal(row.app_version, "1.2.3");
      }

      const bad = await request("/events", {
        method: "POST",
        token: freeToken,
        body: { kind: "the user's message was ..." },
      });
      assert.equal(bad.status, 400);

      // A kind may carry one detail from its own closed list.
      const detailed = await request("/events", {
        method: "POST",
        token: freeToken,
        body: { kind: "turn_refused", detail: "no_provider", product: "mobile" },
      });
      assert.equal(detailed.status, 204);
      const detailRow = db
        .prepare("SELECT * FROM client_events ORDER BY id DESC LIMIT 1")
        .get();
      assert.equal(detailRow.kind, "turn_refused");
      assert.equal(detailRow.detail, "no_provider");

      for (const body of [
        { kind: "turn_refused", detail: "the message the person typed" },
        { kind: "byok_turn", detail: "no_provider" },
      ]) {
        const refused = await request("/events", {
          method: "POST",
          token: freeToken,
          body,
        });
        assert.equal(refused.status, 400);
        assert.equal((await refused.json()).error, "invalid_detail");
      }
    });

    await t.test("a computer or tab with no account can report the same small events", async () => {
      const local = await request("/events/anonymous", {
        method: "POST",
        body: {
          kind: "app_opened",
          product: "chat",
          mode: "local",
          anonymousId: "anon_local_test_0001",
          appVersion: "1.2.3",
        },
      });
      assert.equal(local.status, 204);
      const localRow = db
        .prepare("SELECT * FROM anonymous_events ORDER BY id DESC LIMIT 1")
        .get();
      assert.equal(localRow.anonymous_id, "anon_local_test_0001");
      assert.equal(localRow.mode, "local");
      assert.equal(localRow.kind, "app_opened");
      assert.equal(localRow.product, "chat");
      assert.equal(localRow.app_version, "1.2.3");

      const guest = await request("/events/anonymous", {
        method: "POST",
        body: {
          kind: "byok_turn",
          product: "web",
          mode: "guest",
          anonymousId: "anon_guest_test_0001",
        },
        headers: { "x-hook-app-version": "1.2.3" },
      });
      assert.equal(guest.status, 204);
      const guestRow = db
        .prepare("SELECT * FROM anonymous_events ORDER BY id DESC LIMIT 1")
        .get();
      assert.equal(guestRow.mode, "guest");
      assert.equal(guestRow.product, "web");
      assert.equal(guestRow.kind, "byok_turn");
      assert.equal(guestRow.app_version, "1.2.3");

      const guestDetailed = await request("/events/anonymous", {
        method: "POST",
        body: {
          kind: "sign_in_failed",
          detail: "cancelled",
          product: "mobile",
          mode: "guest",
          anonymousId: "anon_guest_test_0001",
        },
      });
      assert.equal(guestDetailed.status, 204);
      const detailedRow = db
        .prepare("SELECT * FROM anonymous_events ORDER BY id DESC LIMIT 1")
        .get();
      assert.equal(detailedRow.detail, "cancelled");

      for (const body of [
        { kind: "the user's message was ...", product: "chat", mode: "local", anonymousId: "anon_local_test_0001" },
        { kind: "app_opened", product: "chat", mode: "account", anonymousId: "anon_local_test_0001" },
        { kind: "app_opened", product: "chat", mode: "guest", anonymousId: "short" },
      ]) {
        const refused = await request("/events/anonymous", { method: "POST", body });
        assert.equal(refused.status, 400);
      }
    });

    await t.test("the release index is public and names the supported floor", async () => {
      const response = await request("/releases");
      assert.equal(response.status, 200);
      const index = await response.json();
      assert.equal(index.latest, "1.2.3");
      assert.equal(index.minimum, "1.0.0");
      assert.deepEqual(index.store, { latest: "1.2.3", minimum: "1.0.0" });
      assert.equal(index.releases[0].version, "1.2.3");
      // The merge tool needs the file name to preserve history.
      assert.equal(index.releases[0].file, "Hook-setup.exe");
      // Versions only: Windows installs and updates through the Store, so the
      // public index never advertises an installer route.
      assert.equal(index.releases[0].url, undefined);
    });

    await t.test("an approved session is told about its Store listing", async () => {
      const status = await request("/waitlist/status", {
        cookie: approvedCookie,
      });
      assert.equal(status.status, 200);
      assert.deepEqual((await status.json()).store, {
        productId: "9NX9J93HP25M",
        url: "ms-windows-store://pdp/?productid=9NX9J93HP25M",
      });

      const revokedStatus = await request("/waitlist/status", {
        cookie: revokedCookie,
      });
      assert.equal(revokedStatus.status, 200);
      assert.equal((await revokedStatus.json()).store, undefined);
    });

    await t.test("the installer is public, because the install command runs before any account", async () => {
      // No cookie and no token: `irm https://hookcode.io/install.ps1 | iex` has
      // no account to offer, and Hook runs without one.
      const download = await request("/download/windows");
      assert.equal(download.status, 200);
      assert.match(
        download.headers.get("content-disposition") || "",
        /attachment; filename="?Hook-setup\.exe"?/,
      );
      assert.deepEqual(
        Buffer.from(await download.arrayBuffer()),
        Buffer.from("fake-installer"),
      );

      const pinned = await request("/download/windows?version=1.2.3");
      assert.equal(pinned.status, 200);

      const unknown = await request("/download/windows?version=9.9.9");
      assert.equal(unknown.status, 404);
      assert.equal((await unknown.json()).error.code, "unknown_version");

      // A product with no published index serves nothing, and an unknown one is
      // refused rather than answered with the chat installer.
      const unpublished = await request("/download/windows?product=workspace");
      assert.equal(unpublished.status, 404);
      assert.equal((await unpublished.json()).error.code, "release_missing");

      const mobile = await request("/download/windows?product=mobile");
      assert.equal(mobile.status, 404);
      assert.equal((await mobile.json()).error.code, "unknown_product");
    });

    await t.test("an approved user can report AI output, with the conversation if opted in", async () => {
      const transcript = [
        { role: "user", content: "hello" },
        { role: "assistant", content: "inappropriate reply" },
      ];
      const response = await request("/reports", {
        method: "POST",
        token,
        body: {
          chatId: "chat_1",
          messageId: "msg_1",
          reason: "harmful",
          note: "This is not acceptable.",
          content: "inappropriate reply",
          transcript,
          appVersion: "0.1.2",
        },
      });
      assert.equal(response.status, 201);
      assert.deepEqual(await response.json(), { ok: true });

      const report = db
        .prepare("SELECT * FROM ai_reports ORDER BY id DESC LIMIT 1")
        .get();
      assert.equal(report.google_subject, "approved-1");
      assert.equal(report.chat_id, "chat_1");
      assert.equal(report.reason, "harmful");
      assert.equal(report.content, "inappropriate reply");
      assert.equal(report.transcript, JSON.stringify(transcript));
      assert.equal(report.app_version, "0.1.2");
      assert.equal(report.status, "open");
    });

    await t.test("a report without the transcript stores only the reported reply", async () => {
      const response = await request("/reports", {
        method: "POST",
        token,
        body: {
          chatId: "chat_1",
          messageId: "msg_2",
          reason: "other",
          content: "another reply",
        },
      });
      assert.equal(response.status, 201);
      const report = db
        .prepare("SELECT * FROM ai_reports ORDER BY id DESC LIMIT 1")
        .get();
      assert.equal(report.transcript, null);
      assert.equal(report.note, null);
    });

    await t.test("a person's words can be reported through a preview", async () => {
      const response = await request("/reports", {
        method: "POST",
        token,
        body: {
          chatId: "chat_1",
          target: {
            kind: "task",
            id: "task_9",
            projectId: "prj_1",
            title: "Fix the invoice run",
          },
          reason: "hate",
          note: "A comment on this task.",
          content: "Mallory: the words that were written",
        },
      });
      assert.equal(response.status, 201);

      const report = db
        .prepare("SELECT * FROM ai_reports ORDER BY id DESC LIMIT 1")
        .get();
      // One queue, two kinds: the row says which, and the entity id stands in
      // for a message id so a reviewer can find the task.
      assert.equal(report.subject_kind, "content");
      assert.equal(report.message_id, "task_9");
      assert.equal(report.transcript, null);
      assert.deepEqual(JSON.parse(report.target), {
        kind: "task",
        id: "task_9",
        title: "Fix the invoice run",
        projectId: "prj_1",
      });
    });

    await t.test("a content report must name a known entity and a title", async () => {
      const unknownKind = await request("/reports", {
        method: "POST",
        token,
        body: {
          chatId: "chat_1",
          target: { kind: "planet", id: "x", title: "x" },
          reason: "other",
          content: "something",
        },
      });
      assert.equal(unknownKind.status, 400);
      assert.equal((await unknownKind.json()).error, "invalid_target");

      const untitled = await request("/reports", {
        method: "POST",
        token,
        body: {
          chatId: "chat_1",
          target: { kind: "board", id: "board_2" },
          reason: "other",
          content: "something",
        },
      });
      assert.equal(untitled.status, 400);
    });

    await t.test("reports are rejected without an account that may post or a valid reason", async () => {
      const anonymous = await request("/reports", {
        method: "POST",
        body: { reason: "harmful", content: "reply" },
      });
      assert.equal(anonymous.status, 401);

      const revoked = await request("/reports", {
        method: "POST",
        cookie: revokedCookie,
        body: { reason: "harmful", content: "reply" },
      });
      assert.equal(revoked.status, 403);

      const invalid = await request("/reports", {
        method: "POST",
        token,
        body: { reason: "not-a-reason", content: "reply" },
      });
      assert.equal(invalid.status, 400);
      assert.equal((await invalid.json()).error, "invalid_reason");
    });

    await t.test("a bad server-side provider key is a 502, not a revoked client session", async () => {
      upstreamMode = "auth";
      const failed = await request("/v1/chat/completions", {
        method: "POST",
        token,
        body: { messages: [{ role: "user", content: "hello" }] },
      });
      assert.equal(failed.status, 502);
      const payload = await failed.json();
      assert.equal(payload.error.code, "upstream_auth");
      const me = await request("/auth/me", { token });
      assert.equal(me.status, 200);
      upstreamMode = "stream";
    });

    await t.test("revoking the account stops the token on its next request", async () => {
      db.prepare(
        "UPDATE waitlist_signups SET waitlist_status = 'revoked' WHERE google_subject = 'approved-1'",
      ).run();

      const proxied = await request("/v1/chat/completions", {
        method: "POST",
        token,
        body: { messages: [{ role: "user", content: "still there?" }] },
      });
      assert.equal(proxied.status, 403);
      const error = await proxied.json();
      assert.equal(error.error.code, "not_approved");

      const me = await request("/auth/me", { token });
      assert.equal(me.status, 403);

      const search = await request("/v1/search", {
        method: "POST",
        token,
        body: { query: "still there?" },
      });
      assert.equal(search.status, 403);
    });

    await t.test("a missing or unknown token is rejected without touching the upstream", async () => {
      const missing = await request("/v1/chat/completions", {
        method: "POST",
        body: { messages: [{ role: "user", content: "hello" }] },
      });
      assert.equal(missing.status, 401);
      const unknown = await request("/v1/chat/completions", {
        method: "POST",
        token: `hk_${"a".repeat(43)}`,
        body: { messages: [{ role: "user", content: "hello" }] },
      });
      assert.equal(unknown.status, 401);
    });
  } finally {
    db.close();
    await new Promise((done) => server.close(done));
    await new Promise((done) => upstream.close(done));
    api.close();
    if (dirname(resolve(directory)) !== resolve(tmpdir()))
      throw new Error("Unexpected test cleanup directory");
    rmSync(directory, { recursive: true, force: true });
  }
});

// The web product is the only client that lives in a browser, so it is the only
// one for which an `Origin` means anything. Everything a tab needs is answered,
// and nothing else is — a page the allowlist does not name gets no headers, and
// it is the browser that then refuses to hand it the answer.
test("only the web product's origins may read this service cross-origin", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hook-cors-"));
  const server = createServer(express());
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    const env = { WAITLIST_ORIGIN: origin };
    const app = express();
    app.use("/api", corsForWeb(env));
    app.get("/api/answer", (_req, res) => res.json({ hello: "world" }));
    const own = createServer(app);
    await new Promise((done) => own.listen(0, "127.0.0.1", done));
    const root = `http://127.0.0.1:${own.address().port}`;
    try {
      // The site itself, and the tab's dev server when the site is local.
      const origins = webOrigins(env);
      assert.ok(origins.has(origin), "the site");
      assert.ok(origins.has("http://127.0.0.1:1432"), "the Chat dev server");

      // A preflight from an allowed origin is answered, with the headers the
      // engine's own requests need.
      const preflight = await fetch(`${root}/api/answer`, {
        method: "OPTIONS",
        headers: { origin, "access-control-request-method": "POST" },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get("access-control-allow-origin"), origin);
      assert.match(preflight.headers.get("access-control-allow-headers"), /authorization/);
      assert.equal(preflight.headers.get("vary"), "Origin");
      // No cookies: the token is a bearer header the page keeps itself, which is
      // what keeps this from being reachable by ambient authority.
      assert.equal(preflight.headers.get("access-control-allow-credentials"), null);

      const allowed = await fetch(`${root}/api/answer`, { headers: { origin } });
      assert.equal(allowed.headers.get("access-control-allow-origin"), origin);

      // A page the allowlist does not name: no headers, so the browser refuses
      // the answer. The route still ran — a native client is indistinguishable
      // from a browser's fetch at this layer, and it must keep working.
      const stranger = await fetch(`${root}/api/answer`, {
        headers: { origin: "https://evil.example" },
      });
      assert.equal(stranger.headers.get("access-control-allow-origin"), null);
      assert.equal(stranger.status, 200);
      const strangerPreflight = await fetch(`${root}/api/answer`, {
        method: "OPTIONS",
        headers: { origin: "https://evil.example", "access-control-request-method": "POST" },
      });
      assert.equal(strangerPreflight.headers.get("access-control-allow-origin"), null);

      // A named extra origin is honoured, and only exactly: a path or a trailing
      // slash in the configuration must not silently never match.
      const extra = webOrigins({
        WAITLIST_ORIGIN: origin,
        HOOK_WEB_ORIGINS: "https://app.hookcode.io, https://Other.Example/path/",
      });
      assert.ok(extra.has("https://app.hookcode.io"));
      assert.ok(extra.has("https://other.example"), "an origin, not a URL");

      // A production deployment serves the tab from its own subdomain, and does
      // not have to name its own domain to keep its own sign-in working.
      const production = webOrigins({ WAITLIST_ORIGIN: "https://hookcode.io" });
      assert.ok(production.has("https://hookcode.io"));
      assert.ok(production.has("https://chat.hookcode.io"));
      assert.ok(
        !production.has("http://chat.hookcode.io"),
        "the tab is served over the same scheme as the site",
      );
    } finally {
      await new Promise((done) => own.close(done));
    }
  } finally {
    await new Promise((done) => server.close(done));
    rmSync(directory, { recursive: true, force: true });
  }
});
