/**
 * Hook on a phone: the Android emulator, the debug APK built with the
 * simulation config, and Playwright attached to the app's WebView.
 *
 * The app is put on the device fresh (`pm clear`), the account and model
 * services on 127.0.0.1 are reachable through `adb reverse`, and the WebView's
 * DevTools socket is forwarded so the same Playwright page API (and the same
 * screencast recorder) drives the phone as the desktop products.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright-core";
import { repoRoot } from "./paths.mjs";

export const PACKAGE = "app.hook.mobile";
export const ACTIVITY = `${PACKAGE}/.MainActivity`;
export const APK_PATH = join(
  repoRoot,
  "apps/mobile/src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk",
);
export const AVD_NAME = "hook-sim";

const SDK = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || join(process.env.LOCALAPPDATA ?? "", "Android", "Sdk");
const ADB = existsSync(join(SDK, "platform-tools", process.platform === "win32" ? "adb.exe" : "adb"))
  ? join(SDK, "platform-tools", process.platform === "win32" ? "adb.exe" : "adb")
  : "adb";

export function adb(serial, args, options = {}) {
  return execFileSync(ADB, ["-s", serial, ...args], { encoding: "utf8", ...options });
}

function devices() {
  let out = "";
  try { out = execFileSync(ADB, ["devices"], { encoding: "utf8" }); } catch { return []; }
  return out
    .split(/\r?\n/)
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts.length >= 2)
    .map(([serial, state]) => ({ serial, state }));
}

/** Write an AVD pointing at an installed system image if the emulator has none yet. */
function ensureAvd() {
  const avdHome = join(process.env.USERPROFILE ?? homedir(), ".android", "avd");
  if (existsSync(join(avdHome, `${AVD_NAME}.ini`))) return AVD_NAME;

  const candidates = [
    "system-images/android-36/google_apis_playstore/x86_64",
    "system-images/android-37.0/google_apis_playstore_ps16k/x86_64",
    "system-images/android-36.1/google_apis_playstore/x86_64",
    "system-images/android-36/google_apis/x86_64",
  ];
  const image = candidates.find((candidate) => existsSync(join(SDK, candidate)));
  if (!image) throw new Error("No Android system image (x86_64, API 36+) found under the Android SDK.");

  const avdDir = join(avdHome, `${AVD_NAME}.avd`);
  const ini = `avd.ini.encoding=UTF-8
path=${avdDir}
path.rel=avd\\${AVD_NAME}.avd
target=android-36
avd.id=${AVD_NAME}
avd.name=${AVD_NAME}
`;
  const config = `AvdId=${AVD_NAME}
PlayStore.enabled=true
abi.type=x86_64
avd.ini.displayname=${AVD_NAME}
avd.ini.encoding=UTF-8
disk.dataPartition.size=6G
fastboot.forceColdBoot=no
fastboot.forceFastBoot=yes
hw.accelerometer=yes
hw.audioInput=yes
hw.battery=yes
hw.camera.back=virtualscene
hw.camera.front=emulated
hw.cpu.arch=x86_64
hw.cpu.ncore=4
hw.dPad=no
hw.device.manufacturer=Google
hw.device.name=pixel_6
hw.gps=yes
hw.gpu.enabled=yes
hw.gpu.mode=auto
hw.initialOrientation=portrait
hw.keyboard=yes
hw.lcd.density=420
hw.lcd.height=2400
hw.lcd.width=1080
hw.mainKeys=no
hw.ramSize=2048
hw.sdCard=yes
hw.sensors.orientation=yes
hw.sensors.proximity=yes
hw.trackBall=no
image.sysdir.1=${image}/
runtime.network.latency=none
runtime.network.speed=full
showDeviceFrame=no
skin.dynamic=yes
skin.name=1080x2400
skin.path=_no_skin
tag.display=Google Play
tag.id=google_apis_playstore
vm.heapSize=256
`;
  mkdirSync(avdDir, { recursive: true });
  writeFileSync(join(avdHome, `${AVD_NAME}.ini`), ini);
  writeFileSync(join(avdDir, "config.ini"), config);
  return AVD_NAME;
}

/**
 * An emulator that is already running is reused; otherwise one is booted
 * (and stopped again when the run ends).
 */
export async function ensureEmulator({ log = () => {} } = {}) {
  const forced = process.env.HOOK_SIM_ANDROID_SERIAL;
  if (forced) return { serial: forced, started: null };
  const running = devices().find((device) => device.serial.startsWith("emulator-") && device.state === "device");
  if (running) return { serial: running.serial, started: null };

  ensureAvd();
  const emulator = join(SDK, "emulator", process.platform === "win32" ? "emulator.exe" : "emulator");
  log("  starting the Android emulator…");
  const child = spawn(
    emulator,
    ["-avd", AVD_NAME, "-no-window", "-no-audio", "-no-boot-anim", "-gpu", "swiftshader_indirect", "-no-snapshot", "-no-snapshot-save"],
    { stdio: "ignore" },
  );
  child.on("error", () => {});

  const deadline = Date.now() + 240_000;
  let serial = null;
  while (Date.now() < deadline) {
    const found = devices().find((device) => device.serial.startsWith("emulator-"));
    if (found) {
      serial = found.serial;
      if (found.state === "device") {
        try {
          if (adb(serial, ["shell", "getprop", "sys.boot_completed"]).trim() === "1") break;
        } catch { /* not up yet */ }
      }
    }
    await sleep(1500);
  }
  if (!serial) throw new Error("The Android emulator did not start.");
  return {
    serial,
    started: child,
    async stop() {
      try { adb(serial, ["emu", "kill"]); } catch { /* already gone */ }
      await sleep(1500);
      try { if (child.exitCode === null) child.kill(); } catch { /* ignore */ }
    },
  };
}

export async function launchMobile({ scenario, dirs, log = console.log }) {
  if (!existsSync(APK_PATH)) throw new Error(`No simulation APK at ${APK_PATH}; run the mobile build first.`);
  const device = await ensureEmulator({ log });
  const serial = device.serial;
  const port = scenario.cdpPort ?? 9333;

  log(`  installing on ${serial}`);
  adb(serial, ["install", "-r", "-t", APK_PATH], { timeout: 600_000 });
  adb(serial, ["shell", "pm", "clear", PACKAGE]);
  // The app's compiled-in services are on the host's loopback.
  adb(serial, ["reverse", "tcp:5174", "tcp:5174"]);
  adb(serial, ["reverse", "tcp:8787", "tcp:8787"]);
  adb(serial, ["shell", "am", "start", "-n", ACTIVITY]);

  // The DevTools socket is named after the app's process id.
  let socket = null;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && !socket) {
    try {
      const unix = adb(serial, ["shell", "cat", "/proc/net/unix"]);
      socket = unix
        .split(/\r?\n/)
        .map((line) => line.trim().split(/\s+/).pop())
        .find((name) => name.includes("webview_devtools_remote"));
    } catch { /* app not up yet */ }
    if (!socket) await sleep(500);
  }
  if (!socket) throw new Error("The app's WebView never exposed its DevTools socket.");
  adb(serial, ["forward", `tcp:${port}`, `localabstract:${socket.replace(/^@/, "")}`]);

  let version = null;
  for (let i = 0; i < 60 && !version; i++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) version = await response.json();
    } catch { /* not listening yet */ }
    if (!version) await sleep(250);
  }
  if (!version) throw new Error("The forwarded WebView DevTools port never answered.");

  // noDefaults: Android WebView does not implement the browser-level context
  // management Playwright otherwise applies to the default context.
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { noDefaults: true, isLocal: true });
  const context = browser.contexts()[0];
  let page;
  const pageDeadline = Date.now() + 20_000;
  while (!page && Date.now() < pageDeadline) {
    page = context?.pages()?.[0];
    if (!page) await sleep(150);
  }
  if (!page) throw new Error("The app's WebView did not expose a page over DevTools.");

  return {
    page,
    serial,
    device,
    async close() {
      try { await browser.close(); } catch { /* the WebView may already be gone */ }
      try { adb(serial, ["shell", "am", "force-stop", PACKAGE]); } catch { /* ignore */ }
      try { adb(serial, ["forward", "--remove", `tcp:${port}`]); } catch { /* ignore */ }
      if (device.started) await device.stop();
    },
  };
}