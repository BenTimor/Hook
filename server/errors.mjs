/**
 * Sentry error reporting for the account service (`hook-server`).
 *
 * A small envelope client over the runtime's own `fetch`: the server's error
 * surface is three call sites (the express error middleware and the two
 * process handlers), and a few lines are enough to report those without
 * instrumenting every request in the container.
 *
 * What travels: the error type, its message and stack, the environment, the
 * release and a `product: server` tag. Never a request body, headers, cookies,
 * query string, email or any user content.
 *
 * Quiet by default: a production container (`NODE_ENV=production`) reports to
 * the built-in DSN; tests and local dev send nothing. `HOOK_SENTRY_DSN`
 * overrides the DSN at run time, and an empty value turns reporting off. A
 * test run (`NODE_ENV=test` or `NODE_TEST_CONTEXT`) never sends, even with an
 * override. `docs/observability.md` has the whole rule.
 */
import { randomUUID } from "node:crypto";

/** Client key (DSN) of the `hook-server` Sentry project: a public write key. */
export const SERVER_DSN =
  "https://e16a5f9f687ea37a84a2c0cf7d97f83b@o4508704472629248.ingest.de.sentry.io/4512681660383312";

const CLIENT = "hook-server/1.0";

/** The DSN this process reports to, or `null` when reporting is off. */
export function resolveSentryDsn(env = process.env) {
  // Tests never send, whatever the environment says.
  if (env.NODE_ENV === "test" || env.NODE_TEST_CONTEXT) return null;
  if (Object.prototype.hasOwnProperty.call(env, "HOOK_SENTRY_DSN")) {
    const value = String(env.HOOK_SENTRY_DSN ?? "").trim();
    // Set to empty: reporting is deliberately off.
    return value === "" ? null : value;
  }
  // The built-in key reports only from the production container.
  if (env.NODE_ENV !== "production") return null;
  return SERVER_DSN;
}

/** Where an envelope for this DSN goes and which key signs it. */
function envelopeTarget(dsn) {
  let url;
  try {
    url = new URL(dsn);
  } catch {
    return null;
  }
  const key = url.username;
  const projectId = url.pathname.replace(/^\/+/, "");
  if (!key || !projectId) return null;
  return { url: `${url.origin}/api/${projectId}/envelope/`, key };
}

/** V8 stack lines to Sentry frames, oldest first as Sentry expects. */
function framesFromStack(stack) {
  if (typeof stack !== "string") return undefined;
  const frames = [];
  for (const line of stack.split("\n")) {
    const match = /^\s*at\s+(?:(.*?)\s+\()?(.*?):(\d+):(\d+)\)?\s*$/.exec(line);
    if (!match) continue;
    const filename = match[2];
    frames.push({
      ...(match[1] ? { function: match[1] } : {}),
      filename,
      lineno: Number(match[3]),
      colno: Number(match[4]),
      in_app: !/node_modules|node:internal/.test(filename ?? ""),
    });
  }
  frames.reverse();
  return frames.length ? { frames } : undefined;
}

function eventFor(error, env) {
  const object = error && typeof error === "object" ? error : null;
  const type = object && typeof object.name === "string" && object.name ? object.name : "Error";
  const message =
    object && typeof object.message === "string"
      ? object.message
      : String(error ?? "Unknown error");
  const stacktrace = object ? framesFromStack(object.stack) : undefined;
  return {
    event_id: randomUUID().replace(/-/g, ""),
    timestamp: Date.now() / 1000,
    platform: "node",
    level: "error",
    release: env.HOOK_SENTRY_RELEASE || "hook-server",
    environment: env.NODE_ENV === "production" ? "production" : "development",
    tags: { product: "server" },
    exception: {
      values: [
        {
          type,
          value: message.slice(0, 600),
          ...(stacktrace ? { stacktrace } : {}),
        },
      ],
    },
  };
}

/**
 * Report one error. Best effort and never throws: resolves true when the
 * envelope was accepted, false when reporting is off, the DSN is malformed or
 * the request failed. `keepalive` lets a process that is about to exit still
 * deliver the event.
 */
export async function captureError(error, env = process.env) {
  try {
    const dsn = resolveSentryDsn(env);
    if (!dsn) return false;
    const target = envelopeTarget(dsn);
    if (!target) return false;
    const event = eventFor(error, env);
    const envelope =
      JSON.stringify({
        event_id: event.event_id,
        dsn,
        sent_at: new Date().toISOString(),
      }) +
      "\n" +
      JSON.stringify({ type: "event" }) +
      "\n" +
      JSON.stringify(event) +
      "\n";
    const response = await fetch(target.url, {
      method: "POST",
      headers: {
        "content-type": "application/x-sentry-envelope",
        "x-sentry-auth": `Sentry sentry_version=7, sentry_client=${CLIENT}, sentry_key=${target.key}`,
      },
      body: envelope,
      keepalive: true,
      signal: AbortSignal.timeout(5000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Report uncaught exceptions and unhandled rejections. Installed once by the
 * entry point (`waitlist.mjs`). An uncaught exception still ends the process
 * with code 1, as Node does by default; only it waits up to two seconds so the
 * event can leave first.
 */
export function installProcessHandlers(env = process.env) {
  process.on("uncaughtException", (error) => {
    console.error("Hook server: uncaught exception.", error?.stack ?? error);
    captureError(error, env).finally(() => process.exit(1));
    setTimeout(() => process.exit(1), 2000).unref();
  });
  process.on("unhandledRejection", (reason) => {
    console.error("Hook server: unhandled rejection.", reason?.stack ?? reason);
    void captureError(reason, env);
  });
}
