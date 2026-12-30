/**
 * The local account service a simulation signs in to.
 *
 * It is the real account API (`server/platform.mjs`) over a throwaway SQLite
 * file, on the port the simulation builds are compiled to talk to
 * (http://127.0.0.1:5174). Google is never called: a scenario seeds one approved
 * account + token, and the runner approves the desktop's device code the way
 * the browser would have.
 */
import { createHmac } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { createPlatform } from "../../server/platform.mjs";
import { createRelay } from "../../server/relay.mjs";
import { hashToken } from "../../server/tokens.mjs";

export const ACCOUNT_PORT = 5174;
export const ACCOUNT_SECRET = "hook-simulation-session-secret-0123456789";

/** The one account every simulation signs in as, unless a scenario names another. */
export const SIM_ACCOUNT = {
  subject: "sim-ben-1",
  email: "ben@hookcode.io",
  name: "Ben Timor",
  plan: "pro",
  token: "hk_sim_account_token_0123456789abcdefghij",
};

const nowIso = () => new Date().toISOString();

/**
 * Start the account service and seed its account. Returns the API and the two
 * things a scenario needs: the token to look at the account with, and
 * `approvePendingDevice()`, which does what the browser's authorize page does.
 */
export async function startAccountService({
  dir,
  port = ACCOUNT_PORT,
  account = SIM_ACCOUNT,
} = {}) {
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, "account.sqlite");
  const origin = `http://127.0.0.1:${port}`;
  const releases = join(dir, "releases");
  mkdirSync(releases, { recursive: true });
  const releaseConfig = join(dir, "release.config.json");
  writeFileSync(releaseConfig, JSON.stringify({ minimumVersion: "0.0.0" }));

  const env = {
    WAITLIST_ORIGIN: origin,
    WAITLIST_DB_PATH: dbPath,
    GOOGLE_CLIENT_ID: "hook-simulation.apps.googleusercontent.com",
    GOOGLE_CLIENT_SECRET: "simulation",
    WAITLIST_SESSION_SECRET: ACCOUNT_SECRET,
    HOOK_PROVIDER_SECRET: "hook-simulation-provider-secret-0123456789",
    DOWNLOAD_DIR: releases,
    RELEASE_CONFIG: releaseConfig,
  };

  const app = express();
  app.disable("x-powered-by");
  const server = createServer(app);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });

  const api = createPlatform(env, {
    // Nothing in a simulation talks to Google. The phone's seed bypasses this
    // route entirely (it writes the session file), and the desktop uses the
    // device flow, which is approved locally by the runner.
    verifyGoogle: async () => {
      throw new Error("Google sign-in is not available in simulations");
    },
  });
  app.use("/api", api.router);
  const relay = createRelay({
    server,
    db: api.db,
    presence: api.presence,
    previewTunnel: api.previewTunnel,
    verifyTicket: api.verifyRelayTicket,
  });

  // The account row the app will wake up signed in to.
  api.db
    .prepare(
      `INSERT INTO waitlist_signups
         (google_subject, email, name, waitlist_status, plan, approved_at, cloud_sync)
       VALUES (?, ?, ?, 'approved', ?, ?, 1)
       ON CONFLICT(google_subject) DO UPDATE SET email = excluded.email, name = excluded.name,
         waitlist_status = 'approved', plan = excluded.plan, cloud_sync = 1`,
    )
    .run(account.subject, account.email, account.name, account.plan, nowIso());
  api.db
    .prepare(
      `INSERT INTO api_tokens (token_hash, google_subject, label, scope, device_id)
       VALUES (?, ?, 'simulation', 'app', 'sim-device') ON CONFLICT(token_hash) DO NOTHING`,
    )
    .run(hashToken(account.token), account.subject);

  /** A `hook_joined` receipt cookie — the signed-in browser session, as the site issues it. */
  function receiptCookie(subject = account.subject) {
    const payload = Buffer.from(
      JSON.stringify({ joined: true, subject, expires: Date.now() + 60 * 60 * 1000 }),
    ).toString("base64url");
    const signature = createHmac("sha256", ACCOUNT_SECRET).update(payload).digest("base64url");
    return `hook_joined=${payload}.${signature}`;
  }

  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 2000");

  /** Wait for the app to ask for a device code, then approve it as the browser would. */
  async function approvePendingDevice({ timeout = 30_000 } = {}) {
    const deadline = Date.now() + timeout;
    for (;;) {
      const row = db
        .prepare(
          "SELECT user_code FROM desktop_logins WHERE status = 'pending' AND claimed_at IS NULL ORDER BY created_at DESC LIMIT 1",
        )
        .get();
      if (row?.user_code) {
        const userCode = `${row.user_code.slice(0, 4)}-${row.user_code.slice(4)}`;
        const response = await fetch(`${origin}/api/auth/device/approve`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin,
            cookie: receiptCookie(),
          },
          body: JSON.stringify({ userCode }),
        });
        if (!response.ok) {
          throw new Error(`device approval was refused: HTTP ${response.status} ${await response.text()}`);
        }
        return userCode;
      }
      if (Date.now() > deadline) throw new Error("the app never asked for a device sign-in code");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  async function close() {
    relay.close();
    api.previewTunnel.close();
    api.close();
    try { db.close(); } catch { /* already closed with api.close */ }
    await new Promise((resolve) => server.close(resolve));
  }

  return {
    origin,
    port,
    api,
    db,
    account: { ...account, token: account.token },
    receiptCookie,
    approvePendingDevice,
    close,
  };
}
