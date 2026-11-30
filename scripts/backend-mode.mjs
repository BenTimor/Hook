import { spawn } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const configPath = join(root, "harness.config.toml");
const productionPath = join(root, "harness.config.production.toml");
const apiBase = (process.env.HOOK_LOCAL_API || "http://127.0.0.1:5174").replace(/\/+$/, "");
const providerBase = apiBase.endsWith("/api/v1") ? apiBase : `${apiBase}/api/v1`;
const token = process.env.HOOK_LOCAL_TOKEN || "hk_local_dev_0123456789abcdef";

const [mode, product, command, ...commandArgs] = process.argv.slice(2);

if (!["local", "production"].includes(mode) || !["chat", "workspace"].includes(product) || !command) {
  console.error("Usage: node scripts/backend-mode.mjs <local|production> <chat|workspace> <command> [...args]");
  process.exit(2);
}

function section(text, name) {
  const match = new RegExp(`^\\[${name}\\]\\s*$`, "m").exec(text);
  if (!match) return null;
  const start = match.index + match[0].length;
  const next = text.slice(start).search(/^\[/m);
  return { start, end: next === -1 ? text.length : start + next };
}

function setKey(text, sectionName, key, value) {
  const found = section(text, sectionName);
  const line = `${key} = ${JSON.stringify(value)}`;
  if (!found) return `${text.trimEnd()}\n\n[${sectionName}]\n${line}\n`;

  const body = text.slice(found.start, found.end);
  const pattern = new RegExp(`^${key}\\s*=.*$`, "m");
  const next = pattern.test(body)
    ? body.replace(pattern, () => line)
    : `${body.trimEnd()}\n${line}\n`;
  return `${text.slice(0, found.start)}${next}${text.slice(found.end)}`;
}

function isLocal(text) {
  const found = section(text, "auth");
  if (!found) return false;
  const auth = text.slice(found.start, found.end);
  const base = /^base_url\s*=\s*"([^"]+)"/m.exec(auth)?.[1] || "";
  return /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/?$/.test(base) && /^required\s*=\s*false\s*$/m.test(auth);
}

function localConfig(production) {
  let text = production;
  text = setKey(text, "provider", "base_url", providerBase);
  text = setKey(text, "provider", "api_key", token);
  text = setKey(text, "auth", "base_url", apiBase);
  text = setKey(text, "auth", "required", false);
  return text;
}

if (!existsSync(configPath)) {
  const seed = join(root, "harness.config.ci.toml");
  if (!existsSync(seed)) {
    console.error("Missing harness.config.toml and harness.config.ci.toml. Restore a production config first.");
    process.exit(1);
  }
  copyFileSync(seed, configPath);
}

const current = readFileSync(configPath, "utf8");

if (mode === "local") {
  if (isLocal(current)) {
    if (!existsSync(productionPath)) {
      console.warn(`No ${productionPath} yet; the next production run will need a production config.`);
    }
    writeFileSync(configPath, localConfig(current));
  } else {
    copyFileSync(configPath, productionPath);
    writeFileSync(configPath, localConfig(current));
  }
} else if (existsSync(productionPath)) {
  const production = readFileSync(productionPath, "utf8");
  if (isLocal(production)) {
    console.error(`The saved production config is local. Restore harness.config.toml, then run this again.`);
    process.exit(1);
  }
  writeFileSync(configPath, production);
} else if (isLocal(current)) {
  console.error(`No production config is saved. Restore harness.config.toml, then run this again.`);
  process.exit(1);
}

const env = { ...process.env };
if (mode === "local") {
  env.HOOK_DATA_DIR = process.env.HOOK_DATA_DIR || join(tmpdir(), `hook-local-${product}`);
  console.log(`Using the local backend at ${apiBase}`);
  console.log(`App data: ${env.HOOK_DATA_DIR}`);
} else {
  delete env.HOOK_DATA_DIR;
  console.log("Using the production backend");
}

const child = spawn(command, commandArgs, {
  cwd: resolve(root),
  env,
  stdio: "inherit",
  shell: process.platform === "win32",
});

child.on("error", (error) => {
  console.error(error.message);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
