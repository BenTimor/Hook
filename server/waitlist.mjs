import { fileURLToPath } from "node:url";
import express from "express";
import { installProcessHandlers } from "./errors.mjs";
import { createPlatform } from "./platform.mjs";
import { createRelay } from "./relay.mjs";

// Report crashes before anything else can throw. Silent unless a production
// container sends; see docs/observability.md.
installProcessHandlers();

const app = express();
app.disable("x-powered-by");

const api = createPlatform(process.env);
app.use((_req, res, next) => {
  res.set({
    // style-src-attr is required by the letter-by-letter demo animation, which
    // sets a --type-at custom property through a style attribute. The Meta Pixel
    // needs connect.facebook.net for fbevents.js and www.facebook.com for its
    // event beacon; everything else stays first-party.
    "Content-Security-Policy":
      "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; script-src 'self' https://connect.facebook.net; img-src 'self' https://www.facebook.com; connect-src 'self' https://www.facebook.com https://connect.facebook.net; style-src 'self'; style-src-attr 'unsafe-inline'",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
  next();
});
// A preview page arrives on its own subdomain, not under /api. The tunnel
// answers those requests over the machine's outbound socket; everything else
// falls through to the site.
app.use(api.previewTunnel.middleware);
app.use("/api", api.router);
// byok.hookcode.io reaches the container with the relay's own paths (`/v1/…`),
// not under `/api`. Only that site block proxies here; the site's own Caddy
// serves static files for everything else.
app.use("/v1", api.byok);
app.use(express.static(fileURLToPath(new URL("../dist-waitlist", import.meta.url)), {
  extensions: ["html"],
}));

const port = Number(process.env.PORT ?? 5173);
const server = app.listen(port, () => console.log(`Hook waitlist listening on port ${port}`));
// The live half of the account: presence, remote commands and chat fan-out.
// It shares the same HTTP server so Caddy has one upstream and one TLS origin.
const relay = createRelay({
  server,
  db: api.db,
  presence: api.presence,
  previewTunnel: api.previewTunnel,
  // Hook Web has no header to put its session in on a WebSocket, so it connects
  // with the short-lived ticket the API issued it.
  verifyTicket: api.verifyRelayTicket,
});
server.once("close", () => {
  relay.close();
  api.previewTunnel.close();
  api.close();
});
