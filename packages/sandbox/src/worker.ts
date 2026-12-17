/**
 * A browser Worker's entry point for the sandbox.
 *
 * `hook-code` starts one of these per execution and terminates it when the
 * script is done, so there is nothing to reset between runs and nothing to leak
 * between conversations. The messages are `protocol.ts`; the work is
 * `sandbox.ts`.
 *
 * The CSP matters: this script evaluates code, so whatever serves it must allow
 * `script-src` with `'unsafe-eval'` for this worker only. A `chrome://` page
 * denies it by default, which is why the worker is served as its own resource
 * rather than sharing the panel's policy.
 */

import type { ToScript } from "./protocol.ts";
import { createSandbox } from "./sandbox.ts";

/**
 * The bits of a worker global this file uses. Declared structurally rather than
 * pulled from the DOM types, so the package type-checks in a Node-only project
 * and in a page.
 */
interface WorkerScope {
  postMessage: (message: unknown) => void;
  onmessage: ((event: { data: ToScript }) => void) | null;
}

const scope = globalThis as unknown as WorkerScope;

/**
 * The wire is JSON text in both directions, because the other end is Rust:
 * `crates/hook-code/src/worker.rs` posts `JSON.stringify(ToScript)` and parses
 * `FromScript` with `serde_json`. Doing the conversion here is what keeps
 * `sandbox.ts` object-shaped and testable — a message on the wire is a string,
 * and a message inside the sandbox is a value.
 */
const sandbox = createSandbox({
  post: (message) => scope.postMessage(JSON.stringify(message)),
});

scope.onmessage = (event) => {
  const raw = event.data;
  let message: ToScript;
  try {
    message = (typeof raw === "string" ? JSON.parse(raw) : raw) as ToScript;
  } catch {
    return;
  }
  switch (message.kind) {
    case "run":
      sandbox.start(message);
      break;
    case "return":
      sandbox.answer(message.response);
      break;
  }
};
