# Hook on a phone

Hook: the same backend, the same chat surface and the same account, with nothing that needs a folder on a disk.

<img src="assets/hook-phone.png" alt="Hook's home screen: a greeting and the composer" width="330"> <img src="assets/hook-phone-preview.png" alt="A Workspace board in the phone's preview sheet" width="330">

Hook on a phone (`apps/mobile`, identifier `app.hook.mobile`) is the third
product and the first one that is not a desktop installer. It is the same
conversation and the same account, with the chat agent's hands in Hook
Workspace — and nothing that needs a folder on a disk.

It is the same code, not a second implementation:

- **The backend is `hook-core` with `Capabilities::mobile()`.** Workspace tools,
  memory, `web.search`, `chats.list`/`chats.find`/`chats.read` and the machine
  list are on. `projects`,
  `preview_pages` and `coding_agents` are off: the phone has no project folder,
  no shell or filesystem tool, and is not advertised as a host. The system
  message and API are universal, so an `fs`/`shell`/`cwd` call returns "this
  machine has no project folder" instead of the section disappearing. The same
  engine still runs account-only code on the device.
- **The turn runs on the device.** The same `engine_turn.rs` over
  `hook-engine`, the same `execute_code` API and the same `/api/v1` endpoint;
  there is no second system prompt to keep in step. The trade is that iOS
  suspends the app: a reply that is still streaming when the screen locks stops
  there. Every finished round is checkpointed into the chat as it happens, so
  the reply is marked **Interrupted** under its last words — its rounds are
  kept and **Continue** picks it up from the last one that finished, instead of
  starting the answer again. An interrupted reply that stopped on a failed model
  call also shows that error under its last words, so the reason is visible
  rather than hidden in a tooltip. (A turn with no finished round yet has
  nothing to continue from and is an error to send again.) A turn is also leased: while the phone runs
  it, the lease is renewed over the relay, and if the phone stops renewing (the
  lock screen, a quit) the account's other hosts are offered the chat — a
  computer running Hook takes it over from the same checkpoint, and the reply
  ends on the computer instead. A device watching a turn it does not own holds
  that machine's checkpoint, whose in-flight reply travels marked
  `interrupted`; while the lease is live the thread draws it as a reply still
  running and offers no **Continue** — the phone already receives the relay's
  `turn` frame, and a continue pressed there could only ask the owner to run
  it, which the owner answers `busy` while its own turn is in flight.
- **The chat surface is `packages/chat`.** `mobile.css` is the phone's re-skin of
  the same thread and composer, the way `dock.css` is the 380px re-skin. The
  composer's **+** opens a compact popover anchored above it: Camera, Photos,
  and disabled Files · Soon. It uses the shared `Composer`'s `onAttach` anchor
  and `attachMenuOpen` accessibility state. `plugins/mobile-shell` opens the
  native source directly: PHPicker/UIImagePickerController on iOS and Android's
  photo-picker contract/camera intent. There is no second WebView source menu.
  File inputs are only the plain-browser fallback. Native decoders orient and
  resize to 1600px before crossing IPC, retain PNG screenshots, and return up
  to six draft images; cancelling returns an empty list. Camera captures on
  Android use a temporary private FileProvider URI, cleaned up on completion.
  Photos uses selected-item access instead of whole-library permissions.
  Focusing the field
  opens the composer into a few lines. The text always takes the full width
  above a separate grid row for attachment, model and send/stop controls; past
  a cap only the text scrolls, so its last line cannot sit under a button —
  and the Cloud Sync row steps aside while the keyboard is up. The
  home-indicator inset is dropped while the keyboard owns that space, so the
  box sits a few points above the keys. The shared `Composer` reports focus
  (`onFocusChange`) and measures the text, not the lifted box, so an empty
  composer is compact again when the field is left. Width changes use a
  border-box observer and defer fitting to the next frame, avoiding scrollbar
  feedback and ResizeObserver delivery loops.
- **The home screen is a new conversation, under one header.** The header is the
  drawer button, a centred Hook mark and New chat, on the welcome screen, a
  thread and Workspace alike. History lives in `ChatDrawer` — a left drawer
  opened by the button or a right-swipe from the edge, closed by a left-swipe, the
  scrim or a chosen row — with search, Today / Yesterday / Previous 7 Days /
  Older, and the account at the bottom. A row is a title and a stamp; its
  pin/rename/delete actions are a long press with a native haptic that opens a
  popover beside that row (above or below it, never a bottom sheet), because a
  phone has nowhere to put a menu button and the row has no second line to spend
  on a preview. Sending starts the chat and the same screen becomes its thread, so a
  new chat is never a separate destination.
  The welcome screen's rows only stage their prompt in the composer; they do not
  send, because a suggestion is a starting point a person edits. Its greeting is
  the shared catalog (`packages/chat/src/greeting.ts`), drawn once per session
  and rotated per time window like the desktop's.
- **Workspace on the phone is its task list.** There is no phone Workspace app,
  so `WorkspaceTasks` reads the account's projects, boards and tasks through the
  same `ws_request` command the Workspace window uses and draws a plain list; a
  row opens the shared `TaskPreview` sheet. It is read-only, invents no data and
  needs no new endpoint. **Show my tasks** opens it.
- **Advanced mode is the same account setting as on the desktop.** It shows the
  thinking and the `execute_code` code box; with it off the simple view draws
  only answers. The composer's thinking control beside the model is advanced
  mode's too: the phone offers the same levels the computer does, stores one on
  the conversation, and sends none when advanced mode is off. There is no
  Code-on chip and no coding-agent row: a sub-agent is
  started inside an agent's `execute_code`, syncs to the phone like any other
  conversation, and its turn stays on the computer that owns it. A parent
  conversation on the phone can name that computer for the next script; the
  child's synced copy is read-only here.
- **The Android back gesture is navigation, not close.** `src/lib/back.ts`
  keeps a small layer stack: a report dialog or a rename dialog closes first,
  then a sheet, then the drawer, then the thread. Only the home screen lets the
  gesture leave the app, and `capabilities/default.json` grants
  `core:app:allow-exit` because registering a `back-button` listener turns off
  the app plugin's own close.
- **The keyboard takes the bottom of the screen, not the title.** Since
  targetSdk 35 Android runs an edge-to-edge app without resizing it for the
  keyboard, so the system pans the whole page instead. `plugins/mobile-shell`
  pads the window by the IME inset; the header stays put and only the thread
  gives way. `Thread` also watches its own height, so a reader at the bottom
  stays pinned when the keyboard opens.
- **The cached account is checked on launch and on return.** With a session,
  `useMobileChat.init` calls `refreshAuth` (`auth_refresh` → `/api/auth/me`) and
  the window checks again on `visibilitychange`; a deleted or revoked account
  drops back to the sign-in screen (the account choice) instead of a provider
  stage it cannot sync. `refreshAuth` goes through `handleAuth`, so it resets
  state like an auth event.
- **Signing in fills the list in place.** `init` ran before there was a token,
  so its list is empty; `hook://auth` reloads chats and wakes the sync engine
  (which the mobile store used to ignore), and `hook://sync` reloads again when
  the background pull applies the desktop's conversations. No restart needed,
  and a chat streaming on this device is never replaced by the account's copy.
- **First run is sign-in, then the shared provider gate.** Signing in or choosing
  *Use this phone on its own* enters the provider stages in
  `apps/mobile/src/components/Onboarding.tsx`. They use the same
  `@hook/chat/onboarding` policy as the desktop welcome: a complete provider
  opens the shell; a signed-in account with no local provider and cloud sync on
  awaits `onboarding_settings` (`SyncEngine::refresh_providers`) before
  deciding; an empty account, local mode or sync-off account gets the shared
  `ModelProviders variant="onboarding"` launchpad in place (without auto-focusing
  a field, so the keyboard stays down until tapped): Connect with OpenRouter (the
  headless flow — OpenRouter shows a code, pasted back here) above a small **OR**
  divider and the same searchable provider presets as desktop. Six presets appear
  first and **Show all providers** expands the list in place. A phone has no local import scan.
  Saving a provider keeps manual setup open ("Want to add another provider?" with
  Continue) so several can be added before Continue opens the shell. An account
  with Hook credits (Hook models in the catalogue) has setup complete
  without a provider. A failed lookup offers Retry, direct provider setup, Skip
  or sign-out. A shared progress strip highlights **Connect provider** above the
  form. **Skip for now** opens the new chat with the shared setup checklist in
  place of the suggestions; the composer stays disabled and the shared
  `ProviderNeeded` banner gives way to the checklist's **Connect a provider**
  button, which returns to the same form. After setup, **Continue to chat**
  animates the card away and focuses the composer without creating a conversation
  or sending a message; sending the first message from a new chat dismisses it
  too. Both clear the skip. Other chat surfaces keep the `ProviderNeeded` banner,
  which returns when the last provider is removed and no credits remain.
  Skip is a localStorage preference keyed
  `hook.mobile.provider-skipped.<account|local>`. The loading, provider and error
  stages sit on the plain canvas with the normal status-bar style; only the
  sign-in hero uses light status icons.
  Onboarding steps report the same `onboarding_step` analytics values as the
  desktop.
- **The model picker takes no keyboard on a touch screen.** `ModelPicker` is
  the shared one, and on a desktop it focuses its search field the way a
  keyboard-driven list should. A phone has no keyboard to drive it with: the
  field would raise the IME over the very list it was opened to show, so the
  picker asks `(pointer: fine)` first and leaves a touch screen alone. Closing
  it also blurs the field *before* the panel leaves the DOM: Android's WebView
  keeps its input connection on a field that is gone, and the composer beside it
  could then never open the keyboard again — the app looked dead until it was
  restarted. Pick a model, type again; that is the whole rule.
- **The phone app does not zoom.** iOS treats a pinch as zooming a web page
  and zooms into any focused field whose font is under 16px, leaving the page
  zoomed when the keyboard closes. The viewport meta in `apps/mobile/index.html`
  carries `maximum-scale=1, user-scalable=no`, the iOS webview hook
  (`commands.rs::set_webview_appearance`) switches off the scroll view's pinch
  recognizer, and `mobile.css` puts a 16px floor under every text field —
  shared stylesheets draw 13px fields for the desktop (the model picker search,
  the report box, dialog fields), and a new one must not lower it. Checkboxes,
  sliders and file inputs keep their own size. Android's WebView has pinch
  zoom off by default (`builtInZoomControls` is false) and does not zoom on
  focus; the meta applies there too.
- **A picture on this phone is a picture in the chat, and the model sees it.**
  An attachment is the same `Attachment` a desktop writes and the same
  `MessageImages` strip draws; the phone supplies `read_image` for the bytes.
  Whether the model may be handed it is its own `/models` card
  (`provider::VisionBook`): a conversation on a model whose card lists
  `["text"]` gets a note instead of image parts, one whose card lists an image
  type gets the picture, and one whose endpoint says nothing at all also gets
  the picture — silence from `/models` is not a claim of blindness, and a
  refusal on the way back is remembered and retried without it. The picker says
  which models are known to see images, beside the price.
- **The first reads can arrive before the backend does.** The window loads its
  page while `boot::start` is still reading the data folder, and Tauri then
  refuses every command with "state not managed". `useMobileChat.init` retries
  that one error for a few seconds: a cold phone start is a moment of "One
  moment", not a signed-out screen with an error nobody can act on. A debug
  build loses the race every time; a release build usually wins it.
- **The preview is a sheet.** `workspace_preview` already returns the board,
  task or document as JSON, and `packages/chat/src/preview` draws it. The
  desktop puts that in a 440px column; a phone has nowhere to put a column, so
  the same components come up from the bottom. `preview_pages` is off locally
  because the HTML page an agent writes is served from a project folder this
  device does not have — which is exactly why `Capabilities` separates the two. A page from a computer arrives over the relay as a ticket URL and is drawn
  in the same sheet.
- **Signing in is the device flow, unless the device has a sheet of its own.**
  The desktop asks for a code, opens the browser, and polls. A phone calls
  `GET /api/auth/config` for the web client id, opens Android's Credential
  Manager sheet (`plugins/google-signin`), and posts the ID token to
  `POST /api/auth/google`, which creates an approved account if this is its
  first sign-in (a revoked account is still refused) and mints the same app
  token. There is no deep link and no second account flow. The token belongs in
  the OS keystore, not in a file the way `account.json` works on Windows.
- **Deleting the account is in Settings → Account & Credits.** The sheet asks for
  a typed **DELETE**, calls `DELETE /api/auth/account`, then wipes this phone's
  chats, pictures, memory, provider keys and account file and returns to the
  sign-in screen. The server removes the account row and the data that belongs
  to it; see [One account, several products](account.md#one-account-several-products).
  Sign-out stays non-destructive.
- **The sign-in screen is a two-tone hero.** Its forest-green band runs behind
  the native status bar, so the phone asks iOS for light status-bar content
  while that screen is mounted. `useMobileAppearance` owns the native style;
  leaving sign-in selects light icons for a dark palette and dark icons for
  a light one, rather than always restoring light-mode traits.
  The hero's Chat,
  Workspace and Code cards are decorative previews, not extra navigation.
- **The palette includes the native backing views.** `useMobileAppearance`
  follows the cached palette, settings changes and app resume. It synchronizes
  the color-scheme/theme-color metadata and sends the shared canvas token as
  RGB to `set_status_bar_style`. On iOS the window, root view, WKWebView,
  under-page background and scroll view use that color. The window/controller
  traits follow the chosen style, including the keyboard and its accessory;
  iOS 26 top/bottom edge fades are hidden on dark screens and the sign-in hero.
  This prevents the static light launch color showing around the keyboard or
  safe areas after selecting Dark. HTML/body/root also paint the canvas.
  A change to the Rust part requires a new native iOS build; a frontend refresh
  alone cannot change the installed native window behavior.
- **No installer.** Xcode and Gradle build it; the App Store and the Play
  Console distribute it. `scripts/release.sh` does not touch it, and
  `scripts/products.mjs` marks it `kind: "mobile"` so nothing assumes an NSIS
  bundle exists.
- **The name on the device is `productName`.** `apps/mobile/src-tauri/tauri.conf.json`
  says `Hook`, so `tauri android init` writes it into
  `gen/android/app/src/main/res/values/strings.xml` (`app_name`) and
  `tauri ios init` names the bundle `Hook.app`. `gen/` is generated, so a rename
  follows from re-running `init` — or from editing that `app_name` in a project
  that is already initialized.

## Publishing to Google Play

The Play listing, screenshots and the upload-key procedure live in
[`play/mobile`](../play/mobile/README.md). The short version:

```bash
pnpm --dir apps/mobile exec tauri android build --aab
# → apps/mobile/src-tauri/gen/android/app/build/outputs/bundle/universalRelease/app-universal-release.aab
```

The Android target is the one that generates `rquickjs`'s bindings (the crate
ships none for it), so the build machine also needs `libclang` and the NDK
headers. [`play/mobile`](../play/mobile/README.md), "The one toolchain the
Android build needs", has the exact environment.

The bundle is signed with the upload key, not with a Play signing key. Enroll in
Play App Signing on the first upload and add the **Play app signing certificate's
SHA-1** to the Android OAuth client for `app.hook.mobile` in the same Google Cloud
project as the web client, or Google Sign-In will fail on Play-installed builds.
The upload key itself is kept outside the repository; back it up before the first
upload. `scripts/release.sh` deliberately does not build the phone product.

## A physical iPhone with a free Personal Team

`apps/mobile/src-tauri/gen/` is generated and not committed. Initialize the iOS
project once (use the Tauri CLI, not the `scripts/tauri.mjs` wrapper):

```bash
pnpm --dir apps/mobile exec tauri ios init
```

`init` writes the template iOS icon, so restore Hook's icon set afterwards:

```bash
pnpm --dir apps/mobile exec tauri icon src-tauri/icons/source.png
```

In Xcode, open `apps/mobile/src-tauri/gen/apple/hook-mobile.xcodeproj`, select the
`hook-mobile_iOS` target, open **Signing & Capabilities**, enable **Automatically
manage signing**, and choose your **Personal Team**. Keep the bundle identifier
`app.hook.mobile`. The generated entitlements file is empty, so the app needs no
capability that a free Personal Team cannot provision (no push, App Groups,
associated domains or background modes).

Build a standalone Debug app with the frontend embedded — do not use the Vite
dev-server flow when the phone has to work away from the Mac:

```bash
pnpm --dir apps/mobile exec tauri ios build --debug --target aarch64
xcrun devicectl list devices
xcrun devicectl device install app --device <UDID> \
  ~/Library/Developer/Xcode/DerivedData/hook-mobile-*/Build/Products/debug-iphoneos/Hook.app
xcrun devicectl device process launch --device <UDID> app.hook.mobile
```

`tauri ios build` runs the frontend build and embeds it in the Rust library, so
the installed app opens without a Mac or a dev server. `pnpm mobile:ios` is the
different, hot-reload loop: it serves Vite from the Mac, so the phone must stay
on the same network and the Mac must keep running.

A free provisioning profile expires after 7 days. Run the same `tauri ios build`
again (it renews the profile through Xcode's automatic signing), reinstall the
new `Hook.app`, and launch it. If iOS says the developer is untrusted after
a reinstall, approve it under **Settings → General → VPN & Device Management**.
Nothing here publishes to TestFlight or the App Store.

A phone runs account-only code itself through the same engine and the QuickJS
interpreter (`hook-code`), which iOS permits because it does not generate native
code. It has no project folder, no shell and no local filesystem tool, so a
script that needs one names a computer; the phone is where you read the result,
answer a question and start work on a machine that is on. Sub-agent conversations
sync to it like any other chat; their turns stay on the machine that runs them.

---

[Documentation](README.md) · [Hook](../README.md)
