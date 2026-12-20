import { randomBytes } from "node:crypto";
import { json, Router } from "express";
import { publicUser } from "./auth.mjs";
import { hashToken } from "./tokens.mjs";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const PROMPT_TTL = 5 * 60_000;
const PROMPT_LIMIT = 4_000;
const MAX_PENDING = 1_000;

export function webProduct(site, product) {
  if (product !== "chat" && product !== "workspace") return null;
  if (LOCAL_HOSTS.has(site.hostname))
    return `${site.protocol}//${site.hostname}:${product === "chat" ? 1432 : 1431}`;
  return `https://${product}.${site.hostname}`;
}

export function createWebAccount({ db, site, receiptFor, profileFor, startGoogle, logout }) {
  const router = Router();
  const chat = webProduct(site, "chat");
  const workspace = webProduct(site, "workspace");
  const origins = new Set([site.origin, chat, workspace]);
  const findToken = db?.prepare("SELECT revoked_at FROM api_tokens WHERE token_hash = ?");
  const insertToken = db?.prepare(`
    INSERT INTO api_tokens (token_hash, google_subject, label, expires_at)
    VALUES (?, ?, 'Hook Web', ?) ON CONFLICT(token_hash) DO NOTHING
  `);
  const revokeToken = db?.prepare(`
    UPDATE api_tokens SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE token_hash = ?
  `);
  const pruneTokens = db?.prepare("DELETE FROM api_tokens WHERE expires_at <= ?");
  let nextPrune = 0;
  const prompts = new Map();

  function revoke(receipt) {
    const hash = hashToken(receipt.token);
    insertToken.run(hash, receipt.subject, receipt.expires);
    revokeToken.run(hash);
    for (const [id, prompt] of prompts) {
      if (prompt.owner === hash) expirePrompt(id, prompt);
    }
  }

  function expirePrompt(id, prompt) {
    clearTimeout(prompt.timer);
    prompts.delete(id);
  }

  // The receipt stays on the landing host. Only our two browser products can
  // exchange it for an API credential. Preview hosts are deliberately excluded.
  router.use((req, res, next) => {
    const origin = req.get("origin");
    res.vary("Origin");
    if (!origins.has(origin)) return res.status(403).json({ error: "origin" });
    res.set({
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "content-type",
    });
    if (req.method === "OPTIONS") return res.sendStatus(204);
    next();
  });
  router.use(json({ limit: "32kb" }));

  router.post("/google", (req, res) => {
    const origin = req.get("origin");
    if (origin !== chat && origin !== workspace) return res.sendStatus(403);
    return startGoogle(req, res, origin === chat ? "chat" : "workspace");
  });

  router.post("/logout", logout);

  router.post("/session", (req, res) => {
    if (!db) return res.status(503).json({ error: "unavailable" });
    const user = profileFor(req);
    if (!user) return res.json({ session: null });
    if (user.waitlist_status !== "approved") return res.status(403).json({ error: "not_approved" });
    const receipt = receiptFor(req);
    const now = Date.now();
    if (now >= nextPrune) {
      pruneTokens.run(now);
      nextPrune = now + 60_000;
    }
    insertToken.run(hashToken(receipt.token), user.google_subject, receipt.expires);
    res.json({ session: { token: receipt.token, user: publicUser(user) } });
  });

  router.post("/prompt", (req, res) => {
    if (req.get("origin") !== site.origin) return res.sendStatus(403);
    if (!db) return res.status(503).json({ error: "unavailable" });
    const user = profileFor(req);
    if (!user) return res.status(401).json({ error: "signin_required" });
    if (user.waitlist_status !== "approved") return res.status(403).json({ error: "not_approved" });
    const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
    if (!text || text.length > PROMPT_LIMIT) return res.status(400).json({ error: "invalid_prompt" });
    const owner = hashToken(receiptFor(req).token);
    if (prompts.size >= MAX_PENDING || [...prompts.values()].filter((entry) => entry.owner === owner).length >= 5)
      return res.status(429).json({ error: "too_many_pending_prompts" });
    const id = randomBytes(24).toString("base64url");
    const timer = setTimeout(() => prompts.delete(id), PROMPT_TTL);
    timer.unref();
    prompts.set(id, { owner, text, timer });
    res.json({ id });
  });

  router.post("/prompt/claim", (req, res) => {
    if (req.get("origin") !== chat) return res.sendStatus(403);
    if (profileFor(req)?.waitlist_status !== "approved") return res.sendStatus(401);
    const id = req.body?.id;
    const prompt = prompts.get(id);
    if (!prompt || prompt.owner !== hashToken(receiptFor(req).token)) return res.sendStatus(404);
    expirePrompt(id, prompt);
    res.json({ text: prompt.text });
  });

  return { router, revoke, revoked: (receipt) => Boolean(findToken?.get(hashToken(receipt.token))?.revoked_at) };
}
