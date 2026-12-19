# The model proxy

The OpenAI-compatible proxy that keeps the provider key server-side, what it meters, and the search tool behind it.

## Proxy and usage

`/api/v1/chat/completions` is OpenAI-compatible, so the agent uses it unchanged. A request may name a `provider/model` ref from the catalogue, or name
nothing at all — then the proxy serves `DEEPSEEK_MODEL` (the deployment's own
model), injects the server key and `stream_options.include_usage`, and relays the
SSE stream byte-for-byte. `/api/v1/models` lists every model the catalogue sells,
one card each; `?model=<ref>` answers the card of that one model, which is what
the app asks for before it decides whether to send a picture.

## What a model can do

Image capability is a fact about a model at an endpoint, and it is read from that
endpoint rather than asserted in a file:

- `server/modalities.mjs` is the one reader of the shapes a `/models` card uses —
  `modalities.input` (OpenCode's gateways, which list *mime types*:
  `"image/png"`, not a bare `"image"`), `input_modalities` (newer
  OpenAI-compatible APIs, and Hook's own cards), `architecture.*` (OpenRouter)
  and the boolean flags. The app has the same rule in
  `crates/hook-core/src/provider.rs::supports_vision`; a new shape belongs in both.
- `providers.mjs::liveCapabilities` asks each *keyed* provider's `/models` once
  (cached for 30 minutes, warmed at boot, never fatal) and answers
  `provider/model → true|false`. An endpoint that is down or silent is simply
  absent, and the model keeps its declared value.
- `vision` in `server/providers/*.json` is the **declared fallback** for an
  upstream that publishes nothing — DeepSeek's `/models` is ids only. Where the
  endpoint does publish a card, the endpoint wins: `opencode-go/deepseek-v4-pro`
  is declared `false` because its gateway lists `modalities.input: ["text"]`,
  and claiming vision there is how Hook came to send pictures the gateway
  silently dropped, with the model answering that it could not see them.

So a deployment that moves to a gateway publishing capabilities needs no code
change, and one whose file is wrong is overruled by the upstream instead of
quietly billing for tokens the model never looked at.

The upstream is any OpenAI-compatible gateway that `DEEPSEEK_BASE_URL` names.
One of them needs more than a key: a gateway that routes each request by a
session header (OpenCode Go answers `400 MissingSessionID` without one) names
that header in `DEEPSEEK_SESSION_HEADER`, and the proxy sends it with the
conversation's id — the chat, else the account.

A reply is not cut short by a clock. There is no overall or idle deadline on a
turn and no limit on how many tool round-trips it may take: a model that thinks
for minutes before its first token, or an agent working through a long job, runs
until it answers or you press Stop. The window still cannot be left waiting by a
turn that died — `finish()` turns a reply that never completed into a visible
error — but the decision to stop is yours, not a timeout's.

Every request is tagged with headers from the client:

| Header | Meaning |
|---|---|
| `X-Hook-Surface` | `chat` from every current product (the server records `api` when a caller sends none). `coding` survives only in old usage rows |
| `X-Hook-Chat-Id` | Conversation id, so usage can be grouped per chat |
| `X-Hook-Agent-Id` | Historical: the old coding-agent run id. No current client sets it; the server still stores it when an older one does |
| `X-Hook-Message-Id` | The user message this request belongs to; repeated by every call of one turn |
| `X-Hook-Client` / `X-Hook-App-Version` | Client build |

A request is refused before the upstream call only when the balance cannot cover
it — `insufficient_credits`, and `model_not_priced` for a ref the catalogue does
not sell. There is no plan tier left to refuse: `usage_events` records the
account's plan as a **label** so history stays readable, and nothing branches on
it. A request to a personal endpoint
carries none of these headers and never reaches this service.

`usage_events` stores input/output tokens, `prompt_cache_hit_tokens`,
`prompt_cache_miss_tokens`, reasoning tokens, duration, time-to-first-token and
the status for each request. The cache hit rate is computed from the hit/miss
pair, not from a guess. Analyse it with:

```bash
./scripts/waitlist-admin.sh --usage          # per account
./scripts/waitlist-admin.sh --usage-plans    # per plan (the plan stored on each request)
./scripts/waitlist-admin.sh --usage-chats    # per conversation
./scripts/waitlist-admin.sh --usage-agents   # per sub-agent conversation
```

Rows are stored with UTC timestamps; the tables print them in Israel time
(`Asia/Jerusalem`, DST included).

The proxy also enforces a small per-account concurrency and requests-per-minute
limit. Revocation is checked on every request, so `--revoke` takes effect without
restarting anything.

## Web search

The agent's `web.search` function calls `/api/v1/search` on Hook's proxy, which
forwards to DeepSeek's standalone Search API (`/v1/tools/search`) with the server
key. DeepSeek's built-in `deepseek_web_search` **server tool** cannot be combined
with the agent's own function tools yet, so this uses the same search engine
behind an ordinary function instead.

Search is a second upstream, not a feature of the chat model: a deployment that
points `DEEPSEEK_BASE_URL` at a model gateway with no search API (OpenCode Go)
keeps a DeepSeek base and key in `DEEPSEEK_SEARCH_BASE_URL` and
`DEEPSEEK_SEARCH_API_KEY`. Both fall back to the chat provider when unset.

The tool returns titles, URLs, snippets and summaries, and tells the model to
cite the URLs it uses. The chat agent and every sub-agent call it through the
same in-process `web.search` host function; no separate process is involved.
Queries support
DeepSeek's operators (`site:`, `-site:`, `"exact phrase"`, `lang:`, `after:`,
`before:`, `-term`).

Search is billed by DeepSeek per successful request, independently of token
usage. It is not included in the token/cache totals; the proxy logs only that a
search happened and how many results came back, not the query text. The
per-account search limit is 4 in flight and 60 per minute.

---

[Documentation](README.md) · [Hook](../README.md)
