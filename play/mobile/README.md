# Hook on Google Play

Everything the Android release needs: the signed bundle, the listing copy, the
store graphics, the Play Console forms and the signing procedure.

The phone product is `apps/mobile`. Its identifier is `app.hook.mobile`; that is
the Play package name and cannot change after the first upload.

## The build

The latest upload, 0.1.3 (29 Dec 2026):

| | |
| --- | --- |
| Artifact | `release/Hook-0.1.3-play.aab` (44 MB) |
| Also produced at | `apps/mobile/src-tauri/gen/android/app/build/outputs/bundle/universalRelease/app-universal-release.aab` |
| Package | `app.hook.mobile` |
| Version name | `0.1.3` |
| Version code | `1003` |
| Min SDK | 24 (Android 7.0) |
| Target / compile SDK | 37 |
| ABIs | `arm64-v8a`, `armeabi-v7a`, `x86`, `x86_64` (universal bundle) |
| Permissions | No runtime permissions. `INTERNET`, plus AndroidX's app-private dynamic-receiver signature permission. |
| SHA-256 | `513000256af1364c4cdd1f0702c88a91aa8d7146c18dcfea9d0522247670295e` |
| Upload key SHA-1 | `29:75:50:7A:9E:B5:C3:C7:31:8F:88:AF:15:D5:D8:60:16:31:91:F5` (the same upload key as 0.1.0) |

Uploaded so far, every one through this same upload key:

| Version | Code | Bundle | Tracks |
| --- | --- | --- | --- |
| 0.1.0 | 1000 | `release/Hook-0.1.0-play.aab` (32 MB, SHA-256 `2b2954dc…1c20`) | Internal testing, then Production |
| 0.1.1 | 1001 | `release/Hook-0.1.1-play.aab` (37 MB) | Production, live 24 Dec 2026 |
| 0.1.2 | 1002 | `release/Hook-0.1.2-play.aab` (37 MB) | Production, live 28 Dec 2026 |
| 0.1.3 | 1003 | `release/Hook-0.1.3-play.aab` (44 MB) | Production, 100% rollout submitted for review 29 Dec 2026 |

`release/` is gitignored: the bundle is a build output, not a repository file.
`gen/android/` is gitignored too, which is why the signing setup is reproduced
in `signing/` rather than committed in the Gradle file.

The native library's `LOAD` segments are 16 KB aligned (`0x4000`), which is the
Android 15+ requirement; `apps/mobile/src-tauri/build.rs` requests it.

### What was verified for 0.1.3

- `keytool -printcert -jarfile release/Hook-0.1.3-play.aab` reports one signer,
  `CN=Hook, OU=Mobile, O=Hook, C=US`, valid to 30 Apr 2054, with the upload
  key's SHA-1 `29:75:50:7A:9E:B5:C3:C7:31:8F:88:AF:15:D5:D8:60:16:31:91:F5` — the same upload key as 0.1.0, 0.1.1 and 0.1.2.
- `bundletool validate` passes and its manifest names `app.hook.mobile`,
  `versionCode 1003`, `versionName 0.1.3`, target SDK 37 and only
  `android.permission.INTERNET` plus AndroidX's app-private
  `app.hook.mobile.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`. No camera,
  storage, location or notification permission.
- The bundle was built from this tree with the same `CI=true` tauri android
  build (NDK 27.1.12297006, libclang 18) as 0.1.2; `pnpm build` (tsc + vite)
  ran inside it and passed.
- The phone's 0.1.3 changes: the first-run provider stage (OpenRouter with a
  pasted code, the presets grid, the manual form, saving keeps setup open until
  Continue, Skip for now), chat rows syncing and loading newest-first with
  history paging, and Sentry error reporting behind the scene.
- The Store listing was updated with the new full description (OpenRouter,
  presets, Sentry) and 0.1.3 release notes, and Data safety now declares Crash
  logs and Diagnostics (collected, required, App functionality + Analytics)
  for the Sentry error reports.

### What was verified for 0.1.2

- `keytool -printcert -jarfile release/Hook-0.1.3-play.aab` reports one signer,
  `CN=Hook, OU=Mobile, O=Hook, C=US`, valid to 30 Apr 2054, with the upload
  key's SHA-1 `29:75:50:7A:…:91:F5` — the same upload key as 0.1.0 and 0.1.1.
- `bundletool validate` passes and its manifest names `app.hook.mobile`,
  `versionCode 1002`, `versionName 0.1.2`, compile SDK 37 and only
  `android.permission.INTERNET` plus AndroidX's app-private
  `app.hook.mobile.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`. No camera,
  storage, location or notification permission.
- `pnpm --dir apps/mobile typecheck` passes, after renaming the phone's
  **Account & Plan** settings page to **Account & Credits** (the desktop's name).
- The store graphics were recaptured from the 0.1.2 UI at 1080×1920 with the
  demo backend (`.tmp/capture-play-012.mjs`, `?byok=1` so the demo has a
  provider and the onboarding is complete). All are 8-bit RGB PNG with no
  alpha; the icon is 32-bit RGBA with a fully opaque alpha channel.
- `02-connect-provider.png` is the new first-run screen: "Connect a provider —
  Hook supports Bring Your Own Key (BYOK)". `08-settings.png` shows
  **Account & Credits**. `07-models.png` shows the provider added with your
  own key above Hook's own priced models and the prepaid balance.
- The feature graphic was re-rendered from the new chat and board captures with
  the BYOK subtitle, 1024×500, 8-bit RGB (`.tmp/make-graphics.mjs`).

### What was verified for 0.1.0 (the first upload)

- The bundle's `base/assets/tauri.conf.json` says `productName: "Hook"` and
  `version: "0.1.0"`; `base/resources.pb` contains the label `Hook`.
- The APK extracted from the bundle carries Hook's own launcher icon, not the Tauri template icon (`pnpm tauri icon` was run before the final build), and the adaptive-icon background is Hook's `#191817`.
- `pnpm typecheck` passes for every package, and `cargo test -p hook-core`
  passes (377 tests, 3 ignored).
- A first Google sign-in creates an approved account (the phone's native
  route and the website the desktop uses); a revoked account is still refused.
  The phone route is covered by `server/platform.test.mjs`.
- `pnpm waitlist:test` passes (168 tests), including full account deletion:
  the account row, tokens, memberships, comments, assignments and an owned
  project's picture file are removed, while the other owner's project survives.
- The phone UI's delete dialog was exercised in the browser demo: it requires a
  typed **DELETE**, then returns to the sign-in screen.
- The app was **not** installed on a physical device or emulator for the 0.1.0
  build.

## The upload key

The key was generated for this release and deliberately kept **outside** the
repository:

```text
C:\Users\user\.hook-keys\hook-mobile-upload.jks
Alias:    upload
Password: C:\Users\user\.hook-keys\hook-mobile-upload-password.txt
```

Back up that folder somewhere safe before the first upload. Play cannot recover
an upload key; losing it means requesting an upload key reset from Play support.
Never commit the `.jks`, `keystore.properties` or the password.

| Certificate | Value |
| --- | --- |
| Upload key SHA-1 | `29:75:50:7A:9E:B5:C3:C7:31:8F:88:AF:15:D5:D8:60:16:31:91:F5` |
| Upload key SHA-256 | `C7:29:48:4A:8B:5E:AF:BA:7B:5D:F0:C6:B5:CF:20:B0:E0:76:91:A4:A3:17:E4:CB:87:2E:B2:28:5A:5D:83:31` |
| Play app signing SHA-1 | `45:10:D5:4A:91:ED:2A:2A:65:AA:B0:3C:72:68:06:B9:8C:C3:CE:E6` |
| Play app signing SHA-256 | `3F:46:A9:49:D7:11:C3:36:D4:3A:4F:1A:98:94:35:E8:A3:D4:50:42:5F:3F:3D:09:59:B9:43:6F:71:12:1F:90` |
| Valid until | 2054-04-30 |

The Play app signing fingerprint is the one Google re-signs the installed
`app.hook.mobile` with (read off a build installed from Play with
`apksigner verify --print-certs`). The **upload key** in the table is only what
the `.aab` you upload is signed with, and Google Sign-In never sees it on a
phone install. Both must be listed on the Android OAuth client for
`app.hook.mobile` in the project that holds the web client — the upload key for
a locally built release, the Play key for anything that came through Play.

Verify a rebuilt bundle with:

```bash
keytool -printcert -jarfile release/Hook-0.1.2-play.aab
```

## Play Console: first upload

1. **Create the app.** Name: `Hook — AI chat & Workspace`; default language
   English (US); App; Free. Package name `app.hook.mobile`.
2. **Enroll in Play App Signing.** New apps cannot opt out. The first upload's
   certificate becomes the upload certificate; Google generates the app signing
   certificate.
3. **Upload the bundle** to Internal testing first. Use
   `release/Hook-0.1.0-play.aab`.
4. **Add the Play app signing SHA-1 to the Android OAuth client.** This is the
   step that breaks sign-in if skipped. The full procedure is below.
5. **Store listing.** Use `listing.md`, `store/feature-graphic-1024x500.png`,
   `store/icon-512.png` and the eight screenshots in `store/screenshots/`.
6. **App content.** Use `data-safety.md`, `content-rating.md` and
   `review-notes.md`. Privacy policy `https://hookcode.io/privacy`.
7. **Testing.** Internal testing is the smoke test. A **personal** developer
   account created after 13 November 2023 also needs a closed test with at least
   12 testers for 14 continuous days before Production is available. Check the
   Play Console's current rule; organization accounts are treated differently.
8. **Production.** Complete the rollout only after the internal build opens,
   signs in, sends a chat and shows Workspace data on a clean device.

### Google Sign-In after Play re-signs the app

The bundle you upload is signed with the upload key, but Google Play re-signs
the installed app with its own **app signing key**. Google Sign-In checks the
package name and the certificate the app was installed with, so the Play
certificate must exist in the same Google Cloud project as the web client.

1. Upload the first bundle to Internal testing and finish **Play App Signing**
   enrollment. Play generates the app signing certificate.
2. In Play Console open **Setup → App signing → App signing key certificate** and
   copy its **SHA-1** (not the upload certificate's SHA-1). The value for this
   release is in the table above.
3. Open Google Cloud Console → **APIs & Services → Credentials** in the project
   that holds the web client used by `GOOGLE_CLIENT_ID` on the server.
4. Find the **Android** OAuth client whose package name is `app.hook.mobile`.
   - If it exists, edit it and add the Play SHA-1 as another fingerprint.
   - If it does not, create **Create credentials → OAuth client ID → Android**,
     set the package name to `app.hook.mobile`, and add both the Play SHA-1 and
     the upload key SHA-1 below.
5. Add the upload-key SHA-1
   `29:75:50:7A:9E:B5:C3:C7:31:8F:88:AF:15:D5:D8:60:16:31:91:F5` too if you
   want a locally built release to sign in. Debug builds use
   `~/.android/debug.keystore` and need that SHA-1 only for debugging.
6. Leave the **web** client id unchanged: the phone passes it to Credential
   Manager as `serverClientId`, and `/api/auth/google` verifies the returned ID
   token's audience against it. The Android client and the web client must be in
   the same project.
7. Wait a few minutes for Google's cache, install the build from Internal
   testing (not the local AAB), and sign in. If the sheet lists no accounts,
   the SHA-1 or package is wrong. If the server answers `invalid_token`, the
   token audience and `GOOGLE_CLIENT_ID` do not match.

If you later enable Play App Signing key rotation, add the new signing
certificate's SHA-1 the same way before the rotated build reaches users.

## Versioning

Tauri maps `0.1.0` to version code `1000`, `0.1.1` to `1001`, `0.1.2` to
`1002` and `0.1.3` to `1003`. Every Play upload needs a higher
version code than the last one; if this app already has a build in Play Console,
start higher than its current code. From a clean tree:

```bash
pnpm version:bump patch --product mobile
```

That updates `apps/mobile/package.json`, `src-tauri/Cargo.toml`,
`src-tauri/tauri.conf.json` and the `Cargo.lock` entry together. It does not
touch `release.config.json` (the desktop update channels) or `scripts/release.sh`
(which intentionally does not build the phone product).

## Rebuilding the bundle

The generated Android project is not committed. If `gen/android/` is missing:

```bash
pnpm --dir apps/mobile exec tauri android init
pnpm --dir apps/mobile exec tauri icon src-tauri/icons/source.png
```

`init` copies the template launcher icon, so the icon step is mandatory. Use the
Tauri CLI through `pnpm exec` (or `npx`), never `node scripts/tauri.mjs` for
`android init`: the CLI writes `BuildTask.kt` from how it was launched, and the
wrapper's path cannot be resolved by Gradle. After `tauri icon`, edit
`gen/android/app/src/main/res/values/ic_launcher_background.xml` from `#FFFFFF` to
`#191817`; the tool leaves the adaptive-icon background white, which puts a
white ring around the dark Hook mark on modern launchers.

Then restore release signing:

1. Copy `signing/build.gradle.kts.snippet` into
   `apps/mobile/src-tauri/gen/android/app/build.gradle.kts` at the marked places.
2. Copy `signing/keystore.properties.example` to
   `apps/mobile/src-tauri/gen/android/keystore.properties` and fill in the real
   path/password. The file is inside `gen/` and therefore ignored.
3. Build:

```bash
CI=true pnpm --dir apps/mobile exec tauri android build --aab
```

### The one toolchain the Android build needs

`rquickjs-sys` ships pre-generated bindings for Apple, Windows and Linux, but
not Android, so `crates/hook-code` turns on its `bindgen` feature for that
target alone. A desktop build never needs Clang; an Android build does, and it
needs the NDK's own headers while it parses the bundled `quickjs.h`:

```bash
# A libclang the host can load. The PyPI wheel is enough and needs no admin;
# a normal LLVM install works too (then BINDGEN_EXTRA_CLANG_ARGS loses the
# -isystem line, because LLVM ships clang's resource headers itself).
python -m pip install --target "$TEMP/libclang" libclang==18.1.1
export LIBCLANG_PATH="$(cygpath -w "$TEMP/libclang/clang/native")"

NDK="$ANDROID_HOME/ndk/27.1.12297006"
export BINDGEN_EXTRA_CLANG_ARGS="--sysroot=$(cygpath -m "$NDK/toolchains/llvm/prebuilt/windows-x86_64/sysroot") -D__ANDROID_API__=24 -isystem $(cygpath -m "$NDK/toolchains/llvm/prebuilt/windows-x86_64/lib/clang/18/include")"

# An APK for the connected phone, embedded frontend and all:
pnpm --dir apps/mobile exec tauri android build --debug --target aarch64 --apk
adb install apps/mobile/src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk
```

The artifact lands at
`apps/mobile/src-tauri/gen/android/app/build/outputs/bundle/universalRelease/app-universal-release.aab`.
Copy it to `release/Hook-<version>-play.aab`.

`tauri android build --aab` builds each Rust ABI in turn; the first cold build
took about 5½ minutes here, the incremental rebuild about a minute.

## Before you submit: the real blockers

1. **Account deletion.** Implemented. **Settings → Account & Credits → Delete
   account** on the phone calls `DELETE /api/auth/account`, which removes the
   account row, app and git tokens, devices, chats, memory, pictures, provider
   keys, the Workspace projects the account owns, usage rows, reports and the
   credit ledger, then wipes the phone's local copy and closes its relay
   sockets. Other people's projects survive with the member, comments and
   assignments removed. **Deploy the server** with this branch before testing:
   the route does not exist on hookcode.io until it is deployed. Test the flow
   on the internal track with a throwaway account before production; deleting
   the shared review account ends the review. The privacy policy now documents
   this path.
2. **Privacy policy.** Updated in `public/privacy.html`: it now covers the phone
   app and Credential Manager, documents the in-app deletion path, and uses
   `support@hookcode.io`. It is not live until the site is deployed — do that
   before submitting, or the Play listing and Data safety form will point at the
   old desktop-only page.
3. **Google Sign-In on Play builds.** Add the Play app signing SHA-1 as described
   above. A build that signs in locally can still fail after Play re-signs it.
4. **Review access.** The main chat can be reviewed without an account, but the
   reviewer must install a provider key or use a test Hook account. Fill in the
   placeholders in `review-notes.md`; do not commit them. Without that, the core
   chat is untestable because Hook's own models need credits.
5. **Tablet and TV.** The app runs on tablets, and the generated manifest still
   advertises Android TV (`leanback`). The screenshots in this folder are phone
   screenshots only. Exclude TV and large-screen form factors in Play Console, or
   add tablet screenshots and a real tablet layout.
6. **Play billing.** The app displays a prepaid balance but has no purchase flow;
   "Add credits" is not implemented in this build. If a purchase link is added
   later, digital goods sold for use in the app fall under Play's Payments
   policy. Do not add an external checkout link without checking that policy.
7. **AI listing label.** The app is a generative-AI chat app, so declare
   AI-generated content in App content. The store screenshots contain real
   model-written text; if Play's asset flow asks whether an asset contains
   AI-generated content, the safe answer is yes for those screenshots.

## What is in this folder

```text
play/mobile/
  README.md                    this file
  listing.md                   app name, short/full descriptions, release notes
  data-safety.md               Data safety answers and retention notes
  content-rating.md            IARC answers, target audience, App content items
  review-notes.md              reviewer instructions and test-access template
  signing/                     no-secret copy of the Gradle signing setup
  store/
    icon-512.png
    feature-graphic-1024x500.png
    screenshots/01-home.png … 08-settings.png
```

The screenshots are the real `apps/mobile` UI, captured from the phone layout
with the demo backend at 1080×1920. They contain sample conversations and
sample Workspace data, not a real account's chats.

## Privacy policy

`public/privacy.html` now covers Hook on a computer and on a phone, the phone's
Google Credential Manager sign-in, the in-app **Delete account** path, and
`support@hookcode.io` as the contact and deletion address. The policy is the
Play listing's policy and the Data safety deletion resource.

The live page at `https://hookcode.io/privacy` changes only when the site is
deployed. Deploying is a `deploy-*` tag on `main` or
`./scripts/deploy-waitlist.sh`; do not deploy it as a side effect of a build.

**If `app.hook.mobile` already exists in Play Console**, use the upload key that
listing already trusts and only bump the version code. A new upload key cannot
replace an existing one without an upload-key reset; the key generated here is
for a first upload.