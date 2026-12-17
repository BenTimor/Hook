/**
 * The Worker Hook Browser's sandbox runs in.
 *
 * `@hook/sandbox`'s worker entry, with one thing supplied: **evaluation**. A
 * `chrome://` page is served with `require-trusted-types-for 'script'` (Chromium's
 * default for WebUI, and the right default), so `eval` and `new Function` are
 * refused unless their source is a `TrustedScript` — which is the whole point of
 * the directive. The sandbox's default `evaluate` is `eval`, so this realm makes
 * a policy of its own, named in the data source's CSP
 * (`hook_data_source.cc`, `hook-sandbox`), and evaluates through it.
 *
 * The policy is per realm: the page's own (in `code.ts`, for the Worker's URL) is
 * not visible here, and this Worker's is not visible to the page.
 *
 * A separate entry from `packages/sandbox/src/worker.ts` only because of that:
 * Hook Web has no such directive and needs none of this.
 */
import { createSandbox } from "../../packages/sandbox/src/sandbox.ts";
import type { ToScript } from "../../packages/sandbox/src/protocol.ts";

/** The policy name the data source's CSP allowlists. Keep the two in step. */
const POLICY = "hook-sandbox";

interface TrustedTypesPolicy {
  createScript(source: string): string;
}

interface TrustedTypesFactory {
  createPolicy(name: string, rules: { createScript: (source: string) => string }): TrustedTypesPolicy;
}

interface WorkerScope {
  postMessage: (message: unknown) => void;
  onmessage: ((event: { data: ToScript }) => void) | null;
}

const scope = globalThis as unknown as WorkerScope;
const factory = (globalThis as unknown as { trustedTypes?: TrustedTypesFactory }).trustedTypes;
// Only a string this Worker hands back is evaluated, and the string comes from
// the host: the policy is a way past the directive, not a way around it.
const script = factory
  ? factory.createPolicy(POLICY, { createScript: (source) => source })
  : null;

const sandbox = createSandbox({
  // The wire is JSON text in both directions, because the other end is Rust
  // (`crates/hook-core/src/browser_run.rs` queues the script, `packages/sandbox`'s
  // `worker.ts` documents the same contract).
  post: (message) => scope.postMessage(JSON.stringify(message)),
  evaluate: script
    ? (source: string) => (0, eval)(script.createScript(source))
    : (source: string) => (0, eval)(source),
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
