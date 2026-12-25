# Credits, models and your own provider

There are no plans. Hook is not sold as a subscription any more: an account
either **brings its own provider and key** — and pays that provider directly,
with Hook never seeing the request — or **spends prepaid credits** on the models
Hook serves itself. Both can be true at once, for different chats.

Nothing else is sold. Cloud sync, remote control, the relay, sub-agents and
syncing a personal endpoint between machines belong to **every signed-in
account**; the only thing that turns them off is the account's own switch. The
`plan` column survives on `waitlist_signups` as a **label** — `planOf()` still
answers, `usage_events` and `client_events` still record it — and nothing
branches on it. `server/plans.mjs` is what is left: the sync switch, the same
switch for the relay, and `planOf`.

And an account is optional. A computer that never signs in runs Hook on its own:
no sync, no relay, and no request to hookcode.io at all.

Three things follow, and the rest of this page is those three:

1. [No account](#no-account) — what local mode is and is not.
2. [Credits](#credits) — prepaid, never a debt, ledgered.
3. [The model catalogue](#the-model-catalogue) — where models and prices come
   from, and what a provider without a published price means.

## No account

`settings.json` carries `local_only`. It is set by the second button on the
login screen ("Continue without an account") and cleared by signing in — a
signed-out window shows the login screen again, which is where the two choices
are made, rather than dropping someone quietly into local use.

In local mode:

- `AuthView.local` is true and `signedIn` stays false. Every product reads that
  flag; none of them shows a login screen the user already skipped.
- The sync loop and the relay idle on their own: both are gated on a token that
  does not exist (`sync.rs::policy_for`, `relay.rs::run`), so there is nothing
  special to switch off and no way for a local window to start uploading.
- The update check is skipped rather than refused (`update::check`, third
  argument). The release index is on hookcode.io.
- The picture tools are not offered: a picture is made by Hook's service, with a
  key the binary does not carry (`AuthStore::account_available`).
- Workspace, the machines list and remote agents are empty. They are account
  data.
- **A model provider is the only way to chat.** Hook serves no model without an
  account. The desktop welcome screen opens its inline provider form before
  admitting a new local window to chat; the same form is available in Settings.
  The error a turn gives without one says exactly that
  (`provider.rs::ProviderTarget::resolve`).
- **Anonymous usage analytics is the one thing sent** unless turned off in
  Settings › Data & Sync. It is a fixed event kind (`app_opened`,
  `local_chosen`, `byok_turn`, `turn_refused`, …), sometimes with one word
  from a closed list (`detail`), the product, the app version, mode `local`
  and a random per-install id in this product's `settings.json`
  (`analyticsId`) — never a message, file, folder path, endpoint, model name or
  key. The server keeps it in `anonymous_events`, with no account row. The
  switch is device-local and on by default; turning it off makes
  `analytics::track` return before it builds a request.
- If the person signs in later, their chats are adopted by that account: the
  first sync on a machine claims the local folders (`sync.rs::ensure_owner`), so
  local work is not stranded.

There is no device registration and no account check in local mode. The only
request a local-only computer makes is the anonymous analytics event above,
and only while the switch is on.

## Credits

Credits are **prepaid** and denominated in micro-USD: one credit is $0.000001,
and every number in the ledger is an integer. A price is quoted in USD per 1M
tokens, so `tokens × price` is already micro-USD — the two factors of a million
cancel — and no float ever touches a balance.

`server/credits.mjs` owns it. `credit_ledger` has one row per movement: a grant
from an admin, a charge for a request, a refund. **The balance is the sum**, not
a mutable column, so "why is it zero" has an answer.

The rule that makes prepaid work:

> A request may not start unless the balance covers the prompt as it stands plus
> the model's **whole output ceiling**.
> (`creditRefusal` + `providers.minimumMicros`)

That is deliberately conservative: a stream that runs to its limit has been paid
for before it starts, and the account is charged for what actually happened
afterwards. The alternative — checking after the fact — is how a prepaid balance
becomes a debt.

### Turning it on

`HOOK_CREDITS=enforce` in the container's `.env`. Until then the table, the
routes, the admin commands and `GET /api/credits` all work, and **no request is
refused**: a deployment that has not given anybody credits yet is not one that
should stop serving.

It is set by the deploy rather than by editing the file, because the proxy reads
it once at boot and the container has to be recreated for a changed value to take
effect:

```bash
HOOK_CREDITS=enforce ./scripts/deploy-waitlist.sh   # on
HOOK_CREDITS= ./scripts/deploy-waitlist.sh         # off again
```

A deploy that does not name the variable leaves the server exactly as it was.
Add credits before flipping it — from then on an account with no balance has
exactly one way to use Hook's models, which is its own provider:

```bash
./scripts/waitlist-admin.sh --credits someone@example.com          # balance + last 10 movements
./scripts/waitlist-admin.sh --credits-add someone@example.com 25    # +$25
```

What is not metered: **pictures**. They are not sold, and they are not launched
on `free` either — the route answers the `free` label with `403 image_unavailable`
and "it's coming soon" before it looks at the key or the body
(`PICTURES_PLANS` in `server/images.mjs`). Above `free` they work, and the
deployment pays the image endpoint for them.

That set is **the one place a plan is still read**, and it is a rollout switch,
not a tier: when pictures launch for everyone, deleting `PICTURES_PLANS` and its
check is the whole change. Do not grow a second one — anything else that must be
paid for goes through `creditRefusal` (a charge) or the sync switch (a
permission).

### What the balance is shown as

Dollars. The ledger is micro-USD because integers do not drift, but every
surface a person reads says `$12.40`: the Credits section in Settings, and the
footer of the model picker. `creditView` returns both numbers; the window uses
the one in dollars.

### Charging a request

The proxy does it. `server/deepseek.mjs` resolves `model` from the request body
through the catalogue (`provider/model`, or a bare id that names exactly one
model, or nothing at all for the deployment's default), then:

1. **before the fetch** — `minimumMicros(provider, model, estimateTokens(body))`
   and `creditRefusal`. The token count is an estimate (four characters per
   token, the same one the client uses to decide when to compact), because no
   tokenizer for these models exists here and the check has to happen before the
   provider has counted anything. That only ever asks for headroom, never money;
2. **after it** — `costMicros` on the provider's own usage frame, at the rate in
   force when the request *started*, written by `charge` in the `finally` that
   also records `usage_events`.

A ref the catalogue does not price is refused with `model_not_priced`; one that
names nothing at all is refused with `model_unavailable`. Both are 400s, and the
window never offers them: the picker is drawn from the same catalogue the proxy
accepts, and a model without a price is not in it.

**An empty balance is an empty catalogue.** `GET /api/providers` answers with no
Hook providers and `creditsRequired: true` when the balance is zero, whether or
not metering is enforced: the picker then shows only the account's own
endpoints, and the composer says to add one. There is no plan tier left to skip
in the proxy — credits are the only limit, and a request this account has paid
for is never refused for what it is.

### What is not built yet

- **Buying credits.** There is no purchase flow and no in-app purchase; an
  admin adds them. The Credits card in Settings shows the balance and the
  **Add credits** button says buying is coming soon rather than opening a page
  that cannot take money. `grant` is the only writer a payment needs.
- **A price you can look up from inside Hook.** The catalogue is a file per
  provider on the server; nothing fetches a price page on a schedule. A new
  provider or a price change is a commit (`capturedAt` says when it was read).

## Picking a model

One control, in the composer beside the attach button, in the chat window, the
phone and Workspace's dock: `Provider · Model`, with the provider dimmed so the two
never read as one word. It is a list first (grouped by provider, the user's own
endpoints above Hook's) and a search box second. `packages/chat/src/ModelPicker.tsx`
is the whole component; `modelGroupsFrom` turns the catalogue plus
`Settings::providers` into the groups, so every product builds the same list.

What a choice means:

- it is stored on **the chat** (`ChatMeta.model`), so a conversation keeps the
  model it started with even if the default moves;
- it also becomes **this computer's default** (`Settings::model`), so the next
  chat and the next sub-agent start there;
- a ref naming one of your own endpoints is sent to that endpoint with your key
  and costs nothing; a ref naming `deepseek/…` or `opencode/…` goes to Hook's
  proxy and is charged to credits.

A **browser tab** cannot call most providers directly: their CORS policy refuses
a page on `chat.hookcode.io` and the browser blocks the answer before the page
sees it. So a personal endpoint that is `https` is called through Hook's BYOK
relay on its own origin (`byok.hookcode.io`, `server/byok.mjs`): the same
request, forwarded with the person's key and streamed back byte for byte. Only
named headers cross it — the key and, for OpenCode, `x-opencode-session` (one
derived session per conversation, the same value `hook-engine`'s
`opencode_session` gives the desktop and the server gives Hook's own models) —
so an OpenCode model works in the tab as it does in the window. The relay holds
no key of ours, answers only Hook's origins, and never calls a private address. A local `http` endpoint (Ollama, a mock) is called directly.
The key leaves the browser either way, which is why Settings and the model
picker say so. The page's relay address comes from `@hook/account::byokRoot`:
`byok.hookcode.io` in a build, whichever service `VITE_HOOK_API` names in dev
(its `/api/byok`), and `VITE_HOOK_BYOK` when a deployment serves the relay
somewhere else. A dev page (`localhost:1432`) is on the allowlist only when the
deployment's own site is local (`pnpm waitlist:start`), or when the deployment
names it in `HOOK_WEB_ORIGINS`.

`None` is a real answer: the first personal endpoint if there is one (the
behaviour BYOK had before), else whatever the build serves. That is why every
chat written before the picker keeps working untouched.

An own endpoint gets the conversation the same way Hook's proxy does. The
build's `thinking` level is dropped — it is a number written for the build's
model — but a level chosen in advanced mode is sent as `reasoning_effort`, and
reasoning that endpoint streamed is replayed on the next round
(`reasoning_echo = "auto"`), which is what a thinking model with tools expects.

## The model catalogue

`server/providers/*.json`, one file per provider. Adding a gateway is adding a
file — the file names the upstream (base URL, which environment variable holds
the key, where `/models` lives) and carries the prices. `server/providers.mjs`
reads them at import.

Hook ships three — the catalogue describes every gateway this deployment can
serve, and each file names the key its vendor needs, so several can be on sale at
once (the picker draws one group per provider that has a key):

| Provider | Upstream | Key | Pricing |
| --- | --- | --- | --- |
| DeepSeek | `https://api.deepseek.com` | `DEEPSEEK_API_KEY` | a page, captured by hand: `deepseek-flash`, `deepseek-v4-pro` |
| OpenCode Zen | `https://opencode.ai/zen/v1` | `OPENCODE_API_KEY` | a page, captured by hand: `glm-5.1` |
| OpenCode Go | `https://opencode.ai/zen/go/v1` | `OPENCODE_GO_API_KEY` | published as data in `/models` in its own shape (`cost.text`), so captured by hand: `deepseek-v4.1-flash`, `deepseek-v4-pro` |

A provider whose key is empty is not offered: every ref it sells answers
`upstream_unavailable`, and a picker that shows one is a trap. That is also why
`DEEPSEEK_BASE_URL` only redirects the `deepseek/…` rows when the deployment's own
model belongs to that provider — on a deployment whose own model is OpenCode Go,
DeepSeek's rows go to `api.deepseek.com` with DeepSeek's key, which is what makes
the two groups two real choices rather than one gateway under two names.

**The deployment's own model has to be in here.** `DEEPSEEK_MODEL` names the id
the gateway speaks, and `ownModel` resolves it against the catalogue; a row is
what lets `HOOK_CREDITS=enforce` charge for the model every request falls back to
when it names none. Without one, enabling metering refuses the deployment's own
default as `model_not_priced` — for every account, credits or not — which is an
outage, not enforcement.

### Where prices come from

- **Published as data** (OpenRouter's shape: `pricing.prompt`,
  `pricing.completion`, `pricing.input_cache_read`, per token). No provider Hook
  ships uses that shape; when one does, its `/models` is the source and the
  file's numbers are not needed. The Go gateway does publish prices in `/models`,
  but nested under `cost.text` with the peak window as a multiplier, so that file
  is captured by hand too.
- **Published as a page.** DeepSeek and OpenCode Zen both publish a table a
  person reads, and no JSON endpoint carries it. Those numbers live in the JSON
  with `capturedAt` and `source`, and they go stale — that is what the dates are
  for. `capturedAt: 2026-11-29` is the snapshot both files carry:

  - DeepSeek, `deepseek-flash`: input $0.30, cache hit $0.006, output $1.20 at
    peak; exactly half off-peak. `deepseek-v4-pro`: $1.32 / $0.044 / $3.96.
  - OpenCode Zen, `glm-5.1`: $1.40 input, $0.26 cache read, $4.40 output.
  - OpenCode Go publishes per-1M rates in its own `/models` (`cost.text`):
    `deepseek-v4.1-flash` $0.15 / $0.003 / $0.60 off-peak and exactly double in
    the same weekday peak windows; `deepseek-v4-pro` $0.66 / $0.022 / $1.98.
  - Sources: <https://api-docs.deepseek.com/quick_start/pricing>,
    <https://opencode.ai/docs/zen/> and the Go gateway's own `/models`.

**Never guess a price.** A model with no row answers `priceFor` with `null`, and
metered use of it is refused (`model_not_priced`) rather than billed at an
invented number. Somebody with their own key can still use it.

### Two rates that are not one number

A price is not input and output:

- **cache hit** — the part of the prompt the provider served from its own prompt
  cache is charged separately, and enormously cheaper (DeepSeek: 1/50th);
- **cache write** — some gateways charge to fill it;
- **peak and off-peak** — DeepSeek charges double inside its peak windows and
  half outside them. The windows are in the provider file, in UTC, as
  `{ days, from, to }`; `inPeak` handles a window that wraps past midnight.
  DeepSeek's are Mon–Fri 01:00–04:00 and 06:00–10:00 UTC (09:00–12:00 and
  14:00–18:00 Beijing time). Chinese public holidays are *not* modelled: those
  days bill as peak here and as off-peak at DeepSeek, which costs the account
  slightly more and never less — the safe direction for a prepaid balance.

`priceFor(provider, model, instant)` resolves all of it for **the instant the
request ran**, so a request is billed at the rate in force when it happened and
a balance never has to be recomputed.

### The form the app shows

A model is named `provider/model` — `deepseek/deepseek-flash`. `splitModelRef`
reads it, and only the first `/` separates: a model id may itself carry one.

## Your own provider

Up to **20** OpenAI-compatible endpoints per product, each with its own name,
key and model (`settings.rs::providers`). Requests go straight there: no Hook
headers, no metering, no credits. The model list is pulled from the endpoint's
own `/models` (`provider::fetch_models`, the *Find models* button in Settings),
and the chosen model is what the chat uses, named `<provider-id>/<model>`. When
`/models` fails or returns nothing, a short dialog names the provider and asks
for a model name; the manual field also appears behind it, and remains available
from **Enter a model name instead**.

The key is stored in that product's `settings.json` on this computer, and every
endpoint is also kept encrypted on the account (`server/provider.mjs`: one row
per endpoint, AES-256-GCM with the account as additional data) when the account
may sync — that is what lets the phone chat without a key being typed again.
Each endpoint merges on its own stamp (last write wins, per endpoint), so
changing one on the laptop never has to know what the desktop did to another,
and deleting one leaves a tombstone that reaches a device that still had it.
Hiding a key is not a feature: the window never reads one back (`hasKey` is a
boolean), and an empty key field on save means "keep the one already stored".
