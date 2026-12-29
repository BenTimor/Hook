/**
 * Sentry error reporting for Hook's web frontends.
 *
 * Every product's entry point calls `initErrorReporting` before its first
 * render. One Sentry project per surface: Hook and Hook Workspace share
 * `hook-desktop` (the `product` tag tells them apart), Hook Browser's dock
 * uses `hook-browser` and the phone uses `hook-mobile`.
 *
 * What travels: the error and its stack, the release (`<project>@<version>`),
 * the environment and the product tag. Never chat text, prompts, documents,
 * emails or tokens: `sendDefaultPii` is off, breadcrumbs are disabled and
 * `beforeSend` drops the user, request data and extras. The account subject is
 * attached by the Rust backend (which sees it); the frontends do not receive it.
 * `docs/observability.md` has the whole rule.
 *
 * Quiet by default: the built-in DSNs report only from production builds
 * (`import.meta.env.PROD`), so `vite dev`, tests and a plain browser preview
 * send nothing. `VITE_HOOK_SENTRY_DSN` (or the per-project
 * `VITE_HOOK_SENTRY_DSN_DESKTOP` / `_BROWSER` / `_MOBILE`) overrides the
 * DSN at build time; an empty value turns reporting off.
 */
import * as Sentry from "@sentry/react";
import type { ErrorEvent } from "@sentry/react";

/** The Sentry project an event belongs to. */
export type ErrorReportingProject = "hook-desktop" | "hook-browser" | "hook-mobile";

/** The product tag carried by every event. */
export type ErrorReportingProduct = "chat" | "workspace" | "mobile" | "browser";

export interface ErrorReportingOptions {
  project: ErrorReportingProject;
  product: ErrorReportingProduct;
  /** This build's version: the `release` becomes `<project>@<version>`. */
  version: string;
}

/** Client keys (DSNs) of the Sentry projects: public write keys, not secrets. */
const BUILTIN_DSN: Record<ErrorReportingProject, string> = {
  "hook-desktop":
    "https://a7f0336e822269b08e6af09abce037d2@o4508704472629248.ingest.de.sentry.io/4512681654354000",
  "hook-browser":
    "https://690a1dee9fb569b89086fa1268f5114b@o4508704472629248.ingest.de.sentry.io/4512681657630800",
  "hook-mobile":
    "https://b68284e4c2111618890930cb25647ae8@o4508704472629248.ingest.de.sentry.io/4512681659334736",
};

function envOverride(project: ErrorReportingProject): string | undefined {
  const env = import.meta.env;
  const perProject =
    project === "hook-desktop"
      ? env.VITE_HOOK_SENTRY_DSN_DESKTOP
      : project === "hook-browser"
        ? env.VITE_HOOK_SENTRY_DSN_BROWSER
        : env.VITE_HOOK_SENTRY_DSN_MOBILE;
  if (perProject !== undefined) return String(perProject);
  if (env.VITE_HOOK_SENTRY_DSN !== undefined) return String(env.VITE_HOOK_SENTRY_DSN);
  return undefined;
}

/** The DSN this build reports to, or `null` when reporting is off. */
export function resolveErrorDsn(project: ErrorReportingProject): string | null {
  const override = envOverride(project);
  if (override !== undefined) {
    const value = override.trim();
    // Set to empty: reporting is deliberately off.
    return value === "" ? null : value;
  }
  // The built-in keys report only from production builds: dev and tests stay quiet.
  if (!import.meta.env.PROD) return null;
  return BUILTIN_DSN[project];
}

let started = false;

/**
 * Start Sentry for this window. Returns whether a client was started. Safe to
 * call once per entry point; a second call is a no-op, and a failure here never
 * keeps the app from rendering.
 */
export function initErrorReporting(options: ErrorReportingOptions): boolean {
  if (started) return false;
  started = true;
  try {
    const dsn = resolveErrorDsn(options.project);
    if (!dsn) return false;
    Sentry.init({
      dsn,
      release: `${options.project}@${options.version}`,
      environment: import.meta.env.PROD ? "production" : "development",
      // No PII or request/body/variable content is ever collected (the v11
      // replacement for `sendDefaultPii: false`).
      dataCollection: {
        userInfo: false,
        cookies: false,
        httpHeaders: false,
        httpBodies: [],
        urlQueryParams: false,
        stackFrameVariables: false,
        frameContextLines: 0,
        graphQL: { document: false, variables: false },
        genAI: { inputs: false, outputs: false },
        databaseQueryData: false,
        queues: false,
      },
      tracesSampleRate: 0,
      maxBreadcrumbs: 0,
      // No breadcrumbs: they can carry console output, URLs or DOM text.
      beforeBreadcrumb: () => null,
      beforeSend(event) {
        return scrub(event, options.product);
      },
      // Error reporting only: no release-health sessions.
      integrations: (defaults) =>
        defaults.filter((integration) => integration.name !== "BrowserSession"),
    });
    return true;
  } catch {
    return false;
  }
}

/** Keep only what may leave the renderer: the error, product tag and build. */
function scrub(event: ErrorEvent, product: ErrorReportingProduct): ErrorEvent {
  event.tags = { ...(event.tags ?? {}), product };
  delete event.user;
  delete event.request;
  delete event.extra;
  event.breadcrumbs = [];
  return event;
}

/**
 * React 19 root options that report render errors to Sentry without changing
 * what the window draws: an uncaught error goes to the project and to the
 * console, where React's own handler would have put it.
 */
export function reactRootOptions() {
  const report = (error: unknown) => {
    console.error(error);
  };
  return {
    onUncaughtError: Sentry.reactErrorHandler(report),
    onCaughtError: Sentry.reactErrorHandler(report),
  };
}
