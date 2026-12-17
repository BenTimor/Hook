/**
 * Signing a tab in.
 *
 * The device flow, because it is the one the desktop app already uses and the
 * only one a page can complete without a redirect URI: the tab asks for a code,
 * shows it, the person approves it in the account they are already signed into
 * (`verificationUrl`), and the tab collects a token by asking.
 *
 * **Nothing is opened automatically.** A popup a page opens by itself is blocked
 * by every browser and looks like an ad; the code and the link are shown, and the
 * person clicks.
 *
 * **The redirect-based flows are deliberately absent.** An OAuth client for a
 * public page needs its redirect URI registered with Google, a client id in the
 * bundle, and a PKCE exchange — three things to keep in step for a flow that
 * ends in the same token. The device flow needs none of it, and it is the same
 * server code the desktop uses, so there is one sign-in to keep working.
 */

import { http } from "./api";

/** What the service says when a flow starts. */
export interface DeviceFlow {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  /** Seconds between polls, as the service asks. */
  interval: number;
  expiresAt: string;
}

export interface DeviceOutcome {
  /** pending | approved | expired | claimed */
  status: string;
  token?: string;
  user?: { email?: string; name?: string };
  error?: string;
}

/** Starts a flow. Nothing is stored: the caller holds the code. */
export async function startDeviceFlow(): Promise<DeviceFlow> {
  const answered = (await http("POST", "/api/auth/device/start", "{}")) as Partial<DeviceFlow>;
  if (!answered?.deviceCode || !answered.userCode) {
    throw new Error("The service did not return a sign-in code.");
  }
  return {
    deviceCode: answered.deviceCode,
    userCode: answered.userCode,
    verificationUrl: answered.verificationUrl ?? "",
    interval: Math.max(2, Number(answered.interval) || 5),
    expiresAt: answered.expiresAt ?? "",
  };
}

/** One poll. `approved` carries the token; everything else is a state. */
export async function pollDeviceFlow(deviceCode: string): Promise<DeviceOutcome> {
  const answered = (await http(
    "POST",
    "/api/auth/device/poll",
    JSON.stringify({ deviceCode }),
  )) as DeviceOutcome | null;
  return answered ?? { status: "pending" };
}
