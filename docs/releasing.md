# Updates and releasing

How an installed copy learns about a new version, and how an installer is built, published and never taken down.

## Updates

Installed copies check `GET /api/releases` at startup and every four hours. The
response is public and lists the newest version, the oldest supported version
(`minimumVersion` in `release.config.json`, deployed with the website), and the
recent releases with their sizes, checksums and dates. What Hook does with it:

- **Current** — nothing.
- **Behind, above the floor** — a dismissible banner above the chat offers the
  new version. "Later" hides it until the next launch.
- **Below the floor** — a blocking dialog. This is the security lever: raise
  `minimumVersion` and older builds stop working as soon as the website deploys,
  without rebuilding the app. The server clamps a floor above the newest
  published build to that build, so a typo cannot brick everyone.

A packaged Microsoft Store build uses its own pair (`store.latest` /
`store.minimumVersion`) because certification lags behind direct releases, and
each product is its own listing with its own `store.productId`; see
[Microsoft Store (MSIX)](microsoft-store.md). The live config is:

```json
{
  "minimumVersion": "0.6.1",
  "store": { "productId": "9NX9J93HP25M", "latest": "0.6.12", "minimumVersion": "0.6.1" },
  "products": {
    "workspace": {
      "store": { "productId": "9P8M5Z8NPQNJ", "latest": "0.1.13", "minimumVersion": "0.1.0" }
    }
  }
}
```

`store.productId` is the `9N…` id of that product's listing. Hook Chat kept
`9NX9J93HP25M` through both renames (HookCode, then HookChat, now Hook Chat),
so its Store button still links the same product; an empty id is what a product
without a listing reports, and nothing can offer the listing until one is
filled.
`store.latest` names the version Microsoft has certified (0.6.12 for Hook Chat,
0.1.13 for Hook Workspace) and moves again only after the next submission is
certified; an empty value means Store builds are never told an update exists.
Its floor is `0.6.1`: a Store install below that is required to update, and one
above it is offered 0.6.12 as a banner. The server never forces a version its
channel does not have, so a floor above `store.latest` falls back to it. The
direct floor is `0.6.1` as well. That channel keeps an index, and hookcode.io
serves those installers publicly at `GET /api/download/windows` for the
website's one-line install command (below); a self-hosted deployment can serve
its own the same way. The two channels lag each other on purpose: 0.6.4 reached only the
direct channel, and 0.6.7 reached the Store only once Microsoft certified it,
which is when `store.latest` moved. The HookChat and Hook Chat renames kept
the listing's package identity (`BenTimor.HookCode`) and its Store id, so 0.6.7
and 0.6.13 were ordinary updates to the 0.6.3 install. The Store's own install has a constraint the direct
channel does not: see
[Updating a Store install](microsoft-store.md#updating-a-store-install).

"Update now" on the direct channel downloads an installer, checks it against the
published SHA-256, and hands it to the NSIS installer in passive update mode
(`/P /UPDATE /R`); the installer replaces Hook and starts it again, with chats,
projects and the agent's data staying on disk. **hookcode.io serves that download again, publicly**, at
`GET /api/download/windows?version=<version>&product=<product>`: it is the
installer behind the website's one-line install command, which runs before
anyone has an account. `public/install.ps1` (chat) and
`public/install-workspace.ps1` (Workspace: it sets `$HookProduct` and runs the
same script) are static files in `dist-waitlist`, so the command is
`irm https://hookcode.io/install.ps1 | iex` (and `install-workspace.ps1` for
Workspace). The script reads `/api/releases`, downloads the installer the index
names, checks its SHA-256 against the entry, clears the mark of the web and
runs it silently for the current user — no administrator prompt, installs to
`%LOCALAPPDATA%\Hook`. Running the command again is how an install made that
way updates; a direct build's own update still answers "This build updates
through the Microsoft Store." The route resolves the version through the
published index and never builds a path from the request, so an unknown product
or version is a 404 (`unknown_product`, `unknown_version`, `release_missing`).
The updater still honours an absolute `url` in the index, which is what a
self-hosted deployment that keeps its own installers needs; a relative one is
refused rather than fetched as a 404.
`release.config.json` is the only file to edit to force updates:

```json
{ "minimumVersion": "0.1.0" }
```

`0.0.0` never forces an update. The public history lives at
`https://hookcode.io/api/releases`: versions, each channel's floor and the Store
listing, never an installer URL. The website pairs each Store listing with the
install command, and a Store build reads `store.latest` / `store.minimumVersion`
from it to decide when to send someone to the Store.

## macOS builds (local, unsigned)

The chat app builds natively on macOS. This is a development/local path, not a
published channel:

```bash
pnpm app:build
```

writes `target/release/bundle/macos/Hook.app` and
`target/release/bundle/dmg/Hook_<version>_<arch>.dmg`. The bundle is ad-hoc /
unsigned, so it runs on the machine that built it; it is not a distributable
artifact. `tauri.macos.conf.json` selects the `app` and `dmg` targets, keeps the
native traffic lights (overlay title bar), and bundles no engine resources — the
agent runs in-process. macOS uses the system `git` from Command Line Tools
instead of MinGit.

What a signed, distributable macOS release still needs:

- an Apple Developer ID Application certificate and a Developer ID Installer
  certificate (for a signed DMG) in the build keychain;
- hardened runtime plus the entitlements Tauri needs, then Tauri's signing
  identity (or `codesign --deep`) over every nested Mach-O;
- notarization with `notarytool` and a stapled ticket, so Gatekeeper accepts the
  app on another Mac;
- a macOS release index and update path (the current `/api/releases` entries are
  NSIS `.exe` files), or a documented manual `.dmg` download;
- a decision on the Store/App Store channel if one is wanted (the phone already
  ships through App Store Connect; the desktop does not).

Until then there is no `pnpm release:mac`; use `pnpm app:build`, and
`pnpm release` refuses to run on macOS rather than pretending a Windows index
can publish it.

## Releasing

Installers are built and published from the machine that makes the release, not
from CI. `pnpm release` is the Windows channel (NSIS + MSIX); macOS is the local
build above:

```bash
pnpm version:bump patch                 # patch|minor|major, add --product workspace
pnpm release                            # every product whose source changed
pnpm release -- --dry-run               # build and merge the index, upload nothing
pnpm release -- --store                 # also package the chat MSIX and print the
                                        # submit command (workspace: pnpm
                                        # workspace:app:msix)
```

**Hook Browser** is a product too, and its installer is not a Tauri bundle:
`scripts/build-browser-installer.mjs` (`pnpm browser:installer`) packages the
release-shaped build in `out/NoComp` with `hook-host.exe` and compiles
`browser/installer/HookBrowser.nsi` into
`release/Hook-Browser-<version>-setup.exe`. It needs the Chromium checkout on the
machine, so the default `pnpm release` list leaves it out; run
`pnpm release -- --product browser` (with `--dry-run` it builds and writes
`release/latest-browser.json` and `release/releases.browser.json` without
uploading). Its version is `browser/package.json`
(`pnpm version:bump ... --product browser` moves `crates/hook-host`'s Cargo
version with it), the index
is served at `/api/releases/browser`, and the first internal builds update by
hand — there is no in-app updater yet. `--store` does not package it:
`msix/browser/` is its own task.

`scripts/release.sh` refuses to run from anything but a clean, already-pushed
`main`, runs the checks (`pnpm typecheck`, `pnpm test:release`,
`cargo test -p hook-core`), and then, per product, builds the installer, writes
`release/latest.json` (version, commit, builtAt, size, SHA-256, source hash,
release notes), merges it into `release/releases.json`, and uploads both to
`/opt/hook-web/data/releases` over the same SSH deploy key as the website. It
prints what it is skipping: a product whose source is identical to the published
build is left alone.

The release gate (`scripts/release-gate.mjs`) is what decides that, and it still
refuses the two cases that used to fail the workflow:

| Repo state | What happens |
|---|---|
| Same application source as the published build | that product is skipped |
| Source changed, version bumped | builds and publishes |
| Source changed, same version | refuses, asks for `pnpm version:bump` |
| Source changed, lower version | refuses (no downgrades) |

Publishing never takes downloads down. The new installer goes up under its
versioned name first; the old index keeps serving the previous version until the
new one is complete, and the swap is a single `mv`. The last five versions stay
downloadable.

`.github/workflows/checks.yml` still runs the typecheck, both window builds, the
server suite and `cargo test -p hook-core` on every push that can change a
product — it is the "is main good" light, not a publisher. Nothing in CI has to
pass for a release to go out, which is why `pnpm release` runs those checks
itself before it uploads anything.

The release profile is tuned for build time — thin LTO, parallel codegen units,
and one `rlib` per product instead of the mobile `staticlib`/`cdylib` too —
because an installer is dominated by the ~93 MB MinGit it ships, not by the
executable in it.

Bump the version with `pnpm version:bump patch` (or `minor`, `major`, or an
explicit version, add `--product workspace`). It updates that product's
`package.json`, `src-tauri/Cargo.toml`, the workspace `Cargo.lock` and
`src-tauri/tauri.conf.json` together: the app reports
Cargo's version, the installer is named after Tauri's, and the release manifest
refuses to publish if they disagree.

`crates/hook-core` is the one crate with no release version: it is shared by both
products, so a number of its own would be wrong for at least one of them. Each
app passes `env!("CARGO_PKG_VERSION")` to `hook_core::builder`, which records it
in `crates/hook-core/src/version.rs`; the window's version label, the update
check, the sign-in payload, the AI report and the `X-Hook-App-Version` header all
read it from there. Never call `env!("CARGO_PKG_VERSION")` inside `hook-core`
for anything user-facing — that answers with the crate's own number, and a build
that believes it is an old version offers an update forever.

---

[Documentation](README.md) · [Hook](../README.md)
