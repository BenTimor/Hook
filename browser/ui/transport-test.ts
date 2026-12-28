/**
 * A regression check for the dock's live text, without a browser backend, a model
 * or a Chromium build.
 *
 * The bug it exists for: a poll that found the turn over emitted `delta` as well
 * as `done`. The dock coalesces deltas into an animation frame, so that delta
 * flushed *after* `done` had replaced the thread with the store's copy, and
 * re-appended text that was already on screen — a reply drawn twice, which the
 * next message "fixed" by replacing the list again.
 *
 * It replays the same order against `channelTransport` with a fake handler, feeds
 * the events through the dock's own reducer rules (append deltas to the last
 * message on the next frame, replace on `started`/`done`), and checks the thread
 * ends with the reply exactly once.
 *
 *   pnpm browser:ui:dev → http://localhost:5173/transport-test.html
 *
 * Vite serves it as a page; nothing imports it, so it is not in `panel.mjs`.
 */
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { ChatDock, type ChatTransport, type DockMessage, type DockStopOutcome } from "@hook/chat";

import type { ChatMessage, ChatSummary, ChatView, HookPageHandler, Tab } from "./mojom";
import { channelTransport } from "./transport";

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

const REPLY = "Two copies of one greeting is one too many.";

const summary = (busy: boolean): ChatSummary => ({
  id: "c1",
  title: "Test",
  updatedAt: 1,
  busy,
  unsynced: false,
  model: "",
});

const message = (id: string, role: string, content: string, status: string): ChatMessage => ({
  id,
  role,
  content,
  status,
  hidden: false,
  error: "",
  reasoning: "",
  toolCalls: [],
  toolCallId: "",
});

const tab: Tab = { index: 0, id: 1, active: true, title: "Hook", domain: "hook" };

/** A handler that answers in the order that used to duplicate the reply. */
function fakeHandler(): HookPageHandler {
  let reads = 0;
  return {
    getTabs: async () => ({ tabs: [tab] }),
    showUI: () => {},
    getChannel: async () => ({ available: true, reason: "" }),
    getSettings: async () => ({ advancedMode: false }),
    getModels: async () => ({ json: "", error: "" }),
    chooseModel: async () => ({ ok: true, error: "" }),
    listChats: async () => ({ chats: [summary(false)], error: "" }),
    createChat: async () => ({ id: "c1", error: "" }),
    sendMessage: async () => ({ ok: true, error: "" }),
    stopMessage: async () => ({ ok: true, stopped: true, owner: "", error: "" }),
    getChat: async (): Promise<{ chat: ChatView | null; error: string }> => {
      reads += 1;
      // 1: right after the send — the turn has not written the reply yet.
      // 2: the reply appears (it must not be glued onto the user's message).
      // 3: one more chunk, still busy.
      // 4: the last chunk and the end of the turn in the same read, which is the
      //    case that used to draw the text twice.
      const busy = reads < 4;
      const messages: ChatMessage[] = [message("u1", "user", "hello", "complete")];
      if (reads >= 2) {
        const text = reads >= 4 ? `${REPLY} And a tail.` : REPLY;
        messages.push(message("a1", "assistant", text, busy ? "streaming" : "complete"));
      }
      return { chat: { chat: summary(busy), messages }, error: "" };
    },
  };
}

/** The dock's rules: deltas append to the last message on the next frame. */
class DockSim {
  messages: DockMessage[] = [];
  private pending = "";
  private frame: ReturnType<typeof setTimeout> | null = null;

  apply(event: { kind: string; text?: string; messages?: DockMessage[] }) {
    if (event.kind === "started" || event.kind === "done") {
      if (event.messages) this.messages = event.messages.map((entry) => ({ ...entry }));
      return;
    }
    if (event.kind === "delta") {
      this.pending += event.text ?? "";
      if (this.frame === null) {
        this.frame = setTimeout(() => {
          this.frame = null;
          const text = this.pending;
          this.pending = "";
          if (!text || this.messages.length === 0) return;
          const last = this.messages[this.messages.length - 1];
          this.messages = [
            ...this.messages.slice(0, -1),
            { ...last, content: last.content + text },
          ];
        }, 16);
      }
    }
  }

  /** Let queued frames run, so a late delta would show up. */
  async settle(): Promise<void> {
    await new Promise((done) => setTimeout(done, 120));
  }
}

export interface TransportTestResult {
  ok: boolean;
  failures: string[];
  events: string[];
  thread: { role: string; content: string }[];
}

export async function runTransportTest(): Promise<TransportTestResult> {
  const events: string[] = [];
  const dock = new DockSim();
  const transport = channelTransport(fakeHandler());
  const unsubscribe = transport.subscribe((_chatId, event) => {
    events.push(`${event.kind}${event.text ? `:${event.text.length}` : ""}`);
    dock.apply(event);
  });

  await transport.send(null, "hello");
  // Four polls at POLL_MS (350 ms each), plus a frame.
  await new Promise((done) => setTimeout(done, 1800));
  await dock.settle();
  unsubscribe();

  const failures: string[] = [];
  const done = events.indexOf("done");
  if (done === -1) failures.push("no done event");
  if (done !== -1 && events.slice(done + 1).some((event) => event.startsWith("delta"))) {
    failures.push("a delta was emitted after done");
  }
  const answer = [...dock.messages].reverse().find((entry) => entry.role === "assistant");
  if (!answer) {
    failures.push("no assistant message");
  } else if (answer.content !== `${REPLY} And a tail.`) {
    failures.push(`the reply is "${answer.content}"`);
  }
  const asked = dock.messages.find((entry) => entry.role === "user");
  if (asked?.content !== "hello") {
    failures.push(`the user's message became "${asked?.content ?? ""}"`);
  }
  const started = events.indexOf("started");
  if (started === -1) failures.push("no started event");

  // The model picker: the host's JSON becomes the picker's groups, and a pick
  // travels back as the two strings the page handler takes (empty for "none").
  const calls: { picked?: [string, string] } = {};
  const modelTransport = channelTransport({
    ...fakeHandler(),
    getModels: async () => ({
      json: JSON.stringify({
        model: null,
        thinking: null,
        providers: [
          { id: "groq", name: "Groq", model: "llama", models: ["llama", "mixtral"] },
        ],
        catalogue: null,
        credits: null,
      }),
      error: "",
    }),
    chooseModel: async (id, model) => {
      calls.picked = [id, model];
      return { ok: true, error: "" };
    },
  });
  const listed = await modelTransport.models?.();
  if (!listed) {
    failures.push("the transport offered no models");
  } else {
    if (listed.groups.length !== 1 || listed.groups[0].models.length !== 2) {
      failures.push("the provider's models did not become one group of two");
    }
    if (listed.groups[0]?.models[0]?.ref !== "groq/llama") {
      failures.push("a model ref is not provider/model");
    }
  }
  await modelTransport.chooseModel?.("c1", "groq/mixtral");
  if (calls.picked?.[0] !== "c1" || calls.picked?.[1] !== "groq/mixtral") {
    failures.push(`choosing a model for a chat sent ${JSON.stringify(calls.picked)}`);
  }
  await modelTransport.chooseModel?.(null, null);
  if (calls.picked?.[0] !== "" || calls.picked?.[1] !== "") {
    failures.push(`choosing the default for a new chat sent ${JSON.stringify(calls.picked)}`);
  }

  // Stop must leave the stream open: the host's `done` (and the note that
  // follows it here, because the channel has no note frames) is what clears
  // the dock's running state. A turn stopped after a tool call ends with the
  // tool-call assistant row still last, so the note is what ends it.
  const stopCalls: string[] = [];
  let stopped = false;
  const stopEvents: string[] = [];
  const stoppingTransport = channelTransport({
    ...fakeHandler(),
    createChat: async () => ({ id: "c2", error: "" }),
    sendMessage: async () => ({ ok: true, error: "" }),
    stopMessage: async (id) => {
      stopCalls.push(id);
      stopped = true;
      return { ok: true, stopped: true, owner: "", error: "" };
    },
    getChat: async (id) => {
      if (id !== "c2") return { chat: null, error: "no such chat" };
      const messages = [message("u2", "user", "change course", "complete")];
      if (!stopped) {
        messages.push(message("a2", "assistant", "", "streaming"));
      } else {
        const answer = {
          ...message("a2", "assistant", "", "complete"),
          toolCalls: [{ id: "call_1", name: "execute_code", arguments: "{}" }],
        };
        messages.push(answer);
        messages.push({
          ...message("t2", "tool", "the tool result", "complete"),
          toolCallId: "call_1",
        });
      }
      return { chat: { chat: summary(!stopped), messages }, error: "" };
    },
  });
  const stopOff = stoppingTransport.subscribe((_chatId, event) => {
    stopEvents.push(event.kind === "note" ? `note:${event.text ?? "null"}` : event.kind);
  });
  await stoppingTransport.send(null, "change course");
  await new Promise((done) => setTimeout(done, 40));
  const stopOutcome = await stoppingTransport.stop("c2");
  await new Promise((done) => setTimeout(done, 600));
  stopOff();
  if (stopCalls[0] !== "c2") {
    failures.push(`Stop reached the handler with ${JSON.stringify(stopCalls)}`);
  }
  if (stopOutcome.stopped !== true) {
    failures.push(`a Stop the host carried out answered ${JSON.stringify(stopOutcome)}`);
  }
  if (!stopEvents.includes("done")) {
    failures.push("Stop closed the stream before the turn's done arrived");
  }
  if (!stopEvents.includes("note:null")) {
    failures.push("a turn that ended after a tool call sent no terminal note");
  }
  const stoppedDone = stopEvents.indexOf("done");
  if (stoppedDone !== -1 && stopEvents.indexOf("note:null") !== stoppedDone + 1) {
    failures.push(`the terminal note did not follow done: ${JSON.stringify(stopEvents)}`);
  }

  // The dock trusts the host's `busy` flag, not the last row's status: a chat
  // the host says is not busy is answered busy:false even when it still holds a
  // streaming row, the row is handed over untouched (settling it is the dock's
  // display call), and no stream is opened for a turn that is not running.
  let staleEvents = 0;
  const stale = channelTransport({
    ...fakeHandler(),
    getChat: async () => ({
      chat: {
        chat: summary(false),
        messages: [
          message("u3", "user", "hello", "complete"),
          message("a3", "assistant", "half an answer", "streaming"),
        ],
      },
      error: "",
    }),
  });
  const staleOff = stale.subscribe(() => {
    staleEvents += 1;
  });
  const idleView = await stale.getChat("c3");
  await new Promise((done) => setTimeout(done, 450));
  staleOff();
  if (idleView.busy !== false) {
    failures.push(`getChat reported busy=${JSON.stringify(idleView.busy)} for an idle chat`);
  }
  if (idleView.messages.at(-1)?.status !== "streaming") {
    failures.push("the transport changed the host's stale streaming row");
  }
  if (staleEvents !== 0) failures.push("an idle chat opened a live stream");

  // A chat the host says is busy is followed: its frames reach the dock.
  let busyPolls = 0;
  const busyEvents: string[] = [];
  const busyTransport = channelTransport({
    ...fakeHandler(),
    getChat: async () => {
      busyPolls += 1;
      const over = busyPolls >= 2;
      return {
        chat: {
          chat: summary(!over),
          messages: [
            message("u4", "user", "hello", "complete"),
            message("a4", "assistant", over ? "the whole answer" : "the whole ans", over ? "complete" : "streaming"),
          ],
        },
        error: "",
      };
    },
  });
  const busyOff = busyTransport.subscribe((_chatId, event) => {
    busyEvents.push(event.kind);
  });
  const busyView = await busyTransport.getChat("c4");
  await new Promise((done) => setTimeout(done, 800));
  busyOff();
  if (busyView.busy !== true) {
    failures.push(`getChat reported busy=${JSON.stringify(busyView.busy)} for a running chat`);
  }
  if (!busyEvents.includes("done")) {
    failures.push(`a chat the host said was busy did not stream: ${JSON.stringify(busyEvents)}`);
  }

  // A Stop that reached nobody says so: the outcome comes back to the caller
  // with stopped:false and the machine the turn is running on (or the host's
  // sentence when the request itself failed), never a silent success.
  const elsewhere = await channelTransport({
    ...fakeHandler(),
    stopMessage: async () => ({ ok: true, stopped: false, owner: "Ben's PC", error: "" }),
  }).stop("c9");
  if (elsewhere.stopped !== false || elsewhere.owner !== "Ben's PC") {
    failures.push(`a Stop handed to another machine answered ${JSON.stringify(elsewhere)}`);
  }
  const unreachable = await channelTransport({
    ...fakeHandler(),
    stopMessage: async () => ({
      ok: false,
      stopped: false,
      owner: "",
      error: "The machine running this conversation is not connected.",
    }),
  }).stop("c9");
  if (
    unreachable.stopped !== false ||
    unreachable.owner !== undefined ||
    unreachable.error !== "The machine running this conversation is not connected."
  ) {
    failures.push(`a Stop the host refused answered ${JSON.stringify(unreachable)}`);
  }

  // The dock itself, mounted against a stub transport: a chat the host says is
  // busy opens running; a delta with no `started` before it still grows the
  // row the thread draws; a Stop that stopped nothing clears the spinner and
  // says why; a Stop that was delivered keeps the spinner until the turn ends;
  // and a chat the host says is idle draws a stale streaming row as interrupted.
  const host = document.createElement("div");
  host.style.width = "380px";
  host.style.height = "700px";
  document.body.append(host);
  const root = createRoot(host);
  const dockChats: Record<string, { busy: boolean; messages: DockMessage[] }> = {
    busy: {
      busy: true,
      messages: [
        { id: "u1", role: "user", content: "hello", status: "complete" },
        { id: "a1", role: "assistant", content: "Half", status: "streaming" },
      ],
    },
    stalled: {
      busy: false,
      messages: [
        { id: "u2", role: "user", content: "hello again", status: "complete" },
        { id: "a2", role: "assistant", content: "half an answer", status: "streaming" },
      ],
    },
  };
  const dockLink: {
    listener: ((chatId: string, event: { kind: string; text?: string | null }) => void) | null;
  } = { listener: null };
  let nextStop: DockStopOutcome = { stopped: false, error: "The turn is not running on this computer." };
  const dockStops: string[] = [];
  const dockTransport: ChatTransport = {
    listChats: async () => [
      { id: "busy", title: "Running chat", updatedAt: 2 },
      { id: "stalled", title: "Stalled chat", updatedAt: 1 },
    ],
    getChat: async (id) => ({
      messages: dockChats[id].messages.map((row) => ({ ...row })),
      model: null,
      busy: dockChats[id].busy,
    }),
    send: async () => "busy",
    stop: async (chatId) => {
      dockStops.push(chatId);
      return nextStop;
    },
    subscribe: (listener) => {
      dockLink.listener = listener as typeof dockLink.listener;
      return () => {
        dockLink.listener = null;
      };
    },
  };
  try {
    root.render(createElement(ChatDock, { transport: dockTransport, open: true, title: "Test" }));
    await sleep(80);

    const openFromHistory = async (title: string) => {
      host.querySelector<HTMLButtonElement>(".dock-heading")?.click();
      await sleep(80);
      const row = [...host.querySelectorAll<HTMLButtonElement>(".dock-history-row")].find((button) =>
        button.textContent?.includes(title),
      );
      if (!row) {
        failures.push(`the dock's history had no row for "${title}"`);
        return;
      }
      row.click();
      await sleep(100);
    };

    await openFromHistory("Running chat");
    if (!host.querySelector("[data-stop]")) {
      failures.push("a chat the host says is busy did not open running");
    }

    // Deltas arriving with no `started` before them still reach the row.
    dockLink.listener?.("busy", { kind: "delta", text: " more" });
    await sleep(120);
    if (!host.textContent?.includes("Half more")) {
      failures.push(`a delta without started did not grow the row: "${(host.textContent ?? "").slice(0, 160)}"`);
    }

    // A Stop that stopped nothing: the spinner clears and the dock says why.
    const stopButton = host.querySelector<HTMLButtonElement>("[data-stop]");
    stopButton?.click();
    await sleep(80);
    const afterRefused = host.querySelector<HTMLButtonElement>("[data-stop]");
    if (!afterRefused) {
      failures.push("the Stop button vanished after a refused stop (the turn is still running)");
    } else if (afterRefused.getAttribute("data-stopping")) {
      failures.push("the Stop button kept spinning after nothing was stopped");
    }
    const alert = host.querySelector(".dock-error")?.textContent ?? "";
    if (!alert.includes("The turn is not running on this computer.")) {
      failures.push(`a refused Stop did not say why: "${alert}"`);
    }
    if (dockStops[0] !== "busy") {
      failures.push(`the dock's Stop sent ${JSON.stringify(dockStops)}`);
    }

    // A Stop the host carried out: the spinner stays until the turn settles.
    nextStop = { stopped: true };
    host.querySelector<HTMLButtonElement>("[data-stop]")?.click();
    await sleep(80);
    if (!host.querySelector("[data-stop]")?.getAttribute("data-stopping")) {
      failures.push("the Stop button stopped spinning before a delivered Stop's turn settled");
    }
    dockLink.listener?.("busy", { kind: "note", text: null });
    await sleep(80);
    if (host.querySelector("[data-stop]") || host.querySelector("[data-stopping]")) {
      failures.push("the Stop spinner did not clear when the stopped turn's note ended it");
    }

    // A stale streaming row on a chat the host says is idle is drawn as the
    // interrupted reply it is: no spinner, no running state.
    await openFromHistory("Stalled chat");
    if (host.querySelector("[data-stop]")) {
      failures.push("an idle chat with a stale streaming row opened running");
    }
    if (!host.textContent?.includes("Interrupted")) {
      failures.push(`a stale streaming row on an idle chat was not drawn interrupted: "${(host.textContent ?? "").slice(0, 200)}"`);
    }
  } finally {
    root.unmount();
    host.remove();
  }

  return {
    ok: failures.length === 0,
    failures,
    events,
    thread: dock.messages.map((entry) => ({ role: entry.role, content: entry.content })),
  };
}
