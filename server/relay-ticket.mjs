import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Short-lived tickets for a relay socket opened by a browser.
 *
 * A page cannot set an Authorization header on a WebSocket handshake, and a
 * session token in a URL is a token in every log on the way. So Hook Web asks
 * for a ticket over the ordinary bearer API — the token it already sends — and
 * puts that in the socket's URL instead. The ticket names the account and the
 * device it is for and expires in a minute, so one that leaks is useless by the
 * time anyone could read it. The relay verifies it with the same secret.
 */
export function createRelayTickets(secret, { ttlSeconds = 60 } = {}) {
  if (!secret || String(secret).length < 32) {
    // A local preview without a session secret has no browser relay at all.
    return { configured: false, issue: () => null, verify: () => null };
  }
  const sign = (data) =>
    createHmac("sha256", secret).update(`relay-ticket:${data}`).digest("base64url");

  return {
    configured: true,
    /** A ticket for this account on this device, or null without both. */
    issue(subject, deviceId, now = Date.now()) {
      if (typeof subject !== "string" || !subject) return null;
      if (typeof deviceId !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(deviceId)) return null;
      const expiresAt = now + ttlSeconds * 1000;
      const data = Buffer.from(
        JSON.stringify({ s: subject, d: deviceId, e: expiresAt }),
      ).toString("base64url");
      return { ticket: `${data}.${sign(data)}`, expiresAt };
    },
    /** `{ subject, deviceId }` from a valid, unexpired ticket, or null. */
    verify(ticket, now = Date.now()) {
      if (typeof ticket !== "string" || !/^[\w-]+\.[\w-]{43}$/.test(ticket)) return null;
      const [data, signature] = ticket.split(".");
      const expected = Buffer.from(sign(data));
      const got = Buffer.from(signature);
      if (expected.length !== got.length || !timingSafeEqual(expected, got)) return null;
      let payload;
      try {
        payload = JSON.parse(Buffer.from(data, "base64url").toString());
      } catch {
        return null;
      }
      if (!payload || typeof payload.s !== "string" || typeof payload.d !== "string") {
        return null;
      }
      if (!(typeof payload.e === "number" && payload.e > now)) return null;
      return { subject: payload.s, deviceId: payload.d };
    },
  };
}
