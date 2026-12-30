/**
 * Builds the simulation flavour of a product: the current working tree,
 * compiled with harness.config.sim.toml (auth on 127.0.0.1:5174, model on
 * 127.0.0.1:8787). The config is compiled into the binary (include_str!), so it
 * is swapped in for the build and the person's own file is put back afterwards.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "./paths.mjs";

export const DESKTOP_EXE = {
  chat: join(repoRoot, "target", "debug", "Hook.exe"),
  workspace: join(repoRoot, "target", "debug", "Hook Workspace.exe"),
};

const APP_DIR = { chat: "apps/chat", workspace: "apps/workspace" };

// A desktop simulation is its own "product" as far as Windows is concerned, so
// WebView2 gives it a user-data folder of its own: the person's installed Hook
// may be running, and two WebView2 environments with different options (ours
// has the DevTools port) cannot share one folder.
const SIM_IDENTIFIER = { chat: "app.hook.chat.sim", workspace: "app.hook.workspace.sim" };

/** The executable a built desktop product leaves (Tauri prints the name it chose). */
export function desktopExe(product) {
  const candidates = [
    DESKTOP_EXE[product],
    join(repoRoot, "target", "debug", product === "chat" ? "Hook.exe" : "hook-workspace.exe"),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}

/**
 * Build one desktop product with the simulation config. Runs Tauri's debug
 * build without bundling: the frontend is built into `dist`, so the binary is
 * self-contained (no Vite dev server) while the Rust side stays a debug build.
 */
export function buildDesktop(product, { quiet = false } = {}) {
  const appDir = APP_DIR[product];
  if (!appDir) throw new Error(`No desktop build for "${product}".`);

  const liveConfig = join(repoRoot, "harness.config.toml");
  const simConfig = join(repoRoot, "harness.config.sim.toml");
  const saved = existsSync(liveConfig) ? readFileSync(liveConfig) : null;
  writeFileSync(liveConfig, readFileSync(simConfig));

  const started = Date.now();
  try {
    const result = spawnSync(
      process.execPath,
      [
        "../../scripts/tauri.mjs",
        "build",
        "--debug",
        "--no-bundle",
        "--config",
        JSON.stringify({ identifier: SIM_IDENTIFIER[product] }),
      ],
      { cwd: join(repoRoot, appDir), encoding: "utf8", timeout: 20 * 60 * 1000, maxBuffer: 64 * 1024 * 1024 },
    );
    if (result.status !== 0) {
      const tail = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.split(/\r?\n/).slice(-60).join("\n");
      throw new Error(`Building ${product} with the simulation config failed.\n${tail}`);
    }
    const seconds = Math.round((Date.now() - started) / 1000);
    if (!quiet) console.log(`  built ${product} (${seconds}s)`);
    return desktopExe(product);
  } finally {
    if (saved !== null) writeFileSync(liveConfig, saved);
  }
}
export const MOBILE_APK = join(
  repoRoot,
  "apps/mobile/src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk",
);

/**
 * The environment an Android build needs on this machine: the NDK's sysroot
 * and clang resource headers for bindgen (rquickjs-sys generates its bindings
 * for Android at build time), and a libclang found via LIBCLANG_PATH or the
 * copy the simulation setup leaves in %LOCALAPPDATA%\hook-sim\libclang.
 */
export function androidBuildEnv(env = { ...process.env }) {
  if (!env.LIBCLANG_PATH) {
    const local = join(process.env.LOCALAPPDATA ?? "", "hook-sim", "libclang");
    if (existsSync(join(local, "libclang.dll"))) env.LIBCLANG_PATH = local;
  }
  const sdk = env.ANDROID_HOME || env.ANDROID_SDK_ROOT || join(process.env.LOCALAPPDATA ?? "", "Android", "Sdk");
  const ndkRoot = join(sdk, "ndk");
  const ndk = existsSync(ndkRoot) ? readdirSync(ndkRoot).sort().at(-1) : null;
  if (ndk) {
    const prebuilt = process.platform === "win32" ? "windows-x86_64" : `${process.platform}-x86_64`;
    const llvm = join(ndkRoot, ndk, "toolchains", "llvm", "prebuilt", prebuilt);
    const sysroot = join(llvm, "sysroot");
    const clangRoot = join(llvm, "lib", "clang");
    const clangVersion = existsSync(clangRoot) ? readdirSync(clangRoot).sort().at(-1) : null;
    const clangInclude = clangVersion ? join(clangRoot, clangVersion, "include") : null;
    const forward = (value) => value.replaceAll("\\", "/");
    const args = [
      "--target=x86_64-linux-android",
      `--sysroot=${forward(sysroot)}`,
      "-isystem", forward(join(sysroot, "usr", "include")),
      "-isystem", forward(join(sysroot, "usr", "include", "x86_64-linux-android")),
      ...(clangInclude && existsSync(clangInclude) ? ["-isystem", forward(clangInclude)] : []),
    ];
    env.BINDGEN_EXTRA_CLANG_ARGS = args.join(" ");
  }
  return env;
}

/** Build the Android debug APK (x86_64, for the headless emulator) with the simulation config. */
export function buildMobile({ quiet = false } = {}) {
  const liveConfig = join(repoRoot, "harness.config.toml");
  const simConfig = join(repoRoot, "harness.config.sim.toml");
  const saved = existsSync(liveConfig) ? readFileSync(liveConfig) : null;
  writeFileSync(liveConfig, readFileSync(simConfig));
  const started = Date.now();
  try {
    const result = spawnSync(
      process.execPath,
      ["../../scripts/tauri.mjs", "android", "build", "--debug", "--apk", "--target", "x86_64"],
      {
        cwd: join(repoRoot, "apps/mobile"),
        env: androidBuildEnv(),
        encoding: "utf8",
        timeout: 30 * 60 * 1000,
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    if (result.status !== 0) {
      const tail = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.split(/\r?\n/).slice(-60).join("\n");
      throw new Error(`Building the mobile app with the simulation config failed.\n${tail}`);
    }
    if (!existsSync(MOBILE_APK)) throw new Error(`The Android build finished but ${MOBILE_APK} is missing.`);
    if (!quiet) console.log(`  built mobile (${Math.round((Date.now() - started) / 1000)}s)`);
    return MOBILE_APK;
  } finally {
    if (saved !== null) writeFileSync(liveConfig, saved);
  }
}