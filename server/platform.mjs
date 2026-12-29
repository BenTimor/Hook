import { basename } from "node:path";
import { json, Router } from "express";
import { createAdminRouter } from "./admin.mjs";
import { createWaitlistApi } from "./api.mjs";
import { createAuthRouter } from "./auth.mjs";
import { createByokRouter } from "./byok.mjs";
import { createCatalogueRouter } from "./catalogue.mjs";
import { corsForWeb } from "./cors.mjs";
import { createCreditsRouter } from "./credits.mjs";
import { createDevicesRouter, createPresence } from "./devices.mjs";
import { createProxyRouter } from "./deepseek.mjs";
import { createPreviewTunnel } from "./preview-tunnel.mjs";
import { createRelayTickets } from "./relay-ticket.mjs";
import { captureError } from "./errors.mjs";
import { createEventsRouter } from "./events.mjs";
import { createGitRouter } from "./git.mjs";
import { createImageRouter } from "./images.mjs";
import { liveCapabilities } from "./providers.mjs";
import { remoteRefusal } from "./plans.mjs";
import { createProviderRouter } from "./provider.mjs";
import { createReportsRouter } from "./reports.mjs";
import { publicReleaseInfo, releaseFile } from "./releases.mjs";
import { createSyncRouter } from "./sync.mjs";
import { requireApiUser } from "./tokens.mjs";
import { createWorkspaceRouter } from "./workspace.mjs";

/**
 * The whole hookcode.io API: waitlist routes, desktop device login, private git
 * for coding agents, conversation sync, the release index and the model proxy.
 * Everything is mounted under `/api` so Caddy has one upstream rule.
 *
 * An installer is served at `/download/windows`, publicly: the one-line
 * install command on the website downloads it before anyone has an account,
 * and Hook works without one. The bytes are resolved through the published
 * index, so a version that was never published is a 404.
 *
 * `options.verifyGoogle` replaces the real ID-token check. Only tests use it:
 * verifying a token means fetching Google's certificates, which a test suite
 * must not do.
 */
export function createPlatform(env, { verifyGoogle } = {}) {
  const waitlist = createWaitlistApi(env, { verifyGoogle });
  const presence = createPresence();
  // The relay's browser half: a tab cannot set a bearer on a WebSocket, so it
  // trades its session for a one-minute ticket (`relay-ticket.mjs`) and the
  // relay verifies that ticket with the same secret.
  const relayTickets = createRelayTickets(env.WAITLIST_SESSION_SECRET);
  const previewTunnel = createPreviewTunnel({ db: waitlist.db, presence });
  const router = Router();

  router.use((_req, res, next) => {
    res.set({
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    });
    next();
  });

  // Before any route, so a preflight is answered rather than 404ed. Only the web
  // product's origins get headers, and it is the browser that enforces them
  // (`cors.mjs` has the reasoning, including why there are no cookies here).
  const bearerCors = corsForWeb(env);
  router.use((req, res, next) => {
    // The dedicated browser account endpoints accept cookies across origins, and
    // the BYOK relay has its own allowlist and its own preflight headers
    // (`byok.mjs`): neither is the bearer API.
    if (/^\/(?:waitlist\/web|byok)(?:\/|$)/i.test(req.path)) return next();
    bearerCors(req, res, next);
  });

  router.use("/waitlist", waitlist.router);
  // A tab's own model endpoint, relayed around the browser's CORS rules. No
  // account and no database: it holds no key of ours (`byok.mjs`). `/v1` is
  // the router's own root, because it is also mounted there on `byok.hookcode.io`.
  const byok = createByokRouter({ env });
  router.use("/byok/v1", byok);
  // Mints a ticket for a preview on `*.preview.hookcode.io`. The page requests
  // themselves are handled by the same tunnel's middleware, mounted at the root
  // by the entry point because they arrive on a different host.
  router.use("/remote/preview", previewTunnel.router);

  // Version history is public: the desktop app checks it before it has a
  // session, and it is what tells a Store build whether a newer one is live.
  // Keeping it outside the OAuth branch means a database-less local preview can
  // still answer honestly (`releases: []`).
  router.get("/releases", (_req, res) => {
    res.json(publicReleaseInfo(env));
  });

  // One index per product: a product with no published build answers 404, which
  // the release gate reads as "release everything".
  router.get("/releases/:product", (req, res) => {
    const info = publicReleaseInfo(env, req.params.product);
    if (!info) {
      return res.status(404).json({ error: "unknown_product" });
    }
    res.json(info);
  });

  // The installer behind `irm https://hookcode.io/install.ps1 | iex`. Public on
  // purpose: the command runs before anyone has an account, and Hook works
  // without one. `?version=` pins an exact build; without it the newest is
  // served. The version is resolved against the published index, so a request
  // that names a missing build fails instead of quietly installing a different
  // one. `?product=` picks the product's index; the chat app keeps the bare URL.
  router.get("/download/windows", (req, res) => {
    const requested =
      typeof req.query.version === "string" ? req.query.version : null;
    const product =
      typeof req.query.product === "string" ? req.query.product : "chat";
    const file = releaseFile(env, requested, product);
    if (!file) {
      const known = product === "chat" || product === "workspace";
      return res.status(404).json({
        error: {
          message: !known
            ? `There is no Windows build for "${product}".`
            : requested
              ? `Hook ${requested} is not available for download.`
              : "The Windows build is still being prepared. Try again shortly.",
          type: "invalid_request_error",
          code: !known ? "unknown_product" : requested ? "unknown_version" : "release_missing",
        },
      });
    }
    // res.download handles Content-Length, ranges and HEAD for us, and the file
    // keeps its published name so what was downloaded is what was verified.
    res.download(file, basename(file));
  });

  if (!waitlist.db) {
    // Local development without Google credentials keeps the landing page
    // browsable; the model/login surface is simply unavailable.
    const unavailable = (_req, res) => res.status(503).json({ error: "unavailable" });
    router.use("/auth", unavailable);
    router.use("/git", unavailable);
    router.use("/devices", unavailable);
    router.use("/sync", unavailable);
    router.use("/provider", unavailable);
    router.use("/credits", unavailable);
    router.use("/providers", unavailable);
    router.use("/admin", unavailable);
    router.use("/v1", unavailable);
  } else {
    router.use(
      "/auth",
      createAuthRouter({ db: waitlist.db, auth: waitlist.auth, presence, env }),
    );
    // Git is mounted before any JSON body parser: pushes are binary streams.
    router.use("/git", createGitRouter({ env, db: waitlist.db }));
    // The relay's durable half: which machines this account knows, what they
    // are called and whether one accepts remote work. The live half is the
    // WebSocket hub attached to the HTTP server by the entry point.
    router.use(
      "/devices",
      createDevicesRouter({ db: waitlist.db, presence }),
    );
    router.use(
      "/sync",
      createSyncRouter({ env, db: waitlist.db }),
    );
    // POST /api/relay/ticket { deviceId } -> { ticket, expiresAt }. For the
    // bearer a page already holds; the ticket it returns is what the relay's
    // WebSocket accepts in the URL.
    router.post(
      "/relay/ticket",
      json({ limit: "4kb" }),
      (req, res) => {
        if (!relayTickets.configured) {
          return res.status(503).json({ error: "unavailable" });
        }
        const row = requireApiUser(waitlist.db, req, res);
        if (!row) return;
        const refusal = remoteRefusal(row);
        if (refusal) {
          return res.status(403).json({
            error: {
              message: refusal.message,
              type: "invalid_request_error",
              code: refusal.code,
            },
          });
        }
        const device = req.body?.deviceId;
        if (row.token_device_id && row.token_device_id !== device) {
          return res.status(401).json({
            error: {
              message: "This session belongs to a different device. Sign in again.",
              type: "invalid_request_error",
              code: "device_mismatch",
            },
          });
        }
        const issued = relayTickets.issue(row.google_subject, device);
        if (!issued) {
          return res.status(400).json({ error: "invalid_device" });
        }
        res.json(issued);
      },
    );
    // The personal model endpoint of an account that syncs it. Kept apart from
    // `/sync` because the key needs its own storage rule: encrypted at rest,
    // and never in a response body that also carries ordinary data.
    router.use(
      "/provider",
      createProviderRouter({ env, db: waitlist.db }),
    );
    // Prepaid credits: what this account can spend on Hook's own models. There
    // are no plans; a balance is bought ahead of time and the ledger in
    // `server/credits.mjs` is the only record of it.
    router.use("/credits", createCreditsRouter({ db: waitlist.db }));
    // The models Hook can serve from credits, with their prices. The picker
    // draws this list, and the proxy accepts exactly what it names.
    router.use("/providers", createCatalogueRouter({ db: waitlist.db }));
    // What each served model can do, asked once at boot rather than on the first
    // turn: the picker already knows which models take a picture, and the proxy's
    // cards answer honestly. One request per keyed provider, cached.
    void liveCapabilities(env);
    // Hook Workspace: projects, boards, tasks, documents and their people. The
    // chat agent talks to the same routes, so the product works without this
    // app installed.
    router.use(
      "/ws",
      createWorkspaceRouter({ env, db: waitlist.db }).router,
    );
    // Pictures before the model proxy: same `/v1` prefix, its own upstream and
    // its own key, so nothing that ships carries an image credential.
    router.use(
      "/v1/images",
      createImageRouter({ env, db: waitlist.db }),
    );
    router.use(
      "/v1",
      createProxyRouter({ env, db: waitlist.db }),
    );
    router.use(
      "/reports",
      createReportsRouter({ db: waitlist.db, auth: waitlist.auth }),
    );
    // The facts the proxy cannot see: personal-endpoint turns, the free limit
    // refusing one, and the account's cloud-sync switch.
    router.use("/events", createEventsRouter({ db: waitlist.db }));
    // The private analytics view, limited to its two owner accounts.
    router.use(
      "/admin",
      createAdminRouter({ db: waitlist.db, auth: waitlist.auth }),
    );
  }

  router.use((_req, res) => res.status(404).json({ error: "not_found" }));
  router.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.type === "entity.parse.failed")
      return res.status(400).json({ error: "invalid_json" });
    if (error.type === "entity.too.large")
      return res.status(413).json({ error: "too_large" });
    console.error("Hook API: request failed.", error.message);
    captureError(error, env);
    res.status(500).json({ error: "failed" });
  });

  return {
    router,
    // Also mounted at the root of the container (`waitlist.mjs`): the relay's
    // own origin (`byok.hookcode.io`) is a different host, and its paths are
    // `/v1/…` there. The same router answers both.
    byok,
    close: waitlist.close,
    db: waitlist.db,
    presence,
    previewTunnel,
    verifyRelayTicket: relayTickets.verify,
  };
}
