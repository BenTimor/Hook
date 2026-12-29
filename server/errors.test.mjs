import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { captureError, resolveSentryDsn, SERVER_DSN } from "./errors.mjs";

test("tests and local dev never send, even with an override", () => {
  assert.equal(resolveSentryDsn({}), null);
  assert.equal(resolveSentryDsn({ NODE_ENV: "development" }), null);
  assert.equal(resolveSentryDsn({ NODE_ENV: "test", HOOK_SENTRY_DSN: SERVER_DSN }), null);
  assert.equal(
    resolveSentryDsn({ NODE_ENV: "production", NODE_TEST_CONTEXT: "child-v8", HOOK_SENTRY_DSN: SERVER_DSN }),
    null,
  );
  // Production sends to the built-in key; an empty override turns it off.
  assert.equal(resolveSentryDsn({ NODE_ENV: "production" }), SERVER_DSN);
  assert.equal(resolveSentryDsn({ NODE_ENV: "production", HOOK_SENTRY_DSN: "" }), null);
  // An override is the one way a non-production process reports.
  assert.equal(
    resolveSentryDsn({ NODE_ENV: "development", HOOK_SENTRY_DSN: "https://k@example.test/1" }),
    "https://k@example.test/1",
  );
});

test("an error becomes a small signed envelope with no request or user data", async () => {
  let received = null;
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      received = { url: req.url, headers: req.headers, body };
      res.writeHead(200).end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const error = new Error("boom");
    error.stack =
      "Error: boom\n    at run (C:\\app\\server\\thing.mjs:10:5)\n    at node:internal/x:1:1";
    const ok = await captureError(error, {
      NODE_ENV: "production",
      HOOK_SENTRY_DSN: `http://key123@127.0.0.1:${port}/42`,
      HOOK_SENTRY_RELEASE: "hook-server@test",
    });
    assert.equal(ok, true);
  } finally {
    server.close();
  }
  assert.equal(received.url, "/api/42/envelope/");
  assert.match(received.headers["x-sentry-auth"], /sentry_key=key123/);
  const [header, item, event] = received.body
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(header.dsn, `http://key123@127.0.0.1:${port}/42`);
  assert.equal(item.type, "event");
  assert.equal(event.tags.product, "server");
  assert.equal(event.environment, "production");
  assert.equal(event.release, "hook-server@test");
  assert.equal(event.exception.values[0].type, "Error");
  assert.equal(event.exception.values[0].value, "boom");
  assert.equal(event.request, undefined);
  assert.equal(event.user, undefined);
  const frames = event.exception.values[0].stacktrace.frames;
  assert.equal(frames.length, 2);
  assert.equal(frames.at(-1).function, "run");
  assert.equal(frames.at(-1).in_app, true);
  assert.equal(frames[0].in_app, false);
});

test("reporting off resolves false without touching the network", async () => {
  assert.equal(await captureError(new Error("x"), {}), false);
  assert.equal(await captureError(new Error("x"), { NODE_ENV: "test" }), false);
});
