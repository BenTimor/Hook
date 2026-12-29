# Microsoft Store (MSIX)

The second channel: Partner Center identities, the packages, the taskbar icon, Store updates and policy 11.16.

Hook ships two desktop products to the Microsoft Store: **Hook Chat** (the chat
app) and **Hook Workspace**. They are separate listings, separate packages and
separate Store ids, under one account, one publisher and one Partner Center
registration. They were listed as HookChat and HookWorkspace until 0.6.13
(0.1.14), when Partner Center accepted the names with a space. Microsoft signs the uploads with its own certificate, so Store
installs never see a SmartScreen prompt even though the direct installer is
unsigned. This is a second channel, not a replacement.

The directory `apps/chat` is still the chat app and `apps/workspace` is still
Workspace. Only the *Store name* changes: the executable, the window, the tray
and the `%APPDATA%` folder (`app.hook.chat`) keep saying Hook, so a Hook Chat
listing reads the conversations a HookCode install wrote. That name and the
package filename both come from `storeName` in `scripts/products.mjs`, which is
the one place to change if a product is renamed again.

## One-time setup (Partner Center)

| | Hook Chat | Hook Workspace |
| --- | --- | --- |
| Partner Center name | `Hook Chat` | `Hook Workspace` |
| Identity name | `BenTimor.HookCode` | `BenTimor.HookWorkspace` |
| Display name | `Hook Chat` | `Hook Workspace` |
| Publisher | `CN=62C8B736-…` | same account, same publisher |
| Identity file | `msix/chat/identity.json` | `msix/workspace/identity.json` |
| Listing id | `[update] store_ids.chat` + `release.config.json` `store.productId` | `[update] store_ids.workspace` + `products.workspace.store.productId` |
| Store copy | `msix/chat/store/` | `msix/workspace/store/` |

1. Create a free developer account at
   [storedeveloper.microsoft.com](https://storedeveloper.microsoft.com). A
   Company account needs a D-U-N-S number (or incorporation/registration
   documents) and a business-domain email; an Individual account verifies with
   an ID and selfie. Both are free.
2. Partner Center → Apps and Games → New product → **MSIX or PWA app** → reserve
   the name. Hook Chat and Hook Workspace are two products, not two submissions
   of one. A name with a space is reserved on the product's **Manage app names**
   page ("Reserve more names"), then set as dashboard name and chosen as the
   listing's Product name.
3. On each product's **Package identity** page, copy the Identity Name, the
   Publisher (`CN=…`) and the Store ID (`9N…`).
4. Put the identity in `msix/<product>/identity.json` (identity name, publisher
   and a publisher display name). The two products share the publisher string;
   it belongs to the account, not to a listing.
5. Put each Store ID in the two places that carry it. A packaged build reads the
   compiled-in copy, and the website reads the committed one. Today Hook Chat is
   `9NX9J93HP25M` (the id it kept through the rename) and Hook Workspace is
   `9P8M5Z8NPQNJ`:

   ```toml
   # harness.config.ci.toml (and the local harness.config.toml)
   [update]
   store_ids = { chat = "9NX9J93HP25M", workspace = "9P8M5Z8NPQNJ" }
   ```

   ```json
   {
     "store": { "productId": "9NX9J93HP25M", "latest": "0.6.12", "minimumVersion": "0.6.1" },
     "products": {
       "workspace": { "store": { "productId": "9P8M5Z8NPQNJ", "latest": "0.1.13", "minimumVersion": "0.1.0" } }
     }
   }
   ```

   `latest` is the version Microsoft has certified: it moves only after a
   submission passes certification, and until then Store installs are not told
   the update exists.

   An empty id is honest rather than broken: the packaged app's "Update from
   Microsoft Store" opens the Store's Downloads & updates page instead of
   someone else's product page, and `/api/waitlist/status` returns no `store`
   object, so nothing can offer the listing until the id is filled. Two
   products are two listings, and each opens its own page — never the other's.

   `[update] store_id` (one id, the chat app's) is still read as Hook Chat's
   fallback, so a config that predates the split keeps working. It is never
   offered to Workspace.

The website pairs each one-line install command with its product's Microsoft
Store listing (`storeLinks` in `waitlist/publicContent.ts`); the server also
reports the listings — `/api/waitlist/status` returns `store: { productId, url }`
from `storeListing()` in `server/releases.mjs`. Whether the listing itself is
restricted is a Partner Center audience setting, not something the site decides;
Microsoft checks the account there.

## Build the package

```bash
pnpm app:msix               # chat: fetch Git, build Hook.exe, package it
pnpm workspace:app:msix     # Workspace: the same, from apps/workspace
```

| | Hook Chat | Hook Workspace |
| --- | --- | --- |
| File | `release/Hook-Chat-<version>-x64.msix` | `release/Hook-Workspace-<version>-x64.msix` |
| Version | `0.6.13.0` | `0.1.14.0` |
| Contents | `Hook.exe` + `resources/git` + 46 icon assets | `Hook Workspace.exe` + the same resources and icons |

CI does not package the Store build: it is made here, on demand, from the commit
that was published, and submitted when you decide to (`pnpm release -- --store`
packages the chat app and prints the submit command). The package is deliberately
unsigned — Partner Center re-signs Store submissions, and signing it yourself
with a self-signed certificate only breaks the upload. For local sideload
testing, pass `--sign dev.pfx --password …` to sign with a development
certificate.

A package version has four numeric parts, so the script writes `<semver>.0`
(0.6.9 → `0.6.9.0`) and the manifest is not edited by hand. Every Store
submission needs a version higher than the one published before it under the
same listing, which a `pnpm version:bump patch` per submission already gives you.

**A rename keeps the package identity.** Partner Center never changes a
product's `Package/Identity/Name`, so Hook Chat is still `BenTimor.HookCode` with
the same Store id (`9NX9J93HP25M`) and the same version history: 0.6.7 renamed
HookCode to HookChat and 0.6.13 renamed HookChat to Hook Chat, both updates to
the 0.6.3 install, not new listings. Only `DisplayName` — the name in Start, the
taskbar and the Store — changed, and that comes from `storeName` in
`scripts/products.mjs`. Do not "fix" the identity to match the display name: an
upload whose identity does not match the reservation is rejected. Workspace
keeps `BenTimor.HookWorkspace`; it was listed as HookWorkspace in 0.1.9–0.1.13
and became Hook Workspace in 0.1.14.

The package declares `runFullTrust` (Hook's engine reads, writes and runs code in
the user's project folders and serves the local preview; Workspace's window,
dialogs and project notes) and **nothing else**. `unvirtualizedResources` is
deliberately not requested — it is a restricted capability Microsoft reviews, and
it was refused for Hook Workspace. See **The shared folder is outside AppData**
below. Both need the Evergreen WebView2 Runtime, which is preinstalled on Windows
11 and on Windows 10 machines with Edge; the listing states the requirement.

## The shared folder is outside AppData

An MSIX package's writes under `%APPDATA%` are redirected into a private
per-package folder, merged at run time so the app still sees the real one. Two
Store packages therefore keep two copies of anything they write there — fine for
their own chats and settings, fatal for the one file that has to be the *same*
file in both: `account.json`, which carries the sign-in and the device id, so one
sign-in serves every Hook product and one computer is one machine on the account.

`unvirtualizedResources` was the way that used to be solved (it is the gate on
`desktop6:FileSystemWriteVirtualization`), and Microsoft refused it for
Hook Workspace with "remove the restricted capability and resubmit". The folder is
`%USERPROFILE%\.hook` instead — outside `AppData` entirely, where MSIX writes
through as an ordinary file (`crates/hook-core/src/lib.rs::shared_dir`). The
capability is not needed to get the sharing, so neither listing asks for it, and
`scripts/msix.test.mjs` fails if a template starts asking again.

Each product's own data folder — `%APPDATA%\app.hook.chat`,
`%APPDATA%\app.hook.workspace`, `%APPDATA%\app.hook.browser` — stays virtualized,
which is what MSIX is for: the package owns it and removes it on uninstall.
Conversations, memory and pictures come back from the account on the next
sign-in; the sign-in itself survives, because it is not in `AppData`.

`makeappx` is taken from the newest installed Windows SDK, which must know the
`uap17` namespace the manifest uses (the 10.0.26100 SDK does; anything from
Windows 11 24H2 on does). An older SDK rejects the manifest instead of producing
a package that fails the same way at install time.

## The taskbar icon

A packaged app's taskbar, Start and search icon is drawn on a square *plate*
filled with `uap:VisualElements/@BackgroundColor` unless the package carries
the per-size, unplated AppList assets. The mark is a rounded square, so the
plate showed through its four corners: with `BackgroundColor="transparent"`
that is the user's accent colour, which looked like a red ring around the
taskbar button on a red-accent machine. Each manifest therefore names the mark's
own fill (`#191817` for chat, `#171716` for Workspace), and
`pnpm msix:icons` renders
`Square44x44Logo.targetsize-<n>[_altform-unplated|_altform-lightunplated].png`
(14 sizes × 3 themes) from `apps/<product>/src-tauri/icons/icon.png`. Those
files are part of the icon set, not a build output: `tauri icon` does not make
them, so rerun `pnpm msix:icons` whenever the mark changes. The names follow the
`Square44x44Logo` attribute — rename one and rename the other.

## Updating a Store install

MSIX never services a package that is in use. An update that finds the app
running fails with `ERROR_PACKAGES_IN_USE` (`0x80073D02`) — and the Store reports
that as a failed update with no reason at all, which reads as "try again".
Closing the app is what makes it work, because the package's files (the exe and
the bundled `resources/git` the engine may launch) are locked while it runs. Two things keep that from being the user's
problem:

- The manifest declares `<uap17:UpdateWhileInUse>defer</uap17:UpdateWhileInUse>`
  in `<Properties>`. Windows then **holds** the update and finishes it the next
  time the app closes, instead of failing. Honoured on Windows 11 24H2 (build
  26100) and later; older Windows ignores it, so it is listed in
  `IgnorableNamespaces`.
- The in-app Store button closes the app before it hands over
  (`open_store_update` → `update::open_store_for_update`), so the deployment
  never meets a locked package on any Windows version. `on_exit` stops the
  live sub-agents and the preview server first, which is what actually releases
  the package files. Reopening is the user's job — Windows will not relaunch a
  full-trust app after a Store install.

Neither reaches an install whose package predates the change; that one update
still needs the app closed by hand. `scripts/msix.test.mjs` fails if a template
loses the element, the namespace, a placeholder the packager fills, or the
`{{DISPLAY_NAME}}` that makes the display name the reserved Store name.

## Store policy 11.16: live generative AI

Hook Chat's replies and sub-agent steps, and anything Workspace's chat writes,
are created live by a model, so the Store requires four things — all but the
Partner Center declarations are handled by the app:

| Requirement | Where |
|---|---|
| Disclose live generative AI in the listing | `full-description.txt` in both store folders |
| Declare it in Partner Center | Properties → “This product incorporates generative AI features” |
| Let users report inappropriate output | **Report** on every assistant reply, with an optional “include the whole conversation” toggle; Workspace also reports a comment someone else wrote |
| Act on reports | `./scripts/ai-reports.sh --list`, `--show <id>`, `--resolve <id>` |

The endpoint is `POST /api/reports` (approved accounts only). It stores the
reported reply, reason, optional note, optional transcript, account and app
version in the `ai_reports` table; the privacy policy documents it. The reply is
always included, so the dialog warns against reporting secrets.

## Store listing draft

The Partner Center copy is kept as plain text under `msix/<product>/store/`, one
file per field, ready to select and paste without Markdown or rich text:

| | Hook Chat | Hook Workspace |
| --- | --- | --- |
| `short-description.txt` | 216 characters (limit 256) | 218 |
| `full-description.txt` | 9,992 characters (limit 10,000) | 9,631 |
| `feature-bullets.txt` | 20 lines, each under 200 characters | 20 |
| `release-notes.txt` | one section per version, newest first; copy only the newest (0.6.13 is 1,175, limit 1,500) | history; copy only the newest (0.1.14 is 965) |

The two `release-notes.txt` files differ on purpose: Hook Chat keeps its history
(HookCode sections included — that is what shipped), and Hook Workspace's file
starts with its first Store release.

`store-logo-300.png` is the 300×300 listing logo, rendered from the product's
`src-tauri/icons/icon.png` and kept beside the copy.

`capability-justification.md` in each product's folder holds the answer to
Partner Center's required capability question, `runFullTrust`, with a short
variant for a field that has a tight limit — plus a paragraph to paste where the
form asks about `unvirtualizedResources`, since the honest answer is now that the
package does not use it and why it does not need to. The chat app's answer is
about the engine it runs; Workspace's is about the account data it shares. They
travel with the listing because the reasons are about this product's data layout,
not about the package.

The same file carries the support and website URLs. Partner Center wants those as
listing fields of their own (Properties → Support contact / Website / Privacy
policy), not as text in a capability answer, and a submission that leaves them
blank is refused with "a valid support contact or a developer website URL" — part
of the boilerplate attached to a restricted-capability rejection.

`screenshots/` holds six 1920×1080 PNGs per product with `captions.txt` beside
them (one `file.png | caption` line each; Partner Center takes up to ten and a
caption of 200 characters). They are captured from the browser previews — the
demo backend is `apps/chat/src/lib/mock.ts` and `apps/workspace/src/lib/bridge.ts`,
which is why the sample projects are written out there — at a 1920×1080 viewport:

```bash
pnpm dev            # chat, http://127.0.0.1:1420
pnpm workspace:web  # Workspace, http://127.0.0.1:1430
```

Drive headless Chrome over the DevTools protocol
(`--headless=new --remote-debugging-port=9333`), open the view you want, and
capture with `Page.captureScreenshot`. The preview honours `?advanced=1`,
`?preview=board|document|roadmap|brainstorm` and `?agents=1` for the states a
screenshot is meant to show. Clear `localStorage` first: the rail remembers
which projects were open, so a second run's clicks toggle a row that is already
expanded.

Search terms for Hook Chat: AI chat, coding agent, AI assistant, code assistant,
developer tools, cross-device sync, project sync. For Hook Workspace: project
management, tasks, kanban, board, notes, documents, Markdown, team, roadmap,
brainstorm. ("ChatGPT import" is tempting but it is someone else's trademark in
a keyword field — leave it out unless you want to argue about it.)

---

[Documentation](README.md) · [Hook](../README.md)
