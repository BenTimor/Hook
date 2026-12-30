/**
 * The scripted model endpoint a simulation is the "provider" for.
 *
 * An OpenAI-compatible server on http://127.0.0.1:8787/v1 — the address the
 * simulation build's [provider] points at, and the address a scenario types
 * into the provider form. Nothing here reaches a real model: the scenario says
 * what the reply should be, and it streams back like a provider would.
 */
import { createServer } from "node:http";

export const MODEL_PORT = 8787;
export const MODEL_ID = "hook-sim-1";

const DEFAULT_REPLY =
  "Happy to help! I'm Hook's assistant, running in this simulation. Tell me what you're working on and we'll take it from there.";

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

/**
 * `model` is the scenario's model block:
 *   { id?: string, reply?: string | (turn) => string | Promise<string> }
 * `turn` is { messages, userText, body, index }.
 */
export async function startModelServer({ model = {}, port = MODEL_PORT } = {}) {
  const id = model.id ?? MODEL_ID;
  const requests = [];

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;

    if (req.method === "GET" && (path === "/v1/models" || path === "/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: [{ id, object: "model", created: 1767225600, owned_by: "hook-simulation" }],
        }),
      );
      return;
    }

    if (req.method !== "POST" || !/chat\/completions$/.test(path)) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not found" } }));
      return;
    }

    let body = {};
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "invalid json" } }));
      return;
    }

    const messages = Array.isArray(body.messages) ? body.messages : [];
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    const userText =
      typeof lastUser?.content === "string"
        ? lastUser.content
        : Array.isArray(lastUser?.content)
          ? lastUser.content.map((part) => part.text ?? "").join("")
          : "";
    const index = requests.length;
    requests.push({ index, model: body.model, userText, stream: body.stream !== false, messages: messages.length });

    let reply = typeof model.reply === "function"
      ? await model.reply({ messages, userText, body, index })
      : model.reply ?? DEFAULT_REPLY;
    if (typeof reply !== "string") reply = String(reply?.content ?? DEFAULT_REPLY);

    if (body.stream === false) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-sim",
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: body.model ?? id,
          choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: reply.length, total_tokens: 100 + reply.length },
        }),
      );
      return;
    }

    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    const write = (chunk) =>
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-sim",
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: body.model ?? id,
          ...chunk,
        })}\n\n`,
      );

    // A little latency before the first token, so the UI shows its thinking
    // state, then words at a pace a person can follow.
    await new Promise((resolve) => setTimeout(resolve, typeof model.delay === "number" ? model.delay : 220));
    write({ choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] });

    const tokens = reply.match(/\s+|\S+/g) ?? [];
    let i = 0;
    const timer = setInterval(() => {
      if (i >= tokens.length) {
        clearInterval(timer);
        write({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
        write({
          choices: [],
          usage: { prompt_tokens: 100, completion_tokens: tokens.length, total_tokens: 100 + tokens.length },
        });
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      write({ choices: [{ index: 0, delta: { content: tokens[i++] }, finish_reason: null }] });
    }, typeof model.pace === "number" ? model.pace : 22);

    req.on("close", () => clearInterval(timer));
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });

  return {
    port,
    url: `http://127.0.0.1:${port}/v1`,
    id,
    requests,
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); }),
  };
}
