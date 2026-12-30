/**
 * Launch a Hook desktop product (built with harness.config.sim.toml) in a
 * throwaway data folder, open to the Chrome DevTools protocol, and attach
 * Playwright to its WebView2.
 */
import { spawn, spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright-core";

async function waitForCdp(port, child, timeout) {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`The app exited before its DevTools port opened (exit ${child.exitCode}).`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return await response.json();
    } catch { /* not listening yet */ }
    if (Date.now() > deadline) throw new Error(`Timed out waiting for the DevTools port ${port}.`);
    await sleep(200);
  }
}

export async function launchDesktop({
  exe,
  dataDir,
  sharedDir,
  homeDir,
  cwd,
  port = 9333,
  env = {},
  timeout = 60_000,
}) {
  const output = [];
  // The provider-import scan looks at these. A simulation must see an empty
  // computer — the person's own keys never appear on the video.
  const inherited = { ...process.env };
  for (const name of [
    "OPENROUTER_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY",
    "DEEPSEEK_API_KEY", "XAI_API_KEY", "GROQ_API_KEY", "MISTRAL_API_KEY", "CEREBRAS_API_KEY",
    "TOGETHER_API_KEY", "FIREWORKS_API_KEY", "MOONSHOT_API_KEY", "KIMI_API_KEY", "ZAI_API_KEY",
    "ZHIPU_API_KEY", "ZHIPUAI_API_KEY", "DASHSCOPE_API_KEY", "OPENCODE_API_KEY", "HF_TOKEN",
    "HUGGINGFACE_API_KEY", "NVIDIA_API_KEY", "MINIMAX_API_KEY", "AI_GATEWAY_API_KEY",
  ]) delete inherited[name];
  const child = spawn(exe, [], {
    cwd: cwd ?? homeDir,
    env: {
      ...inherited,
      ...env,
      // Nothing outside the run folder: the app's own data, the shared account
      // folder, and a home with no other tool's provider credentials in it.
      HOOK_DATA_DIR: dataDir,
      HOOK_SHARED_DIR: sharedDir,
      // An empty home for the provider-import scan (it reads HOOK_SIM_HOME
      // before USERPROFILE): the person's own tools and keys stay off the video.
      HOOK_SIM_HOME: homeDir,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: [
        process.env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS,
        `--remote-debugging-port=${port}`,
      ].filter(Boolean).join(" "),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => output.push(String(chunk)));
  child.stderr.on("data", (chunk) => output.push(String(chunk)));
  const spawnError = new Promise((resolve) => child.once("error", resolve));

  try {
    const errored = await Promise.race([spawnError, sleep(50).then(() => null)]);
    if (errored) throw new Error(`Could not start ${exe}: ${errored.message}`);
    await waitForCdp(port, child, timeout);
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const context = browser.contexts()[0];
    // The page target can lag the browser endpoint by a moment.
    let page;
    const deadline = Date.now() + 20_000;
    while (!page && Date.now() < deadline) {
      page = context?.pages()?.[0];
      if (!page) await sleep(150);
    }
    if (!page) throw new Error("The app's window did not expose a page over DevTools.");

    return {
      page,
      browser,
      context,
      child,
      output,
      async close() {
        try { await browser.close(); } catch { /* the process may already be gone */ }
        if (child.exitCode === null) {
          child.kill();
          for (let i = 0; i < 30 && child.exitCode === null; i++) await sleep(100);
        }
        if (child.exitCode === null && process.platform === "win32") {
          spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
        }
      },
    };
  } catch (error) {
    if (child.exitCode === null) {
      if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
      else child.kill();
    }
    throw new Error(`${error.message}\n--- app output ---\n${output.join("").slice(-4000)}`);
  }
}