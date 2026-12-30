# The account service

One container on the VPS: the deploy, the environment, the database, the admin scripts, and who gets approved.

## Production

The page is live at **[hookcode.io](https://hookcode.io)** on a dedicated Hetzner
box (`root@162.55.185.23`). It was moved there from a shared MoonRock VPS on
2026-12-10; that box still holds the old copy, stopped, as a rollback for a few
days.

Five scripts reach production, and each carries this address as its own
`DEPLOY_HOST` default — `deploy-waitlist.sh`, `release.sh`, `waitlist-admin.sh`,
`waitlist-people.sh` and `ai-reports.sh`. They are standalone on purpose (no
shared file to source, so each works from anywhere), which is exactly why a move
has to change all of them: after 2026-12-10 three of them still pointed at the
MoonRock IP, and MoonRock *answers* — so `--list` failed on a missing container
rather than on an unreachable host. `grep -rn "DEPLOY_HOST:-" scripts/`
lists them.

```
                    ┌── Caddy (hook-web-caddy-1, :80/:443, auto TLS)
                    │      hookcode.io
   browser ─────────┤        /                → /opt/hook-web/site  (static)
                    │        /api/*           → hook-waitlist:5173  (container)
                    │           waitlist, device login, model proxy, sync
                    │                                └── /opt/hook-web/data/signups.sqlite
```

The stack is self-contained: Caddy is a service in
`/opt/hook-web/docker-compose.yml`, so the box needs nothing but Docker. It used
to borrow a neighbour's Caddy (`scout-caddy-1`) on the shared VPS.

```bash
./scripts/deploy-waitlist.sh     # build → upload site (and source, if the image changed) → probe
```

### Deploys (GitHub Actions)

A tag decides. `.github/workflows/deploy-waitlist.yml` runs on a `deploy-*` tag,
refuses it unless it points at the tip of `main`, then runs `pnpm waitlist:test`
and builds all three products on a clean runner — `pnpm waitlist:build`,
`pnpm web:build` (wasm + vite) and `pnpm workspace-web:build` — and calls the
same `scripts/deploy-waitlist.sh` over SSH with `SKIP_BUILD=1` (it reuses the
artifacts the verify job built). A push to `main` only runs the checks
(`.github/workflows/checks.yml`), so a merge cannot deploy by accident and a tag
on an old commit cannot roll the site back. Deploys are serialized; a running
deploy is never cancelled by the next tag.

```bash
git switch main && git pull
git tag deploy-$(date +%Y-%m-%d) && git push origin deploy-$(date +%Y-%m-%d)
```

The prefix is the only rule; `deploy-2` and `deploy-auth-fix` work too. To
deploy without a tag — an emergency, or a server fix that cannot wait for the
next merge — run `./scripts/deploy-waitlist.sh` from the repository.

The script fingerprints what the container runs (`scripts/site-source-hash.mjs`:
the server, `waitlist/content.json`, `release.config.json`, the manifests and
`Dockerfile`) and compares it with `/opt/hook-web/.image-hash` from the last
rebuild. A copy, layout or stylesheet change therefore ships the static build
alone and leaves the API container running; only a server, content or dependency
change pays for `docker compose build`. `REBUILD_IMAGE=1` forces it locally.
The Docker build includes every workspace member's manifest and the
`scripts/build-waitlist.mjs` prerender entry point. Failed image builds print
their full log so the actual error survives in the deployment job.

Two repository secrets are required:

| Secret | Value |
|---|---|
| `DEPLOY_SSH_KEY` | Private key of a dedicated deploy keypair; its public half is in `root@162.55.185.23:~/.ssh/authorized_keys` with the comment `github-actions hookcode.io deploy` |
| `DEPLOY_KNOWN_HOSTS` | Pinned host keys for `162.55.185.23`, so the runner refuses an unexpected host key. `ssh-keyscan` from the Windows OpenSSH build fails against this host (it offers a KEX that build does not know) — take the keys from `/etc/ssh/ssh_host_*_key.pub` instead. |

To rotate the key: generate a new ed25519 keypair, replace the
`github-actions hookcode.io deploy` line in `authorized_keys` on the server, update
both secrets, then delete the old private key. The key is unrestricted (the deploy
script needs docker, tar and mv on the host), so treat `main` as root-on-the-VPS:
review workflow changes in PRs.

Server-side layout (including the Caddy directory the site blocks live in) and
the ops commands are in [`infra/README.md`](../infra/README.md).

The account API and model proxy are one container because the box has no Node
runtime; Caddy serves the static build itself, so an API failure never takes the
marketing page down. The proxy streams SSE and therefore gets `flush_interval -1`.

**`byok.hookcode.io`** is the same container on its own origin: Hook's BYOK
relay (`server/byok.mjs`, `infra/byok.caddy`). A browser tab cannot read most
providers' answers directly — their CORS policy refuses our origin — so the page
asks the relay, which forwards the request with the person's own key in
`authorization` and the endpoint's URL in `x-hook-upstream`, streaming the
answer back byte for byte, along with `x-opencode-session` when the tab sends
it (the conversation's session for OpenCode, derived client-side). It needs no
account and holds no key of ours; it answers only `byokOrigins`
(`server/cors.mjs`: the web allowlist plus `https://workspace.<site>`), calls
only public https hosts, and never logs the key. Adding the site needs a DNS
`A` record for `byok` pointing at the box.
Run it standalone anywhere with `docker build -t hook-waitlist . && docker run -p
5173:5173 --env-file .env.waitlist.local hook-waitlist`.

Required environment (local `.env.waitlist.local`, server `/opt/hook-web/.env`):

| Variable | Meaning |
|---|---|
| `WAITLIST_ORIGIN` | Exact public origin, e.g. `https://hookcode.io`. HTTPS only outside loopback. Browser sign-in uses this origin and its `chat` and `workspace` subdomains, or local ports 1432 and 1431 respectively. |
| `HOOK_WEB_ORIGINS` | Optional, comma-separated origins allowed to read the bearer API cross-origin, and to call the BYOK relay (`byok.hookcode.io` / `/api/byok`). Browser sign-in uses a separate, fixed allowlist. |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | OAuth **Web application** client; redirect URI must be `<origin>/api/waitlist/google/callback`. |
| `WAITLIST_SESSION_SECRET` | ≥32 chars, HMAC key for the flow/receipt cookies and for the relay's browser tickets (`server/relay-ticket.mjs`, `POST /api/relay/ticket`). Without it that route answers `503` and a Hook Web tab opens no relay socket. |
| `HOOK_PROVIDER_SECRET` | ≥32 chars, encrypts the personal model keys a signed-in account syncs (AES-256-GCM). Generated by `scripts/deploy-waitlist.sh`. Without it `/api/provider` answers `provider_sync_unavailable` and every app keeps its key local. |
| `WAITLIST_DB_PATH` | SQLite file; `/data/signups.sqlite` in the container, `waitlist-data/signups.sqlite` locally. |
| `DEEPSEEK_BASE_URL` | Upstream chat API, default `https://api.deepseek.com`. |
| `DEEPSEEK_MODEL` | Model the proxy asks for, default `deepseek-flash`; the model field in app requests only picks a catalogue ref, and a request that names none is served by this one. It is the id **the gateway speaks**, so it must have a price in `server/providers/` (the catalogue resolves a bare id like `deepseek-v4.1-flash` to the one ref that sells it) — otherwise `HOOK_CREDITS=enforce` refuses that default for every account. |
| `DEEPSEEK_API_KEY` | Key for the **chat upstream** (`DEEPSEEK_BASE_URL`). A deployment that sells several providers gives each one its own variable instead — see the catalogue below. |
| `DEEPSEEK_SESSION_HEADER` | Header the upstream routes each request by, sent with an opaque id derived from the conversation (its chat, else its coding agent, else the account): `hook-` + SHA-256 of `hook/opencode/session/<id>`, the same value the clients derive for a personal endpoint (`crates/hook-engine/src/request.rs::opencode_session`, `server/providers.mjs::opencodeSession`), so one conversation is one provider session whichever route — credits or a personal key — served it. Empty sends none. **OpenCode Go** needs `x-opencode-session` and answers `400 MissingSessionID` to every request without it, before it looks at the key. |
| `DEEPSEEK_SEARCH_BASE_URL` | Upstream for the agent's `web.search` function, default: `DEEPSEEK_BASE_URL`. OpenCode Go is a model gateway with no search API, so a deployment that moves the chat there keeps a DeepSeek base here. |
| `DEEPSEEK_SEARCH_API_KEY` | Key for that search service, default: `DEEPSEEK_API_KEY`. Same DeepSeek account either way. |
| `OPENCODE_GO_API_KEY` | OpenCode Go's own key (`server/providers/opencode-go.json`). One credential per vendor is what lets the picker offer DeepSeek and OpenCode side by side: a provider whose key is empty is not in the picker at all, because every ref it sells would fail. |
| `OPENCODE_API_KEY` | OpenCode Zen's key (`server/providers/opencode.json`). Unset by default, so the Zen group is not offered until there is one. |
| `OPENROUTER_API_KEY` | Server-side key for picture generation (`POST /api/v1/images`). Empty means the route answers `503 image_unavailable`; it never reaches a build. |
| `OPENROUTER_BASE_URL` | Upstream image API, default `https://openrouter.ai/api/v1`. |
| `OPENROUTER_IMAGE_MODEL` | Which image model draws the picture, default `meta/muse-image`. The app never names it. |
| `OPENROUTER_IMAGE_FORMAT` | Output format asked for, default `png` (the endpoint offers png/jpeg/webp). Empty lets the model choose, for one with no `output_format`. |
| `HOOK_MODEL_ID` | Model id the app and its coding engine see, default `hook`; must match `[model] name` in `harness.config.toml`. |
| `HOOK_CREDITS` | `enforce` makes Hook's own models paid: a request is refused unless the account's prepaid balance covers the prompt plus the model's whole output ceiling (`server/credits.mjs`). Empty (the default) refuses nothing, so an account with no credits is still served. Set it from a deploy: `HOOK_CREDITS=enforce ./scripts/deploy-waitlist.sh`, which also recreates the container because the proxy reads the value once at boot. An account using its own provider is unaffected — those requests never reach this server. |
| `HOOK_CONTEXT_WINDOW` / `HOOK_MAX_OUTPUT_TOKENS` | Optional limits advertised on the model card; default `1048576` / `393216`. A catalogue row's own `context` wins. The app reads the window from the card and only falls back to `[coding] context_window`, so these two no longer have to be kept in step by hand. |
| `DOWNLOAD_DIR` | The published version index and the installers it names, `/data/releases` in the container. Read, never served — Windows builds come from the Microsoft Store. |
| `GIT_ROOT` | Where bare project repositories lived, `/data/git` in the container; persisted under `/opt/hook-web/data`. Read only while `HOOK_GIT_SYNC` is off (see the next row). |
| `HOOK_GIT_SYNC` | `1` hosts the private project repositories again (`/api/git`, `/auth/git-token`). Unset is the default and answers both `git_sync_disabled`: Windows builds are Store-only and a project is the folder on the computer that has it. Turning it on needs `ACCOUNT_SYNC` in `crates/hook-core/src/git.rs` flipped in the same release, or the app will not ask. |
| `SYNC_ROOT` | Chat pictures, `/data/sync` in the container; the index and quota are in SQLite. |
| `WORKSPACE_PICTURES_ROOT` | Pictures a document shows, `/data/workspace/pictures` in the container (default `waitlist-data/workspace/pictures`). Rows and permissions are in SQLite (`ws_pictures`); a picture is read by the members of the project it was uploaded into — [Pictures](pictures.md). |
| `PORT` | Listener port, default `5173`. |

The chat upstream is any OpenAI-compatible gateway, not only DeepSeek: set
`DEEPSEEK_BASE_URL`, `DEEPSEEK_MODEL` and `DEEPSEEK_API_KEY` together, and set
`HOOK_CONTEXT_WINDOW` / `HOOK_MAX_OUTPUT_TOKENS` to the model's own numbers from
its card — the proxy advertises them to the app, which spends them on compaction
and on the agent's output budget. **OpenCode Go**
(`https://opencode.ai/zen/go/v1`) needs one more: `DEEPSEEK_SESSION_HEADER` =
`x-opencode-session`, because it routes every request by that header and answers
`400 MissingSessionID` before it looks at the key. It also has no search API, so
the search function keeps a DeepSeek base and key in `DEEPSEEK_SEARCH_BASE_URL` /
`DEEPSEEK_SEARCH_API_KEY`. Its model ids are the gateway's own —
`deepseek-v4.1-flash`, not `deepseek-flash` — and they are priced in
`server/providers/opencode-go.json` from the numbers its `/models` publishes. A
gateway with no catalogue row still serves when credits are off and is refused
when they are on: metering an unpriced model is a guessed bill.

**Several providers at once.** `server/providers/*.json` is the list Hook sells,
and each file names the key its vendor needs, so a deployment can offer DeepSeek
and OpenCode side by side with two credentials (the picker draws one group per
provider). `DEEPSEEK_BASE_URL` is the *chat upstream*, not a redirect for every
DeepSeek-shaped ref: it only takes over the `deepseek/…` rows when the
deployment's own model (`DEEPSEEK_MODEL`) belongs to that provider — a mock or a
self-hosted server. When the own model is OpenCode Go, `deepseek/…` goes to
`api.deepseek.com` with the DeepSeek key, which is the point of having both.

The `waitlist_signups` table stores each Google subject, verified email, optional
name, selected interests, plan preference, selected price in cents/currency/period,
current onboarding step, start/update/completion timestamps, waitlist status, and
first signup timestamp. `onboarding_events` records individual interest changes,
step changes, plan choices (with price), and completion, with server timestamps.
Retries are deduplicated and stale actions from the same browser session do not
overwrite newer actions for that field. Existing databases migrate automatically
without replacing signups. Historical prices and completion times remain null
when they were not previously recorded.
If the three credentials are missing the API refuses to start
(and the landing page still renders — the button then reports that sign-in is
unavailable). The model proxy additionally reports `503` until
`DEEPSEEK_API_KEY` is set.

Who's on the list:

```bash
./scripts/waitlist-people.sh            # table, newest first
./scripts/waitlist-people.sh --csv      # profiles, choices, prices, progress
./scripts/waitlist-people.sh --events   # individual onboarding actions as CSV
./scripts/waitlist-people.sh --count
```

It runs a read-only query inside the container, so nothing has to be installed on
the VPS or your machine.

## Accounts and access

Signing in creates an approved account: there is no waitlist
and no approval step. The `plan` column is a label (`free` by default); no
entitlement branches on it (the one temporary exception is the pictures rollout
switch, `PICTURES_PLANS`). The website's Google callback and the phone's native
`POST /api/auth/google` both create the row on first sight; the desktop device
flow uses the website, so it gets the same account. The app and the model proxy
work straight away. The admin script runs inside the container, from
anywhere, and prints what changed:

```bash
./scripts/waitlist-admin.sh --list
./scripts/waitlist-admin.sh --revoke someone@example.com
./scripts/waitlist-admin.sh --approve someone@example.com
./scripts/waitlist-admin.sh --delete someone@example.com
```

`--revoke` is the off switch: it sets the row to `revoked`, invalidates its API
tokens, and the proxy refuses its next request. `--approve` is the way back — it
returns the account to `approved` with the plan it already had (`free` unless one
was chosen with `--plan`). Approval does not resurrect a token that was already
revoked by signing out; the user signs in again. `--delete` removes the account
row, tokens, device-login attempts, onboarding events and usage metadata. The app
checks the account on launch and whenever the proxy answers `401`/`403`, so a
revoked session drops back to the login screen instead of failing silently.

A signed-in account sees a **Get Hook from Microsoft Store** button instead of
the public hero. It opens the whitelisted Store listing
(`ms-windows-store://pdp/?productid=…`, built from `store.productId` in
`release.config.json`) in the Store app, and the Store installs and later
updates Hook. The website never links an installer, and the server has no route
that serves one: `/api/releases` publishes the version history, the supported
floor and the Store listing, and the bytes come from the Store. A shared link
therefore cannot bypass the approval check, because there is nothing to link to
(see [Releasing](releasing.md)).

### Private analytics page

`https://hookcode.io/admin` is a private dashboard for the two owner
accounts (the Google subjects in `server/admin.mjs::ADMIN_SUBJECTS`). Sign in
with the same Google account there; every route answers `403 not_admin` to
any other signed-in account, and a request with no account is refused like any
API route.

Owners can edit **Excluded account emails**, separated by commas or line breaks,
and click **Save exclusions**. The field reloads the saved list from the server. Matching
is case-insensitive. The exclusions apply to both owners' dashboard reports
and cover existing and future attributed activity. Removing an email and
saving restores the account's historical totals. Anonymous events are counted
separately.

- `GET /api/admin/overview` — aggregates of accounts, devices, synced data,
  Hook-served usage, client and anonymous events, the newest accounts, and the
  current exclusion list. The funnel also excludes the two owner accounts.
- `PUT /api/admin/analytics-exclusions` accepts arrays of account emails to
  `exclude` or `include` from the admin page's origin, and saves both changes
  together.
- `GET /api/admin/provider-activation` returns first personal provider saves for
  daily, weekly and monthly UTC periods. The weekly goal is 30% and weeks start
  on Monday. Each period counts a signed-in account once across products that
  report openings, including sign-in and foreground returns. An eligible account
  has no observed provider history before its first opening in the period. A
  save in that same period completes the conversion. Earlier saves, removals,
  completed provider setup, replies from a personal provider, and older synced
  provider records can establish prior history. Owners are excluded from the
  account series. Anonymous events have their own series by install id, with no
  join to account events. History depends on the analytics events and provider
  records that reached the server. The current-week funnel uses the same
  eligible accounts for provider setup views, attempts, errors and first saves.
  A recorded later step also establishes earlier steps. Errors are counted up to
  the first save and grouped by closed reasons. Reason counts can overlap when
  one account encounters multiple errors.
- `GET /api/admin/users` — one row per account with its counts (devices,
  chats, requests, events, personal endpoints, credits) and `lastActive` (the
  latest of its signup, client event, model request and device `last_seen`).
- `GET /api/admin/user?subject=…` — one account's journey: its profile,
  devices, personal endpoints, usage (by model and by day, 30 days), up to 200
  client events, its 15 newest synced chats (title and message count, read
  from the synced blob), its 25 newest credit movements, and a `timeline`
  that merges those into one newest-first list. An unknown subject is
  `404 not_found`, a missing one `400 missing_subject`.
- `GET /api/admin/lately?hours=72&limit=120` — what happened across every
  account in the window: client events, signups, devices first seen, model
  requests per account per day, non-usage credit movements and AI reports,
  merged newest first.

The page (tiles, provider activation, a `Lately` feed, the `Users` table with a per-person
journey panel, then the aggregate cards) is `public/admin.html` with
`admin.js` and `admin.css` (copied into the site build by Vite) and is not
linked from the site; `robots.txt` disallows `/admin`.

**The relay for a browser tab.** A native product opens the relay WebSocket with
the bearer token and its device id in headers; a page cannot. Hook Web posts
`{deviceId}` to `POST /api/relay/ticket` with its bearer token and gets
`{ticket, expiresAt}` — a minute, an HMAC of the account subject and the device
id signed with `WAITLIST_SESSION_SECRET` — then opens `/api/relay?ticket=…`.
`server/relay.mjs` verifies the ticket in `onUpgrade` and runs the connection
as that account's device, `kind: "web"`; it is a controller, never a host. The
route sits behind the same bearer check and sync gate as the socket: `403`
when the account refuses remote control, `401 device_mismatch` for a token
already bound to another device, `400 invalid_device` for a malformed id and
`503` when there is no signing secret (a local preview).

---

[Documentation](README.md) · [Hook](../README.md)
