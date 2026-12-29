/**
 * Booting the engine: the one place the page tells Rust what it has.
 *
 * The two halves of this app never share a type. Rust owns the loop, the prompt,
 * the API and the sandbox; the page owns storage, the session and a Worker. This
 * function is the seam, and it is deliberately the only one — everything below
 * `boot()` is a call into `hook-web`, with no state kept on this side that Rust
 * also keeps.
 */

import { byokRoot } from "@hook/account";
import { version as appVersion } from "../../package.json";
import { request, serviceRoot, token, type AccountUser } from "./api";
import { parse, type ChatRow, loadEngine } from "./engine";
import { MACHINE_NAME, rpc, startRelay, view } from "./relay";
import { sandboxWorker } from "./sandbox";
import { load, openChatKey, save } from "./storage";

/**
 * The account the page signed in as, read before boot. It is what the context
 * frame tells the model — who it is talking to — so it has to travel with the
 * boot rather than be looked up later from inside the turn.
 */
let signedIn: AccountUser | null = null;

export function rememberAccount(user: AccountUser | null): void {
  signedIn = user;
}

function accountInfo() {
  if (!signedIn) return null;
  return {
    name: signedIn.name ?? null,
    email: signedIn.email ?? null,
    subject: signedIn.subject ?? "",
    plan: signedIn.plan ?? null,
  };
}

export interface Session {
  /** The chat list, as a first paint needs it. */
  chats: ChatRow[];
}

let booting: ReturnType<typeof bootEngine> | undefined;

export function boot() {
  return booting ??= bootEngine();
}

async function bootEngine(): Promise<{ session: Session; engine: Awaited<ReturnType<typeof loadEngine>> }> {
  const engine = await loadEngine();
  // The tab is a machine on the account like any other, and a controller of the
  // rest: the relay connection is what says so to the account's other devices.
  startRelay({ base: serviceRoot(), token: token(), appVersion });
  const chats = await engine.boot({
    machine: MACHINE_NAME,
    base: serviceRoot(),
    token: token(),
    account: accountInfo(),
    relayView: () => view(),
    relayRpc: (to: string, method: string, params: string, waitMs: number) =>
      rpc(to, method, JSON.parse(params) as unknown, waitMs),
    // Where a personal endpoint's request is relayed: a provider refuses a page
    // on this origin, and the relay on another one is not its to refuse.
    byokProxy: byokRoot(),
    // The tab's own number, sent as X-Hook-App-Version on a request to Hook's
    // proxy — the desktop sends its build's version in the same header.
    appVersion,
    worker: sandboxWorker,
    // The status and the parsed body, never a throw on a non-2xx: the row sync
    // has to tell a 404 ("this conversation is gone") from a failed request,
    // and a 409 ("its order moved") from a retry. A transport failure still
    // rejects, and the engine reads it as the error it is.
    http: async (method: string, path: string, body: string) => {
      const answer = await request(method, path, body, { allowError: true });
      return { status: answer.status, body: answer.body ?? null };
    },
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
 * The conversation that was open, so a refresh lands where the person was.
 *
 * `null` means the new-chat screen, and it is stored too: refreshing from home
 * must not open the newest conversation, which is what a page that simply
 * remembered "the last chat" did. This is device-local UI state — like the theme
 * cache — and never syncs: what is open on someone's screen is not account data.
 */
export function readOpen(): string | null {
  try {
    const value = localStorage.getItem(openChatKey());
    return value && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}

export function rememberOpen(chatId: string | null): void {
  try {
    if (chatId) localStorage.setItem(openChatKey(), chatId);
    else localStorage.removeItem(openChatKey());
  } catch {
    // A browser that refuses storage simply starts on the new-chat screen.
  }
}
