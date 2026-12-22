/**
 * The shared conformance table, run through the browser sandbox.
 *
 * `crates/hook-code/tests/conformance.rs` runs the same cases through QuickJS.
 * The sources come from `cargo run -p hook-code --example conformance-bundle`,
 * which wraps each case with the real `wrapper.rs` — so both runners execute
 * byte-identical source, and nothing here has to know what a binding looks like.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { utf8Length } from "./output.ts";
import type { HostEnvelope, WireExecution, WireLimits } from "./protocol.ts";
import { createSandbox, type Sandbox } from "./sandbox.ts";

interface Built {
  name: string;
  source: string;
  prefix_len: number;
  limits: WireLimits;
  ok: Record<string, unknown> | null;
  deny: Record<string, { message: string }> | null;
  expect: Record<string, unknown>;
}

/**
 * One table, two runners.
 *
 * The `source` of each case is written by `hook-code`'s own wrapper
 * (`cargo run -p hook-code --example conformance-bundle -- --write`), and
 * `crates/hook-code/tests/conformance.rs` fails if it ever disagrees with what
 * the wrapper produces — so this file never needs a Rust toolchain, and the two
 * sandboxes are never fed different scripts.
 */
const table = fileURLToPath(
  new URL("../../../crates/hook-code/tests/conformance.json", import.meta.url),
);
const suite = JSON.parse(readFileSync(table, "utf8")) as {
  defaults: { limits: WireLimits };
  cases: Built[];
};
const cases = suite.cases;
const defaults = suite.defaults.limits;

/** A case overrides only the caps it means to move. */
function limitsOf(entry: Built): WireLimits {
  return { ...defaults, ...(entry.limits ?? {}) };
}

/** The host half of a case: answer from the table and record what was asked. */
function runCase(entry: Built): Promise<WireExecution & { calls: string[] }> {
  const calls: string[] = [];
  let settle: (execution: WireExecution) => void = () => undefined;
  const finished = new Promise<WireExecution>((resolve) => {
    settle = resolve;
  });

  const sandbox: Sandbox = createSandbox({
    post: (message) => {
      if (message.kind === "done") {
        settle(message.execution);
        return;
      }
      calls.push(message.name);
      const denied = entry.deny?.[message.name];
      const response: HostEnvelope = denied
        ? {
            ok: false,
            error: { kind: "denied", message: denied.message, code: null, call: message.name },
          }
        : { ok: true, value: entry.ok?.[message.name] ?? null };
      sandbox.answer(response);
    },
  });

  sandbox.start({
    source: entry.source,
    prefix_len: entry.prefix_len,
    limits: limitsOf(entry),
  });

  return finished.then((result) => ({ ...result, calls }));
}

for (const entry of cases) {
  test(entry.name, async () => {
    const execution = await runCase(entry);
    const expect = entry.expect;

    if ("value" in expect) {
      assert.deepEqual(execution.value, expect.value, "value");
    }
    if ("stdout" in expect) {
      assert.equal(execution.stdout, expect.stdout, "stdout");
    }
    if ("stderr" in expect) {
      assert.equal(execution.stderr, expect.stderr, "stderr");
    }
    if ("truncated" in expect) {
      assert.equal(execution.truncated, expect.truncated, "truncated");
    }
    if ("stdoutBytesAtMost" in expect) {
      assert.ok(
        utf8Length(execution.stdout) <= (expect.stdoutBytesAtMost as number),
        `stdout is ${utf8Length(execution.stdout)} bytes`,
      );
    }
    if ("stdoutLinesAtMost" in expect) {
      const lines = execution.stdout.split("\n").length - 1;
      assert.ok(lines <= (expect.stdoutLinesAtMost as number), `stdout is ${lines} lines`);
    }
    if ("calls" in expect) {
      assert.deepEqual(execution.calls, expect.calls, "host calls");
    }

    if ("errorKind" in expect) {
      assert.ok(execution.error, `expected a ${String(expect.errorKind)} error, got a result`);
      assert.equal(execution.error.kind, expect.errorKind, "error kind");
    } else {
      assert.equal(execution.error, null, `unexpected error: ${JSON.stringify(execution.error)}`);
    }
    if ("errorLine" in expect) {
      assert.equal(execution.error?.line, expect.errorLine, "error line");
    }
    if ("errorMessageIncludes" in expect) {
      assert.ok(
        execution.error?.message.includes(expect.errorMessageIncludes as string),
        `message ${JSON.stringify(execution.error?.message)} does not include it`,
      );
    }
    if ("errorLastCall" in expect) {
      assert.equal(execution.error?.last_call, expect.errorLastCall, "last call");
    }
    if ("hasStack" in expect) {
      assert.equal(execution.error?.stack != null, expect.hasStack, "stack");
    }
  });
}

test("a stopped execution is reported as stopped", async () => {
  const entry = cases[0];
  const sandbox = createSandbox({ post: () => undefined });
  sandbox.start({
    source: entry.source,
    prefix_len: entry.prefix_len,
    limits: limitsOf(entry),
  });
  sandbox.cancel();
  const execution = await sandbox.finished;
  assert.equal(execution.error?.kind, "Cancelled");
});

test("a stop wakes a sleeping script with the reason, not an answer", async () => {
  const limits: WireLimits = { ...defaults, timeout_ms: 30000 };
  const sandbox = createSandbox({
    post: (message) => {
      if (message.kind === "call") sandbox.answer({ ok: true, value: null });
    },
  });
  sandbox.start({
    source:
      "(async()=>{ const why = await globalThis.__hook_sleep(60000); globalThis.__hook_out('stdout', 'why=' + why); return why; })()",
    prefix_len: 0,
    limits,
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  sandbox.cancel();
  const execution = await sandbox.finished;
  assert.equal(execution.error?.kind, "Cancelled");
  assert.equal(execution.stdout, "why=cancelled\n");
});

test("nothing survives an execution", async () => {
  const limits: WireLimits = {
    ...defaults,
    timeout_ms: 1000,
    max_output_bytes: 1024,
    max_output_lines: 10,
    max_host_calls: 10,
  };
  const sandbox = createSandbox({ post: () => undefined });
  sandbox.start({ source: "(async()=>{})()", prefix_len: 0, limits });
  await sandbox.finished;
  for (const name of ["__hook_call", "__hook_out", "__hook_sleep"]) {
    assert.equal((globalThis as Record<string, unknown>)[name], undefined, name);
  }
});
