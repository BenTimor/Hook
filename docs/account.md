# One account, several products

One sign-in, one device id, one relay — and how a device proves who it is.

## An account is optional

Hook and Hook on a phone work without one. (Hook Workspace does not: its
projects, boards, tasks and documents are account data, so its window opens on
the sign-in card.) On Hook and the phone the login screen carries a second
button — "Continue without an account" ("Use this phone on its own" on a
phone) — which sets `local_only` in that product's `settings.json` and opens the
window with no session at all. From then on the window behaves like a signed-in
one whose account service is asleep:

- chats, projects, memory, the agent and the preview are local files and a
  local process, so they work;
- sync and the relay idle on their own — both are gated on a token that is not
  there, so a local window has no way to upload anything;
- anonymous usage analytics is on by default and opt-out in Settings › Data &
  Sync; turning it off stops the one request a local window otherwise makes;
- the update check is skipped (the release index is on hookcode.io), the picture
  tools are not offered (pictures are made by Hook's service), and Workspace
  inside the chat window and the machines list are empty (they are account
  data);
- **a model provider is the only way to chat.** Hook serves no model without an
  account. On desktop, the welcome screen reveals the provider form in place
  if none is configured. Skip opens the shell with chat disabled and an Add a
  provider link back to setup. Standalone Workspace uses the same flow, with
  projects still requiring sign-in; the phone shares the same readiness policy
  after its own sign-in screen, using the shared provider form in place and the
  same disabled composer and return link after Skip.

`AuthView.local` is how every window knows. `signedIn` stays false — there is
nobody to sign in — and nothing shows a login screen the person already skipped.

Signing in later adopts what is already here: the first sync on a machine claims
the existing chat folders for that account (`sync.rs::ensure_owner`), so local
work is never stranded. Signing *out* clears `local_only`, which puts the login
screen back — the two choices are made in one place, not left half-remembered.

A phone's login screen says the useful half out loud: sign in and the chats,
settings and model providers from the computer arrive, so there is no key to
type on a phone.

See [Credits, models and your own provider](credits.md) for what local mode does
not have, and `crates/hook-core/src/{auth,settings}.rs` for the flag.

## What the products share

Hook is a family of products that share one account, and the account is the
family's centre of gravity:

- **One sign-in.** `%USERPROFILE%\.hook\account.json` holds the session and this
  installation's device id. Any product reads it at launch, so installing the
  second one does not ask again. Signing out writes an empty session back, which
  signs out every product — it is an account decision, not a product one.
- **One device id per machine.** The server rotates a git token per
  `(account, device)` pair, so two products sharing an id look like one computer
  rather than two. Only the chat app mints git tokens; Workspace never does, so
  they cannot revoke each other. The account also keeps a small **machine
  registry** (`/api/devices`): the name, platform, app version, capabilities and
  last-seen time. No conversation or project content lives there.
- **One relay.** Every running product holds an outbound WebSocket to
  `/api/relay`. Hook and a headless install are hosts; Hook Workspace, the phone,
  Hook Browser's host and Hook Web are controllers. The phone can start and
  watch work on a computer without that computer accepting an inbound
  connection. A browser tab cannot set an `Authorization` header on the
  handshake, so Hook Web asks `POST /api/relay/ticket` for a one-minute ticket
  over the bearer API and puts it in the socket's URL. The tab also puts a
  machine of its own on the account — `kind: "web"`, named "Hook Web",
  `can_host: false`, listed as **Browser tab** in Settings → Devices while a
  tab is open — so every product's `machines.list` shows the tab beside the
  account's computers, and naming it in a script gives a clear refusal rather
  than an unknown machine. Its id (`web_…`) lives in the browser profile's
  `localStorage`, so one profile is one device.
- **Capabilities, not forks.** The backend is a single crate (`hook-core`). A
  window passes `Product` and `Capabilities` to `hook_core::builder`; a product
  with no window — Hook Browser's host, `crates/hook-host` — links the same crate
  with `default-features = false` and calls `hook_core::start`. Either way the
  system message and API are one universal pair; a capability is data the agent
  reads from `machines.list`, not a second prompt. A product with no preview
  panel or project folder makes the corresponding function return a clear error
  instead of changing the request every host would cache separately.
- **Four preferences, one answer each.** Advanced mode, cloud sync, and the
  compaction switches (`compactAuto`, `compactAt`, `compactSelf`) live on the
  account, not in a product's `settings.json`, so a phone folds a conversation
  the way the computer did and a second product draws the same view. They are
  reached through `POST /api/auth/preferences` and read back on `/api/auth/me`;
  a `null` is a tombstone, meaning the account has no answer and each device
  decides. Only the cloud-sync switch gates anything on the server; the others,
  like advanced mode, describe how work is shown and done, upload no
  conversation, and may be set by any account. `settings.json` keeps a copy so a
  signed-out window still has an answer, and `sync.rs::refresh_account` is what
  keeps that copy in step.
- **Capability behind the API first.** Anything a product can do is an endpoint
  before it is a button, which is what makes a second product usable through
  the chat agent alone — even when it is not installed.

Products share `packages/ui` (tokens, chrome, primitives) and `packages/chat`
(the chat surface), so "the same family" is enforced by the build.

## Desktop sign-in

Hook uses the OAuth device flow, which keeps the Google client secret on the
server and needs no custom URL scheme or local callback listener:

1. the app calls `POST /api/auth/device/start` and gets a secret device code plus
   a short code like `ABCD-EFGH`;
2. it opens `https://hookcode.io/authorize?code=ABCD-EFGH` in the system browser;
3. the user signs in with Google and approves the device — a Google identity
   with no Hook account gets an approved one at sign-in, so only a revoked
   account is refused;
4. the app polls `POST /api/auth/device/poll` and receives an opaque `hk_…` token
   once. Only its SHA-256 hash is stored in SQLite.

The token lives in `%USERPROFILE%\.hook\account.json` on Windows
(`~/Library/Application Support/app.hook/account.json` on macOS), which every Hook
product on the machine shares: signing in to one signs in all of them, and
signing out of
one signs out all of them. Each product keeps its own `auth.json` mirror so a
downgrade still starts signed in. The chat agent sends the token
as a bearer token. The token stays in the backend process; it is never written
into a project or handed to a sandbox. Signing out revokes it on the server and
cancels the live turns on this machine, sub-agents included.

A phone signs in with its **own account sheet** instead. `GET /api/auth/config`
answers the web client id (public, and it is in every page of the site), Android
Credential Manager shows the Google accounts on the device, and
`POST /api/auth/google` checks the ID token it returns, creates the approved
`waitlist_signups` row if this identity has none (a revoked row is left
revoked), and mints the same kind of `hk_…` token. Nothing leaves the app for
the browser, and the app asks the server for the client id rather than carrying
one build's. The device flow stays in the phone as "Use a code instead",
and it is still the only path on desktop.

Deleting the account is the one destructive action. On the phone it is
**Settings → Account & Credits → Delete account**; the app calls
`DELETE /api/auth/account`, which removes the account row, its tokens, devices,
chats, memory, pictures, provider keys, the Workspace data it owns, usage rows
and reports, then wipes that phone's local copy. Sign-out stays
non-destructive: it revokes the session on this device and leaves the saved
workspace alone.

---

[Documentation](README.md) · [Hook](../README.md)
