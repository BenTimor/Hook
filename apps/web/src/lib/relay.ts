/**
 * The account's relay, as a browser tab holds it.
 *
 * Every Hook product keeps one WebSocket to the account's relay (`/api/relay`)
 * while it runs: it is how the account sees the machine is on, how it lists the
 * other machines and how one machine sends work to another. A desktop opens that
 * socket from Rust. A page cannot — a WebSocket is a browser object — so it is
 * opened here and Rust asks this module two things: which machines the account
 * has right now (`view()`), and one RPC to one of them (`rpc()`).
 *
 * A browser cannot put a bearer token on a WebSocket handshake, so the socket
 * authenticates with a ticket: a short-lived, device-bound string the page asks
 * for over the ordinary bearer API (`POST /api/relay/ticket`). The ticket goes
 * in the URL and expires in a minute, so one that lands in a log is worthless.
 */

/** This machine's name on the account. One browser profile is one machine. */
export const MACHINE_NAME = "Hook Web";

/** Where the tab's device id is kept. Device-local, like the theme cache. */
const DEVICE_KEY = "hook-web.device";

export interface RelayDevice {
  id: string;
  name: string;
  kind: string;
  platform?: string | null;
  product?: string | null;
  canHost?: boolean;
  online?: boolean;
  hostOnline?: boolean;
  browserOnline?: boolean;
  remoteAllowed?: boolean;
  [key: string]: unknown;
}

export type RelayState = "signedOut" | "connecting" | "online" | "offline" | "refused";

export interface RelayView {
  state: RelayState;
  message: string | null;
  selfId: string;
  selfName: string;
  devices: RelayDevice[];
}

interface PendingCall {
  resolve: (answer: RpcEnvelope) => void;
  timer: ReturnType<typeof setTimeout>;
}

export type RpcEnvelope =
  | { ok: true; result: unknown }
  | { ok: false; error: { code: string; message: string } };

interface TicketAnswer {
  ticket?: string;
  error?: string | { message?: string };
  message?: string;
}

let serviceBase = "";
let token: string | null = null;
let version = "";
let state: RelayState = "signedOut";
let message: string | null = null;
let serverName: string | null = null;
let devices: RelayDevice[] = [];
let socket: WebSocket | null = null;
let attempt = 0;
let retry: ReturnType<typeof setTimeout> | undefined;
let selfId: string | null = null;
const pending = new Map<string, PendingCall>();
let counter = 0;

/** The id this browser profile is known by, made once and kept. */
export function deviceId(): string {
  if (selfId) return selfId;
  try {
    const stored = localStorage.getItem(DEVICE_KEY);
    if (stored && /^[A-Za-z0-9_-]{8,64}$/.test(stored)) {
      selfId = stored;
      return stored;
    }
  } catch {
    // A browser that refuses storage still gets an id for this page's life.
  }
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = new Uint8Array(22);
  crypto.getRandomValues(bytes);
  let id = "web_";
  for (const byte of bytes) id += alphabet[byte % alphabet.length];
  selfId = id;
  try {
    localStorage.setItem(DEVICE_KEY, id);
  } catch {
    // Nothing to do: the id lives for this page only.
  }
  return id;
}

function wsRoot(): string {
  const base = serviceBase || window.location.origin;
  return base.replace(/^http/i, "ws").replace(/\/$/, "");
}

function ticketUrl(): string {
  const base = serviceBase || window.location.origin;
  return `${base.replace(/\/$/, "")}/api/relay/ticket`;
}

/**
 * Points the relay at the account and starts the connection. Called once, from
 * the boot; a signed-out tab has no relay and lists only itself.
 */
export function startRelay(options: { base: string; token: string | null; appVersion: string }): void {
  serviceBase = options.base ?? "";
  token = options.token;
  version = options.appVersion ?? "";
  if (!token) {
    state = "signedOut";
    message = null;
    devices = [];
    return;
  }
  void connect();
}

/** What the page last heard: the account's machines and the relay's state. */
export function view(): RelayView {
  return {
    state,
    message,
    selfId: deviceId(),
    selfName: serverName ?? MACHINE_NAME,
    devices: state === "online" || state === "offline" || state === "connecting" ? devices : [],
  };
}

function settle(answer: (call: PendingCall) => void): void {
  for (const [id, call] of pending) {
    clearTimeout(call.timer);
    answer(call);
    pending.delete(id);
  }
}

function schedule(): void {
  if (retry !== undefined) return;
  const delay = Math.min(30_000, 1_000 * 2 ** attempt);
  attempt = Math.min(attempt + 1, 5);
  retry = setTimeout(() => {
    retry = undefined;
    void connect();
  }, delay);
}

async function connect(): Promise<void> {
  if (!token || socket) return;
  state = "connecting";
  message = null;
  let ticket: string;
  try {
    const response = await fetch(ticketUrl(), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      credentials: "omit",
      body: JSON.stringify({ deviceId: deviceId() }),
    });
    const text = await response.text();
    let body: TicketAnswer | null = null;
    try {
      body = text ? (JSON.parse(text) as TicketAnswer) : null;
    } catch {
      body = null;
    }
    if (!response.ok || !body?.ticket) {
      const detail =
        (typeof body?.error === "string" ? body.error : body?.error?.message) ??
        body?.message ??
        `${response.status} ${response.statusText}`.trim();
      if (response.status === 401 || response.status === 403) {
        state = "refused";
        message =
          typeof body?.error === "object" && body.error?.message
            ? body.error.message
            : "This tab is not connected to the account. Sign in again, or check the plan and cloud sync.";
        schedule();
        return;
      }
      state = "offline";
      message = detail || "The account service did not answer.";
      schedule();
      return;
    }
    ticket = body.ticket;
  } catch {
    state = "offline";
    message = "The account service did not answer.";
    schedule();
    return;
  }

  const ws = new WebSocket(`${wsRoot()}/api/relay?ticket=${encodeURIComponent(ticket)}`);
  socket = ws;
  ws.addEventListener("open", () => {
    ws.send(
      JSON.stringify({
        v: 1,
        kind: "hello",
        device: {
          id: deviceId(),
          name: MACHINE_NAME,
          kind: "web",
          platform: "web",
          appVersion: version,
          product: "chat",
          role: "controller",
          canHost: false,
          capabilities: {},
          specs: {},
        },
      }),
    );
  });
  ws.addEventListener("message", (event) => {
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(String(event.data)) as Record<string, unknown>;
    } catch {
      return;
    }
    onFrame(ws, frame);
  });
  ws.addEventListener("close", () => {
    if (socket !== ws) return;
    socket = null;
    settle((call) =>
      call.resolve({
        ok: false,
        error: { code: "offline", message: "The relay closed before the machine answered." },
      }),
    );
    if (state === "refused") {
      // A refusal is answered again only after a pause; the loop still runs, so
      // a fix (signing in again, turning sync on) reconnects without a reload.
      schedule();
      return;
    }
    state = "offline";
    message = "Reconnecting…";
    schedule();
  });
  ws.addEventListener("error", () => {
    // The close that follows does the reconnecting.
  });
}

function onFrame(ws: WebSocket, frame: Record<string, unknown>): void {
  switch (frame.kind) {
    case "ready": {
      const device = frame.device as { name?: string } | null | undefined;
      if (device?.name) serverName = device.name;
      state = "online";
      message = null;
      attempt = 0;
      return;
    }
    case "presence": {
      devices = Array.isArray(frame.devices) ? (frame.devices as RelayDevice[]) : [];
      return;
    }
    case "rpcResult": {
      const id = typeof frame.id === "string" ? frame.id : "";
      const call = pending.get(id);
      if (!call) return;
      pending.delete(id);
      clearTimeout(call.timer);
      if (frame.ok === true) {
        call.resolve({ ok: true, result: frame.result ?? null });
      } else {
        const error = (frame.error ?? {}) as { code?: unknown; message?: unknown };
        call.resolve({
          ok: false,
          error: {
            code: typeof error.code === "string" ? error.code : "failed",
            message:
              typeof error.message === "string"
                ? error.message
                : "The machine could not complete that.",
          },
        });
      }
      return;
    }
    case "error": {
      const id = typeof frame.id === "string" ? frame.id : "";
      const call = id ? pending.get(id) : undefined;
      if (!call) return;
      pending.delete(id);
      clearTimeout(call.timer);
      call.resolve({
        ok: false,
        error: {
          code: typeof frame.code === "string" ? frame.code : "failed",
          message: typeof frame.message === "string" ? frame.message : "The relay refused it.",
        },
      });
      return;
    }
    default:
      // Events and turns belong to the window a conversation is open in, not to
      // a tab that is only a controller.
      void ws;
  }
}

/**
 * One RPC to another machine. Resolves with the relay's envelope — never
 * throws — because Rust turns `{ ok: false, error }` into the sentence a person
 * or the model reads.
 */
export function rpc(to: string, method: string, params: unknown, waitMs: number): Promise<RpcEnvelope> {
  if (!socket || socket.readyState !== WebSocket.OPEN || state !== "online") {
    return Promise.resolve({
      ok: false,
      error: { code: "offline", message: "This tab is not connected to Hook right now." },
    });
  }
  counter += 1;
  const id = `rpc_${Date.now().toString(36)}_${counter}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve({
        ok: false,
        error: { code: "timeout", message: "The machine did not answer in time." },
      });
    }, Math.max(1_000, waitMs));
    pending.set(id, { resolve, timer });
    socket?.send(JSON.stringify({ kind: "rpc", id, to, method, params }));
  });
}

/** Forgets the connection; used by tests and by a sign-out that does not reload. */
export function stopRelay(): void {
  if (retry !== undefined) clearTimeout(retry);
  retry = undefined;
  socket?.close();
  socket = null;
  state = token ? "offline" : "signedOut";
}
