# Error reporting

Hook reports errors to [Sentry](https://sentry.io) (organization `ben-timor`,
developer plan, errors only: no tracing, no sessions, no replays and no
screenshots). Each surface has its own Sentry project so one product's noise
never hides another's. The DSNs are client keys — public write keys, not
secrets — and are compiled into the product so a release reports without any
configuration.

## The four projects

| Sentry project | Surface | DSN lives in | Runtime override | Frontend override |
| --- | --- | --- | --- | --- |
| `hook-desktop` | Hook (chat + Workspace on macOS) and Hook Workspace: the Rust backend (`crates/hook-core`, `Product::Chat` / `Product::Workspace`) and their React windows (`apps/chat`, `apps/workspace`) | `crates/hook-core/src/observability.rs` and `packages/ui/src/observability.ts` | `HOOK_SENTRY_DSN_DESKTOP` | `VITE_HOOK_SENTRY_DSN_DESKTOP` |
| `hook-browser` | Hook Browser: its host process (`crates/hook-host`, `Product::Browser`). Not its dock and sign-in UI — those are chrome:// pages, see below | `crates/hook-core/src/observability.rs` | `HOOK_SENTRY_DSN_BROWSER` | — |
| `hook-mobile` | Hook on a phone: the Rust backend (`Product::Mobile`) and the React UI (`apps/mobile`) | `crates/hook-core/src/observability.rs` and `packages/ui/src/observability.ts` | `HOOK_SENTRY_DSN_MOBILE` | `VITE_HOOK_SENTRY_DSN_MOBILE` |
| `hook-server` | The account service: `server/waitlist.mjs` and every `server/*.mjs` behind it | `server/errors.mjs` | `HOOK_SENTRY_DSN` | — |

`HOOK_SENTRY_DSN` / `VITE_HOOK_SENTRY_DSN` is a generic override for any
project where a per-product name is not wanted (Rust and the server read
`HOOK_SENTRY_DSN`; the frontends read `VITE_HOOK_SENTRY_DSN`). An override
that is set always wins, and an empty value turns reporting off.

Hook Web (`apps/web`) and Workspace in a browser tab (`apps/workspace-web`) are
not wired yet: they are not one of the four surfaces above.

Hook Browser's own pages (`chrome://hook`, `chrome://hook-newtab`,
`chrome://hook-panel`) are not wired either. Chromium hands a chrome:// page the
WebUI URL loader factory for its subresources, and that factory serves the
chrome:// scheme only — any other URL is answered `net::ERR_FAILED` before it
reaches the network. The allowlist that lifts this
(`ChromeWebUIControllerFactory::IsWebUIAllowedToMakeNetworkRequests`) is a
per-host list for Chromium's own pages and giving our hosts the network loader
broke the page's own module scripts. So the `hook-browser` project receives the
host's events (panics, startup, channel failures) and the dock's JavaScript
errors are not reported.

Every event carries a `product` tag (`chat`, `workspace`, `mobile`, `browser`,
`server`) and the release is `<project>@<version>`, where the version is the
product's own (`apps/chat/package.json`, `apps/workspace/package.json`,
`browser/package.json`, `apps/mobile/package.json`; the server reads
`HOOK_SENTRY_RELEASE`, defaulting to `hook-server`) and is passed to
`hook-core` through `StartOptions::version`.

## What is sent

- **Rust backend (`crates/hook-core/src/observability.rs`)**: panics (through
  Sentry's panic integration, alongside the `panic.log` hook), and a few
  explicit reports where a failure means something went wrong rather than a
  person being offline: a failed startup (the window's setup, or `hook-host`
  failing before `boot::start`), the first failure of a sync streak (an
  offline `Could not reach Hook` or a gateway 502/503/504 while the server
  restarts for a deploy is not reported), and browser channel lifecycle
  failures (bind, listener, descriptor publish).
- **Web frontends (`packages/ui/src/observability.ts`)**: the three React apps
  (chat, Workspace, mobile) report unhandled errors and
  unhandled promise rejections (`@sentry/react`'s global handlers) and React
  render errors through React 19's root `onUncaughtError` / `onCaughtError`
  handlers, which report without changing what the window draws.
- **Server (`server/errors.mjs`)**: uncaught exceptions and unhandled
  rejections (`installProcessHandlers` in `server/waitlist.mjs`; an uncaught
  exception still exits with code 1, after a short flush window) and the
  express error middleware of `server/platform.mjs` and `server/api.mjs`.
- **Identity**: the Rust backend sets the Sentry user id to the signed-in
  account's subject (`auth.rs`), or to the anonymous analytics install id
  (`settings.analytics_id()`) when signed out, and swaps it on sign-in,
  sign-out and revocation. The web frontends do not receive the account
  subject (`AuthView` withholds it), so their events carry no user id; the
  backend events for the same product do.
- **Environment**: `production` for a release build, `development` for a debug
  build that was asked to report by an override.

## What is never sent

Chat text, prompts, model replies, documents, tasks, file contents, tool
output, the user's name or email, account tokens, provider keys, cookies,
request headers, query strings, request bodies, console breadcrumbs, local
variable values, source context lines, screenshots, replays and performance
traces are never attached to an event.

The rule is enforced where the event is built, not by remembering to leave
fields out at each call site:

- Rust: `send_default_pii` is `false`, traces and release-health sessions are
  off, breadcrumbs are disabled, and `before_send` keeps only the user id, the
  `product` tag (plus the fixed `category` tag on an explicit report) and
  drops `request`, `extra` and `breadcrumbs`.
- Frontends: `dataCollection` switches off user info, cookies, headers,
  bodies, query params, stack-frame variables, source context, GraphQL, AI
  input/output and database data; breadcrumbs are disabled; `beforeSend`
  removes the user, request and extra fields and adds the `product` tag.
- Server: the envelope is built from the error's type, message (clamped to 600
  characters) and stack only — no request, query string, body or user data.

## Quiet in development and tests

Tests and local development never send by default:

- **Rust**: the built-in DSNs are used only in release builds
  (`not(debug_assertions)`). `cargo test`, `pnpm app`, `pnpm workspace:app`,
  `pnpm browser:host` in a debug profile and a plain `cargo run` stay quiet
  unless `HOOK_SENTRY_DSN` (or a per-product variable) names a DSN; the event
  is then tagged `environment: development`.
- **Frontends**: the built-in DSNs are used only in a Vite production build
  (`import.meta.env.PROD`). `vite dev` and tests stay quiet unless
  `VITE_HOOK_SENTRY_DSN` (or a per-product variable) names a DSN at build
  time; the event is then tagged `development`.
- **Server**: the built-in DSN is used only when `NODE_ENV=production` (the
  container image). Tests (`NODE_ENV=test` or `NODE_TEST_CONTEXT`) never send
  even with an override; local dev is quiet unless `HOOK_SENTRY_DSN` is set.

## How to disable

Set the matching variable to an empty string for the process or build:

```bash
HOOK_SENTRY_DSN= pnpm app              # one desktop launch, Rust backend
VITE_HOOK_SENTRY_DSN= pnpm app:build   # a build whose frontend sends nothing
HOOK_SENTRY_DSN= pnpm waitlist:start   # local account service
```

`HOOK_SENTRY_DSN=` (or `VITE_HOOK_SENTRY_DSN=`) overrides every project and
disables reporting because it is set to empty. A per-product variable
(`HOOK_SENTRY_DSN_DESKTOP=`, `VITE_HOOK_SENTRY_DSN_BROWSER=`, …) turns off
one surface. To turn reporting off for good, blank the DSN constant in
`crates/hook-core/src/observability.rs`, `packages/ui/src/observability.ts`
or `server/errors.mjs` and rebuild.

Initialization never crashes a product: parsing a bad DSN or a failure inside
`sentry::init` / `Sentry.init` leaves reporting off and the app keeps working.

## Where the code lives

| File | What it does |
| --- | --- |
| `crates/hook-core/src/observability.rs` | DSN selection, `init`, `set_user`, `report`, the `before_send` scrub |
| `crates/hook-core/src/boot.rs` | Calls `observability::init` before the panic log hook and sets the initial user id |
| `crates/hook-host/src/main.rs` | Initializes reporting before its own startup work and reports failures that happen before `start` |
| `packages/ui/src/observability.ts` | Shared `initErrorReporting` and `reactRootOptions` for every React window (`@hook/ui/observability`) |
| `apps/chat/src/main.tsx`, `apps/workspace/src/main.tsx`, `apps/mobile/src/main.tsx` | Call `initErrorReporting` before the first render; the version comes from the app's `package.json` via `__HOOK_APP_VERSION__` in its `vite.config.ts` |
| `server/errors.mjs` | Envelope client, DSN selection, `captureError`, `installProcessHandlers` |
| `server/waitlist.mjs`, `server/platform.mjs`, `server/api.mjs` | Install the process handlers and report express error-middleware failures |

The tests for the server half are in `server/errors.test.mjs` (run by
`pnpm waitlist:test`); the Rust helper tests are in
`crates/hook-core/src/observability.rs`.

---

[Documentation](README.md) · [Hook](../README.md)
