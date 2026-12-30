/**
 * The simulation runner.
 *
 * One run: a throwaway sandbox (data, shared folder, home), the real account
 * API on 127.0.0.1:5174 with a seeded account, the scripted model provider on
 * 127.0.0.1:8787, the product itself launched against them, Playwright attached
 * over the DevTools protocol, the scenario's steps — with every step a chapter
 * in the recorded video — and a report beside the video when it ends.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { repoRoot, runsRoot } from "./paths.mjs";
import { buildDesktop, buildMobile, desktopExe } from "./build.mjs";
import { startAccountService, SIM_ACCOUNT } from "./account.mjs";
import { startModelServer } from "./model.mjs";
import { launchDesktop } from "./desktop.mjs";

const VIDEO_SIZE = {
  chat: { width: 1120, height: 744 },
  workspace: { width: 1280, height: 820 },
  mobile: { width: 1080, height: 2400 },
};

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
}

function htmlEscape(value) {
  return String(value).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

function reportHtml(report, videoName) {
  const steps = report.steps
    .map(
      (step) => `<li class="${step.ok ? "ok" : "bad"}"><span class="n">${step.index}</span> ${htmlEscape(step.title)} <em>${(step.ms / 1000).toFixed(1)}s</em>${step.error ? `<pre>${htmlEscape(step.error)}</pre>` : ""}</li>`,
    )
    .join("\n");
  return `<!doctype html>
<meta charset="utf-8">
<title>${htmlEscape(report.title)}</title>
<style>
  body { margin: 0; padding: 24px 32px; font: 15px/1.45 system-ui, sans-serif; background: #f5efe5; color: #24211c; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  p.meta { margin: 0 0 18px; color: #6b6457; }
  .layout { display: flex; gap: 28px; align-items: flex-start; flex-wrap: wrap; }
  video { width: min(860px, 100%); border-radius: 10px; box-shadow: 0 6px 30px #0002; background: #000; }
  ol { list-style: none; padding: 0; margin: 0; max-width: 360px; }
  li { padding: 7px 0; border-bottom: 1px solid #dcd4c4; }
  li .n { display: inline-block; width: 22px; color: #8a8272; }
  li em { color: #8a8272; font-style: normal; float: right; }
  li.bad { color: #9a2b1c; }
  li pre { white-space: pre-wrap; font-size: 12px; margin: 6px 0 0; }
  .result { font-weight: 600; }
</style>
<h1>${htmlEscape(report.title)}</h1>
<p class="meta"><span class="result">${report.ok ? "Passed" : "Failed"}</span> · ${(report.durationMs / 1000).toFixed(0)}s · ${htmlEscape(report.product)} · ${htmlEscape(report.finishedAt)}</p>
<div class="layout">
  <video controls autoplay muted src="${videoName}"></video>
  <ol>${steps}</ol>
</div>`;
}

/**
 * @param scenario the module's default export:
 *   { name, title, product, video?, model?, account?, run(s) }
 * @param options { skipBuild?: boolean }
 */
export async function runScenario(scenario, options = {}) {
  const startedAt = Date.now();
  const runDir = join(runsRoot, scenario.name);
  rmSync(runDir, { recursive: true, force: true });
  const dirs = {
    root: runDir,
    data: join(runDir, "data"),
    shared: join(runDir, "shared"),
    home: join(runDir, "home"),
    account: join(runDir, "account"),
    out: join(runDir, "out"),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });

  const steps = [];
  const consoleLog = [];
  let account = null;
  let model = null;
  let app = null;
  let page = null;
  let failure = null;

  const s = {
    scenario,
    dirs,
    account,
    model,
    page: null,
    /** Pause so the recording keeps a human pace. */
    pause: (ms) => (page ? page.waitForTimeout(ms) : Promise.resolve()),
    /**
     * One chapter of the run: a title card in the video, then the work.
     * Anything thrown fails the run and keeps the video + a screenshot.
     */
    async step(title, fn) {
      const index = steps.length + 1;
      const started = Date.now();
      console.log(`\n  ▸ ${index}. ${title}`);
      try {
        if (page?.screencast) {
          await page.screencast.showChapter(title, { duration: 1300 }).catch(() => {});
          await page.waitForTimeout(1200);
        }
        const value = await fn();
        steps.push({ index, title, ok: true, ms: Date.now() - started });
        return value;
      } catch (error) {
        steps.push({ index, title, ok: false, ms: Date.now() - started, error: error?.message ?? String(error) });
        throw error;
      }
    },
  };

  try {
    console.log(`\n▶ ${scenario.name} — ${scenario.title}`);

    if (!options.skipBuild) {
      if (scenario.product === "chat" || scenario.product === "workspace") {
        console.log("  building…");
        buildDesktop(scenario.product);
      } else if (scenario.product === "mobile") {
        console.log("  building…");
        buildMobile();
      }
    }

    if (scenario.model !== false) {
      model = await startModelServer({ model: scenario.model ?? {} });
      s.model = model;
    }
    account = await startAccountService({ dir: dirs.account, account: scenario.account ?? SIM_ACCOUNT });
    s.account = account;

    if (scenario.product === "chat" || scenario.product === "workspace") {
      mkdirSync(join(dirs.data, scenario.product), { recursive: true });
      app = await launchDesktop({
        exe: desktopExe(scenario.product),
        dataDir: join(dirs.data, scenario.product),
        sharedDir: dirs.shared,
        homeDir: dirs.home,
        cwd: dirs.root,
        port: scenario.cdpPort ?? 9333,
        env: { HOOK_SIM_NO_OPEN: "1", ...(scenario.env ?? {}) },
        timeout: scenario.timeout ?? 60_000,
      });
      page = app.page;
    } else if (scenario.product === "mobile") {
      const { launchMobile } = await import("./mobile.mjs");
      app = await launchMobile({ scenario, dirs, account, log: (line) => console.log(line) });
      page = app.page;
    } else {
      throw new Error(`Unknown product "${scenario.product}".`);
    }
    s.page = page;
    s.app = app;

    page.on("console", (message) => {
      if (message.type() === "error" || message.type() === "warning") consoleLog.push(`[${message.type()}] ${message.text()}`);
    });
    page.on("pageerror", (error) => consoleLog.push(`[pageerror] ${error.message}`));

    const videoPath = join(dirs.out, "video.webm");
    await page.screencast.start({
      path: videoPath,
      size: scenario.video ?? VIDEO_SIZE[scenario.product],
      fps: 25,
    });
    if (scenario.actions !== false) {
      // Highlight the target and animate the pointer; the technical locator
      // title Playwright would print is hidden — the chapter card says what
      // the step is doing.
      await page.screencast.showActions({
        cursor: "pointer",
        duration: 900,
        style: {
          point: "width: 10px; height: 10px; border-radius: 50%; background: rgba(46, 160, 100, .95); box-shadow: 0 0 0 5px rgba(46, 160, 100, .25)",
          highlight: "outline: 2px solid rgba(46, 160, 100, .8); background: rgba(46, 160, 100, .10); border-radius: 8px",
          title: "display: none",
        },
      }).catch(() => {});
    }

    await scenario.run(s);
  } catch (error) {
    failure = error;
  } finally {
    if (page) {
      if (failure) {
        try { await page.screenshot({ path: join(dirs.out, "failure.png") }); } catch { /* window may be gone */ }
      }
      try { await page.screencast.stop(); } catch { /* never started */ }
    }
    if (app) { try { await app.close(); } catch { /* already gone */ } }
    if (model) { try { await model.close(); } catch { /* already closed */ } }
    if (account) { try { await account.close(); } catch { /* already closed */ } }
  }

  const finishedAt = new Date().toISOString();
  const ok = !failure;
  const report = {
    name: scenario.name,
    title: scenario.title,
    product: scenario.product,
    ok,
    startedAt: new Date(startedAt).toISOString(),
    finishedAt,
    durationMs: Date.now() - startedAt,
    steps,
    error: failure ? (failure.stack ?? failure.message ?? String(failure)) : null,
    modelRequests: model?.requests?.length ?? 0,
    video: "video.webm",
  };
  writeFileSync(join(dirs.out, "report.json"), JSON.stringify(report, null, 2));
  writeFileSync(join(dirs.out, "report.html"), reportHtml(report, "video.webm"));
  if (consoleLog.length) writeFileSync(join(dirs.out, "console.log"), consoleLog.join("\n") + "\n");

  const rel = (path) => relative(repoRoot, path).replaceAll("\\", "/");
  if (ok) {
    console.log(`\n✓ ${scenario.name} passed in ${(report.durationMs / 1000).toFixed(0)}s`);
  } else {
    console.log(`\n✗ ${scenario.name} failed after ${(report.durationMs / 1000).toFixed(0)}s`);
    console.log(`\n${failure?.stack ?? failure}\n`);
  }
  console.log(`  video   ${rel(join(dirs.out, "video.webm"))}`);
  console.log(`  report  ${rel(join(dirs.out, "report.html"))}`);
  if (failure) {
    const failed = steps.filter((step) => !step.ok).at(-1);
    if (failed) console.log(`  step    ${failed.index}. ${failed.title}`);
    console.log(`  page    ${rel(join(dirs.out, "failure.png"))}`);
  }
  return { ok, report, dirs };
}