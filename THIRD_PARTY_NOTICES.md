# Third-party notices

Hook itself is licensed under the **GNU Affero General Public License v3.0**
(see [LICENSE](LICENSE)).

This file covers the third-party software that ships **inside** a Hook build, or
is linked into one. Their licenses are their own, and they take precedence over
Hook's for that software.

Every component listed here is compatible with the AGPL-3.0. Nothing bundled is
under a license that would conflict with it.

## Product and landing-page icons

The model marks in `waitlist/model-icons/` come from [Lobe Icons](https://github.com/lobehub/lobe-icons/tree/5034719d101444e1e5931831bdc1a858c9111f8a).
The MIT license is shipped with the website at `/licenses/lobe-icons.txt`.
The marks identify their respective products.

The provider marks in `packages/chat/src/provider-icons/` use Lobe Icons with
the MIT notice in each SVG. The OpenRouter and OpenCode marks come from the
[OpenRouter brand assets](https://openrouter.ai/brand) and
[OpenCode brand assets](https://opencode.ai/brand), respectively. Each SVG
records its source.

The GitHub mark on the source link is from [Octicons](https://github.com/primer/octicons).
Its MIT license is shipped at `/licenses/octicons.txt`.

## Bundled executables

These are fetched at build time and are **not** committed to this repository.
They are redistributed inside the installer as separate programs, invoked as
child processes.

### MinGit 2.56.1 (Git for Windows)

- **License:** GPL-2.0-only
- **Source:** https://github.com/git-for-windows/git/releases/tag/v2.56.1.windows.1
- **Fetched by:** `scripts/fetch-git.mjs` (run `pnpm git`)
- **Installed at:** `apps/<product>/src-tauri/resources/git/`
- **License text:** shipped alongside the binary at
  `resources/git/LICENSE.txt`, plus per-component text under
  `resources/git/usr/share/licenses/`

Git's own `LICENSE.txt` states that the only valid version of the GPL for that
project is **v2** exactly — not v2.1 and not v3. Hook bundles MinGit unmodified
as an aggregate alongside its own code; it does not link against it, and the GPL
does not extend to Hook's own source. If you redistribute a Hook build, you must
keep `LICENSE.txt` and the `share/licenses` tree intact, and you must be able to
supply MinGit's corresponding source, which is the upstream release above.

## Linked libraries

### Rust crates

The full dependency tree is pinned in `Cargo.lock`. All of it is
permissively licensed: predominantly `MIT OR Apache-2.0`, plus BSD-3-Clause,
ISC, Unicode-3.0, Zlib, Unlicense and a handful of `MPL-2.0` crates. There are
**no** third-party GPL or AGPL crates in the tree. `MPL-2.0` permits relicensing
under the AGPL, so it imposes nothing on Hook's own source beyond keeping those
files' notices. Error reporting uses the `sentry` crate family (`sentry`,
`sentry-core`, `sentry-types`, `sentry-backtrace`, `sentry-contexts`,
`sentry-panic`), all Apache-2.0, with its permissive transport dependencies.
The conversation store is SQLite (public domain), linked through the `rusqlite`
crate (MIT) with its bundled SQLite library (`libsqlite3-sys`, MIT).

To reproduce the survey:

```bash
cargo install cargo-license
cargo license --avoid-build-deps --avoid-dev-deps
```

### npm packages

The full tree is pinned in `pnpm-lock.yaml` (414 packages). All of it is
permissively licensed: MIT, Apache-2.0, BSD-2/3-Clause, ISC, 0BSD, Unlicense,
BlueOak-1.0.0, OFL-1.1 (the bundled fonts, `@fontsource-variable/inter`,
`@fontsource-variable/jetbrains-mono` and
`@fontsource-variable/instrument-sans`, which are distributed under the SIL
Open Font License) and two `MPL-2.0` packages. There are **no** GPL or AGPL
packages. Error reporting in the web frontends uses `@sentry/react` and its
`@sentry/*` dependencies, all MIT; the account service uses no Sentry package
(its envelope client in `server/errors.mjs` is Hook's own code).

`OFL-1.1` has one obligation worth knowing: the fonts may not be sold on their
own, and any modified version must not use the reserved font name.

To reproduce the survey:

```bash
npx license-checker --summary
```

## Attribution in the product

Bundled fonts and the components above must remain attributed in any
redistributed build. The AGPL additionally requires that users interacting with
a modified version over a network be offered its source; see [LICENSE](LICENSE)
section 13.

If you add a dependency that is **not** permissively licensed, add it here, and
check it against the AGPL before merging. `MPL-2.0`, `LGPL` and `GPL-3.0` are
broadly compatible with the AGPL for separate programs; `GPL-2.0-only` (as with
MinGit) is only safe where it stays a separate, unlinked executable.
