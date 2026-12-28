/**
 * The browser's sandbox: a script the host asked for, run in a Worker here.
 *
 * Hook Browser's host answers `execute_code` for this computer. The sandbox does
 * not have to be in that process: this page already has one — `@hook/sandbox`,
 * the same code Hook Web runs, held to QuickJS by `crates/hook-code`'s
 * conformance table. So the host hands over the wrapped script and the page runs
 * it, which is what makes "the code the model wrote runs where the person is"
 * true for the browser product too.
 *
 * **What is here is the transport, not the policy.** A call is forwarded to the
 * host (`PageHandler::runCall`) and its envelope handed back to the script; the
 * caps, the deadline, the console limits and the error shapes are the sandbox's,
 * and the policy is the host's. Nothing in this file decides what a call means,
 * which is why adding an API function touches no JavaScript at all: the bindings
 * are in the wrapped source (`hook-code/src/wrapper.rs`).
 *
 * **The Worker is built from a string.** The pak carries one script, so the
 * worker's code is bundled into `panel.mjs` as a string and turned into a blob
 * here. `require-trusted-types-for 'script'` (Chromium's default for chrome://)
 * refuses `new Worker(blob)`, so the URL is minted through one named policy that
 * only accepts a blob — and the CSP in `hook_data_source.cc` is where that name
 * and `'unsafe-eval'` are granted.
 */
import workerSource from "virtual:hook-sandbox-worker";

import { hookHandler, hookMojom, type HookPageHandler } from "./mojom";

/** The policy name the data source's CSP allowlists. Keep the two in step. */
const POLICY = "hook-sandbox";

/** What the host queued: `{source, prefix_len, limits}` (`hook-code/src/wire.rs`). */
interface RunRequest {
  source: string;
  prefix_len: number;
  limits: {
    timeout_ms: number;
    max_output_bytes: number;
    max_output_lines: number;
    max_host_calls: number;
  };
}

/** One message the sandbox posts, in either direction. */
type Frame =
  | { kind: "call"; name: string; args: unknown }
  | { kind: "done"; execution: unknown };

interface TrustedTypesPolicy {
  createScriptURL(url: string): string;
}

interface TrustedTypesFactory {
  createPolicy(
    name: string,
    rules: { createScriptURL: (url: string) => string },
  ): TrustedTypesPolicy;
}

let policy: TrustedTypesPolicy | null = null;

/**
 * The TrustedScriptURL policy, created once.
 *
 * It accepts only the blob this page just made: a policy that returned whatever
 * it was given would be the `'unsafe-inline'` of script URLs.
 */
function scriptUrl(blob: string): string {
  const factory = (globalThis as unknown as { trustedTypes?: TrustedTypesFactory })
    .trustedTypes;
  if (!factory) return blob;
  if (!policy) {
    policy = factory.createPolicy(POLICY, {
      createScriptURL: (url) => {
        if (!url.startsWith("blob:")) {
          throw new TypeError("the sandbox worker is a blob this page made");
        }
        return url;
      },
    });
  }
  return policy.createScriptURL(blob);
}

/** A Worker running `@hook/sandbox`, from the bundle's own copy of it. */
function startWorker(): Worker {
  const blob = URL.createObjectURL(
    new Blob([workerSource], { type: "text/javascript" }),
  );
  const worker = new Worker(scriptUrl(blob));
  // The URL is the Worker's now; revoking it here would be a race with its own
  // load, and one blob per script is the cheapest thing in this file.
  return worker;
}

/**
 * Runs one script and answers the host.
 *
 * Frames go both ways as JSON text: the sandbox's worker entry parses and
 * stringifies, so a message on the wire is a string on both sides of it
 * (`packages/sandbox/src/worker.ts`).
 */
async function run(
  handler: HookPageHandler,
  taskId: string,
  request: RunRequest,
): Promise<void> {
  // The run's deadline on this page's clock, from the budget the host queued the
  // run with (its own run desk was parked with the same `limits.timeout_ms`
  // before the task got here, so this is never earlier than the host's). Each
  // call's timeout is that remainder plus slack: a backstop above the host's own
  // answer, not a ceiling under it, because a host call can take minutes
  // (`docs/browser-host.md`, "A slow request is not a dead host").
  const limitMs = Number(request.limits?.timeout_ms ?? 0);
  const deadline = Number.isFinite(limitMs) && limitMs > 0 ? Date.now() + limitMs : 0;
  const callTimeout = () =>
    deadline > 0
      ? Math.min(Math.max(0, deadline - Date.now()) + 15_000, 0xffffffff)
      : 0;
  let worker: Worker;
  try {
    worker = startWorker();
  } catch (failure) {
    handler.finishRun(
      taskId,
      JSON.stringify({
        ok: false,
        error: `Hook could not start a sandbox in this browser: ${String(failure)}`,
      }),
    );
    return;
  }

  worker.onmessage = (event: MessageEvent) => {
    let frame: Frame;
    try {
      frame = (typeof event.data === "string"
        ? JSON.parse(event.data)
        : event.data) as Frame;
    } catch {
      return;
    }
    if (frame.kind === "call") {
      // One call at a time, as the sandbox sends them: the answer goes back to
      // the same Worker, and the script is what awaits it.
      handler
        .runCall(
          taskId,
          frame.name,
          JSON.stringify(frame.args ?? null),
          Math.round(callTimeout()),
        )
        .then(({ answer }) => {
          worker.postMessage(
            JSON.stringify({ kind: "return", response: JSON.parse(answer) }),
          );
        })
        .catch((failure) => {
          // The browser process could not be reached at all. The script still
          // gets an envelope it can catch, so one lost call does not become a
          // hung run.
          worker.postMessage(
            JSON.stringify({
              kind: "return",
              response: {
                ok: false,
                error: {
                  kind: "unavailable",
                  message: `Hook stopped answering: ${String(failure)}`,
                },
              },
            }),
          );
        });
      return;
    }
    if (frame.kind === "done") {
      worker.terminate();
      handler.finishRun(
        taskId,
        JSON.stringify({ ok: true, execution: frame.execution }),
      );
    }
  };

  worker.onerror = (event) => {
    worker.terminate();
    handler.finishRun(
      taskId,
      JSON.stringify({
        ok: false,
        error: `the sandbox worker failed to start: ${event.message ?? "unknown error"}`,
      }),
    );
  };

  worker.postMessage(
    JSON.stringify({
      kind: "run",
      source: request.source,
      prefix_len: request.prefix_len ?? 0,
      limits: request.limits,
    }),
  );
}

/**
 * Registers this page as the browser's code runner, and returns a teardown.
 *
 * The last page to register answers, so opening the side panel takes over from a
 * tab that was there first — and closing it leaves the browser with no runner,
 * which the host reads as "no page" and answers with its own sandbox rather than
 * a failure. Called once, from the page's boot.
 */
export async function serveCode(): Promise<() => void> {
  const module = await hookMojom();
  const handler = await hookHandler();
  const Receiver = module?.CodeRunnerReceiver;
  if (!Receiver || !handler?.registerCodeRunner) return () => {};

  const receiver = new Receiver({
    run: (taskId: string, request: string) => {
      let parsed: RunRequest;
      try {
        parsed = JSON.parse(request) as RunRequest;
      } catch {
        handler.finishRun(
          taskId,
          JSON.stringify({ ok: false, error: "the run could not be read" }),
        );
        return;
      }
      void run(handler, taskId, parsed);
    },
  });
  handler.registerCodeRunner(receiver.$.bindNewPipeAndPassRemote());
  return () => receiver.$.close?.();
}
