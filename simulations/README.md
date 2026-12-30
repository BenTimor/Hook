# Simulations

Recorded, disposable, end-to-end runs of a Hook product against its real
backend code. They are a QA tool for looking at a flow, not a CI gate: run one
while you work on a change, watch the video, read the report.

```bash
pnpm sim                     # list the simulations
pnpm sim chat-desktop        # build the sim build, run, record
pnpm sim chat-desktop --no-build   # reuse the binary already built
```

| Simulation | Product | What it walks through |
| --- | --- | --- |
| `chat-desktop` | Hook (Windows desktop) | Welcome → sign in → connect a provider → send a message → scripted answer |
| `workspace-desktop` | Hook Workspace | Welcome → sign in → connect a provider → create a project → create and write a document |
| `mobile` | Hook on a phone (Android emulator) | Phone sign-in (device code) → connect a provider → send a message |

Each run replaces its own folder and leaves the recording there:

```
simulations/.runs/<name>/out/
  video.webm     the recording: a chapter card per step, pointer and target highlights
  report.html    the video beside its steps and timings (open this)
  report.json    the same facts for a script
  failure.png    only when a step failed: the window at the moment it gave up
```

## What a run does

1. Creates a throwaway sandbox under `simulations/.runs/<name>/`: the
   product's data folder, its shared account folder, a home for the
   provider-import scan, and a fresh SQLite file for the account service.
2. Starts the **local account service** (the real `server/platform.mjs` API,
   including the relay) on `127.0.0.1:5174`, with one approved account seeded
   (`ben@hookcode.io`, pro plan). Google is never called: the desktop's device
   code is approved by the runner the way the authorize page would, and the
   phone uses the same device-code flow.
3. Starts the **scripted model provider** on `127.0.0.1:8787` — an
   OpenAI-compatible endpoint that streams the reply the scenario wrote
   (`model.reply`) instead of calling a model. The provider form in the
   scenario is filled with this address.
4. Launches the real product, built with `harness.config.sim.toml` (auth and
   provider pointed at those two local services), and attaches Playwright:
   - desktop: `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port`
     + `connectOverCDP`;
   - phone: the debug APK on a headless emulator, `adb reverse` for the two
     services, the WebView's DevTools socket forwarded and `connectOverCDP`.
5. Runs the scenario's steps. Each `s.step(title, fn)` draws a chapter card in
   the video and times the work; anything thrown fails the run, keeps the
   video and takes `failure.png`.
6. Stops the recording (`page.screencast`), closes the app and the services,
   writes the report.

## Writing a simulation

One file in `simulations/scenarios/`, default-exporting:

```js
export default {
  name: "chat-desktop",
  title: "Hook desktop — sign in, connect a provider, send a message",
  product: "chat",                  // "chat" | "workspace" | "mobile"
  video: { width: 1120, height: 744 }, // optional: the recording size
  model: { reply: "…" },            // what the scripted provider answers
  async run(s) {
    const page = s.page;            // the Playwright page for the app's WebView
    await s.step("Welcome to Hook", async () => {
      await page.getByRole("heading", { name: "Welcome to Hook" }).waitFor();
      await s.pause(700);           // a human beat, recorded
    });
    // …s.account.approvePendingDevice(), s.account.origin, s.model.requests
  },
};
```

- `s.step(title, fn)` — a chapter. `s.pause(ms)` — let animations finish.
- `s.account` — the local account service (`approvePendingDevice()`,
  `origin`, `account.token`).
- `s.model` — the scripted model (`requests` is every call it answered).
- `s.app` — what was launched (`serial` on the phone, for `adb`).
- There are no `data-testid`s: use roles and accessible names
  (`getByRole`, `getByLabel`, `getByText`). If a control is genuinely
  unnameable, add an aria-label in the product rather than a selector by CSS.

### Mobile specifics

The phone scenario imports `adb` and `ACTIVITY` from `../lib/mobile.mjs` when
it has to talk to Android (the app opens the code page in the browser itself;
the scenario brings Hook back to the front with
`adb(s.app.serial, ["shell", "am", "start", "-n", ACTIVITY])`).

## Requirements

- Node 22 and `pnpm install`.
- Playwright's video encoder (a ~2 MB ffmpeg binary):
  `pnpm exec playwright-core install ffmpeg`.
- **Desktop** needs nothing else: the build is `tauri build --debug --no-bundle`
  with the sim config, compiled into `target/debug/Hook.exe` /
  `hook-workspace.exe`. (These replace the dev build's binaries; the next
  `pnpm app` rebuilds them with your own config.)
- **Phone** needs the Android SDK with an x86_64 system image (API 36), the
  emulator, and the NDK (`%ANDROID_HOME%\ndk\...` — used for its sysroot and
  clang headers). The `hook-sim` AVD is created on first use if missing. Rust's
  `rquickjs-sys` runs bindgen for Android and needs `libclang.dll`: set
  `LIBCLANG_PATH`, or keep a copy at `%LOCALAPPDATA%\hook-sim\libclang`
  (a `pip install libclang` leaves one under `%TEMP%\libclang\clang\native`).
  The debug APK is built x86_64 for the emulator.

## How the sim build differs

`harness.config.sim.toml` is `harness.config.ci.toml` pointed at the two local
services. `simulations/lib/build.mjs` swaps it over `harness.config.toml` for
the build (the config is `include_str!`-compiled into the binary) and puts the
person's file back afterwards. Desktop builds also pass
`--config {"identifier":"app.hook.chat.sim"}` (and `.workspace.sim`) so
WebView2 gives the simulation its own user-data folder instead of fighting the
installed Hook that may be running.

Two environment hooks in `hook-core` exist only for these runs:

- `HOOK_SIM_NO_OPEN` — a desktop sign-in does not open the real browser; the
  pending screen stays and the runner approves the code on the local account
  service.
- `HOOK_SIM_HOME` — the home the provider-import scan reads, so the person's
  own keys and tools never appear on a video.
