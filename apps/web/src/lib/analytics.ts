/**
 * Anonymous usage analytics for Hook Web.
 *
 * The same fixed event kinds the desktop sends (`server/events.mjs`): never a
 * message, a file, a folder path, an endpoint or a key. A signed-in tab uses
 * the account endpoint; a guest uses `/api/events/anonymous` with a random
 * per-browser installer id and mode `guest`. The choice in Settings › Data &
 * Sync is device-local, on by default, and turning it off stops before any
 * request is built. Reporting is best effort and silent.
 */

import { version as appVersion } from "../../package.json";
import { authHeaders, serviceRoot, token } from "./api";

export type AnalyticsKind =
  | "app_opened"
  | "app_resumed"
  | "sign_in_started"
  | "sign_in_finished"
  | "sign_in_failed"
  | "local_chosen"
  | "local_signed_in"
  | "onboarding_step"
  | "byok_saved"
  | "byok_removed"
  | "byok_setup_opened"
  | "byok_connect_started"
  | "byok_connect_failed"
  | "byok_turn"
  | "byok_models_loaded"
  | "model_chosen"
  | "thinking_chosen"
  | "sync_enabled"
  | "sync_disabled"
  | "turn_refused"
  | "turn_replied";

const ANONYMOUS_KEY = "hook.analytics.id";
const ENABLED_KEY = "hook.analytics.enabled";
const ANONYMOUS_ID = /^[A-Za-z0-9_-]{16,64}$/;

let enabled = true;
let opened = false;
let cachedAnonymousId: string | null = null;

/** The current device's choice, from Settings › Data & Sync. */
export function setAnalyticsEnabled(value: boolean): void {
  enabled = value;
}

/**
 * The browser's own answer, shared by a guest session and any account that
 * signs in in this browser: the IndexedDB settings are isolated per account,
 * but an analytics opt-out belongs to the device.
 */
export function storedAnalyticsEnabled(): boolean | null {
  try {
    const value = localStorage.getItem(ENABLED_KEY);
    if (value === "off") return false;
    if (value === "on") return true;
  } catch {
    // A browser refusing storage has no stored answer.
  }
  return null;
}

export function rememberAnalyticsEnabled(value: boolean): void {
  try {
    localStorage.setItem(ENABLED_KEY, value ? "on" : "off");
  } catch {
    // The choice still applies to this page.
  }
}

function randomAnonymousId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID().replace(/-/g, "");
    }
  } catch {
    // Fall through to getRandomValues or Math.random.
  }
  const bytes = new Uint8Array(16);
  try {
    if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
      crypto.getRandomValues(bytes);
    } else {
      for (let index = 0; index < bytes.length; index += 1) {
        bytes[index] = Math.floor(Math.random() * 256);
      }
    }
  } catch {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function anonymousId(): string {
  if (cachedAnonymousId) return cachedAnonymousId;
  try {
    const stored = localStorage.getItem(ANONYMOUS_KEY);
    if (stored && ANONYMOUS_ID.test(stored)) {
      cachedAnonymousId = stored;
      return stored;
    }
  } catch {
    // A browser refusing storage uses an id for this page only.
  }
  const id = randomAnonymousId();
  cachedAnonymousId = id;
  try {
    localStorage.setItem(ANONYMOUS_KEY, id);
  } catch {
    // Same as above: analytics still works without persistence.
  }
  return id;
}

/** "Delete everything in this browser" forgets the random install id too. */
export function forgetAnalyticsId(): void {
  cachedAnonymousId = null;
  try {
    localStorage.removeItem(ANONYMOUS_KEY);
  } catch {
    // Nothing else to clear.
  }
}

export function track(kind: AnalyticsKind, detail?: string): void {
  if (!enabled) return;
  // A dev page without a configured account service points at production by
  // default; three invented events per reload would only pollute the counts.
  // `VITE_HOOK_API` names the local service a developer wants them at.
  if (import.meta.env.DEV && !import.meta.env.VITE_HOOK_API) return;
  const signedIn = Boolean(token());
  const path = signedIn ? "/api/events" : "/api/events/anonymous";
  const body: Record<string, unknown> = { kind, product: "web", appVersion };
  if (detail) body.detail = detail;
  if (!signedIn) {
    body.mode = "guest";
    body.anonymousId = anonymousId();
  }
  try {
    void fetch(`${serviceRoot()}${path}`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(body),
      credentials: "omit",
      keepalive: true,
    }).catch(() => {
      // Analytics never interrupts a conversation.
    });
  } catch {
    // Same: a refused request is silence.
  }
}

/** One `app_opened` per page load, after settings have said whether it may. */
export function trackAppOpened(): void {
  if (opened) return;
  opened = true;
  track("app_opened");
}
