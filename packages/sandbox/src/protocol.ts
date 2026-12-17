/**
 * The messages `hook-code` sends a browser Worker, and the ones it sends back.
 *
 * The Rust side owns this contract (`crates/hook-code/src/wire.rs`) and this file
 * is its other half. Two spellings matter and neither is a style choice:
 *
 * - a script error's `kind` is PascalCase (`"Timeout"`, `"Syntax"`, …) because
 *   `ScriptErrorKind` has no rename rule and `Execution` is already deserialized
 *   from another machine in `engine_turn.rs`. Changing it breaks a conversation
 *   with a Hook older or newer than this build.
 * - a host error's `kind` is snake_case (`"denied"`) because that is the name a
 *   script reads as `error.name`.
 */

/** The kinds a script can fail with, spelled as Rust serializes them. */
export const SCRIPT_ERROR_KINDS = [
  "Syntax",
  "Runtime",
  "Host",
  "Timeout",
  "Cancelled",
  "Limit",
  "Unavailable",
  "Internal",
] as const;

export type ScriptErrorKind = (typeof SCRIPT_ERROR_KINDS)[number];

export interface ScriptError {
  kind: ScriptErrorKind;
  message: string;
  line: number | null;
  column: number | null;
  last_call: string | null;
  stack: string | null;
}

/** What the host answered one call with. The native sandbox builds the same. */
export type HostEnvelope =
  | { ok: true; value: unknown }
  | { ok: false; error: { kind: string; message: string; code?: string | null; call?: string | null } };

export interface WireLimits {
  timeout_ms: number;
  max_output_bytes: number;
  max_output_lines: number;
  max_host_calls: number;
}

export interface WireStart {
  /**
   * The **wrapped** source: prologue, API bindings and the model's code, built
   * by `hook-code`'s `wrapper.rs`. Nothing here knows the API — a new function is
   * a new binding in a string this side never inspects.
   */
  source: string;
  /** Bytes before the model's first line, for shifting line-1 columns back. */
  prefix_len: number;
  limits: WireLimits;
}

export interface WireExecution {
  value: unknown;
  stdout: string;
  stderr: string;
  truncated: boolean;
  error: ScriptError | null;
}

/** Rust → Worker. */
export type ToScript = ({ kind: "run" } & WireStart) | { kind: "return"; response: HostEnvelope };

/** Worker → Rust. `done` is always last. */
export type FromScript =
  | { kind: "call"; name: string; args: unknown }
  | { kind: "done"; execution: WireExecution };
