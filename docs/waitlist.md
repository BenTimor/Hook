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

To preview onboarding without Google or saving any details, set
`WAITLIST_DEV_MODE=true` in `.env.waitlist.local` and restart `pnpm waitlist:dev`.
“Hook Me In” then opens interests directly. Choices stay in memory only; refreshing
resets the preview. This mode does not read existing signup cookies, open the
database, send progress requests, or save choices to browser storage. It works on
localhost/loopback in the Vite dev server only and is disabled in production
builds, even if the flag is set. Set it to `false` and restart to test real signup.

“Hook Me In” opens Google sign-in and saves the verified email. Visitors can
choose interests or skip straight to confirmation. New signups complete without
a plan or price. Returning visitors who stopped at the former pricing screen
resume at their saved interests. The API still accepts older clients' queued
plan choices. Each interest change saves independently. Pending changes are
kept locally and retried for the same signed-in account, with an unload delivery
attempt when the visitor leaves. Returning visitors resume their saved step;
older receipts require sign-in to associate new preferences with an identity.

The public page in `waitlist/LandingPage.tsx` links directly to the source
and desktop build instructions. It introduces Hook as free and open source and
explains local use and account sync.
The landing is composed for one screen on desktop and typical phone viewports.
The hero's scene (`waitlist/SyncScene.tsx`) is a monitor and a phone standing
side by side, and both screens show a real screenshot of the app — the same Q1
board on the desktop's panel and in the phone's sheet — so the "In your home
and in your pocket" line is something the reader can see. The shots are cut
from `docs/assets/` into `waitlist/scene/` as small JPEGs. On top of them a
message leaves the desktop's chat, shrinks on the way over and becomes the
message the phone already shows; the answer then flies back the other way and
lands on the desktop's reply line. That round trip is the point: the two
screens are one account. Both legs run on the Web Animations API, so a message
never waits for a frame callback, and the devices drift a little towards the
pointer. The drift holds still where it would fight the reader: under the
pointer, and while a message is in flight, whose landing is measured against
the devices. So a screen never slides out from under the hand that reaches for
it, and a bubble never lands beside its target. The monitor stands on a drawn
neck and plate (`PcStand` in `waitlist/SyncScene.tsx`): dark metal like the
frame, and it hangs below the chin, so nothing of it is ever on top of the
screen.
 The screens are never turned in 3D: a tilted layer resamples the shot
and the text goes soft. Reduced motion stills the whole thing — no message
flies and the devices do not drift.
The composer carries only the model's mark (DeepSeek), not its name. The
open-weight model rail is a continuous, fast marquee with no controls. It pauses
on hover, keyboard focus, or while the page is hidden, and reduced motion stops
it. The models shown are examples for users connecting their own provider.

## Public pages and crawler checks

- `pnpm waitlist:build` generates static HTML for the homepage and the three
  public guides. React attaches the homepage signup and animation behavior
  after load. The existing privacy and terms pages stay static.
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
The Google callback redirects a genuinely new signup to
`/?signup=authenticated&lead=1` (or back to the `/authorize` page it came from),
which sends the standard `Lead` event once; a returning sign-in is not counted
again. The CSP in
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
