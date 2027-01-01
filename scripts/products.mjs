#!/usr/bin/env node
/**
 * What a product is, and which files decide what ships in its installer.
 *
 * Hook is an ecosystem of desktop products that share one account, one design
 * system and one backend crate. Each product has its own installer, its own
 * version and its own release slot, so every build/release script takes a
 * product id instead of assuming the chat app is the only app in the repo.
 *
 *   node scripts/app-source-hash.mjs                 # the chat app (default)
 *   node scripts/app-source-hash.mjs --product workspace
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

/** Products that produce an installer. Keys are the ids used on the CLI. */
export const PRODUCTS = {
  chat: {
    id: "chat",
    /** Directory holding package.json, index.html and src-tauri. */
    dir: "apps/chat",
    /** Human name, used in logs and the installer filename. */
    name: "Hook",
    /**
     * The name this product is listed under in the Microsoft Store, and the
     * DisplayName of its MSIX package. It is not the app's own name: the
     * window, the executable and the tray still say Hook, and the data folder
     * (`app.hook.chat`) is unchanged by a Store rename, so a Hook Chat install
     * finds the conversations a HookCode install wrote. The Store name was
     * HookChat from 0.6.7 to 0.6.12; "Hook Chat" was reserved 29 Dec 2026.
     */
    storeName: "Hook Chat",
    /** Executable name inside target/release. */
    binary: "Hook",
    /** Tauri bundle identifier — also the %APPDATA% folder name. */
    identifier: "app.hook.chat",
    /** MSIX partner-centre folder. */
    msix: "msix/chat",
    /** How this product reaches a user. */
    kind: "desktop",
  },
  /**
   * Retired as a release: Hook Workspace is a space of Hook now — the `chat`
   * product's window mounts `apps/workspace/src/App.tsx` beside its own with
   * the app rail between them, and releases stop here (see `scripts/release.sh`).
   * The entry stays because the desktop shell still builds by hand
   * (`--product workspace`) and because the source hash and the MSIX scripts
   * name it; workspace.hookcode.io shows the same UI from `apps/workspace-web`.
   */
  workspace: {
    id: "workspace",
    dir: "apps/workspace",
    name: "Hook Workspace",
    /**
     * The reserved Partner Center name, and the package's DisplayName and file
     * name. Partner Center validates it against the reservation character for
     * character. The first reservation was `HookWorkspace` (no space) because
     * "Hook Workspace" was refused then; "Hook Workspace" was reserved on
     * 29 Dec 2026 and is the listing now. The executable and the window always
     * said Hook Workspace.
     */
    storeName: "Hook Workspace",
    binary: "Hook Workspace",
    identifier: "app.hook.workspace",
    msix: "msix/workspace",
    kind: "desktop",
  },
  /**
   * Hook Browser. Not a Tauri app: `chrome.exe` is Chromium built from
   * `browser/` (`args.release.gn`), packaged with the Rust `hook-host` beside
   * it and wrapped in an NSIS installer. `binary` names the installer file
   * (`Hook-Browser-<version>-setup.exe`), not an executable under
   * `target/release` — the executable is `chrome.exe` inside the package.
   *
   * No `storeName` or `msix` yet: `msix/browser/` is its own task (the Store
   * listing), so the direct installer is the only channel for now.
   */
  browser: {
    id: "browser",
    dir: "browser",
    name: "Hook Browser",
    binary: "Hook Browser",
    identifier: "app.hook.browser",
    kind: "desktop",
  },
  /**
   * Hook on a phone. It is a Hook product in the business sense — same
   * account, same conversations, same Workspace — but not a desktop installer:
   * App Store Connect and the Play Console distribute it, and
   * `scripts/release.sh` deliberately leaves it out of its default product
   * list. The source hash still covers it, so a shared-package change that
   * would alter a phone build is visible in the same place as the rest.
   */
  mobile: {
    id: "mobile",
    dir: "apps/mobile",
    name: "Hook",
    binary: "Hook",
    identifier: "app.hook.mobile",
    kind: "mobile",
  },
};

/** Resolve `--product <id>` (default: chat) and return its descriptor. */
export function productFromArgs(argv = process.argv.slice(2)) {
  const index = argv.indexOf("--product");
  const id = index >= 0 ? argv[index + 1] : "chat";
  const product = PRODUCTS[id];
  if (!product) {
    throw new Error(
      `unknown product "${id}" — expected one of: ${Object.keys(PRODUCTS).join(", ")}`,
    );
  }
  return product;
}

/**
 * Everything that changes the bytes of this product's installer, relative to
 * the repo root. Shared packages and the shared backend crate appear in every
 * product: a change there changes every app that links it.
 */
export function appInputs(product) {
  const shared = [
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "tsconfig.base.json",
    "harness.config.ci.toml",
    "public/favicon.svg",
    "crates/hook-core",
    "crates/hook-api",
    "crates/hook-engine",
    "crates/hook-code",
    "packages/ui",
    "packages/chat",
    "scripts/app-source-hash.mjs",
    "scripts/fetch-git.mjs",
    "scripts/products.mjs",
  ];
  // Hook Browser is built from Chromium outside the repository and wrapped by
  // its own installer: what decides its bytes is the pinned tag, the patch
  // stack, the overlay (incl. the dock UI and the resources it packs), the
  // release GN args, the host crate and the packaging/installer scripts.
  if (product.id === "browser") {
    return [
      ...shared,
      "browser/package.json",
      "browser/VERSION",
      "browser/args.release.gn",
      "browser/overlay",
      "browser/patches",
      "browser/ui",
      "browser/assets",
      "browser/installer",
      "browser/tools/package.mjs",
      "crates/hook-host",
      "scripts/build-browser-installer.mjs",
    ];
  }
  return [
    ...shared,
    `${product.dir}/index.html`,
    `${product.dir}/vite.config.ts`,
    `${product.dir}/tsconfig.json`,
    `${product.dir}/package.json`,
    `${product.dir}/src`,
    `${product.dir}/src-tauri/Cargo.toml`,
    `${product.dir}/src-tauri/build.rs`,
    `${product.dir}/src-tauri/tauri.conf.json`,
    // Platform configs override the base one (bundle targets, the macOS window,
    // the Windows-only git resource), so a change there changes the build. The
    // Workspace product has only the macOS override; its base is the Windows
    // configuration.
    ...(product.id === "chat"
      ? [
          `${product.dir}/src-tauri/tauri.windows.conf.json`,
          `${product.dir}/src-tauri/tauri.macos.conf.json`,
        ]
      : product.id === "workspace"
        ? [`${product.dir}/src-tauri/tauri.macos.conf.json`]
        : []),
    `${product.dir}/src-tauri/capabilities`,
    `${product.dir}/src-tauri/icons`,
    `${product.dir}/src-tauri/src`,
    // The Mac chat window renders the Workspace product's own tree, so its
    // source is part of the chat installer's bytes too (`WorkspaceView.tsx`).
    ...(product.id === "chat" ? ["apps/workspace/src"] : []),
  ];
}

/**
 * Paths inside `appInputs` that are not part of the shipped bytes. Tests run in
 * CI but never enter an executable or an installer, so editing one must not
 * demand a version bump and a rebuild of every product that links the crate.
 */
export function appExcludes() {
  return [
    "crates/hook-core/tests",
    "crates/hook-engine/tests",
    "crates/hook-code/tests",
    "crates/hook-host/tests",
  ];
}

/** Absolute path inside a product directory. */
export function productPath(product, ...parts) {
  return resolve(root, product.dir, ...parts);
}

/** Cargo target directory (one workspace at the repo root). */
export const targetDir = resolve(root, "target");
