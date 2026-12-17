/**
 * The browser's half of `hook-code`.
 *
 * A host imports `createSandbox` when it already has a thread (a test, or a page
 * that wants one), and points its Worker at `@hook/sandbox/worker` otherwise.
 * `hook-code`'s `WorkerRuntime` speaks `protocol.ts` to whichever it is.
 */

export { Output, utf8Length } from "./output.ts";
export type { Sandbox, SandboxDeps } from "./sandbox.ts";
export { createSandbox } from "./sandbox.ts";
export { stripTypes } from "./transform.ts";
export type {
  FromScript,
  HostEnvelope,
  ScriptError,
  ScriptErrorKind,
  ToScript,
  WireExecution,
  WireLimits,
  WireStart,
} from "./protocol.ts";
export { SCRIPT_ERROR_KINDS } from "./protocol.ts";
