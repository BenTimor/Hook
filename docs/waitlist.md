# Web waitlist

The landing page at hookcode.io: running it locally, its copy, its pixel, and the Google client behind sign-in.

The public landing page runs separately from the Tauri desktop app. Use Node
22.13+ and run `pnpm install` followed by `pnpm waitlist:dev`. Open
[http://localhost:5173](http://localhost:5173) to preview the page.

To enable signup locally:

1. Copy `.env.waitlist.example` to `.env.waitlist.local`.
2. In Google Cloud, create a **Web application** OAuth client and register
   `http://localhost:5173/api/waitlist/google/callback` as an authorized redirect URI.
   Add your Google account as a test user if the consent screen is in testing mode.
3. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `.env.waitlist.local`.
   Generate `WAITLIST_SESSION_SECRET` with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`.
4. Restart `pnpm waitlist:dev`.

Home, Workspace and Mobile share the same Google sign-in with the Chat and
Workspace web apps. Sign-in saves the verified email and returns the visitor
to the page where they started. For local cross-product testing, run the three
dev servers with the same loopback hostname and set `VITE_HOOK_API` for the two
web apps to the landing server's `WAITLIST_ORIGIN`. The local composer sends to
Chat on port 1432. **Chat** and **Workspace** always open their respective web
apps. Each app reads the shared session and offers Google sign-in when the
visitor is signed out.
The public Home, Workspace and Mobile pages carry two local icon links in the
right-hand header actions — the open-source repository on GitHub and the Discord
community — and repeat them with labels on the right of the footer. `/authorize`
shows the same pair, and the guide pages list GitHub in their footer. The invite
and the repository URL live in `waitlist/publicContent.ts`; links open a new tab
without sharing the opener.

The web apps' desktop links open their installation sections at `/#chat` and
`/#workspace`.

Signing in **creates an approved account** — there is no
waitlist to join and no approval step. A first Google sign-in from the website,
the desktop device flow or the phone's native sheet creates the same row, so the
apps and the model proxy work straight away.
`scripts/waitlist-admin.sh --revoke` is the off switch, and `--approve` is the
way back for an account it cut off. The API and the table keep the old
`waitlist_status` name; `approved` now means “not revoked”.

`VITE_WAITLIST_ONBOARDING=true` in `.env.waitlist.local` restores the optional
interests and confirmation flow at dev server startup or build time. It is
off by default. The API still accepts queued progress from older clients.

For a local preview without Google or persistence, set `WAITLIST_DEV_MODE=true`
and restart `pnpm waitlist:dev`. Sign-in is simulated in memory. If the onboarding
flag is enabled, the button opens the interests screen and choices stay in
memory. The preview resets on refresh and works only on loopback in Vite dev.

The homepage opens with "Your models. Your workspace." and "A simple,
open-source AI workspace for the models you already use.", and links to Chat and
the source on GitHub. The live composer and Windows
install command share a panel in `waitlist/LandingPage.tsx`. Below it, the page
keeps the model rail visible in typical desktop and laptop windows: the header,
hero title and vertical gaps in `waitlist/home.css` respond to viewport height,
with a compact layout for shorter desktop windows. The hero fills at least the
viewport below the header, distributing spare space between its rows so the
next section does not peek out below the model rail. The rest of the page
scrolls through Mobile, Workspace, and a Browser section marked Soon. The Mobile
and Workspace sections reuse the previews from `/mobile` and `/workspace`.
The Mobile scene (`waitlist/SyncScene.tsx`) is a monitor and a phone standing
side by side, and both screens show a real screenshot of the app — the same Q1
board on the desktop's panel and in the phone's sheet — so the "In your home
and in your pocket" line is something the reader can see. The shots are cut
from `docs/assets/` into `waitlist/scene/` as small JPEGs. On top of them a
message leaves the desktop's chat, shrinks on the way over and becomes the
message the phone already shows; the answer then flies back the other way and
lands on the desktop's reply line. That round trip is the point: the two
screens are one account. Both legs run on the Web Animations API. The devices
stay fixed while the bubbles travel between them. The monitor stands on a drawn
neck and plate (`PcStand` in `waitlist/SyncScene.tsx`): dark metal like the
frame, and it hangs below the chin, so nothing of it is ever on top of the
screen.
The screens face the reader directly to keep the screenshots sharp. Reduced
motion disables the message flights.
The composer offers prompt starters for brainstorming, planning, and explaining
code. The open-weight model rail scrolls automatically. It pauses
on hover, keyboard focus, or while the page is hidden, and reduced motion stops
it. The models shown are examples for users connecting their own provider.

## Public pages and crawler checks

- `pnpm waitlist:build` generates static HTML for the homepage, `/workspace`,
  `/mobile`, and the three public guides. React handles browser sign-in, sends
  the homepage prompt to a new Chat conversation, and animates the monitor and
  phone when the Mobile preview is in view. The Workspace carousel rotates through
  Boards, Docs, Roadmaps, Brainstorm, and an Ask Hook sequence captured from the
  Workspace browser preview with an example reply. The close-up captures show the
  work area without the navigation rail and appear beside the copy on desktop.
  Tabs sit above the preview
  with a progress bar under the active tab. Rotation pauses offscreen, on hover,
  or with keyboard focus. Reduced motion keeps the preview on the selected slide.
  The hero and Workspace section pair a Microsoft Store badge with the existing
  PowerShell install command and copy button (`waitlist/WindowsDownload.tsx`,
  `waitlist/StoreLink.tsx` and `waitlist/InstallCommand.tsx`). The standalone
  `/workspace` page shares the same download options and web app link. Mobile
  links to Google Play; its App Store badge remains disabled with Coming soon.
  All three store destinations live in `waitlist/publicContent.ts` and are also
  included in the getting-started guide, desktop JSON-LD and `llms.txt` where relevant.
  The Browser teaser highlights a cabin bag’s dimensions and asks Hook to
  compare them with the carry-on limit in another tab. It plays once in view
  and shows the completed comparison with reduced motion.
  The HTML template links `waitlist/site.css` in its head so the first paint
  gets the site styles even before the app script runs.
- Every indexable page carries Open Graph and Twitter card metadata, so a
  shared hookcode.io link gets a picture and an ecosystem description on Discord,
  WhatsApp, Facebook, Slack and Telegram. The homepage's social title and
  description live in `social` in `waitlist/publicContent.ts`; other pages reuse
  their own title and description. The shared 1200×630 JPEG is
  `public/og-image.jpg` (kept under 300 KB for WhatsApp), drawn from
  `scripts/og-image.html` with the real product screens and the site's Inter
  font. Regenerate it with `node scripts/build-og-image.mjs` in Chrome or Edge.
  `apps/web/index.html` and `apps/workspace-web/index.html` point their link
  cards at the same picture on hookcode.io.
- Edit public product facts, setup steps, and FAQs in `waitlist/publicContent.ts`.
  The page copy, JSON-LD, `llms.txt`, and sitemap are generated from those facts.
  Release pricing changes only after the offers are available. The current
  zero-price offer covers the desktop app built from source. A separate model
  provider can charge for usage.
- The site maintainer reviews changes to the root crawler policy in
  `public/robots.txt` and to the generated map through the normal site deploy.
  Search and user-requested reads are welcome. OpenAI and Anthropic training
  crawlers are opted out. The device approval page has `noindex` and is omitted
  from the map.
- Run `pnpm exec vite preview --config waitlist.vite.config.mjs` after the build,
  then `node scripts/check-waitlist-site.mjs http://localhost:4173`.
  Run the same check against `https://hookcode.io` after publishing.

### Baseline before the crawler update

Captured on 7 December 2026 with direct HTTP GETs to hookcode.io. The two text
routes were served the homepage body byte for byte, including
`<div id="root"></div>`.

| Direct GET | HTTP response | HTML content | Structured data |
| --- | --- | --- | --- |
| `/` | `200 text/html`, 1,211 bytes | Fails without JavaScript | No JSON-LD |
| `/robots.txt`, `/llms.txt` | `200 text/html`, 1,211 bytes each | Fail as text routes | Not applicable |
| `/getting-started`, `/pricing`, `/faq` | `200 text/html`, 1,211 bytes each | Fail as distinct pages | No JSON-LD |
| `/privacy`, `/terms` | `200 text/html` | Pass, full legal copy | Not applicable |

After deploying, test with search enabled in ChatGPT, Claude and Perplexity.
Ask what Hook does, how it differs from a browser AI extension, and who bills
for model usage. Run the questions once with the domain and once without it
to distinguish page comprehension from discovery. Record cited URLs and
factual errors when the release goes live and again two weeks later.
The linked comparison post lists four principles and mentions five checks.
The exact scoring checklist is needed to reproduce its score.

## Meta Pixel

The production homepage and device approval page load the Meta Pixel
(`1156718026779225`) for ad measurement.
`waitlist/metaPixel.ts` owns the loader and activates it only in production builds,
so `pnpm waitlist:dev` never sends events to Meta. Every page load sends `PageView`.
The Google callback adds `lead=1` to the return URL for a genuinely new signup.
The destination sends the standard `Lead` event once. Returning sign-ins omit
the flag. The CSP in
`server/waitlist.mjs` and `infra/hookcode.caddy` allows the pixel's script and beacon
domains, and `public/privacy.html` documents the pixel and its cookies.

Run `pnpm waitlist:test` for the API, device-login, proxy, usage, download,
private-git and conversation-sync regression checks.

## Google Cloud

The OAuth client lives in its own project so the consent screen is branded for
Hook rather than for the other sites on this box:

| | |
|---|---|
| Project | `hookcode-waitlist` (display name `Hook`) |
| Consent screen | External, **In production** — anyone with a Google Account can join, no cap |
| Scopes | `openid`, `email`, `profile` |
| Client | `Web application` → `Hook Waitlist` |
| Redirect URIs | `https://hookcode.io/api/waitlist/google/callback`, `http://localhost:5173/api/waitlist/google/callback` |
| Branding | app name `Hook`, support/contact `support@hookcode.io`, authorised domain `hookcode.io`, home `https://hookcode.io`, policy links to `/privacy` and `/terms` |

The app name is not brand-verified, so Google's account chooser says “continue to
hookcode.io” instead of “continue to Hook”. Verifying `hookcode.io` in Search
Console (a DNS TXT or the HTML file it gives you, dropped into `public/`) is what
switches that to the app name; nothing else depends on it.

To rotate the client secret: Clients → `Hook Waitlist` → add a new secret, copy it
into `/opt/hook-web/.env`, then `docker compose up -d waitlist`.

`/privacy` and `/terms` are static pages in `public/`, served through
`try_files {path} {path}.html …` and linked from the consent screen.

The landing CTA stays “Hook Me In” and starts Google sign-in. Public copy is
baked into the static build, so rebuild the site after changing it.

---

[Documentation](README.md) · [Hook](../README.md)
