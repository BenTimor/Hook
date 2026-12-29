import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { gzipSync, gunzipSync } from "node:zlib";
import express from "express";
import { userKey } from "./git.mjs";
import { createPlatform } from "./platform.mjs";
import {
  canonicalJson,
  canonicalMessage,
  manifestHash,
  messageDigest,
} from "./sync.mjs";
import { hashToken } from "./tokens.mjs";

const APP_TOKEN = "hk_app_test_token_0123456789abcdefghij";
const SECOND_TOKEN = "hk_app_test_token_9876543210zyxwvutsrq";
const OTHER_TOKEN = "hk_app_test_token_other_0123456789abcdef";
const GIT_SCOPE_TOKEN = "hk_git_test_token_0123456789abcdefghij";
const FREE_TOKEN = "hk_free_test_token_0123456789abcdefghij";

function chat(id, { title = "New chat", updatedAt = 1000, messages = [] } = {}) {
  return {
    meta: {
      id,
      title,
      createdAt: 1000,
      updatedAt,
      pinned: false,
      pinnedAt: null,
      messageCount: 0,
      preview: "",
    },
    messages,
  };
}

function message(id, content, createdAt = 1000, status = "complete") {
  return { id, role: "assistant", content, createdAt, status };
}

async function setup(t, overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), "hook-sync-test-"));
  const dbPath = join(directory, "signups.sqlite");
  const app = express();
  const server = createServer(app);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = createPlatform({
    WAITLIST_ORIGIN: origin,
    WAITLIST_DB_PATH: dbPath,
    GOOGLE_CLIENT_ID: "hook-sync.apps.googleusercontent.com",
    GOOGLE_CLIENT_SECRET: "fixture",
    WAITLIST_SESSION_SECRET: "s".repeat(48),
    HOOK_GIT_SYNC: "1",
    GIT_ROOT: join(directory, "git"),
    SYNC_ROOT: join(directory, "sync"),
    ...overrides,
  });
  app.use("/api", api.router);

  const db = new DatabaseSync(dbPath);
  for (const [subject, email, plan] of [
    ["sync-a", "a@example.test", "pro"],
    ["sync-b", "b@example.test", "pro"],
    ["sync-free", "free@example.test", "free"],
  ]) {
    db.prepare(
      `INSERT INTO waitlist_signups
         (google_subject, email, waitlist_status, plan, approved_at)
       VALUES (?, ?, 'approved', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
    ).run(subject, email, plan);
  }
  for (const [token, subject, device] of [
    [APP_TOKEN, "sync-a", "device-one"],
    [SECOND_TOKEN, "sync-a", "device-two"],
    [OTHER_TOKEN, "sync-b", "device-three"],
    [GIT_SCOPE_TOKEN, "sync-a", "device-one"],
    [FREE_TOKEN, "sync-free", "device-four"],
  ]) {
    db.prepare(
      `INSERT INTO api_tokens (token_hash, google_subject, label, scope, device_id)
       VALUES (?, ?, 'test', ?, ?)`,
    ).run(hashToken(token), subject, token === GIT_SCOPE_TOKEN ? "git" : "app", device);
  }
  db.close();

  async function request(path, { method = "GET", token = APP_TOKEN, body, headers = {} } = {}) {
    const response = await fetch(`${origin}/api${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return {
      status: response.status,
      body: await response.json(),
    };
  }

  t.after(async () => {
    await new Promise((done) => server.close(done));
    api.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, origin, request, api, db: api.db, dbPath };
}

async function uploadMedia(origin, token, digest, bytes, type = "image/png") {
  return fetch(`${origin}/api/sync/media/${digest}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": type },
    body: bytes,
  });
}

test("a chat pushed on one device is pulled unchanged on another", async (t) => {
  const { request } = await setup(t);
  const original = chat("chat-one", {
    title: "Invoice parser",
    messages: [message("m1", "hello", 1000)],
  });

  const pushed = await request("/sync/chats", {
    method: "POST",
    body: { chats: [original] },
  });
  assert.equal(pushed.status, 200);
  assert.equal(pushed.body.results[0].chat.messages.length, 1);
  assert.ok(pushed.body.cursor > 0);

  const pulled = await request("/sync/changes?since=0");
  assert.equal(pulled.status, 200);
  const change = pulled.body.changes.find((entry) => entry.id === "chat-one");
  assert.equal(change.kind, "chat");
  assert.equal(change.chat.meta.title, "Invoice parser");
  assert.equal(change.chat.messages[0].content, "hello");

  // Pushing the same content again is a no-op, not a new revision.
  const again = await request("/sync/chats", {
    method: "POST",
    body: { chats: [original] },
  });
  assert.equal(again.body.results[0].unchanged, true);
  assert.equal(again.body.cursor, pushed.body.cursor);
});

test("a tab's parsed tool arguments and empty title are stored as the desktop's document", async (t) => {
  const { request } = await setup(t);
  const fromTab = chat("chat-tab", {
    title: "",
    messages: [
      {
        id: "m1",
        role: "assistant",
        content: "",
        createdAt: 1000,
        status: "complete",
        toolCalls: [
          {
            id: "call_1",
            name: "execute_code",
            arguments: { machine: "Hook Web", code: "1 + 1", timeout: 10 },
          },
          { id: "call_2", name: "execute_code", arguments: '{"machine":"BMO"}' },
        ],
      },
    ],
  });
  const pushed = await request("/sync/chats", { method: "POST", body: { chats: [fromTab] } });
  assert.equal(pushed.status, 200);
  const stored = pushed.body.results[0].chat;
  // The desktop's DEFAULT_TITLE: an empty one is untitled, not a name.
  assert.equal(stored.meta.title, "Untitled");
  // The desktop's ToolCallRecord: arguments are always the JSON text.
  assert.equal(typeof stored.messages[0].toolCalls[0].arguments, "string");
  assert.deepEqual(JSON.parse(stored.messages[0].toolCalls[0].arguments), {
    machine: "Hook Web",
    code: "1 + 1",
    timeout: 10,
  });
  assert.equal(stored.messages[0].toolCalls[1].arguments, '{"machine":"BMO"}');

  // And what another device pulls is that same document.
  const pulled = await request("/sync/changes?since=0");
  const change = pulled.body.changes.find((entry) => entry.id === "chat-tab");
  assert.equal(change.chat.meta.title, "Untitled");
  assert.equal(typeof change.chat.messages[0].toolCalls[0].arguments, "string");
});

test("concurrent devices merge messages by id instead of losing one", async (t) => {
  const { request } = await setup(t);
  const first = chat("chat-two", {
    title: "From device A",
    updatedAt: 2000,
    messages: [message("m1", "A wrote this", 1000)],
  });
  await request("/sync/chats", { method: "POST", body: { chats: [first] } });

  const second = chat("chat-two", {
    title: "From device B",
    updatedAt: 3000,
    messages: [
      message("m1", "A wrote this", 1000),
      message("m2", "B added this", 2500),
    ],
  });
  const merged = await request("/sync/chats", {
    method: "POST",
    token: SECOND_TOKEN,
    body: { chats: [second] },
  });
  assert.equal(merged.status, 200);
  const result = merged.body.results[0].chat;
  assert.deepEqual(
    result.messages.map((entry) => entry.id),
    ["m1", "m2"],
  );
  assert.equal(result.meta.title, "From device B");
  assert.equal(result.meta.messageCount, 2);
});

test("a merged chat keeps the order its messages were written in", async (t) => {
  const { request } = await setup(t);
  // Creation time is not transcript order: the memory frame is written at the
  // top of a chat although it is created after the question. Sorting by
  // `createdAt` used to move it between a tool call and its result, and the
  // model endpoint then refused every later message in the conversation.
  const frame = {
    id: "memory-chat-order",
    role: "system",
    content: "[memory rev 1]\nPinned.",
    createdAt: 2500,
    status: "complete",
    hidden: true,
    kind: "memory",
  };
  const call = {
    id: "m2",
    role: "assistant",
    content: "",
    createdAt: 2000,
    status: "complete",
    hidden: true,
    toolCalls: [{ id: "call_1", name: "workspace_tasks", arguments: "{}" }],
  };
  const tool = {
    id: "m3",
    role: "tool",
    content: "{\"tasks\":[]}",
    createdAt: 3000,
    status: "complete",
    hidden: true,
    toolCallId: "call_1",
  };
  await request("/sync/chats", {
    method: "POST",
    body: { chats: [chat("chat-order", { updatedAt: 2000, messages: [message("m1", "what tasks?", 1000)] })] },
  });

  const pushed = await request("/sync/chats", {
    method: "POST",
    token: SECOND_TOKEN,
    body: {
      chats: [
        chat("chat-order", {
          updatedAt: 3000,
          messages: [frame, message("m1", "what tasks?", 1000), call, tool],
        }),
      ],
    },
  });
  assert.equal(pushed.status, 200);
  assert.deepEqual(
    pushed.body.results[0].chat.messages.map((entry) => entry.id),
    ["memory-chat-order", "m1", "m2", "m3"],
  );

  const pulled = await request("/sync/changes?since=0");
  const stored = pulled.body.changes.find((entry) => entry.id === "chat-order");
  assert.deepEqual(
    stored.chat.messages.map((entry) => entry.id),
    ["memory-chat-order", "m1", "m2", "m3"],
  );
});

test("a tool result stored after its call is put back beside it", async (t) => {
  const { request } = await setup(t);
  const frame = {
    id: "memory-chat-split",
    role: "system",
    content: "[memory rev 1]\nPinned.",
    createdAt: 2500,
    status: "complete",
    hidden: true,
    kind: "memory",
  };
  const call = {
    id: "m2",
    role: "assistant",
    content: "",
    createdAt: 2000,
    status: "complete",
    hidden: true,
    toolCalls: [{ id: "call_1", name: "workspace_tasks", arguments: "{}" }],
  };
  const tool = {
    id: "m3",
    role: "tool",
    content: "{\"tasks\":[]}",
    createdAt: 3000,
    status: "complete",
    hidden: true,
    toolCallId: "call_1",
  };
  // Exactly what the sorting merge left behind: the frame wedged in between.
  const pushed = await request("/sync/chats", {
    method: "POST",
    body: {
      chats: [
        chat("chat-split", {
          messages: [message("m1", "what tasks?", 1000), call, frame, tool],
        }),
      ],
    },
  });
  assert.equal(pushed.status, 200);
  assert.deepEqual(
    pushed.body.results[0].chat.messages.map((entry) => entry.id),
    ["m1", "m2", "m3", "memory-chat-split"],
  );
});

test("a message only the older copy has keeps its place in the merge", async (t) => {
  const { request } = await setup(t);
  await request("/sync/chats", {
    method: "POST",
    body: {
      chats: [
        chat("chat-splice", {
          updatedAt: 3000,
          messages: [
            message("m1", "one", 1000),
            message("m2", "two", 2000),
            message("m3", "three", 3000),
          ],
        }),
      ],
    },
  });

  // A device that was offline still has a message between m1 and m2.
  const stale = await request("/sync/chats", {
    method: "POST",
    token: SECOND_TOKEN,
    body: {
      chats: [
        chat("chat-splice", {
          updatedAt: 1500,
          messages: [message("m1", "one", 1000), message("m1b", "between", 1500)],
        }),
      ],
    },
  });
  assert.equal(stale.status, 200);
  assert.deepEqual(
    stale.body.results[0].chat.messages.map((entry) => entry.id),
    ["m1", "m1b", "m2", "m3"],
  );
});

test("a finished message beats a stale streaming snapshot", async (t) => {
  const { request } = await setup(t);
  await request("/sync/chats", {
    method: "POST",
    body: {
      chats: [chat("chat-stream", { messages: [message("m1", "partial", 1000, "streaming")] })],
    },
  });
  const finished = await request("/sync/chats", {
    method: "POST",
    token: SECOND_TOKEN,
    body: {
      chats: [
        chat("chat-stream", {
          updatedAt: 5000,
          messages: [message("m1", "the full answer", 1000, "complete")],
        }),
      ],
    },
  });
  assert.equal(finished.body.results[0].chat.messages[0].content, "the full answer");
});

test("deletions are tombstones and an explicit restore revives the chat", async (t) => {
  const { request } = await setup(t);
  await request("/sync/chats", {
    method: "POST",
    body: { chats: [chat("chat-three", { messages: [message("m1", "keep me")] })] },
  });

  const deleted = await request("/sync/chats", {
    method: "POST",
    token: SECOND_TOKEN,
    body: { chats: [{ id: "chat-three", deleted: true, updatedAt: 9000 }] },
  });
  assert.equal(deleted.body.results[0].deleted, true);

  // A stale device pushes the old copy: the tombstone still wins.
  const stale = await request("/sync/chats", {
    method: "POST",
    body: { chats: [chat("chat-three", { messages: [message("m1", "keep me")] })] },
  });
  assert.equal(stale.body.results[0].deleted, true);

  const restored = await request("/sync/chats", {
    method: "POST",
    body: {
      chats: [
        { ...chat("chat-three", { messages: [message("m1", "keep me")] }), restored: true },
      ],
    },
  });
  assert.equal(restored.status, 200);
  assert.equal(restored.body.results[0].deleted, false);
  assert.equal(restored.body.results[0].chat.messages[0].content, "keep me");
});

test("projects sync their identity and provision a bare repository", async (t) => {
  const { request, directory } = await setup(t);
  const created = await request("/sync/projects", {
    method: "POST",
    body: {
      projects: [
        {
          id: "pj_invoiceparser",
          name: "invoice-parser",
          description: "Reads invoices",
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
    },
  });
  assert.equal(created.status, 200);
  assert.equal(created.body.results[0].ok, true);
  const repo = join(directory, "git", userKey("sync-a"), "pj_invoiceparser.git");
  assert.ok(existsSync(join(repo, "HEAD")));

  const duplicate = await request("/sync/projects", {
    method: "POST",
    body: {
      projects: [
        {
          id: "pj_other",
          name: "Invoice-Parser",
          description: "collides case-insensitively",
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
    },
  });
  assert.equal(duplicate.body.results[0].ok, false);
  assert.equal(duplicate.body.results[0].error, "duplicate_name");

  const changes = await request("/sync/changes?since=0");
  const project = changes.body.changes.find((entry) => entry.id === "pj_invoiceparser");
  assert.equal(project.kind, "project");
  assert.equal(project.description, "Reads invoices");
});

test("media uploads round-trip and stay private", async (t) => {
  const { origin } = await setup(t);
  const bytes = Buffer.from("image bytes");
  const digest = createHash("sha256").update(bytes).digest("hex");

  const uploaded = await uploadMedia(origin, APP_TOKEN, digest, bytes);
  assert.equal(uploaded.status, 200);

  const downloaded = await fetch(`${origin}/api/sync/media/${digest}`, {
    headers: { authorization: `Bearer ${APP_TOKEN}` },
  });
  assert.equal(downloaded.status, 200);
  assert.equal(downloaded.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), bytes);

  const other = await fetch(`${origin}/api/sync/media/${digest}`, {
    headers: { authorization: `Bearer ${OTHER_TOKEN}` },
  });
  assert.equal(other.status, 404);

  const wrong = await uploadMedia(origin, APP_TOKEN, "f".repeat(64), bytes);
  assert.equal(wrong.status, 400);
});

test("tokens are scoped: git tokens cannot read chats and app tokens mint git tokens", async (t) => {
  const { request } = await setup(t);
  const syncWithGit = await request("/sync/status", { token: GIT_SCOPE_TOKEN });
  assert.equal(syncWithGit.status, 401);

  const minted = await request("/auth/git-token", {
    method: "POST",
    body: { label: "test device" },
    headers: { "x-hook-device": "device-test" },
  });
  assert.equal(minted.status, 200);
  assert.match(minted.body.token, /^hk_git_[A-Za-z0-9_-]{32,}$/);

  const syncWithApp = await request("/sync/status");
  assert.equal(syncWithApp.status, 200);
});

test("quota rejections roll the whole batch back", async (t) => {
  const { request } = await setup(t, { SYNC_CHAT_MAX_BYTES: 2048 });
  const tooBig = chat("chat-big", {
    messages: [message("m1", "x".repeat(4096))],
  });
  const response = await request("/sync/chats", {
    method: "POST",
    body: { chats: [chat("chat-small", { messages: [message("m1", "ok")] }), tooBig] },
  });
  assert.equal(response.status, 413);
  const changes = await request("/sync/changes?since=0");
  assert.equal(changes.body.changes.length, 0);
});

function memory(id, { text = "Prefers pnpm.", pinned = true, updatedAt = 1000, deleted = false } = {}) {
  return {
    id,
    text,
    kind: "user",
    pinned,
    chatId: null,
    createdAt: 1000,
    updatedAt,
    deleted,
  };
}

test("memory entries sync to the other device and keep the newest version", async (t) => {
  const { request } = await setup(t);
  const pushed = await request("/sync/memory", {
    method: "POST",
    body: { entries: [memory("mem-1", { text: "Prefers pnpm.", updatedAt: 2000 })] },
  });
  assert.equal(pushed.status, 200);
  assert.equal(pushed.body.entries[0].ok, true);

  const pulled = await request("/sync/changes?since=0");
  const change = pulled.body.changes.find((entry) => entry.id === "mem-1");
  assert.equal(change.kind, "memory");
  assert.equal(change.entry.text, "Prefers pnpm.");
  assert.equal(change.entry.pinned, true);
  assert.equal(change.entry.kind, "user");

  // The same fact again is a no-op, not a new revision.
  const again = await request("/sync/memory", {
    method: "POST",
    body: { entries: [memory("mem-1", { text: "Prefers pnpm.", updatedAt: 2000 })] },
  });
  assert.equal(again.body.entries[0].unchanged, true);
  assert.equal(again.body.cursor, pushed.body.cursor);

  // A stale push from the other device never wins.
  const stale = await request("/sync/memory", {
    method: "POST",
    body: { entries: [memory("mem-1", { text: "Prefers yarn.", updatedAt: 1000 })] },
  });
  assert.equal(stale.body.entries[0].unchanged, true);
  const latest = await request("/sync/changes?since=0");
  const entries = latest.body.changes.filter((entry) => entry.id === "mem-1");
  assert.equal(entries[entries.length - 1].entry.text, "Prefers pnpm.");
});

test("a forgotten memory arrives as a tombstone", async (t) => {
  const { request } = await setup(t);
  await request("/sync/memory", {
    method: "POST",
    body: { entries: [memory("mem-2", { updatedAt: 1000 })] },
  });
  const removed = await request("/sync/memory", {
    method: "POST",
    body: { entries: [memory("mem-2", { text: "", updatedAt: 2000, deleted: true })] },
  });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.entries[0].deleted, true);

  const pulled = await request("/sync/changes?since=0");
  const change = pulled.body.changes.find((entry) => entry.id === "mem-2");
  assert.equal(change.deleted, true);
  assert.equal(change.entry.deleted, true);

  const status = await request("/sync/status");
  assert.equal(status.body.memory, 0, "a tombstone is not a live memory");
});

test("memory rejects an entry that is not shaped like one", async (t) => {
  const { request } = await setup(t);
  const response = await request("/sync/memory", {
    method: "POST",
    body: { entries: [{ id: "has spaces", text: "nope" }] },
  });
  assert.equal(response.status, 400);
  const pulled = await request("/sync/changes?since=0");
  assert.equal(pulled.body.changes.length, 0);
});

test("a free-plan account syncs like any other", async (t) => {
  const { request } = await setup(t);
  const status = await request("/sync/status", { token: FREE_TOKEN });
  assert.equal(status.status, 200);

  const push = await request("/sync/chats", {
    method: "POST",
    token: FREE_TOKEN,
    body: { chats: [chat("free-chat")] },
  });
  assert.equal(push.status, 200);

  const stub = await request("/sync/remote-chats", {
    method: "POST",
    token: FREE_TOKEN,
    body: { chats: [{ id: "free-stub", title: "Nope", updatedAt: 1 }] },
  });
  assert.equal(stub.status, 200);

  // Deleting is always allowed: whatever an account's label says, it can take
  // its own cloud copy with it.
  const removed = await request("/sync/account", { method: "DELETE", token: FREE_TOKEN });
  assert.equal(removed.status, 200);
});

test("deleting the account clears chats, projects, memory and media", async (t) => {
  const { request } = await setup(t);
  await request("/sync/chats", { method: "POST", body: { chats: [chat("chat-gone")] } });
  await request("/sync/memory", {
    method: "POST",
    body: { entries: [memory("mem-gone", { text: "Prefers pnpm." })] },
  });
  const removed = await request("/sync/account", { method: "DELETE" });
  assert.equal(removed.status, 200);
  const changes = await request("/sync/changes?since=0");
  assert.equal(changes.body.changes.length, 0);
  const status = await request("/sync/status");
  assert.equal(status.body.chats, 0);
  assert.equal(status.body.projects, 0);
  assert.equal(status.body.memory, 0);
});

test("a direct coding chat syncs as a stub, never as its messages", async (t) => {
  const { request } = await setup(t);
  const pushed = await request("/sync/remote-chats", {
    method: "POST",
    body: {
      chats: [
        {
          id: "remote-code",
          title: "Fix the parser",
          createdAt: 1000,
          updatedAt: 2000,
          state: "running",
          messageCount: 4,
          deleted: false,
        },
      ],
    },
  });
  assert.equal(pushed.status, 200);
  assert.equal(pushed.body.chats[0].ok, true);

  const pulled = await request("/sync/changes?since=0", { token: SECOND_TOKEN });
  const change = pulled.body.changes.find((entry) => entry.id === "remote-code");
  assert.equal(change.kind, "remoteChat");
  assert.equal(change.deviceId, "device-one");
  assert.equal(change.title, "Fix the parser");
  assert.equal(change.state, "running");
  assert.equal(change.messageCount, 4);
  assert.equal(change.chat, undefined, "the stub carries no conversation");
  assert.equal(change.messages, undefined, "the stub carries no messages");

  // A different machine may not take the stub over by guessing its id.
  const stolen = await request("/sync/remote-chats", {
    method: "POST",
    token: SECOND_TOKEN,
    body: { chats: [{ id: "remote-code", title: "Mine now", updatedAt: 3000 }] },
  });
  assert.equal(stolen.status, 200);
  assert.equal(stolen.body.chats[0].ok, false);
  assert.equal(stolen.body.chats[0].code, "not_owner");

  const deleted = await request("/sync/remote-chats", {
    method: "POST",
    body: { chats: [{ id: "remote-code", deleted: true, updatedAt: 3001 }] },
  });
  assert.equal(deleted.status, 200);
  const after = await request(`/sync/changes?since=${pushed.body.cursor}`, {
    token: SECOND_TOKEN,
  });
  const gone = after.body.changes.find((entry) => entry.id === "remote-code");
  assert.equal(gone.deleted, true);

  // The conversation was never stored anywhere in the sync tree.
  const all = await request("/sync/changes?since=0", { token: SECOND_TOKEN });
  assert.equal(all.body.changes.some((entry) => entry.chat?.meta?.id === "remote-code"), false);

  // A full direct-coding chat is refused outright: only the stub may travel.
  const full = chat("remote-full");
  full.meta.kind = "coding";
  const refused = await request("/sync/chats", {
    method: "POST",
    body: { chats: [full] },
  });
  assert.equal(refused.status, 400);
  assert.match(refused.body.error.message, /direct coding chat/i);
});
test("the newer ownership epoch wins over a newer clock", async (t) => {
  const { request } = await setup(t);
  // The phone ran the turn at epoch 1 and was suspended mid-stream.
  await request("/sync/chats", {
    method: "POST",
    body: {
      chats: [
        {
          ...chat("chat-lease", { updatedAt: 1000, messages: [message("m1", "phone partial", 1000, "streaming")] }),
          meta: { ...chat("chat-lease").meta, updatedAt: 1000, leaseDevice: "device-phone", leaseEpoch: 1 },
        },
      ],
    },
  });
  // The laptop claimed the chat at epoch 2 and wrote its rounds; its clock is behind.
  const adopted = await request("/sync/chats", {
    method: "POST",
    token: SECOND_TOKEN,
    body: {
      chats: [
        {
          ...chat("chat-lease", { updatedAt: 500, messages: [message("m1", "laptop answer", 500, "complete")] }),
          meta: { ...chat("chat-lease").meta, updatedAt: 500, leaseDevice: "device-laptop", leaseEpoch: 2 },
        },
      ],
    },
  });
  assert.equal(adopted.body.results[0].chat.messages[0].content, "laptop answer");
  assert.equal(adopted.body.results[0].chat.meta.leaseEpoch, 2);
  // The phone wakes and pushes its stale epoch-1 copy with a newer stamp: it loses.
  const stale = await request("/sync/chats", {
    method: "POST",
    body: {
      chats: [
        {
          ...chat("chat-lease", { updatedAt: 9000, messages: [message("m1", "phone partial", 9000, "streaming")] }),
          meta: { ...chat("chat-lease").meta, updatedAt: 9000, leaseDevice: "device-phone", leaseEpoch: 1 },
        },
      ],
    },
  });
  // The merge keeps the laptop's copy, so the stored chat is unchanged (the
  // server answers unchanged) — and a pull says whose rounds it holds.
  assert.equal(stale.body.results[0].unchanged, true);
  const kept = (await request("/sync/changes?since=0")).body.changes.find(
    (entry) => entry.id === "chat-lease",
  );
  assert.equal(kept.chat.messages[0].content, "laptop answer");
  assert.equal(kept.chat.meta.leaseEpoch, 2);
});

function v2Meta(id, { title = "New chat", updatedAt = 1000, createdAt = 1000, ...rest } = {}) {
  return {
    id,
    title,
    createdAt,
    updatedAt,
    pinned: false,
    pinnedAt: null,
    messageCount: 0,
    preview: "",
    ...rest,
  };
}

function v2Message(
  id,
  content,
  { createdAt = 1000, status = "complete", role = "assistant", hidden } = {},
) {
  return {
    id,
    role,
    content,
    createdAt,
    status,
    ...(hidden === undefined ? {} : { hidden }),
  };
}

function pushV2(request, entries, token) {
  return request("/sync/v2/chats", {
    method: "POST",
    ...(token === undefined ? {} : { token }),
    body: { chats: entries },
  });
}

function sortedIds(messages) {
  return messages.map((message) => message.id).sort();
}

test("v2 push creates the chat, the meta feed entry, the delta and the window", async (t) => {
  const { request } = await setup(t);
  const m1 = v2Message("m1", "first");
  const m2 = v2Message("m2", "second");
  const meta = v2Meta("row-chat", { title: "Row chat", updatedAt: 2000 });
  const pushed = await pushV2(request, [
    { id: "row-chat", meta, baseRev: 0, order: ["m1", "m2"], rows: [m1, m2] },
  ]);
  assert.equal(pushed.status, 200);
  const result = pushed.body.results[0];
  assert.equal(result.id, "row-chat");
  assert.equal(result.deleted, false);
  assert.equal(result.unchanged, undefined);
  assert.equal(result.rev, 1);
  assert.equal(result.orderRev, 1);
  assert.deepEqual(result.order, ["m1", "m2"]);
  assert.deepEqual(result.upserts, []);
  assert.deepEqual(result.removed, []);
  assert.equal(result.meta.title, "Row chat");
  assert.equal(result.meta.messageCount, 2);
  assert.equal(result.meta.preview, "second");
  assert.ok("device" in pushed.body);
  assert.ok(pushed.body.cursor > 0);

  const feed = await request("/sync/v2/changes?since=0");
  assert.equal(feed.status, 200);
  const change = feed.body.changes.find((entry) => entry.id === "row-chat");
  assert.equal(change.kind, "chat");
  assert.equal(change.deleted, false);
  assert.equal(change.rev, 1);
  assert.equal(change.orderRev, 1);
  assert.equal(change.updatedAt, 2000);
  assert.equal(change.chat, undefined);
  assert.equal(change.messages, undefined);
  assert.equal(change.meta.title, "Row chat");
  const expectedDigests = new Map([
    ["m1", messageDigest(canonicalMessage(m1))],
    ["m2", messageDigest(canonicalMessage(m2))],
  ]);
  assert.equal(change.manifest, manifestHash(["m1", "m2"], expectedDigests));

  const messages = await request("/sync/v2/chats/row-chat/messages?since=0");
  assert.equal(messages.status, 200);
  assert.equal(messages.body.rev, 1);
  assert.equal(messages.body.orderRev, 1);
  assert.equal(messages.body.hasMore, false);
  assert.deepEqual(messages.body.order, ["m1", "m2"]);
  assert.deepEqual(sortedIds(messages.body.upserts), ["m1", "m2"]);
  assert.deepEqual(messages.body.removed, []);
  assert.equal(messages.body.meta.title, "Row chat");

  const noOrder = await request("/sync/v2/chats/row-chat/messages?since=1&orev=1");
  assert.equal(noOrder.body.order, undefined);
  assert.deepEqual(noOrder.body.upserts, []);
  assert.deepEqual(noOrder.body.removed, []);
  assert.equal(noOrder.body.rev, 1);

  const tail = await request("/sync/v2/chats/row-chat/window?limit=1");
  assert.equal(tail.status, 200);
  assert.deepEqual(tail.body.order, ["m1", "m2"]);
  assert.deepEqual(tail.body.rows.map((m) => m.id), ["m2"]);
  assert.equal(tail.body.hasMoreBefore, true);
  assert.equal(tail.body.rev, 1);
  assert.equal(tail.body.orderRev, 1);

  const before = await request("/sync/v2/chats/row-chat/window?before=m2&limit=1");
  assert.deepEqual(before.body.rows.map((m) => m.id), ["m1"]);
  assert.equal(before.body.hasMoreBefore, false);

  const status = await request("/sync/status");
  const metaString = canonicalJson(result.meta);
  const ordString = JSON.stringify(["m1", "m2"]);
  const expectedBytes =
    metaString.length +
    ordString.length +
    canonicalMessage(m1).length +
    canonicalMessage(m2).length;
  assert.equal(status.body.chatBytes, expectedBytes);
  assert.equal(status.body.chats, 1);
});

test("v2 meta-only pushes omit delta arrays and row-only pushes recompute the preview", async (t) => {
  const { request } = await setup(t);
  const m1 = v2Message("m1", "first");
  const m2 = v2Message("m2", "second");
  const meta = v2Meta("meta-chat", { title: "Meta chat", updatedAt: 2000 });
  const created = await pushV2(request, [
    { id: "meta-chat", meta, order: ["m1", "m2"], rows: [m1, m2] },
  ]);
  assert.equal(created.status, 200);
  const firstSeq = created.body.results[0].seq;

  const renamed = await pushV2(request, [
    {
      id: "meta-chat",
      meta: { ...meta, title: "Renamed", pinned: true, pinnedAt: 1500, updatedAt: 3000 },
      baseRev: 0,
      baseOrderRev: 1,
    },
  ]);
  assert.equal(renamed.status, 200);
  const metaResult = renamed.body.results[0];
  assert.equal(metaResult.rev, 2);
  assert.equal(metaResult.orderRev, 1);
  assert.ok(metaResult.seq > firstSeq);
  assert.equal(metaResult.meta.title, "Renamed");
  assert.equal(metaResult.meta.pinned, true);
  assert.equal(metaResult.meta.pinnedAt, 1500);
  assert.equal(metaResult.meta.updatedAt, 3000);
  assert.equal(metaResult.meta.messageCount, 2);
  assert.equal(metaResult.meta.preview, "second");
  assert.equal("order" in metaResult, false);
  assert.equal("upserts" in metaResult, false);
  assert.equal("removed" in metaResult, false);

  const longContent = "line one\nline " + "x".repeat(200);
  const m3 = v2Message("m3", longContent);
  const rowOnly = await pushV2(request, [
    { id: "meta-chat", baseRev: 2, baseOrderRev: 1, rows: [m3], removed: ["m1"] },
  ]);
  assert.equal(rowOnly.status, 200);
  const rowResult = rowOnly.body.results[0];
  assert.equal(rowResult.rev, 3);
  assert.equal(rowResult.orderRev, 2);
  assert.deepEqual(rowResult.order, ["m2", "m3"]);
  assert.equal(rowResult.meta.title, "Renamed");
  assert.equal(rowResult.meta.pinned, true);
  assert.equal(rowResult.meta.updatedAt, 3000);
  assert.equal(rowResult.meta.messageCount, 2);
  assert.equal(
    rowResult.meta.preview,
    longContent.replace(/\n/g, " ").slice(0, 160) + "…",
  );
  assert.deepEqual(rowResult.upserts, []);
  assert.deepEqual(rowResult.removed, []);

  const after = await request("/sync/v2/chats/meta-chat/messages?since=2&orev=1");
  assert.deepEqual(after.body.order, ["m2", "m3"]);
  assert.deepEqual(sortedIds(after.body.upserts), ["m3"]);
  assert.deepEqual(after.body.removed, ["m1"]);
  assert.equal(after.body.rev, 3);

  const fresh = await request("/sync/v2/chats/meta-chat/messages?since=0&orev=0");
  assert.deepEqual(fresh.body.order, ["m2", "m3"]);
  assert.deepEqual(sortedIds(fresh.body.upserts), ["m2", "m3"]);
  assert.deepEqual(fresh.body.removed, []);

  const sameOrder = await pushV2(request, [
    {
      id: "meta-chat",
      meta: { ...meta, title: "Renamed again", pinned: true, pinnedAt: 1500, updatedAt: 4000 },
      baseRev: 3,
      baseOrderRev: 2,
      order: ["m2", "m3"],
    },
  ]);
  assert.equal(sameOrder.body.results[0].rev, 4);
  assert.equal(sameOrder.body.results[0].orderRev, 2);
  assert.equal("order" in sameOrder.body.results[0], false);
});

test("v2 unchanged pushes are no-ops and deltas omit the client's own rows", async (t) => {
  const { request } = await setup(t);
  const meta = v2Meta("quiet-chat", { title: "Quiet", updatedAt: 2000 });
  const m1 = {
    id: "m1",
    role: "assistant",
    content: "",
    createdAt: 1000,
    status: "complete",
    toolCalls: [{ id: "call_1", name: "execute_code", arguments: { machine: "BMO", code: "1 + 1" } }],
  };
  const first = await pushV2(request, [
    { id: "quiet-chat", meta, baseRev: 0, order: ["m1"], rows: [m1] },
  ]);
  assert.equal(first.status, 200);
  const firstResult = first.body.results[0];
  assert.equal(firstResult.rev, 1);
  assert.equal(firstResult.upserts.length, 1);
  assert.equal(typeof firstResult.upserts[0].toolCalls[0].arguments, "string");
  assert.deepEqual(JSON.parse(firstResult.upserts[0].toolCalls[0].arguments), {
    machine: "BMO",
    code: "1 + 1",
  });
  const storedM1 = JSON.parse(canonicalMessage(m1));

  const m2 = v2Message("m2", "added");
  const second = await pushV2(request, [
    {
      id: "quiet-chat",
      meta: { ...meta, updatedAt: 2100 },
      baseRev: 1,
      baseOrderRev: 1,
      order: ["m1", "m2"],
      rows: [m2],
    },
  ]);
  assert.equal(second.status, 200);
  assert.equal(second.body.results[0].rev, 2);
  assert.deepEqual(second.body.results[0].upserts, []);

  // A stale push that changes nothing still receives what it missed.
  const stale = await pushV2(request, [
    {
      id: "quiet-chat",
      meta: { ...meta, updatedAt: 2100 },
      baseRev: 1,
      baseOrderRev: 1,
      rows: [storedM1],
    },
  ]);
  const staleResult = stale.body.results[0];
  assert.equal(staleResult.unchanged, true);
  assert.equal(staleResult.rev, 2);
  assert.deepEqual(sortedIds(staleResult.upserts), ["m2"]);
  assert.deepEqual(staleResult.removed, []);

  // The same push again, with the row the server would return, needs no delta
  // because the stored body is byte-identical to the sent canonical body.
  const stable = await pushV2(request, [
    {
      id: "quiet-chat",
      meta: { ...meta, updatedAt: 2100 },
      baseRev: 1,
      baseOrderRev: 1,
      rows: [v2Message("m2", "added")],
    },
  ]);
  const stableResult = stable.body.results[0];
  assert.equal(stableResult.unchanged, true);
  assert.equal(stableResult.rev, 2);
  assert.equal(stableResult.seq, second.body.results[0].seq);
  assert.equal(stable.body.cursor, second.body.cursor);
  assert.deepEqual(stableResult.upserts, []);
  assert.deepEqual(stableResult.removed, []);
  const feed = await request("/sync/v2/changes?since=" + second.body.cursor);
  assert.equal(feed.body.changes.length, 0);
  assert.equal(feed.body.hasMore, false);
});

test("v2 merges rows and orders by anchor and ownership", async (t) => {
  const { request } = await setup(t);
  const metaA = v2Meta("merge-chat", { title: "From A", updatedAt: 2000 });
  const a1 = v2Message("m1", "one");
  const a2 = v2Message("m2", "two");
  const a3 = v2Message("m3", "three");
  const pushedA = await pushV2(request, [
    { id: "merge-chat", meta: metaA, baseRev: 0, order: ["m1", "m2", "m3"], rows: [a1, a2, a3] },
  ]);
  assert.equal(pushedA.body.results[0].rev, 1);

  const mB = v2Message("mB", "from B");
  const pushedB = await pushV2(
    request,
    [
      {
        id: "merge-chat",
        meta: v2Meta("merge-chat", { title: "From B", updatedAt: 1000 }),
        baseRev: 1,
        baseOrderRev: 1,
        order: ["m1", "mB"],
        rows: [mB],
      },
    ],
    SECOND_TOKEN,
  );
  assert.equal(pushedB.status, 200);
  const resultB = pushedB.body.results[0];
  assert.equal(resultB.rev, 2);
  assert.equal(resultB.orderRev, 2);
  assert.deepEqual(resultB.order, ["m1", "mB", "m2", "m3"]);
  assert.equal(resultB.meta.title, "From A");
  assert.equal(resultB.meta.messageCount, 4);
  assert.equal(resultB.meta.preview, "three");
  assert.deepEqual(resultB.upserts, []);
  assert.deepEqual(resultB.removed, []);

  const pulled = await request("/sync/v2/chats/merge-chat/messages?since=0&orev=0");
  assert.deepEqual(pulled.body.order, ["m1", "mB", "m2", "m3"]);
  assert.deepEqual(sortedIds(pulled.body.upserts), ["m1", "m2", "m3", "mB"]);

  const mNew = v2Message("mNew", "from C");
  const pushedC = await pushV2(request, [
    {
      id: "merge-chat",
      meta: v2Meta("merge-chat", { title: "From C", updatedAt: 3000 }),
      baseRev: 2,
      baseOrderRev: 2,
      order: ["m2", "mNew"],
      rows: [mNew],
    },
  ]);
  const resultC = pushedC.body.results[0];
  assert.equal(resultC.rev, 3);
  assert.equal(resultC.orderRev, 3);
  assert.deepEqual(resultC.order, ["m1", "mB", "m2", "m3", "mNew"]);
  assert.equal(resultC.meta.title, "From C");
  assert.deepEqual(resultC.upserts, []);
  assert.deepEqual(resultC.removed, []);

  const epochMeta = await pushV2(request, [
    {
      id: "merge-chat",
      meta: {
        ...v2Meta("merge-chat", { title: "Epoch two", updatedAt: 500 }),
        leaseDevice: "device-two",
        leaseEpoch: 2,
      },
      baseRev: 3,
      baseOrderRev: 3,
    },
  ]);
  assert.equal(epochMeta.body.results[0].rev, 4);
  assert.equal(epochMeta.body.results[0].meta.leaseEpoch, 2);
  assert.equal(epochMeta.body.results[0].meta.title, "From C");

  const mD = v2Message("mD", "from D");
  const pushedD = await pushV2(
    request,
    [
      {
        id: "merge-chat",
        meta: {
          ...v2Meta("merge-chat", { title: "From D", updatedAt: 9000 }),
          leaseDevice: "device-one",
          leaseEpoch: 1,
        },
        baseRev: 4,
        baseOrderRev: 3,
        order: ["m3", "mD", "m1"],
        rows: [mD],
      },
    ],
    SECOND_TOKEN,
  );
  assert.equal(pushedD.status, 200);
  const resultD = pushedD.body.results[0];
  assert.equal(resultD.rev, 5);
  assert.equal(resultD.orderRev, 4);
  assert.deepEqual(resultD.order, ["m1", "mB", "m2", "m3", "mD", "mNew"]);
  assert.equal(resultD.meta.leaseEpoch, 2);
  assert.equal(resultD.meta.leaseDevice, "device-two");
  assert.equal(resultD.meta.title, "From D");
  assert.equal(resultD.meta.updatedAt, 9000);
  assert.equal(resultD.meta.messageCount, 6);
  assert.equal(resultD.meta.preview, "from C");
  assert.deepEqual(resultD.upserts, []);
  assert.deepEqual(resultD.removed, []);
});

test("v2 row status precedence keeps a complete row against in-flight snapshots", async (t) => {
  const { request } = await setup(t);
  const meta = v2Meta("status-chat", { title: "Status", updatedAt: 2000 });
  const complete = v2Message("m1", "final answer");
  const streaming = v2Message("m2", "partial", { status: "streaming" });
  const first = await pushV2(request, [
    { id: "status-chat", meta, baseRev: 0, order: ["m1", "m2"], rows: [complete, streaming] },
  ]);
  assert.equal(first.status, 200);
  const second = await pushV2(request, [
    {
      id: "status-chat",
      meta: { ...meta, updatedAt: 2500 },
      baseRev: 1,
      baseOrderRev: 1,
      rows: [
        v2Message("m1", "late partial", { status: "streaming" }),
        v2Message("m2", "now final", { status: "complete" }),
        v2Message("m3", "cut off", { status: "aborted" }),
      ],
    },
  ]);
  assert.equal(second.status, 200);
  assert.equal(second.body.results[0].rev, 2);
  assert.equal(second.body.results[0].meta.messageCount, 3);
  assert.equal(second.body.results[0].meta.preview, "cut off");

  const pulled = await request("/sync/v2/chats/status-chat/messages?since=0&orev=0");
  const byId = new Map(pulled.body.upserts.map((m) => [m.id, m]));
  assert.equal(byId.get("m1").content, "final answer");
  assert.equal(byId.get("m2").content, "now final");
  assert.equal(byId.get("m2").status, "complete");
  assert.equal(byId.get("m3").status, "aborted");
  assert.deepEqual(pulled.body.order, ["m1", "m2", "m3"]);

  for (const status of ["aborted", "interrupted", "streaming"]) {
    const stale = await pushV2(request, [
      {
        id: "status-chat",
        baseRev: 2,
        baseOrderRev: 2,
        rows: [v2Message("m1", "revised " + status, { status })],
      },
    ]);
    assert.equal(stale.status, 200);
    assert.equal(stale.body.results[0].unchanged, true);
    assert.equal(stale.body.results[0].rev, 2);
  }
  const check = await request("/sync/v2/chats/status-chat/window?before=m2&limit=10");
  assert.deepEqual(check.body.rows.map((m) => m.id), ["m1"]);
  assert.equal(check.body.rows[0].content, "final answer");

  const newer = await pushV2(request, [
    {
      id: "status-chat",
      baseRev: 2,
      baseOrderRev: 2,
      rows: [v2Message("m1", "even better", { status: "complete" })],
    },
  ]);
  assert.equal(newer.body.results[0].rev, 3);
  const after = await request("/sync/v2/chats/status-chat/window?before=m2&limit=10");
  assert.equal(after.body.rows[0].content, "even better");
});

test("v2 chat and row tombstones beat stale pushes and restore revives the chat", async (t) => {
  const { request } = await setup(t);
  const meta = v2Meta("tomb-chat", { title: "Tomb", updatedAt: 2000 });
  const m1 = v2Message("m1", "one");
  const m2 = v2Message("m2", "two");
  const created = await pushV2(request, [
    { id: "tomb-chat", meta, baseRev: 0, order: ["m1", "m2"], rows: [m1, m2] },
  ]);
  const seq1 = created.body.results[0].seq;

  const ghost = await pushV2(request, [{ id: "ghost-chat", deleted: true, updatedAt: 100 }]);
  assert.equal(ghost.status, 200);
  assert.equal(ghost.body.results[0].deleted, true);
  assert.equal(ghost.body.results[0].rev, 1);

  const deleted = await pushV2(request, [
    { id: "tomb-chat", deleted: true, updatedAt: 5000 },
  ]);
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.results[0].deleted, true);
  assert.equal(deleted.body.results[0].rev, 2);
  const deleteSeq = deleted.body.results[0].seq;
  assert.ok(deleteSeq > seq1);

  const deletedFeed = await request("/sync/v2/changes?since=" + created.body.cursor);
  const deletedEntry = deletedFeed.body.changes.find((entry) => entry.id === "tomb-chat");
  assert.equal(deletedEntry.deleted, true);
  assert.equal(deletedEntry.rev, 2);
  assert.equal(deletedEntry.meta, undefined);
  assert.equal(deletedEntry.updatedAt, 5000);

  for (const suffix of ["messages?since=0", "window"]) {
    const response = await request("/sync/v2/chats/tomb-chat/" + suffix);
    assert.equal(response.status, 404);
    assert.equal(response.body.error.code, "not_found");
  }

  const stale = await pushV2(request, [
    { id: "tomb-chat", meta, baseRev: 1, baseOrderRev: 1, order: ["m1", "m2"], rows: [m1, m2] },
  ]);
  assert.equal(stale.body.results[0].deleted, true);
  assert.equal(stale.body.results[0].seq, deleteSeq);
  assert.equal(stale.body.results[0].rev, 2);
  const again = await pushV2(request, [
    { id: "tomb-chat", deleted: true, updatedAt: 6000 },
  ]);
  assert.equal(again.body.results[0].deleted, true);
  assert.equal(again.body.results[0].seq, deleteSeq);
  assert.equal(again.body.cursor, deleted.body.cursor);

  const restored = await pushV2(request, [
    {
      id: "tomb-chat",
      restored: true,
      meta: { ...meta, title: "Restored", updatedAt: 7000 },
      baseRev: 2,
      baseOrderRev: 1,
      order: ["m1", "m2"],
      rows: [m1],
    },
  ]);
  assert.equal(restored.status, 200);
  const restoredResult = restored.body.results[0];
  assert.equal(restoredResult.deleted, false);
  assert.equal(restoredResult.rev, 3);
  assert.equal(restoredResult.orderRev, 1);
  assert.equal(restoredResult.meta.title, "Restored");
  assert.equal(restoredResult.meta.messageCount, 2);
  assert.equal("order" in restoredResult, false);
  assert.deepEqual(restoredResult.upserts, []);
  assert.deepEqual(restoredResult.removed, []);

  const reopened = await request("/sync/v2/chats/tomb-chat/messages?since=0&orev=0");
  assert.equal(reopened.status, 200);
  assert.deepEqual(sortedIds(reopened.body.upserts), ["m1", "m2"]);

  const removed = await pushV2(request, [
    { id: "tomb-chat", baseRev: 3, baseOrderRev: 1, removed: ["m2"] },
  ]);
  const removedResult = removed.body.results[0];
  assert.equal(removedResult.rev, 4);
  assert.equal(removedResult.orderRev, 2);
  assert.deepEqual(removedResult.order, ["m1"]);
  assert.deepEqual(removedResult.removed, []);
  assert.deepEqual(removedResult.upserts, []);

  const delta = await request("/sync/v2/chats/tomb-chat/messages?since=3&orev=1");
  assert.deepEqual(delta.body.order, ["m1"]);
  assert.deepEqual(delta.body.removed, ["m2"]);
  assert.deepEqual(delta.body.upserts, []);

  const fresh = await request("/sync/v2/chats/tomb-chat/messages?since=0&orev=0");
  assert.deepEqual(fresh.body.removed, []);
  assert.deepEqual(sortedIds(fresh.body.upserts), ["m1"]);

  const staleRow = await pushV2(request, [
    { id: "tomb-chat", baseRev: 4, baseOrderRev: 2, rows: [m2] },
  ]);
  assert.equal(staleRow.body.results[0].unchanged, true);
  assert.equal(staleRow.body.results[0].rev, 4);
  const stillGone = await request("/sync/v2/chats/tomb-chat/messages?since=0&orev=0");
  assert.deepEqual(sortedIds(stillGone.body.upserts), ["m1"]);
});

test("v2 messages delta pages whole rev groups", async (t) => {
  const { request } = await setup(t);
  const meta = v2Meta("page-chat", { title: "Page", updatedAt: 1000 });
  const rows = [v2Message("m1", "one"), v2Message("m2", "two"), v2Message("m3", "three")];
  const created = await pushV2(request, [
    { id: "page-chat", meta, baseRev: 0, order: ["m1", "m2", "m3"], rows },
  ]);
  assert.equal(created.body.results[0].rev, 1);

  // A single revision group is never split, even when it exceeds the limit.
  const firstPage = await request("/sync/v2/chats/page-chat/messages?since=0&orev=0&limit=1");
  assert.equal(firstPage.status, 200);
  assert.equal(firstPage.body.hasMore, false);
  assert.equal(firstPage.body.rev, 1);
  assert.deepEqual(firstPage.body.upserts.map((m) => m.id), ["m1", "m2", "m3"]);
  assert.deepEqual(firstPage.body.removed, []);
  assert.deepEqual(firstPage.body.order, ["m1", "m2", "m3"]);

  const update = await pushV2(request, [
    { id: "page-chat", baseRev: 1, baseOrderRev: 1, rows: [v2Message("m1", "one changed")] },
  ]);
  assert.equal(update.body.results[0].rev, 2);
  assert.equal(update.body.results[0].orderRev, 1);
  const add = await pushV2(request, [
    { id: "page-chat", baseRev: 2, baseOrderRev: 1, rows: [v2Message("m4", "four")] },
  ]);
  assert.equal(add.body.results[0].rev, 3);
  assert.equal(add.body.results[0].orderRev, 2);

  const page1 = await request("/sync/v2/chats/page-chat/messages?since=0&orev=0&limit=2");
  assert.equal(page1.body.hasMore, true);
  assert.equal(page1.body.rev, 1);
  assert.deepEqual(page1.body.upserts.map((m) => m.id), ["m2", "m3"]);

  const page2 = await request("/sync/v2/chats/page-chat/messages?since=1&orev=1&limit=2");
  assert.equal(page2.body.hasMore, false);
  assert.equal(page2.body.rev, 3);
  assert.deepEqual(page2.body.upserts.map((m) => m.id), ["m1", "m4"]);
  assert.equal(page2.body.upserts[0].content, "one changed");
  assert.deepEqual(page2.body.order, ["m1", "m2", "m3", "m4"]);

  const small = await request("/sync/v2/chats/page-chat/messages?since=1&orev=2&limit=1");
  assert.equal(small.body.hasMore, true);
  assert.equal(small.body.rev, 2);
  assert.equal(small.body.order, undefined);
  assert.deepEqual(small.body.upserts.map((m) => m.id), ["m1"]);

  const rest = await request("/sync/v2/chats/page-chat/messages?since=2&orev=2&limit=10");
  assert.equal(rest.body.hasMore, false);
  assert.equal(rest.body.rev, 3);
  assert.deepEqual(rest.body.upserts.map((m) => m.id), ["m4"]);
  assert.equal(rest.body.order, undefined);

  const remove = await pushV2(request, [
    { id: "page-chat", baseRev: 3, baseOrderRev: 2, removed: ["m2"] },
  ]);
  assert.equal(remove.body.results[0].rev, 4);
  assert.equal(remove.body.results[0].orderRev, 3);

  const afterRemove = await request("/sync/v2/chats/page-chat/messages?since=3&orev=2&limit=500");
  assert.equal(afterRemove.body.rev, 4);
  assert.deepEqual(afterRemove.body.removed, ["m2"]);
  assert.deepEqual(afterRemove.body.upserts, []);
  assert.deepEqual(afterRemove.body.order, ["m1", "m3", "m4"]);

  const freshRemove = await request("/sync/v2/chats/page-chat/messages?since=0&orev=0&limit=500");
  assert.deepEqual(freshRemove.body.removed, []);
  assert.deepEqual(sortedIds(freshRemove.body.upserts), ["m1", "m3", "m4"]);
  assert.deepEqual(freshRemove.body.order, ["m1", "m3", "m4"]);
});
function rawRequest(origin, path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(body, "utf8");
    const allHeaders = { ...headers };
    if (payload) allHeaders["content-length"] = String(payload.length);
    const request = httpRequest(
      new URL(origin + "/api" + path),
      { method, headers: allHeaders },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    request.on("error", reject);
    if (payload) request.write(payload);
    request.end();
  });
}

test("v2 window pages history with defaults and caps", async (t) => {
  const { request } = await setup(t);
  const count = 230;
  const idsInOrder = Array.from(
    { length: count },
    (_, i) => "m" + String(i + 1).padStart(3, "0"),
  );
  const rows = idsInOrder.map((id, i) => v2Message(id, "message " + (i + 1)));
  const pushed = await pushV2(request, [
    {
      id: "window-chat",
      meta: v2Meta("window-chat", { title: "Window", updatedAt: 1000 }),
      baseRev: 0,
      order: idsInOrder,
      rows,
    },
  ]);
  assert.equal(pushed.status, 200);
  assert.equal(pushed.body.results[0].rev, 1);
  assert.equal(pushed.body.results[0].meta.messageCount, count);

  const tail = await request("/sync/v2/chats/window-chat/window");
  assert.equal(tail.status, 200);
  assert.equal(tail.body.order.length, count);
  assert.equal(tail.body.rows.length, 30);
  assert.deepEqual(tail.body.rows.map((m) => m.id), idsInOrder.slice(-30));
  assert.equal(tail.body.hasMoreBefore, true);

  const capped = await request("/sync/v2/chats/window-chat/window?limit=999");
  assert.equal(capped.body.rows.length, 200);
  assert.deepEqual(capped.body.rows.map((m) => m.id), idsInOrder.slice(-200));

  const middle = await request("/sync/v2/chats/window-chat/window?before=m010&limit=5");
  assert.deepEqual(
    middle.body.rows.map((m) => m.id),
    ["m005", "m006", "m007", "m008", "m009"],
  );
  assert.equal(middle.body.hasMoreBefore, true);

  const start = await request("/sync/v2/chats/window-chat/window?before=m005&limit=5");
  assert.deepEqual(start.body.rows.map((m) => m.id), ["m001", "m002", "m003", "m004"]);
  assert.equal(start.body.hasMoreBefore, false);

  const first = await request("/sync/v2/chats/window-chat/window?before=m001&limit=5");
  assert.deepEqual(first.body.rows, []);
  assert.equal(first.body.hasMoreBefore, false);
  assert.equal(first.body.order.length, count);

  const stale = await request("/sync/v2/chats/window-chat/window?before=m999");
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, "stale_window");

  const unknown = await request("/sync/v2/chats/missing-chat/window");
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error.code, "not_found");
});

test("v2 push sets deltaMore when the delta would exceed 4 MB", async (t) => {
  const { request } = await setup(t);
  const bigContent = "x".repeat(4 * 1024 * 1024 + 4096);
  const big = v2Message("mBig", bigContent);
  const meta = v2Meta("big-chat", { title: "Big", updatedAt: 1000 });
  const created = await pushV2(request, [
    { id: "big-chat", meta, baseRev: 0, order: ["mBig"], rows: [big] },
  ]);
  assert.equal(created.status, 200);
  assert.equal(created.body.results[0].rev, 1);
  assert.deepEqual(created.body.results[0].upserts, []);

  const small = v2Message("mSmall", "tiny");
  const second = await pushV2(request, [
    {
      id: "big-chat",
      meta: { ...meta, updatedAt: 1100 },
      baseRev: 0,
      baseOrderRev: 1,
      order: ["mBig", "mSmall"],
      rows: [small],
    },
  ]);
  assert.equal(second.status, 200);
  const result = second.body.results[0];
  assert.equal(result.rev, 2);
  assert.equal(result.deltaMore, true);
  assert.equal("upserts" in result, false);
  assert.equal("removed" in result, false);
  assert.deepEqual(result.order, ["mBig", "mSmall"]);

  const delta = await request("/sync/v2/chats/big-chat/messages?since=0&orev=0");
  assert.equal(delta.status, 200);
  assert.equal(delta.body.upserts.length, 2);
  assert.equal(
    delta.body.upserts.find((m) => m.id === "mBig").content.length,
    bigContent.length,
  );
});

test("v2 quota rejections roll the whole batch back", async (t) => {
  const { request } = await setup(t, { SYNC_CHAT_MAX_BYTES: 2048 });
  const bigRow = v2Message("m1", "x".repeat(4096));
  const response = await pushV2(request, [
    {
      id: "small-chat",
      meta: v2Meta("small-chat"),
      order: ["m1"],
      rows: [v2Message("m1", "ok")],
    },
    {
      id: "big-chat",
      meta: v2Meta("big-chat"),
      order: ["m1"],
      rows: [bigRow],
    },
  ]);
  assert.equal(response.status, 413);
  assert.equal(response.body.error.code, "chat_too_large");
  const changes = await request("/sync/v2/changes?since=0");
  assert.equal(changes.body.changes.length, 0);
  const status = await request("/sync/status");
  assert.equal(status.body.chats, 0);
  assert.equal(status.body.cursor, 0);
});

test("v2 account quota and chat count rejections roll back", async (t) => {
  const { request } = await setup(t, { SYNC_CHAT_QUOTA_BYTES: 350 });
  const entry = (id) => ({
    id,
    meta: v2Meta(id, { title: "Quota", updatedAt: 1000 }),
    baseRev: 0,
    order: ["m1"],
    rows: [v2Message("m1", "ok")],
  });
  const over = await pushV2(request, [entry("quota-a"), entry("quota-b")]);
  assert.equal(over.status, 413);
  assert.equal(over.body.error.code, "chat_quota");
  const status = await request("/sync/status");
  assert.equal(status.body.chats, 0);
  assert.equal(status.body.chatBytes, 0);
  assert.equal(status.body.cursor, 0);

  // One of the two chats fits, so the rejection was the account total.
  const single = await pushV2(request, [entry("quota-a")]);
  assert.equal(single.status, 200);
});

test("v2 chat count limit rejects new chats", async (t) => {
  const { request } = await setup(t, { SYNC_MAX_CHATS: 1 });
  const entry = (id) => ({
    id,
    meta: v2Meta(id, { title: "One", updatedAt: 1000 }),
    order: ["m1"],
    rows: [v2Message("m1", "ok")],
  });
  const first = await pushV2(request, [entry("only-one")]);
  assert.equal(first.status, 200);
  const second = await pushV2(request, [entry("too-many")]);
  assert.equal(second.status, 413);
  assert.equal(second.body.error.code, "chat_quota");
  const changes = await request("/sync/v2/changes?since=0");
  assert.equal(changes.body.changes.length, 1);
  assert.equal(changes.body.changes[0].id, "only-one");
});

test("v2 validates ids, shapes and auth, and a bad entry rolls the batch back", async (t) => {
  const { request, db } = await setup(t);
  const cases = [
    [{ id: "bad id", meta: v2Meta("bad id") }, "Invalid chat id."],
    [
      { id: "bad-meta", meta: { ...v2Meta("bad-meta"), id: "other-id" } },
      "A chat is not shaped like a Hook conversation.",
    ],
    [
      {
        id: "bad-row",
        meta: v2Meta("bad-row"),
        order: ["m1"],
        rows: [{ id: "m1", role: "assistant", content: "no status" }],
      },
      "A message is not shaped like a Hook message.",
    ],
    [
      { id: "bad-removed", meta: v2Meta("bad-removed"), removed: ["has space"] },
      "Invalid message id.",
    ],
    [
      { id: "bad-order", meta: v2Meta("bad-order"), order: ["has space"] },
      "Invalid message id in order.",
    ],
    [
      {
        id: "bad-coding",
        meta: { ...v2Meta("bad-coding"), kind: "coding" },
      },
      "A direct coding chat belongs to one machine; only its stub can sync.",
    ],
    [{ id: "no-meta" }, "A chat push needs meta."],
  ];
  for (const [entry, message] of cases) {
    const response = await pushV2(request, [entry]);
    assert.equal(response.status, 400, "entry " + entry.id);
    assert.equal(response.body.error.message, message);
  }

  const good = {
    id: "valid-chat",
    meta: v2Meta("valid-chat"),
    order: ["m1"],
    rows: [v2Message("m1", "ok")],
  };
  const batch = await pushV2(request, [good, { id: "bad id" }]);
  assert.equal(batch.status, 400);
  const changes = await request("/sync/v2/changes?since=0");
  assert.equal(changes.body.changes.length, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sync_chats").get().n, 0);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM sync_chat_messages").get().n,
    0,
  );

  const tooMany = await pushV2(
    request,
    Array.from({ length: 11 }, (_, i) => ({
      id: "many-" + i,
      meta: v2Meta("many-" + i),
    })),
  );
  assert.equal(tooMany.status, 400);

  const missing = await request("/sync/v2/chats/unknown-chat/messages");
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, "not_found");
  const badId = await request("/sync/v2/chats/bad%20id/messages");
  assert.equal(badId.status, 400);

  const unauthorized = await request("/sync/v2/changes?since=0", { token: null });
  assert.equal(unauthorized.status, 401);
});

test("v1 adapter reads and writes the row storage after a v2 push", async (t) => {
  const { request } = await setup(t);
  const meta = v2Meta("adapter-chat", { title: "V2 chat", updatedAt: 2000 });
  const m1 = v2Message("m1", "hello");
  const m2 = v2Message("m2", "world");
  const created = await pushV2(request, [
    { id: "adapter-chat", meta, baseRev: 0, order: ["m1", "m2"], rows: [m1, m2] },
  ]);
  assert.equal(created.status, 200);

  const v1Feed = await request("/sync/changes?since=0");
  const entry = v1Feed.body.changes.find((c) => c.id === "adapter-chat");
  assert.equal(entry.kind, "chat");
  assert.equal(entry.chat.meta.title, "V2 chat");
  assert.deepEqual(entry.chat.messages.map((m) => m.id), ["m1", "m2"]);
  assert.equal(entry.chat.meta.messageCount, 2);
  assert.equal(entry.chat.meta.preview, "world");

  const doc = structuredClone(entry.chat);
  doc.meta.title = "Renamed by v1";
  doc.meta.updatedAt = 3000;
  doc.messages.push(message("m3", "v1 adds", 3000));
  const v1Push = await request("/sync/chats", {
    method: "POST",
    token: SECOND_TOKEN,
    body: { chats: [doc] },
  });
  assert.equal(v1Push.status, 200);
  const v1Result = v1Push.body.results[0];
  assert.equal(v1Result.deleted, false);
  assert.deepEqual(v1Result.chat.messages.map((m) => m.id), ["m1", "m2", "m3"]);
  assert.equal(v1Result.chat.meta.title, "Renamed by v1");
  assert.equal(v1Result.chat.meta.messageCount, 3);
  assert.equal(v1Result.chat.meta.preview, "v1 adds");
  assert.ok(v1Push.body.cursor > created.body.cursor);

  const v2Feed = await request("/sync/v2/changes?since=" + created.body.cursor);
  const v2Entry = v2Feed.body.changes.find((c) => c.id === "adapter-chat");
  assert.equal(v2Entry.rev, 2);
  assert.equal(v2Entry.orderRev, 2);
  assert.equal(v2Entry.meta.title, "Renamed by v1");
  const expectedDigests = new Map([
    ["m1", messageDigest(canonicalMessage(m1))],
    ["m2", messageDigest(canonicalMessage(m2))],
    ["m3", messageDigest(canonicalMessage(doc.messages[2]))],
  ]);
  assert.equal(
    v2Entry.manifest,
    manifestHash(["m1", "m2", "m3"], expectedDigests),
  );

  const v2Delta = await request("/sync/v2/chats/adapter-chat/messages?since=1&orev=1");
  assert.equal(v2Delta.body.rev, 2);
  assert.deepEqual(v2Delta.body.order, ["m1", "m2", "m3"]);
  assert.deepEqual(v2Delta.body.upserts.map((m) => m.id), ["m3"]);
  assert.deepEqual(v2Delta.body.removed, []);

  const repeat = await request("/sync/chats", {
    method: "POST",
    token: SECOND_TOKEN,
    body: { chats: [doc] },
  });
  assert.equal(repeat.body.results[0].unchanged, true);
  assert.equal(repeat.body.cursor, v1Push.body.cursor);

  const streamingDoc = structuredClone(doc);
  streamingDoc.messages[0] = {
    ...streamingDoc.messages[0],
    content: "partial",
    status: "streaming",
  };
  streamingDoc.meta.updatedAt = 4000;
  const staleV1 = await request("/sync/chats", {
    method: "POST",
    token: SECOND_TOKEN,
    body: { chats: [streamingDoc] },
  });
  assert.equal(staleV1.body.results[0].unchanged, true);
  const still = await request("/sync/v2/chats/adapter-chat/window?before=m2&limit=10");
  assert.equal(still.body.rows[0].content, "hello");

  const deleted = await request("/sync/chats", {
    method: "POST",
    token: SECOND_TOKEN,
    body: { chats: [{ id: "adapter-chat", deleted: true, updatedAt: 9000 }] },
  });
  assert.equal(deleted.body.results[0].deleted, true);
  const gone = await request("/sync/v2/chats/adapter-chat/messages?since=0");
  assert.equal(gone.status, 404);

  const restoreDoc = structuredClone(doc);
  restoreDoc.restored = true;
  restoreDoc.meta.updatedAt = 9500;
  const restored = await request("/sync/chats", {
    method: "POST",
    token: SECOND_TOKEN,
    body: { chats: [restoreDoc] },
  });
  assert.equal(restored.status, 200);
  assert.equal(restored.body.results[0].deleted, false);
  assert.equal(restored.body.results[0].chat.meta.title, "Renamed by v1");
  const back = await request("/sync/v2/chats/adapter-chat/messages?since=0&orev=0");
  assert.equal(back.status, 200);
  assert.deepEqual(sortedIds(back.body.upserts), ["m1", "m2", "m3"]);
  assert.equal(back.body.meta.title, "Renamed by v1");
});

test("legacy v1 document rows are converted to v2 rows once", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "hook-sync-migrate-"));
  const dbPath = join(directory, "signups.sqlite");
  const env = {
    WAITLIST_ORIGIN: "http://127.0.0.1:5173",
    WAITLIST_DB_PATH: dbPath,
    GOOGLE_CLIENT_ID: "hook-sync.apps.googleusercontent.com",
    GOOGLE_CLIENT_SECRET: "fixture",
    WAITLIST_SESSION_SECRET: "s".repeat(48),
    HOOK_GIT_SYNC: "1",
    GIT_ROOT: join(directory, "git"),
    SYNC_ROOT: join(directory, "sync"),
  };
  const initial = createPlatform(env);
  initial.close();
  const legacyMeta = {
    id: "legacy-live",
    title: "Legacy",
    createdAt: 1000,
    updatedAt: 2000,
    pinned: false,
    pinnedAt: null,
    messageCount: 1,
    preview: "hello",
  };
  const legacyDoc = {
    meta: legacyMeta,
    messages: [
      { id: "m1", role: "assistant", content: "hello", createdAt: 1000, status: "complete" },
      {
        id: "m2",
        role: "system",
        content: "[memory]",
        createdAt: 1100,
        status: "complete",
        hidden: true,
      },
      {
        id: "m3",
        role: "tool",
        content: "{\"ok\":true}",
        createdAt: 1200,
        status: "complete",
        toolCallId: "call_1",
      },
    ],
  };
  const db = new DatabaseSync(dbPath);
  db.prepare(
    "INSERT INTO waitlist_signups (google_subject, email, waitlist_status, plan, approved_at) VALUES ('sync-a', 'a@example.test', 'approved', 'pro', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
  ).run();
  db.prepare(
    "INSERT INTO api_tokens (token_hash, google_subject, label, scope, device_id) VALUES (?, 'sync-a', 'test', 'app', 'device-one')",
  ).run(hashToken(APP_TOKEN));
  db.prepare("DELETE FROM sync_migrations WHERE name = 'sync-v2-rows'").run();
  db.prepare(
    "INSERT INTO sync_chats (google_subject, chat_id, seq, updated_at, deleted, hash, body) VALUES ('sync-a', 'legacy-live', 5, 2000, 0, 'old-hash', ?)",
  ).run(gzipSync(Buffer.from(JSON.stringify(legacyDoc))));
  db.prepare(
    "INSERT INTO sync_chats (google_subject, chat_id, seq, updated_at, deleted, hash, body) VALUES ('sync-a', 'legacy-deleted', 6, 1500, 1, '', NULL)",
  ).run();
  db.prepare("INSERT INTO sync_state (google_subject, next_seq) VALUES ('sync-a', 6)").run();
  db.close();

  let platform = createPlatform(env);
  const app = express();
  app.use("/api", platform.router);
  const server = createServer(app);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const origin = "http://127.0.0.1:" + server.address().port;
  t.after(async () => {
    await new Promise((done) => server.close(done));
    if (platform) {
      try {
        platform.close();
      } catch {
        /* already closed */
      }
    }
    rmSync(directory, { recursive: true, force: true });
  });
  const request = async (path, { method = "GET", token = APP_TOKEN, body } = {}) => {
    const response = await fetch(origin + "/api" + path, {
      method,
      headers: {
        ...(token ? { authorization: "Bearer " + token } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  const rows = platform.db
    .prepare(
      "SELECT * FROM sync_chat_messages WHERE google_subject = 'sync-a' AND chat_id = 'legacy-live' ORDER BY message_id",
    )
    .all();
  const chat = platform.db
    .prepare("SELECT * FROM sync_chats WHERE google_subject = 'sync-a' AND chat_id = 'legacy-live'")
    .get();
  const expectedBodies = legacyDoc.messages.map((m) => canonicalMessage(m));
  assert.equal(rows.length, 3);
  assert.equal(chat.body, null);
  assert.equal(chat.rev, 1);
  assert.equal(chat.order_rev, 1);
  assert.equal(chat.hash, chat.manifest);
  assert.equal(chat.meta, canonicalJson(legacyMeta));
  assert.equal(chat.ord, JSON.stringify(["m1", "m2", "m3"]));
  assert.equal(chat.deleted, 0);
  const digests = new Map();
  rows.forEach((row, i) => {
    assert.equal(row.message_id, legacyDoc.messages[i].id);
    assert.equal(row.row_rev, 1);
    assert.equal(row.deleted, 0);
    assert.equal(row.body, expectedBodies[i]);
    assert.equal(row.digest, messageDigest(expectedBodies[i]));
    digests.set(row.message_id, row.digest);
  });
  assert.deepEqual(rows.map((r) => r.visible), [1, 0, 0]);
  assert.equal(chat.manifest, manifestHash(["m1", "m2", "m3"], digests));
  const deletedChat = platform.db
    .prepare("SELECT * FROM sync_chats WHERE chat_id = 'legacy-deleted'")
    .get();
  assert.equal(deletedChat.rev, 1);
  assert.equal(deletedChat.body, null);
  assert.equal(deletedChat.deleted, 1);
  assert.deepEqual(
    platform.db.prepare("SELECT name FROM sync_migrations").all().map((r) => r.name),
    ["sync-v2-rows"],
  );

  const v1Feed = await request("/sync/changes?since=0");
  const legacyEntry = v1Feed.body.changes.find((c) => c.id === "legacy-live");
  assert.equal(legacyEntry.chat.meta.title, "Legacy");
  assert.deepEqual(legacyEntry.chat.messages.map((m) => m.id), ["m1", "m2", "m3"]);
  assert.equal(legacyEntry.chat.meta.messageCount, 1);
  const deletedEntry = v1Feed.body.changes.find((c) => c.id === "legacy-deleted");
  assert.equal(deletedEntry.deleted, true);
  assert.equal(deletedEntry.chat, undefined);

  const v2Feed = await request("/sync/v2/changes?since=0");
  const v2Entry = v2Feed.body.changes.find((c) => c.id === "legacy-live");
  assert.equal(v2Entry.rev, 1);
  assert.equal(v2Entry.orderRev, 1);
  assert.equal(v2Entry.manifest, chat.manifest);
  assert.equal(v2Entry.meta.title, "Legacy");
  const v2Deleted = v2Feed.body.changes.find((c) => c.id === "legacy-deleted");
  assert.equal(v2Deleted.deleted, true);
  assert.equal(v2Deleted.rev, 1);
  assert.equal(v2Deleted.meta, undefined);

  const delta = await request("/sync/v2/chats/legacy-live/messages?since=0&orev=0");
  assert.equal(delta.status, 200);
  assert.deepEqual(delta.body.order, ["m1", "m2", "m3"]);
  assert.deepEqual(sortedIds(delta.body.upserts), ["m1", "m2", "m3"]);
  assert.deepEqual(delta.body.removed, []);

  // Opening the database again does not convert the rows a second time.
  platform.close();
  platform = createPlatform(env);
  const againChat = platform.db
    .prepare("SELECT * FROM sync_chats WHERE chat_id = 'legacy-live'")
    .get();
  assert.equal(againChat.rev, 1);
  assert.equal(
    platform.db
      .prepare("SELECT COUNT(*) AS n FROM sync_chat_messages WHERE chat_id = 'legacy-live'")
      .get().n,
    3,
  );
  platform.close();
  platform = null;
});

test("sync replies over 1 KB are gzipped when the client accepts gzip", async (t) => {
  const { request, origin } = await setup(t);
  const rows = Array.from({ length: 30 }, (_, i) =>
    v2Message("m" + (i + 1), "content ".repeat(10)),
  );
  const meta = v2Meta("gzip-chat", { title: "Gzip", updatedAt: 1000 });
  const order = rows.map((row) => row.id);
  const pushed = await pushV2(request, [
    { id: "gzip-chat", meta, baseRev: 0, order, rows },
  ]);
  assert.equal(pushed.status, 200);

  const auth = { authorization: "Bearer " + APP_TOKEN };
  const v1 = await rawRequest(origin, "/sync/changes?since=0", {
    headers: { ...auth, "accept-encoding": "gzip" },
  });
  assert.equal(v1.status, 200);
  assert.equal(v1.headers["content-encoding"], "gzip");
  assert.match(v1.headers["content-type"], /application\/json/);
  const v1Json = JSON.parse(gunzipSync(v1.body).toString("utf8"));
  assert.equal(
    v1Json.changes.find((c) => c.id === "gzip-chat").chat.messages.length,
    30,
  );

  const identity = await rawRequest(origin, "/sync/changes?since=0", {
    headers: { ...auth, "accept-encoding": "identity" },
  });
  assert.equal(identity.headers["content-encoding"], undefined);
  assert.equal(JSON.parse(identity.body.toString("utf8")).changes.length, v1Json.changes.length);

  const v2Messages = await rawRequest(
    origin,
    "/sync/v2/chats/gzip-chat/messages?since=0&orev=0",
    { headers: { ...auth, "accept-encoding": "gzip" } },
  );
  assert.equal(v2Messages.headers["content-encoding"], "gzip");
  assert.equal(JSON.parse(gunzipSync(v2Messages.body).toString("utf8")).upserts.length, 30);

  const window = await rawRequest(origin, "/sync/v2/chats/gzip-chat/window?limit=30", {
    headers: { ...auth, "accept-encoding": "gzip" },
  });
  assert.equal(window.headers["content-encoding"], "gzip");
  assert.equal(JSON.parse(gunzipSync(window.body).toString("utf8")).rows.length, 30);

  const v1PushBody = JSON.stringify({
    chats: [
      {
        meta: { ...v2Meta("raw-v1"), title: "Raw" },
        messages: rows.slice(0, 20),
      },
    ],
  });
  const v1Push = await rawRequest(origin, "/sync/chats", {
    method: "POST",
    headers: {
      ...auth,
      "content-type": "application/json",
      "accept-encoding": "gzip",
    },
    body: v1PushBody,
  });
  assert.equal(v1Push.status, 200);
  assert.equal(v1Push.headers["content-encoding"], "gzip");
  assert.equal(
    JSON.parse(gunzipSync(v1Push.body).toString("utf8")).results[0].chat.messages.length,
    20,
  );

  const v2PushBody = JSON.stringify({
    chats: [
      {
        id: "raw-v2",
        meta: { ...v2Meta("raw-v2"), title: "T".repeat(500) },
        baseRev: 0,
        order: ["m1", "m2"],
        rows: [
          {
            ...v2Message("m1", "content ".repeat(20)),
            toolCalls: [{ id: "c1", name: "x", arguments: { a: 1 } }],
          },
          {
            ...v2Message("m2", "content ".repeat(20)),
            toolCalls: [{ id: "c2", name: "x", arguments: { b: 2 } }],
          },
        ],
      },
    ],
  });
  const v2Push = await rawRequest(origin, "/sync/v2/chats", {
    method: "POST",
    headers: {
      ...auth,
      "content-type": "application/json",
      "accept-encoding": "gzip",
    },
    body: v2PushBody,
  });
  assert.equal(v2Push.status, 200);
  assert.equal(v2Push.headers["content-encoding"], "gzip");
  const v2PushJson = JSON.parse(gunzipSync(v2Push.body).toString("utf8"));
  assert.equal(v2PushJson.results[0].upserts.length, 2);

  const small = await rawRequest(origin, "/sync/status", {
    headers: { ...auth, "accept-encoding": "gzip" },
  });
  assert.equal(small.status, 200);
  assert.equal(small.headers["content-encoding"], undefined);
  assert.equal(JSON.parse(small.body.toString("utf8")).chats, 3);

  const refused = await rawRequest(origin, "/sync/changes?since=0", {
    headers: { ...auth, "accept-encoding": "gzip;q=0" },
  });
  assert.equal(refused.headers["content-encoding"], undefined);
});

test("purge removes row storage and status counts meta, order and bodies", async (t) => {
  const { request, db } = await setup(t);
  const rows = [v2Message("m1", "one"), v2Message("m2", "two")];
  const pushed = await pushV2(request, [
    {
      id: "purge-chat",
      meta: v2Meta("purge-chat", { title: "Purge", updatedAt: 1000 }),
      baseRev: 0,
      order: ["m1", "m2"],
      rows,
    },
  ]);
  assert.equal(pushed.status, 200);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM sync_chat_messages WHERE google_subject = 'sync-a'").get().n,
    2,
  );
  const status = await request("/sync/status");
  assert.ok(status.body.chatBytes > 0);

  const removed = await request("/sync/account", { method: "DELETE" });
  assert.equal(removed.status, 200);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM sync_chat_messages WHERE google_subject = 'sync-a'").get().n,
    0,
  );
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM sync_chats WHERE google_subject = 'sync-a'").get().n,
    0,
  );
  const after = await request("/sync/status");
  assert.equal(after.body.chatBytes, 0);
  assert.equal(after.body.chats, 0);
  assert.equal(after.body.cursor, 0);
});

test("v2 keeps a tool result beside its call in the order", async (t) => {
  const { request } = await setup(t);
  const call = {
    id: "m2",
    role: "assistant",
    content: "",
    createdAt: 2000,
    status: "complete",
    hidden: true,
    toolCalls: [{ id: "call_1", name: "workspace_tasks", arguments: "{}" }],
  };
  const result = {
    id: "m3",
    role: "tool",
    content: "{\"tasks\":[]}",
    createdAt: 3000,
    status: "complete",
    toolCallId: "call_1",
  };
  const question = v2Message("m1", "what tasks?");
  const frame = {
    id: "memory-frame",
    role: "system",
    content: "[memory rev 1]",
    createdAt: 2500,
    status: "complete",
    hidden: true,
  };
  const pushed = await pushV2(request, [
    {
      id: "tool-chat",
      meta: v2Meta("tool-chat", { title: "Tool", updatedAt: 1000 }),
      baseRev: 0,
      order: ["memory-frame", "m1", "m3", "m2"],
      rows: [frame, question, result, call],
    },
  ]);
  assert.equal(pushed.status, 200);
  assert.deepEqual(pushed.body.results[0].order, ["memory-frame", "m1", "m2", "m3"]);
  const pulled = await request("/sync/v2/chats/tool-chat/window?limit=10");
  assert.deepEqual(
    pulled.body.rows.map((m) => m.id),
    ["memory-frame", "m1", "m2", "m3"],
  );
  assert.equal(pulled.body.meta.messageCount, 1);
  assert.equal(pulled.body.meta.preview, "what tasks?");
});

test("v2 changes carries projects, memory and remote chats like v1 and paginates", async (t) => {
  const { request } = await setup(t);
  const memoryPush = await request("/sync/memory", {
    method: "POST",
    body: { entries: [memory("mem-v2", { text: "Remember this.", updatedAt: 1000 })] },
  });
  assert.equal(memoryPush.status, 200);
  const projectPush = await request("/sync/projects", {
    method: "POST",
    body: {
      projects: [
        { id: "pj_v2feed", name: "v2-feed", description: "Feed test", createdAt: 1000 },
      ],
    },
  });
  assert.equal(projectPush.status, 200);
  const remotePush = await request("/sync/remote-chats", {
    method: "POST",
    body: {
      chats: [
        {
          id: "remote-v2",
          title: "Remote",
          createdAt: 1000,
          updatedAt: 1500,
          state: "idle",
          messageCount: 0,
        },
      ],
    },
  });
  assert.equal(remotePush.status, 200);
  const chatPush = await pushV2(request, [
    { id: "feed-chat", meta: v2Meta("feed-chat", { updatedAt: 2000 }) },
  ]);
  assert.equal(chatPush.status, 200);
  assert.equal(chatPush.body.results[0].orderRev, 0);
  assert.deepEqual(chatPush.body.results[0].order, []);

  const feed = await request("/sync/v2/changes?since=0");
  assert.equal(feed.status, 200);
  const byKey = new Map(feed.body.changes.map((c) => [c.kind + ":" + c.id, c]));
  assert.equal(byKey.get("memory:mem-v2").entry.text, "Remember this.");
  assert.equal(byKey.get("project:pj_v2feed").name, "v2-feed");
  assert.equal(byKey.get("remoteChat:remote-v2").title, "Remote");
  assert.equal(byKey.get("remoteChat:remote-v2").deviceId, "device-one");
  const chatChange = byKey.get("chat:feed-chat");
  assert.equal(chatChange.deleted, false);
  assert.equal(chatChange.rev, 1);
  assert.equal(chatChange.orderRev, 0);
  assert.equal(chatChange.meta.title, "New chat");
  assert.equal(chatChange.meta.messageCount, 0);
  assert.equal(chatChange.meta.preview, "");

  const page1 = await request("/sync/v2/changes?since=0&limit=1");
  assert.equal(page1.body.changes.length, 1);
  assert.equal(page1.body.hasMore, true);
  assert.equal(page1.body.changes[0].kind, "memory");
  const page2 = await request(
    "/sync/v2/changes?since=" + page1.body.cursor + "&limit=1",
  );
  assert.equal(page2.body.changes.length, 1);
  assert.ok(page2.body.changes[0].seq > page1.body.changes[0].seq);
  assert.equal(page2.body.changes[0].kind, "project");
});
