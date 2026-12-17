/**
 * Booting the engine: the one place the page tells Rust what it has.
 *
 * The two halves of this app never share a type. Rust owns the loop, the prompt,
 * the API and the sandbox; the page owns storage, the session and a Worker. This
 * function is the seam, and it is deliberately the only one — everything below
 * `boot()` is a call into `hook-web`, with no state kept on this side that Rust
 * also keeps.
 */

import { http, serviceRoot, token } from "./api";
import { parse, type ChatRow, loadEngine } from "./engine";
import { sandboxWorker } from "./sandbox";
import { load, save } from "./storage";

export interface Session {
  /** The chat list, as a first paint needs it. */
  chats: ChatRow[];
}

export async function boot(): Promise<{ session: Session; engine: Awaited<ReturnType<typeof loadEngine>> }> {
  const engine = await loadEngine();
  const chats = await engine.boot({
    machine: "tab",
    base: serviceRoot(),
    token: token(),
    worker: sandboxWorker,
    http: (method: string, path: string, body: string) => http(method, path, body),
    load: (key: string) => load(key),
    save: (key: string, value: unknown) => save(key, value),
    note: (text: string) => {
      window.dispatchEvent(new CustomEvent("hook:note", { detail: text }));
    },
    event: (json: string) => {
      window.dispatchEvent(new CustomEvent("hook:event", { detail: json }));
    },
  });
  return { session: { chats: parse<ChatRow[]>(chats) }, engine };
}

/**
 * A sign-in finished, or the person signed out: the engine reads the token once
 * at boot, so either one means a reload. That is the same rule the account file
 * follows on a desktop — a session is decided once, not per request.
 *
 * Called by `Account` (`App.tsx`) when `pollDeviceFlow` comes back approved, so
 * the code path is the same as the desktop's: the token arrives from the service,
 * never from a person typing it.
 */
export function signIn(value: string | null): void {
  if (value && value.trim()) {
    localStorage.setItem("hook.web.token", value.trim());
  } else {
    localStorage.removeItem("hook.web.token");
  }
  location.reload();
}
