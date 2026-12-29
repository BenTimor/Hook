# The overlay

`tools/sync.mjs` junctions this directory into the Chromium checkout as
`src/hook`, so `//hook` in a GN file resolves here and editing a file here
edits the bytes Chromium compiles. Nothing is copied and nothing is stashed.

## The rule

**New paths only. Never copy an upstream file into this directory.**

Copying `tab_strip.cc` here to "just tweak it" recreates the merged fork that
we chose not to take, one file at a time, and nobody later knows which copies
are stale. If upstream behaviour has to change, that is a patch in
`browser/patches/` — visible, reviewable, revertable, and it fails loudly when
upstream moves.

`tools/verify.mjs` enforces this: a path under `overlay/src/` that also exists
upstream is an error. Paths under `hook/` are our namespace, so they are exempt.

## Layout

Mirrors `src/` inside the checkout:

```
overlay/src/hook/
  app/                branding, icons, .grd strings, theme resources
  browser/            C++ — the WebUI controllers and the browser-side features
    account/          where Hook's shared files are (account.json, the descriptor)
    adblock/          the built-in network ad/tracker blocker (see browser/adblock/)
    cdp/              one raw DevTools protocol command, attached from the browser process
    channel/          the client for a running Hook host's loopback channel
    dialog/           a tab's JavaScript dialog: what blocks it and answering it
    host/             starts and reaps `hook-host` when its own channel is not answering
    navigation/       the sign-in gate (a NavigationThrottle)
    service/          the task poller, one per profile, started at browser startup
    startup/          the extra parts that start the service
    tabs/             the live tab list (BrowserWindowInterface)
    ui/views/         the dock's side-panel entry
    ui/webui/         chrome://hook, chrome://hook-panel and its handler
  common/             mojom IDL for the WebUI <-> browser IPC, shared constants
  resources/          hook.html/ts/css (the seam page), newtab.html/ts/css,
                      panel.html and panel.mjs (the dock, built by `pnpm
                      browser:ui` from browser/ui/), greeting.generated.ts
```

The browser's own host is `crates/hook-host`, not a Rust static library in this
directory: the browser process talks to it over the channel and starts it when
nothing answers (`docs/browser-host.md`).

Step 1 is complete in `browser/` and `resources/`: the page is served from the
generated `hook_resources.pak`, reads the live tab list over `common/hook.mojom`,
and `navigation/` turns a signed-out web navigation into the page itself. Step 2's
surfaces are `resources/panel.mjs` — the dock from `packages/chat`, mounted beside
the seam page at 380px — and `ui/views/`, which is the same document as a side
panel entry. `channel/` is how the dock reaches a running Hook host: the browser
process makes the call, because a `chrome://` renderer may not. `cdp/` and the
host's `browser.*` routes are how an agent reads a tab or acts in it.
