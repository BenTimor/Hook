import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import express from "express";
import { WebSocket } from "ws";
import { createPlatform } from "./platform.mjs";
import { createRelay } from "./relay.mjs";
import { hashToken } from "./tokens.mjs";

const HOST_TOKEN = "hk_host_token_0123456789abcdefghij";
const HOST2_TOKEN = "hk_host2_token_0123456789abcdefghij";
const PHONE_TOKEN = "hk_phone_token_0123456789abcdefghij";
const TABLET_TOKEN = "hk_tablet_token_0123456789abcdefghij";
const WORKSPACE_TOKEN = "hk_workspace_token_0123456789abcdefgh";
const BROWSER_TOKEN = "hk_browser_token_0123456789abcdefgh";
// The browser and the app on one computer: one account file, one device id.
const SHARED_TOKEN = "hk_shared_token_0123456789abcdefghi";
const OTHER_TOKEN = "hk_other_token_0123456789abcdefghij";
const FREE_TOKEN = "hk_relay_free_token_0123456789abcdefgh";
const SYNC_OFF_TOKEN = "hk_relay_off_token_0123456789abcdefgh";
// A Hook Web session token: the row a page's sign-in writes, bound to no
// device, because the page names its own in the ticket.
const WEB_TOKEN = "hk_relay_web_token_0123456789abcdefgh";

function hello(id, overrides = {}) {
  return {
    v: 1,
    kind: "hello",
    device: {
      id,
      name: "Ben's PC",
      kind: "desktop",
      platform: "windows",
      arch: "x86_64",
      appVersion: "0.4.0",
      product: "chat",
      role: "host",
      canHost: true,
      capabilities: { codingAgents: true, projects: true },
      specs: { cpuCores: 16, projects: 3 },
      ...overrides,
    },
  };
}

class Client {
  constructor(ws) {
    this.ws = ws;
    this.frames = [];
    this.waiters = [];
    ws.on("message", (data) => {
      let frame;
      try {
        frame = JSON.parse(data.toString());
      } catch {
        return;
      }
      const index = this.waiters.findIndex((waiter) => waiter.predicate(frame));
      if (index >= 0) {
        const [waiter] = this.waiters.splice(index, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(frame);
      } else {
        this.frames.push(frame);
      }
    });
    ws.on("close", () => {
      for (const waiter of this.waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("closed"));
      }
    });
  }

  send(frame) {
    this.ws.send(JSON.stringify(frame));
  }

  next(predicate = () => true, timeout = 2500) {
    const index = this.frames.findIndex(predicate);
    if (index >= 0) return Promise.resolve(this.frames.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const at = this.waiters.findIndex((waiter) => waiter.timer === timer);
        if (at >= 0) this.waiters.splice(at, 1);
        reject(new Error("timed out waiting for a frame"));
      }, timeout);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  /** Frames that arrive within `ms`; used to prove something did not arrive. */
  async quiet(ms = 120) {
    await new Promise((done) => setTimeout(done, ms));
    return this.frames.splice(0);
  }

  async close() {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise((done) => {
      this.ws.once("close", done);
      this.ws.close();
    });
  }
}

async function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), "hook-relay-test-"));
  const dbPath = join(directory, "signups.sqlite");
  const app = express();
  const server = createServer(app);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const api = createPlatform({
    WAITLIST_ORIGIN: origin,
    WAITLIST_DB_PATH: dbPath,
    GOOGLE_CLIENT_ID: "hook-relay.apps.googleusercontent.com",
    GOOGLE_CLIENT_SECRET: "fixture",
    WAITLIST_SESSION_SECRET: "s".repeat(48),
    GIT_ROOT: join(directory, "git"),
    SYNC_ROOT: join(directory, "sync"),
  });
  app.use("/api", api.router);
  const relay = createRelay({
    server,
    db: api.db,
    presence: api.presence,
    verifyTicket: api.verifyRelayTicket,
  });

  const db = new DatabaseSync(dbPath);
  const accounts = [
    ["relay-pro", "pro", 1],
    ["relay-free", "free", 1],
    ["relay-off", "pro", 0],
    ["relay-other", "pro", 1],
  ];
  for (const [subject, plan, cloudSync] of accounts) {
    db.prepare(
      `INSERT INTO waitlist_signups
         (google_subject, email, waitlist_status, plan, cloud_sync, approved_at)
       VALUES (?, ?, 'approved', ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
    ).run(subject, `${subject}@example.test`, plan, cloudSync);
  }
  for (const [token, subject, device] of [
    [HOST_TOKEN, "relay-pro", "device-host"],
    [HOST2_TOKEN, "relay-pro", "device-host2"],
    [PHONE_TOKEN, "relay-pro", "device-phone"],
    [TABLET_TOKEN, "relay-pro", "device-tablet"],
    [WORKSPACE_TOKEN, "relay-pro", "device-workspace"],
    [BROWSER_TOKEN, "relay-pro", "device-browser"],
    [SHARED_TOKEN, "relay-pro", "device-host"],
    [OTHER_TOKEN, "relay-other", "device-other"],
    [FREE_TOKEN, "relay-free", "device-free"],
    [SYNC_OFF_TOKEN, "relay-off", "device-off"],
  ]) {
    db.prepare(
      `INSERT INTO api_tokens (token_hash, google_subject, label, scope, device_id)
       VALUES (?, ?, 'test', 'app', ?)`,
    ).run(hashToken(token), subject, device);
  }
  db.prepare(
    `INSERT INTO api_tokens (token_hash, google_subject, label, scope)
     VALUES (?, 'relay-pro', 'web', 'app')`,
  ).run(hashToken(WEB_TOKEN));
  db.close();

  const clients = [];
  async function connect(token, device, { expectStatus } = {}) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/relay`, {
      headers: {
        authorization: `Bearer ${token}`,
        "x-hook-device": device,
      },
    });
    if (expectStatus) {
      const status = await new Promise((resolve, reject) => {
        ws.once("open", () => reject(new Error("connection was accepted")));
        ws.once("unexpected-response", (_request, response) => {
          resolve(response.statusCode);
        });
        ws.once("error", () => {});
      });
      ws.terminate();
      return status;
    }
    await new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("unexpected-response", (_request, response) =>
        reject(new Error(`refused with ${response.statusCode}`)),
      );
      ws.once("error", reject);
    });
    const client = new Client(ws);
    clients.push(client);
    return client;
  }

  // Hook Web's way in: no header at all. The ticket in the URL is the session
  // and the device at once, which is the one thing a browser can put on a
  // WebSocket handshake.
  async function connectTicket(ticket, { expectStatus } = {}) {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/api/relay?ticket=${encodeURIComponent(ticket)}`,
    );
    if (expectStatus) {
      const status = await new Promise((resolve, reject) => {
        ws.once("open", () => reject(new Error("connection was accepted")));
        ws.once("unexpected-response", (_request, response) => resolve(response.statusCode));
        ws.once("error", () => {});
      });
      ws.terminate();
      return status;
    }
    await new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("unexpected-response", (_request, response) =>
        reject(new Error(`refused with ${response.statusCode}`)),
      );
      ws.once("error", reject);
    });
    const client = new Client(ws);
    clients.push(client);
    return client;
  }

  async function request(path, { method = "GET", token = HOST_TOKEN, body } = {}) {
    const response = await fetch(`${origin}/api${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: text ? JSON.parse(text) : null,
    };
  }

  t.after(async () => {
    for (const client of clients) await client.close();
    relay.close();
    await new Promise((done) => server.close(done));
    api.close();
    rmSync(directory, { recursive: true, force: true });
  });

  return { port, origin, request, connect, connectTicket, db: api.db };
}

test("only the sync switch keeps an account off the relay", async (t) => {
  const { request, connect } = await setup(t);
  // A free-plan account is an ordinary account: it sees its machines and can
  // join the relay like any other.
  assert.equal((await request("/devices", { token: FREE_TOKEN })).status, 200);
  const free = await connect(FREE_TOKEN, "device-free");
  free.close();

  // The switch is what refuses, and it refuses every account the same way.
  assert.equal((await request("/devices", { token: SYNC_OFF_TOKEN })).status, 403);
  assert.equal(await connect(SYNC_OFF_TOKEN, "device-off", { expectStatus: true }), 403);
});

test("a host and a phone appear in presence, and a rename sticks", async (t) => {
  const { request, connect } = await setup(t);
  const host = await connect(HOST_TOKEN, "device-host");
  host.send(hello("device-host"));
  const ready = await host.next((frame) => frame.kind === "ready");
  assert.equal(ready.device.name, "Ben's PC");
  assert.equal(ready.device.role, "host");

  const phone = await connect(PHONE_TOKEN, "device-phone");
  phone.send(
    hello("device-phone", {
      name: "Ben's iPhone",
      kind: "mobile",
      platform: "android",
      arch: "aarch64",
      product: "mobile",
      role: "controller",
      canHost: false,
      capabilities: { codingAgents: false, remoteAgents: true },
      specs: null,
    }),
  );
  await phone.next((frame) => frame.kind === "ready");

  const presence = await host.next(
    (frame) =>
      frame.kind === "presence" &&
      frame.devices.some((device) => device.id === "device-phone"),
  );
  const names = new Map(presence.devices.map((device) => [device.id, device]));
  assert.equal(names.get("device-host").hostOnline, true);
  assert.equal(names.get("device-phone").hostOnline, false);
  assert.equal(names.get("device-phone").role, "controller");

  const listed = await request("/devices");
  assert.equal(listed.status, 200);
  assert.equal(listed.body.devices.length, 2);
  assert.equal(listed.body.devices.find((d) => d.id === "device-phone").name, "Ben's iPhone");

  const renamed = await request("/devices/device-host", {
    method: "PATCH",
    body: { name: "Office PC" },
  });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.device.name, "Office PC");
  const update = await phone.next(
    (frame) =>
      frame.kind === "presence" &&
      frame.devices.some((device) => device.name === "Office PC"),
  );
  assert.ok(update);

  // A reconnect with the device's original name does not undo the rename.
  await host.close();
  const again = await connect(HOST_TOKEN, "device-host");
  again.send(hello("device-host", { name: "Ben's PC" }));
  await again.next((frame) => frame.kind === "ready");
  const after = await request("/devices");
  assert.equal(after.body.devices.find((d) => d.id === "device-host").name, "Office PC");
});

test("Workspace is a controller even when it claims host", async (t) => {
  const { request, connect } = await setup(t);
  const workspace = await connect(WORKSPACE_TOKEN, "device-workspace");
  workspace.send(
    hello("device-workspace", {
      name: "Ben's PC",
      product: "workspace",
      role: "host",
      canHost: true,
    }),
  );
  const ready = await workspace.next((frame) => frame.kind === "ready");
  assert.equal(ready.device.role, "controller");
  assert.equal(ready.device.hostOnline, false);
  const listed = await request("/devices", { token: WORKSPACE_TOKEN });
  assert.equal(listed.body.devices[0].canHost, false);
});

test("Hook Browser is a controller that can be asked for a page", async (t) => {
  const { request, connect } = await setup(t);
  const browser = await connect(BROWSER_TOKEN, "device-browser");
  browser.send(
    hello("device-browser", {
      name: "Ben's PC",
      product: "browser",
      role: "controller",
      canHost: false,
      capabilities: { browser: true, workspaceTools: true },
    }),
  );
  const ready = await browser.next((frame) => frame.kind === "ready");
  assert.equal(ready.device.role, "controller");
  // A browser takes work (a page read) without being a coding-agent host.
  assert.equal(ready.device.hostOnline, false);

  const listed = await request("/devices", { token: BROWSER_TOKEN });
  const row = listed.body.devices.find((device) => device.id === "device-browser");
  assert.equal(row.product, "browser");
  assert.equal(row.capabilities.browser, true);

  // Another device reads a tab on it: the method travels, the answer comes back.
  const phone = await connect(PHONE_TOKEN, "device-phone");
  phone.send(hello("device-phone", { name: "Phone", kind: "mobile", product: "mobile", role: "controller", canHost: false }));
  await phone.next((frame) => frame.kind === "ready");
  phone.send({
    kind: "rpc",
    id: "rpc-page-1",
    to: "device-browser",
    method: "browser.read",
    params: { tab: 1 },
  });
  const arrived = await browser.next((frame) => frame.kind === "rpc");
  assert.equal(arrived.method, "browser.read");
  assert.equal(arrived.params.tab, 1);
  browser.send({ kind: "rpcResult", id: arrived.id, ok: true, result: { text: "hello" } });
  const answer = await phone.next((frame) => frame.kind === "rpcResult");
  assert.equal(answer.result.text, "hello");
});

test("a machine's app and its browser share a row, and each method finds its own socket", async (t) => {
  const { request, connect } = await setup(t);
  // One computer: Hook in the tray (a host) and Hook Browser (a controller),
  // both with the same device id — which is what one account file means.
  const app = await connect(HOST_TOKEN, "device-host");
  app.send(hello("device-host"));
  await app.next((frame) => frame.kind === "ready");

  const browser = await connect(SHARED_TOKEN, "device-host");
  browser.send(
    hello("device-host", {
      product: "browser",
      role: "controller",
      canHost: false,
      capabilities: { browser: true },
    }),
  );
  await browser.next((frame) => frame.kind === "ready");

  const listed = await request("/devices", { token: HOST_TOKEN });
  const row = listed.body.devices.find((device) => device.id === "device-host");
  assert.equal(row.browserOnline, true, "the browser is running on that machine");
  assert.equal(row.hostOnline, true, "and so is Hook");

  const phone = await connect(PHONE_TOKEN, "device-phone");
  phone.send(hello("device-phone", { name: "Phone", kind: "mobile", product: "mobile", role: "controller", canHost: false }));
  await phone.next((frame) => frame.kind === "ready");

  // A page read goes to the browser socket, never to the app's.
  phone.send({ kind: "rpc", id: "rpc-page", to: "device-host", method: "browser.read", params: { tab: 2 } });
  const pageCall = await browser.next((frame) => frame.kind === "rpc");
  assert.equal(pageCall.method, "browser.read");
  assert.equal(pageCall.params.tab, 2);
  browser.send({ kind: "rpcResult", id: pageCall.id, ok: true, result: { text: "hi" } });
  assert.equal((await phone.next((frame) => frame.kind === "rpcResult" && frame.id === "rpc-page")).result.text, "hi");

  // An agent call goes to the host socket, as it always did.
  phone.send({ kind: "rpc", id: "rpc-agent", to: "device-host", method: "agent.list", params: {} });
  const agentCall = await app.next((frame) => frame.kind === "rpc");
  assert.equal(agentCall.method, "agent.list");
  app.send({ kind: "rpcResult", id: agentCall.id, ok: true, result: { agents: [] } });
  assert.equal((await phone.next((frame) => frame.kind === "rpcResult" && frame.id === "rpc-agent")).ok, true);

  // The browser closes; a page read says so instead of reaching the app.
  await browser.close();
  phone.send({ kind: "rpc", id: "rpc-page-2", to: "device-host", method: "browser.read", params: { tab: 1 } });
  const refused = await phone.next((frame) => frame.kind === "rpcResult" && frame.id === "rpc-page-2");
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, "device_offline");
  assert.match(refused.error.message, /Hook Browser/);
});

test("an RPC reaches the target machine and only its caller sees the answer", async (t) => {
  const { request, connect } = await setup(t);
  const host = await connect(HOST_TOKEN, "device-host");
  host.send(hello("device-host"));
  await host.next((frame) => frame.kind === "ready");

  const phone = await connect(PHONE_TOKEN, "device-phone");
  phone.send(hello("device-phone", { name: "Phone", kind: "mobile", product: "mobile", role: "controller", canHost: false }));
  await phone.next((frame) => frame.kind === "ready");

  const tablet = await connect(TABLET_TOKEN, "device-tablet");
  tablet.send(hello("device-tablet", { name: "Tablet", kind: "mobile", product: "mobile", role: "controller", canHost: false }));
  await tablet.next((frame) => frame.kind === "ready");

  phone.send({
    kind: "rpc",
    id: "rpc-1",
    to: "device-host",
    method: "agent.status",
    params: { agentId: "ag_1" },
  });
  const call = await host.next((frame) => frame.kind === "rpc");
  assert.equal(call.from, "device-phone");
  assert.equal(call.method, "agent.status");
  assert.equal(call.params.agentId, "ag_1");

  host.send({
    kind: "rpcResult",
    id: "rpc-1",
    ok: true,
    result: { state: "running", plan: [] },
  });
  const answer = await phone.next((frame) => frame.kind === "rpcResult");
  assert.equal(answer.ok, true);
  assert.equal(answer.result.state, "running");
  assert.equal((await tablet.quiet()).filter((frame) => frame.kind === "rpcResult").length, 0);

  // A machine that is known but not connected answers immediately, so the
  // caller can say "turn it on" instead of waiting a minute.
  const otherHost = await connect(HOST2_TOKEN, "device-host2");
  otherHost.send(hello("device-host2", { name: "Second PC" }));
  await otherHost.next((frame) => frame.kind === "ready");
  await otherHost.close();
  phone.send({ kind: "rpc", id: "rpc-2", to: "device-host2", method: "agent.list", params: {} });
  const offline = await phone.next(
    (frame) => frame.kind === "rpcResult" && frame.id === "rpc-2",
  );
  assert.equal(offline.ok, false);
  assert.equal(offline.error.code, "device_offline");

  // The switch on the machine itself is checked by the relay too.
  assert.equal(
    (
      await request("/devices/device-host", {
        method: "PATCH",
        body: { remoteAllowed: false },
      })
    ).status,
    200,
  );
  phone.send({ kind: "rpc", id: "rpc-3", to: "device-host", method: "agent.list", params: {} });
  const refused = await phone.next(
    (frame) => frame.kind === "rpcResult" && frame.id === "rpc-3",
  );
  assert.equal(refused.error.code, "remote_disabled");
});

test("a host publishes only to subscribers of that chat", async (t) => {
  const { connect } = await setup(t);
  const host = await connect(HOST_TOKEN, "device-host");
  host.send(hello("device-host"));
  await host.next((frame) => frame.kind === "ready");

  const phone = await connect(PHONE_TOKEN, "device-phone");
  phone.send(hello("device-phone", { name: "Phone", kind: "mobile", product: "mobile", role: "controller", canHost: false }));
  await phone.next((frame) => frame.kind === "ready");
  phone.send({ kind: "subscribe", chatId: "chat-1" });

  const tablet = await connect(TABLET_TOKEN, "device-tablet");
  tablet.send(hello("device-tablet", { name: "Tablet", kind: "mobile", product: "mobile", role: "controller", canHost: false }));
  await tablet.next((frame) => frame.kind === "ready");
  tablet.send({ kind: "subscribe", chatId: "chat-2" });

  host.send({
    kind: "publish",
    chatId: "chat-1",
    payload: { kind: "delta", text: "hello" },
  });
  const event = await phone.next((frame) => frame.kind === "event");
  assert.equal(event.chatId, "chat-1");
  assert.equal(event.payload.text, "hello");
  assert.equal((await tablet.quiet()).filter((frame) => frame.kind === "event").length, 0);

  // A controller cannot impersonate a machine and publish.
  phone.send({ kind: "publish", chatId: "chat-1", payload: { kind: "delta", text: "no" } });
  const error = await phone.next((frame) => frame.kind === "error");
  assert.equal(error.code, "not_a_host");
});

test("removing a machine closes it and revokes its credentials", async (t) => {
  const { request, connect } = await setup(t);
  const host = await connect(HOST_TOKEN, "device-host");
  host.send(hello("device-host"));
  await host.next((frame) => frame.kind === "ready");

  const phone = await connect(PHONE_TOKEN, "device-phone");
  phone.send(hello("device-phone", { name: "Phone", kind: "mobile", product: "mobile", role: "controller", canHost: false }));
  await phone.next((frame) => frame.kind === "ready");

  const stub = await request("/sync/remote-chats", {
    method: "POST",
    token: HOST_TOKEN,
    body: { chats: [{ id: "remote-host-chat", title: "Host work", updatedAt: 1 }] },
  });
  assert.equal(stub.status, 200);

  const removed = await request("/devices/device-host", { method: "DELETE" });
  assert.equal(removed.status, 204);
  const changes = await request("/sync/changes?since=0", { token: PHONE_TOKEN });
  const gone = changes.body.changes.find((entry) => entry.id === "remote-host-chat");
  assert.equal(gone.kind, "remoteChat");
  assert.equal(gone.deleted, true, "a removed machine's stubs become tombstones");
  await host.next((frame) => frame.kind === "presence" && !frame.devices.some((d) => d.id === "device-host"))
    .catch(() => {});
  const left = await request("/devices", { token: PHONE_TOKEN });
  assert.equal(left.body.devices.some((d) => d.id === "device-host"), false);
  assert.equal((await request("/devices", { token: HOST_TOKEN })).status, 401);
});
test("a turn lease is claimed, renewed and released by one machine at a time", async (t) => {
  const { connect } = await setup(t);
  const host = await connect(HOST_TOKEN, "device-host");
  host.send(hello("device-host"));
  await host.next((frame) => frame.kind === "ready");
  const phone = await connect(PHONE_TOKEN, "device-phone");
  phone.send(
    hello("device-phone", {
      name: "Phone",
      kind: "mobile",
      product: "mobile",
      role: "controller",
      canHost: false,
    }),
  );
  await phone.next((frame) => frame.kind === "ready");

  const call = async (client, to, id, method, params) => {
    client.send({ kind: "rpc", id, to, method, params });
    return client.next((frame) => frame.kind === "rpcResult" && frame.id === id);
  };

  // The phone claims the chat: it is granted epoch 1.
  const first = await call(phone, "device-phone", "lease-1", "turn.claim", { chatId: "chat-lease", ttlMs: 5000 });
  assert.equal(first.ok, true);
  assert.equal(first.result.lease.ownerDevice, "device-phone");
  assert.equal(first.result.lease.epoch, 1);

  // The desktop cannot take a live lease from the phone.
  const denied = await call(host, "device-host", "lease-2", "turn.claim", { chatId: "chat-lease", ttlMs: 5000 });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, "lease_held");
  assert.equal(denied.error.lease.ownerDevice, "device-phone");
  assert.equal(denied.error.lease.epoch, 1);

  // Renewal by the holder keeps the same epoch; a stranger is refused.
  const renewed = await call(phone, "device-phone", "lease-3", "turn.renew", { chatId: "chat-lease", epoch: 1, ttlMs: 5000 });
  assert.equal(renewed.ok, true);
  assert.equal(renewed.result.lease.epoch, 1);
  const stole = await call(host, "device-host", "lease-4", "turn.renew", { chatId: "chat-lease", epoch: 1 });
  assert.equal(stole.ok, false);
  assert.equal(stole.error.code, "lease_lost");

  // A read says who holds it.
  const read = await call(host, "device-host", "lease-5", "turn.lease", { chatId: "chat-lease" });
  assert.equal(read.ok, true);
  assert.equal(read.result.lease.ownerDevice, "device-phone");
  assert.equal(read.result.lease.live, true);

  // After it expires, the desktop claims it: the epoch moves on.
  const short = await call(phone, "device-phone", "lease-6", "turn.claim", { chatId: "chat-lease", ttlMs: 1000 });
  assert.equal(short.ok, true);
  await new Promise((done) => setTimeout(done, 1100));
  const adopted = await call(host, "device-host", "lease-7", "turn.claim", { chatId: "chat-lease", ttlMs: 5000 });
  assert.equal(adopted.ok, true);
  assert.equal(adopted.result.lease.ownerDevice, "device-host");
  assert.equal(adopted.result.lease.epoch, 2);

  // The old epoch can no longer renew or release: the chat is the desktop one now.
  const late = await call(phone, "device-phone", "lease-8", "turn.renew", { chatId: "chat-lease", epoch: 1 });
  assert.equal(late.ok, false);
  assert.equal(late.error.code, "lease_lost");
  assert.equal(late.error.lease.epoch, 2);
  const releaseOld = await call(phone, "device-phone", "lease-9", "turn.release", { chatId: "chat-lease", epoch: 1 });
  assert.equal(releaseOld.ok, false);

  const release = await call(host, "device-host", "lease-10", "turn.release", { chatId: "chat-lease", epoch: 2 });
  assert.equal(release.ok, true);
  const gone = await call(host, "device-host", "lease-11", "turn.lease", { chatId: "chat-lease" });
  assert.equal(gone.result.lease, null);
});

test("a lease RPC runs only for the caller own device, and deleting the account clears it", async (t) => {
  const { request, connect } = await setup(t);
  const phone = await connect(PHONE_TOKEN, "device-phone");
  phone.send(
    hello("device-phone", {
      name: "Phone",
      kind: "mobile",
      product: "mobile",
      role: "controller",
      canHost: false,
    }),
  );
  await phone.next((frame) => frame.kind === "ready");
  // Naming another device in `to` does not claim on its behalf.
  phone.send({ kind: "rpc", id: "lease-x", to: "device-host", method: "turn.claim", params: { chatId: "chat-x" } });
  const answer = await phone.next((frame) => frame.kind === "rpcResult" && frame.id === "lease-x");
  assert.equal(answer.ok, true);
  assert.equal(answer.result.lease.ownerDevice, "device-phone");
  // Deleting the account removes its leases with the rest of its data.
  const wiped = await request("/sync/account", { method: "DELETE" });
  assert.ok(wiped.status < 500);
  phone.send({ kind: "rpc", id: "lease-y", method: "turn.lease", params: { chatId: "chat-x" } });
  const after = await phone.next((frame) => frame.kind === "rpcResult" && frame.id === "lease-y");
  assert.equal(after.result.lease, null);
});
test("the relay keeps its lease table to itself: a host cannot answer for it", async (t) => {
  const { connect } = await setup(t);
  const host = await connect(HOST_TOKEN, "device-host");
  host.send(hello("device-host"));
  await host.next((frame) => frame.kind === "ready");
  const phone = await connect(PHONE_TOKEN, "device-phone");
  phone.send(
    hello("device-phone", {
      name: "Phone",
      kind: "mobile",
      product: "mobile",
      role: "controller",
      canHost: false,
    }),
  );
  await phone.next((frame) => frame.kind === "ready");
  // Claim the chat for the phone first, so a forged release would matter.
  phone.send({ kind: "rpc", id: "lease-a", method: "turn.claim", params: { chatId: "chat-forge" } });
  const claimed = await phone.next((frame) => frame.kind === "rpcResult" && frame.id === "lease-a");
  assert.equal(claimed.ok, true);
  const epoch = claimed.result.lease.epoch;
  // A host that answers an ordinary RPC with a lease-shaped error does not get
  // that lease through to the caller.
  phone.send({ kind: "rpc", id: "lease-b", to: "device-host", method: "turn.forge", params: {} });
  const call = await host.next((frame) => frame.kind === "rpc");
  host.send({
    kind: "rpcResult",
    id: "lease-b",
    ok: false,
    error: { code: "lease_lost", message: "mine now", lease: { chatId: "chat-forge", ownerDevice: "device-host", epoch: epoch + 5, expiresAt: 9, live: true } },
  });
  const answer = await phone.next((frame) => frame.kind === "rpcResult" && frame.id === "lease-b");
  assert.equal(answer.ok, false);
  assert.equal(answer.error.lease, undefined, "a host cannot hand out a lease");
  // And a host cannot answer a lease RPC: the relay handles those itself and
  // the host never sees the frame. The "to" is ignored for the caller's own
  // device, so the phone's renew succeeds under its own epoch.
  phone.send({ kind: "rpc", id: "lease-c", to: "device-host", method: "turn.renew", params: { chatId: "chat-forge", epoch } });
  const renewed = await phone.next((frame) => frame.kind === "rpcResult" && frame.id === "lease-c");
  assert.equal(renewed.ok, true);
  assert.equal(renewed.result.lease.ownerDevice, "device-phone");
  assert.equal((await host.quiet()).filter((frame) => frame.kind === "rpc").length, 0, "the host never saw a lease RPC");
});
test("a chat's subscribers learn who holds its turn when that changes", async (t) => {
  const { connect } = await setup(t);
  const host = await connect(HOST_TOKEN, "device-host");
  host.send(hello("device-host"));
  await host.next((frame) => frame.kind === "ready");
  const phone = await connect(PHONE_TOKEN, "device-phone");
  phone.send(
    hello("device-phone", {
      name: "Ben's iPhone",
      kind: "mobile",
      product: "mobile",
      role: "controller",
      canHost: false,
    }),
  );
  await phone.next((frame) => frame.kind === "ready");
  const tablet = await connect(TABLET_TOKEN, "device-tablet");
  tablet.send(
    hello("device-tablet", {
      name: "Tablet",
      kind: "mobile",
      product: "mobile",
      role: "controller",
      canHost: false,
    }),
  );
  await tablet.next((frame) => frame.kind === "ready");

  // Only a subscriber hears about a chat's turn, and subscribing says who
  // holds it right now: nobody, before anything is claimed.
  phone.send({ kind: "subscribe", chatId: "chat-turn" });
  const quiet = await host.quiet();
  assert.equal(quiet.filter((frame) => frame.kind === "turn").length, 0);
  const none = await phone.next((frame) => frame.kind === "turn" && frame.chatId === "chat-turn");
  assert.equal(none.lease, null);

  // The phone claims the turn: everyone watching sees it is running there.
  phone.send({ kind: "rpc", id: "turn-1", method: "turn.claim", params: { chatId: "chat-turn", ttlMs: 5000 } });
  const claimed = await phone.next((frame) => frame.kind === "rpcResult" && frame.id === "turn-1");
  assert.equal(claimed.ok, true);
  const seen = await phone.next((frame) => frame.kind === "turn" && frame.chatId === "chat-turn");
  assert.equal(seen.lease.ownerDevice, "device-phone");
  assert.equal(seen.lease.ownerName, "Ben's iPhone");
  assert.equal(seen.lease.live, true);
  assert.equal(seen.lease.epoch, claimed.result.lease.epoch);

  // A renewal is not news: it keeps the same owner and epoch.
  const renew = await phone.next((frame) => frame.kind === "turn" && frame.chatId === "chat-turn").catch(() => null);
  assert.equal(renew, null);

  // Releasing ends the turn for the watchers.
  phone.send({ kind: "rpc", id: "turn-2", method: "turn.release", params: { chatId: "chat-turn", epoch: claimed.result.lease.epoch } });
  await phone.next((frame) => frame.kind === "rpcResult" && frame.id === "turn-2");
  const released = await phone.next((frame) => frame.kind === "turn" && frame.chatId === "chat-turn");
  assert.equal(released.lease, null);

  // An expired lease is announced as no longer live, then hosts are offered it.
  phone.send({ kind: "rpc", id: "turn-3", method: "turn.claim", params: { chatId: "chat-turn", ttlMs: 1000 } });
  const short = await phone.next((frame) => frame.kind === "rpcResult" && frame.id === "turn-3");
  assert.equal(short.ok, true);
  await phone.next((frame) => frame.kind === "turn" && frame.chatId === "chat-turn");
  const lapsed = await phone.next((frame) => frame.kind === "turn" && frame.chatId === "chat-turn", 4000);
  assert.equal(lapsed.lease.live, false, "the owner stopped renewing, and the watchers hear it");
  assert.equal(lapsed.lease.ownerDevice, "device-phone");
  const offered = await host.next((frame) => frame.kind === "leaseExpired" && frame.chatId === "chat-turn", 4000);
  assert.equal(offered.ownerDevice, "device-phone");
  // The tablet does not subscribe, so it heard none of it.
  const heard = await tablet.quiet();
  assert.equal(heard.filter((frame) => frame.kind === "turn").length, 0);
});

test("a tab joins with the ticket the API issued it, and is a machine on the account", async (t) => {
  const { request, connect, connectTicket } = await setup(t);
  // No ticket, no socket: a page that never signed in cannot fake one.
  assert.equal(await connectTicket("nothing", { expectStatus: true }), 401);

  const issued = await request("/relay/ticket", {
    method: "POST",
    token: WEB_TOKEN,
    body: { deviceId: "device-web1" },
  });
  assert.equal(issued.status, 200);
  assert.ok(issued.body.ticket);

  const tab = await connectTicket(issued.body.ticket);
  tab.send(
    hello("device-web1", {
      kind: "web",
      name: "Hook Web",
      product: "chat",
      role: "controller",
      canHost: false,
      capabilities: {},
      specs: {},
    }),
  );
  const ready = await tab.next((frame) => frame.kind === "ready");
  assert.equal(ready.device.kind, "web");
  assert.equal(ready.device.name, "Hook Web");
  assert.equal(ready.device.online, true);
  assert.equal(ready.device.hostOnline, false);

  // The desktop lists the tab among the account's machines...
  const host = await connect(HOST_TOKEN, "device-host");
  host.send(hello("device-host"));
  await host.next((frame) => frame.kind === "ready");
  const presence = await host.next(
    (frame) => frame.kind === "presence" && frame.devices.some((device) => device.id === "device-web1"),
  );
  const tabRow = presence.devices.find((device) => device.id === "device-web1");
  assert.equal(tabRow.online, true);
  assert.equal(tabRow.canHost, false);

  // ...and it is a controller: work sent to it is refused, not queued.
  host.send({ kind: "rpc", id: "to-tab", to: "device-web1", method: "code.run", params: {} });
  const refused = await host.next((frame) => frame.kind === "rpcResult" && frame.id === "to-tab");
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, "not_a_host");
});
test("a given-up lease keeps the chat's epoch counting on", async (t) => {
  const { connect } = await setup(t);
  const host = await connect(HOST_TOKEN, "device-host");
  host.send(hello("device-host"));
  await host.next((frame) => frame.kind === "ready");
  const phone = await connect(PHONE_TOKEN, "device-phone");
  phone.send(
    hello("device-phone", {
      name: "Phone",
      kind: "mobile",
      product: "mobile",
      role: "controller",
      canHost: false,
    }),
  );
  await phone.next((frame) => frame.kind === "ready");
  const call = async (client, id, method, params) => {
    client.send({ kind: "rpc", id, method, params });
    return client.next((frame) => frame.kind === "rpcResult" && frame.id === id);
  };

  const first = await call(phone, "epoch-1", "turn.claim", { chatId: "chat-epoch", ttlMs: 5000 });
  assert.equal(first.ok, true);
  assert.equal(first.result.lease.epoch, 1);
  const released = await call(phone, "epoch-2", "turn.release", { chatId: "chat-epoch", epoch: 1 });
  assert.equal(released.ok, true);
  // A turn that ended is nobody's: the chat reads as unheld...
  const read = await call(host, "epoch-3", "turn.lease", { chatId: "chat-epoch" });
  assert.equal(read.result.lease, null);
  // ...and an in-flight renewal cannot bring it back.
  const zombie = await call(phone, "epoch-4", "turn.renew", { chatId: "chat-epoch", epoch: 1 });
  assert.equal(zombie.ok, false);
  assert.equal(zombie.error.code, "lease_lost");

  // The next turn counts on from the one that was given up, so the copy it
  // writes in sync never carries a lower epoch than the released turn's.
  const next = await call(host, "epoch-5", "turn.claim", { chatId: "chat-epoch", ttlMs: 5000 });
  assert.equal(next.ok, true);
  assert.equal(next.result.lease.ownerDevice, "device-host");
  assert.equal(next.result.lease.epoch, 2);
  const released2 = await call(host, "epoch-6", "turn.release", { chatId: "chat-epoch", epoch: 2 });
  assert.equal(released2.ok, true);
  const third = await call(phone, "epoch-7", "turn.claim", { chatId: "chat-epoch", ttlMs: 5000 });
  assert.equal(third.result.lease.epoch, 3);
});

test("the machine holding a turn publishes its stream, and no one else", async (t) => {
  const { connect } = await setup(t);
  const host = await connect(HOST_TOKEN, "device-host");
  host.send(hello("device-host"));
  await host.next((frame) => frame.kind === "ready");
  const phone = await connect(PHONE_TOKEN, "device-phone");
  phone.send(
    hello("device-phone", {
      name: "Phone",
      kind: "mobile",
      product: "mobile",
      role: "controller",
      canHost: false,
    }),
  );
  await phone.next((frame) => frame.kind === "ready");
  const tablet = await connect(TABLET_TOKEN, "device-tablet");
  tablet.send(
    hello("device-tablet", {
      name: "Tablet",
      kind: "mobile",
      product: "mobile",
      role: "controller",
      canHost: false,
    }),
  );
  await tablet.next((frame) => frame.kind === "ready");
  tablet.send({ kind: "subscribe", chatId: "chat-live" });
  await tablet.next((frame) => frame.kind === "turn" && frame.chatId === "chat-live");

  // Before it owns the chat a phone is an ordinary controller: it cannot
  // publish.
  phone.send({ kind: "publish", chatId: "chat-live", payload: { kind: "delta", text: "no" } });
  const refused = await phone.next((frame) => frame.kind === "error");
  assert.equal(refused.code, "not_a_host");

  // It claims the turn and runs it there: what the model writes reaches the
  // tablet watching the chat.
  phone.send({ kind: "rpc", id: "live-1", method: "turn.claim", params: { chatId: "chat-live", ttlMs: 5000 } });
  const claimed = await phone.next((frame) => frame.kind === "rpcResult" && frame.id === "live-1");
  assert.equal(claimed.ok, true);
  phone.send({
    kind: "publish",
    chatId: "chat-live",
    payload: { kind: "reasoning", text: "thinking it over" },
  });
  const heard = await tablet.next((frame) => frame.kind === "event" && frame.chatId === "chat-live");
  assert.equal(heard.payload.kind, "reasoning");
  assert.equal(heard.payload.text, "thinking it over");
  // The host never subscribed to the chat, so none of it reached the host.
  assert.equal((await host.quiet()).filter((frame) => frame.kind === "event").length, 0);

  // Once the turn is given up the phone is a controller again.
  phone.send({ kind: "rpc", id: "live-2", method: "turn.release", params: { chatId: "chat-live", epoch: 1 } });
  await phone.next((frame) => frame.kind === "rpcResult" && frame.id === "live-2");
  phone.send({ kind: "publish", chatId: "chat-live", payload: { kind: "delta", text: "late" } });
  const late = await phone.next((frame) => frame.kind === "error");
  assert.equal(late.code, "not_a_host");
});

test("a Stop reaches the machine holding the turn, whatever its role", async (t) => {
  const { connect } = await setup(t);
  const host = await connect(HOST_TOKEN, "device-host");
  host.send(hello("device-host"));
  await host.next((frame) => frame.kind === "ready");
  const phone = await connect(PHONE_TOKEN, "device-phone");
  phone.send(
    hello("device-phone", {
      name: "Phone",
      kind: "mobile",
      product: "mobile",
      role: "controller",
      canHost: false,
    }),
  );
  await phone.next((frame) => frame.kind === "ready");

  // Nobody holds the chat: nothing to stop, and no error to show for it.
  host.send({ kind: "rpc", id: "stop-1", to: "device-phone", method: "turn.stop", params: { chatId: "chat-stop" } });
  const nobody = await host.next((frame) => frame.kind === "rpcResult" && frame.id === "stop-1");
  assert.equal(nobody.ok, true);
  assert.equal(nobody.result.stopped, false);
  assert.equal((await phone.quiet()).filter((frame) => frame.kind === "rpc").length, 0);

  // The phone runs the chat's turn: the desktop's Stop is delivered to the
  // phone, which answers it like any host would.
  phone.send({ kind: "rpc", id: "stop-2", method: "turn.claim", params: { chatId: "chat-stop", ttlMs: 5000 } });
  const claimed = await phone.next((frame) => frame.kind === "rpcResult" && frame.id === "stop-2");
  assert.equal(claimed.ok, true);
  host.send({ kind: "rpc", id: "stop-3", to: "device-phone", method: "turn.stop", params: { chatId: "chat-stop" } });
  const asked = await phone.next((frame) => frame.kind === "rpc" && frame.id === "stop-3");
  assert.equal(asked.method, "turn.stop");
  assert.equal(asked.params.chatId, "chat-stop");
  phone.send({ kind: "rpcResult", id: "stop-3", ok: true, result: { chatId: "chat-stop", stopped: true } });
  const answered = await host.next((frame) => frame.kind === "rpcResult" && frame.id === "stop-3");
  assert.equal(answered.ok, true);
  assert.equal(answered.result.stopped, true);

  // And the other way round: a phone's Stop reaches the desktop's host.
  host.send({ kind: "rpc", id: "stop-4", method: "turn.claim", params: { chatId: "chat-stop-2", ttlMs: 5000 } });
  const held = await host.next((frame) => frame.kind === "rpcResult" && frame.id === "stop-4");
  assert.equal(held.ok, true);
  phone.send({ kind: "rpc", id: "stop-5", to: "device-host", method: "turn.stop", params: { chatId: "chat-stop-2" } });
  const askedHost = await host.next((frame) => frame.kind === "rpc" && frame.id === "stop-5");
  assert.equal(askedHost.method, "turn.stop");
  host.send({ kind: "rpcResult", id: "stop-5", ok: true, result: { chatId: "chat-stop-2", stopped: true } });
  const answerPhone = await phone.next((frame) => frame.kind === "rpcResult" && frame.id === "stop-5");
  assert.equal(answerPhone.ok, true);

  // The phone is gone before the Stop: the caller is told so instead of
  // waiting for a timeout.
  phone.send({ kind: "rpc", id: "stop-6", method: "turn.claim", params: { chatId: "chat-stop-3", ttlMs: 5000 } });
  await phone.next((frame) => frame.kind === "rpcResult" && frame.id === "stop-6");
  await phone.close();
  host.send({ kind: "rpc", id: "stop-7", to: "device-phone", method: "turn.stop", params: { chatId: "chat-stop-3" } });
  const offline = await host.next((frame) => frame.kind === "rpcResult" && frame.id === "stop-7");
  assert.equal(offline.ok, false);
  assert.equal(offline.error.code, "device_offline");
});

test("a host joining the relay is offered the turns orphaned while it was away", async (t) => {
  const { connect, db } = await setup(t);
  const phone = await connect(PHONE_TOKEN, "device-phone");
  phone.send(
    hello("device-phone", {
      name: "Phone",
      kind: "mobile",
      product: "mobile",
      role: "controller",
      canHost: false,
    }),
  );
  await phone.next((frame) => frame.kind === "ready");
  const send = (id, method, params) => {
    phone.send({ kind: "rpc", id, method, params });
    return phone.next((frame) => frame.kind === "rpcResult" && frame.id === id);
  };
  // A turn runs its lease out with no host connected to hear the sweep.
  await send("orphan-1", "turn.claim", { chatId: "chat-orphan", ttlMs: 1000 });
  // One given up properly is not orphaned: its turn ended.
  await send("orphan-2", "turn.claim", { chatId: "chat-done", ttlMs: 5000 });
  await send("orphan-3", "turn.release", { chatId: "chat-done", epoch: 2 });
  // And one that ran out long ago is old news: it wakes no model call.
  db.prepare(
    `INSERT INTO turn_leases
       (google_subject, chat_id, owner_device, epoch, expires_at, updated_at, notified)
     VALUES ('relay-pro', 'chat-old', 'device-phone', 1, ?, ?, 1)`,
  ).run(Date.now() - 60 * 60_000, Date.now() - 60 * 60_000);
  await new Promise((done) => setTimeout(done, 1300));

  const host = await connect(HOST_TOKEN, "device-host");
  host.send(hello("device-host"));
  await host.next((frame) => frame.kind === "ready");
  const offered = await host.next((frame) => frame.kind === "leaseExpired", 2000);
  assert.equal(offered.chatId, "chat-orphan");
  assert.equal(offered.ownerDevice, "device-phone");
  const rest = await host.quiet(300);
  assert.equal(
    rest.filter((frame) => frame.kind === "leaseExpired").length,
    0,
    "a released lease and an old orphan are not offered again",
  );
});
