/**
 * The browser's sandbox, and the abstract one: give it a `post`, and it runs a
 * script the same way `crates/hook-code/src/quickjs.rs` does.
 *
 * What it does is deliberately small, because everything that could drift is
 * somewhere else:
 *
 * - **The API** is not here. The Rust side wraps the source with the bindings
 *   (`wrapper.rs`), so a new function never reaches this file.
 * - **The policy** is not here. A host call is posted to Rust, which validates
 *   the arguments, applies the policy and answers with the envelope a script
 *   catches. The Worker holds no credential and can reach nothing on its own.
 * - **The caps** that need an interpreter (memory, stack) are not here either;
 *   a browser's heap is not ours to cap, and the deadline plus terminating the
 *   Worker is what a runaway gets instead.
 *
 * What is here is the part that is genuinely the browser's: strip the types,
 * evaluate in a fresh scope, capture the console, and shape whatever came out
 * into the `Execution` Rust stores.
 */

import { Output } from "./output.ts";
import type {
  FromScript,
  HostEnvelope,
  ScriptError,
  ScriptErrorKind,
  WireExecution,
  WireStart,
} from "./protocol.ts";
import { stripTypes } from "./transform.ts";

export interface SandboxDeps {
  /** Where a message for Rust goes. In a Worker this is `postMessage`. */
  post: (message: FromScript) => void;
  /** The page's clock. Injectable so a test does not have to sleep. */
  now?: () => number;
  setTimer?: (callback: () => void, milliseconds: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Type stripping. Injectable so a test can hand over JavaScript directly. */
  strip?: (source: string) => string;
  /** Evaluation. Injectable for tests and for a host whose CSP forbids `eval`. */
  evaluate?: (source: string) => unknown;
}

export interface Sandbox {
  start(start: WireStart): void;
  /** Rust answered one call. */
  answer(response: HostEnvelope): void;
  /** The turn was stopped. Rust terminates the Worker as well; this unwinds. */
  cancel(): void;
  /** Settles once the execution has been posted. */
  finished: Promise<WireExecution>;
}

/** `undefined` is not a value; a value that cannot be encoded is its own text. */
function toJson(value: unknown): unknown {
  if (value === undefined) return null;
  try {
    const text = JSON.stringify(value);
    return text === undefined ? null : JSON.parse(text);
  } catch {
    return String(value);
  }
}

/**
 * The first `line:column` in a stack, which is the frame that threw.
 *
 * The **last** pair on a line, not the first: V8 prints an indirect-eval frame
 * as `at eval (eval at <anonymous> (caller.ts:12:5), <anonymous>:3:7)`, and the
 * position that matters is the one after `<anonymous>`. QuickJS prints a plain
 * `script.js:3:17`, where first and last are the same pair.
 */
function parseStack(stack: string): { line: number; column: number } | null {
  for (const line of stack.split("\n").slice(0, 8)) {
    const pairs = [...line.matchAll(/:(\d+):(\d+)/g)];
    const last = pairs.at(-1);
    if (last) {
      return { line: Number(last[1]), column: Number(last[2]) };
    }
  }
  return null;
}

/** The same rendering the Rust runtime uses, so both report a timeout alike. */
function seconds(milliseconds: number): string {
  const value = milliseconds / 1000;
  return Math.abs(value - Math.round(value)) < 0.0005
    ? String(Math.round(value))
    : value.toFixed(1);
}

function scriptError(
  kind: ScriptErrorKind,
  message: string,
  extra: Partial<ScriptError> = {},
): ScriptError {
  return {
    kind,
    message,
    line: null,
    column: null,
    last_call: null,
    stack: null,
    ...extra,
  };
}

const HOST_GLOBALS = ["__hook_call", "__hook_out", "__hook_sleep"] as const;

export function createSandbox(deps: SandboxDeps): Sandbox {
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
  const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as never));
  const strip = deps.strip ?? stripTypes;
  const evaluate = deps.evaluate ?? ((source: string) => (0, eval)(source));

  let started = 0;
  let deadline = 0;
  let limits: WireStart["limits"] | null = null;
  let prefixLen = 0;
  let stdout = new Output(0, 0);
  let stderr = new Output(0, 0);
  let pending: Array<(envelope: string) => void> = [];
  /**
   * Sleeps in flight. A stop or the deadline wakes each of them with the reason
   * ("cancelled" / "timeout"), which the wrapper throws — the same answer the
   * native runtime gives, so a stopped script stops at the line it is on.
   */
  let sleepers: Array<{ resolve: (why: string) => void; handle: unknown }> = [];
  let lastCall: string | null = null;
  let cancelled = false;
  let timedOut = false;
  let timer: unknown = null;
  let done = false;

  let settle!: (execution: WireExecution) => void;
  const finished = new Promise<WireExecution>((resolve) => {
    settle = resolve;
  });

  /** Hand the same envelope to every script waiting on a call. */
  function flush(envelope: HostEnvelope): void {
    const waiting = pending;
    pending = [];
    const text = JSON.stringify(envelope);
    for (const resolve of waiting) resolve(text);
  }

  function cancelledError(): ScriptError {
    return scriptError("Cancelled", "the turn was stopped");
  }

  function timeoutError(milliseconds: number): ScriptError {
    return scriptError("Timeout", `execution exceeded ${seconds(milliseconds)} seconds`);
  }

  /** Wake every sleeping script with why it woke ("" when its time simply ran out). */
  function wakeSleepers(why: string): void {
    const waiting = sleepers;
    sleepers = [];
    for (const entry of waiting) {
      clearTimer(entry.handle);
      entry.resolve(why);
    }
  }

  function cleanup(): void {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    for (const entry of sleepers) {
      clearTimer(entry.handle);
    }
    sleepers = [];
    const scope = globalThis as Record<string, unknown>;
    for (const name of HOST_GLOBALS) {
      delete scope[name];
    }
    pending = [];
  }

  function report(execution: WireExecution): void {
    if (done) return;
    done = true;
    cleanup();
    deps.post({ kind: "done", execution });
    settle(execution);
  }

  /**
   * Turn whatever came out into the record Rust stores.
   *
   * The order of the questions is the native runtime's: a stop outranks a
   * deadline, and a deadline outranks the exception the script happened to throw
   * on its way out.
   */
  function shape(thrown: unknown, stripping: boolean): ScriptError {
    if (cancelled) return cancelledError();
    if (timedOut || (limits && now() >= deadline)) {
      return timeoutError(limits?.timeout_ms ?? 0);
    }

    const error = thrown as {
      message?: string;
      stack?: string;
      lastCall?: string;
      hook?: { kind?: string; message?: string };
      loc?: { line?: number; column?: number };
    };

    if (stripping) {
      // The parser's own position is in the wrapped source, so a first-line
      // column is shifted back to the column the model wrote.
      const fromMessage = /\((\d+):(\d+)\)/.exec(error?.message ?? "");
      const line = error?.loc?.line ?? (fromMessage ? Number(fromMessage[1]) : null);
      const column = error?.loc?.column ?? (fromMessage ? Number(fromMessage[2]) : null);
      const mapped =
        line === 1 && column !== null ? Math.max(1, column - prefixLen) : column;
      return scriptError("Syntax", error?.message ?? "the script did not parse", {
        line,
        column: mapped,
      });
    }

    const kind: ScriptErrorKind = error?.hook ? "Host" : "Runtime";
    const message = error?.hook?.message ?? error?.message ?? "the script threw an exception";
    const position = error?.stack ? parseStack(error.stack) : null;
    const line = position?.line ?? null;
    const column =
      position && line === 1 ? Math.max(1, position.column - prefixLen) : (position?.column ?? null);

    return scriptError(kind, message, {
      line,
      column,
      last_call: error?.lastCall ?? lastCall,
      stack: error?.stack ?? null,
    });
  }

  async function run(start: WireStart): Promise<void> {
    let value: unknown = null;
    let error: ScriptError | null = null;
    let stripping = true;

    try {
      const js = strip(start.source);
      stripping = false;
      value = toJson(await evaluate(js));
    } catch (thrown) {
      value = null;
      error = shape(thrown, stripping);
    }

    // A script that ended just as the deadline passed did not finish in time.
    if (!error) {
      if (cancelled) error = cancelledError();
      else if (timedOut || now() >= deadline) error = timeoutError(start.limits.timeout_ms);
    }

    const out = stdout.snapshot();
    const err = stderr.snapshot();
    report({
      value: error ? null : value,
      stdout: out.text,
      stderr: err.text,
      truncated: out.truncated || err.truncated,
      error,
    });
  }

  return {
    start(start: WireStart): void {
      if (done || limits) return;
      limits = start.limits;
      prefixLen = start.prefix_len;
      started = now();
      deadline = started + start.limits.timeout_ms;
      stdout = new Output(start.limits.max_output_bytes, start.limits.max_output_lines);
      stderr = new Output(start.limits.max_output_bytes, start.limits.max_output_lines);

      const scope = globalThis as Record<string, unknown>;
      scope.__hook_out = (stream: string, line: string) => {
        (stream === "stderr" ? stderr : stdout).line(line);
      };
      scope.__hook_sleep = (milliseconds: number) =>
        new Promise<string>((resolve) => {
          const wait =
            Number.isFinite(milliseconds) && milliseconds > 0
              ? Math.min(milliseconds, 60 * 60 * 1000)
              : 0;
          const entry: { resolve: (why: string) => void; handle: unknown } = {
            resolve,
            handle: null,
          };
          entry.handle = setTimer(() => {
            sleepers = sleepers.filter((other) => other !== entry);
            resolve("");
          }, wait);
          sleepers.push(entry);
        });
      // The one boundary. It resolves later with the envelope Rust answered with,
      // which is why the prologue awaits it — `await` on a plain string is the
      // same code path the native runtime takes.
      scope.__hook_call = (name: string, argsJson: string) =>
        new Promise<string>((resolve) => {
          lastCall = name;
          pending.push(resolve);
          let args: unknown = null;
          try {
            args = JSON.parse(argsJson);
          } catch {
            args = null;
          }
          deps.post({ kind: "call", name, args });
        });

      if (start.limits.timeout_ms > 0) {
        timer = setTimer(() => {
          timedOut = true;
          flush({ ok: false, error: { kind: "failed", message: "the execution deadline passed", code: "timeout" } });
          wakeSleepers("timeout");
        }, start.limits.timeout_ms);
      }

      void run(start);
    },

    answer(response: HostEnvelope): void {
      const resolve = pending.shift();
      resolve?.(JSON.stringify(response));
    },

    cancel(): void {
      cancelled = true;
      flush({ ok: false, error: { kind: "cancelled", message: "the turn was stopped" } });
      wakeSleepers("cancelled");
    },

    finished,
  };
}
