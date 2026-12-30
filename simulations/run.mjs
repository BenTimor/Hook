#!/usr/bin/env node
/**
 * `pnpm sim <name>` — run one product simulation, record the video, write the
 * report.
 *
 *   pnpm sim              list the scenarios
 *   pnpm sim chat-desktop run one (builds the sim build first)
 *   pnpm sim chat-desktop --no-build   reuse the binary already built
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runScenario } from "./lib/runner.mjs";

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((arg) => arg.startsWith("--")));
const name = argv.find((arg) => !arg.startsWith("--"));

const scenariosDir = join(import.meta.dirname, "scenarios");
const files = readdirSync(scenariosDir).filter((file) => file.endsWith(".mjs")).sort();
const scenarios = [];
for (const file of files) {
  const module = await import(pathToFileURL(join(scenariosDir, file)).href);
  if (module.default?.name) scenarios.push(module.default);
}

if (flags.has("--help") || flags.has("-h")) {
  console.log("Usage: pnpm sim <name> [--no-build]");
  console.log("       pnpm sim            # list scenarios");
  process.exit(0);
}

if (!name) {
  console.log("Simulations:");
  for (const scenario of scenarios) {
    console.log(`  ${scenario.name.padEnd(22)} ${scenario.title}`);
  }
  console.log("\nRun one with: pnpm sim <name>");
  process.exit(0);
}

const scenario = scenarios.find((entry) => entry.name === name);
if (!scenario) {
  console.error(`No simulation named "${name}". Run "pnpm sim" to list them.`);
  process.exit(2);
}

const result = await runScenario(scenario, { skipBuild: flags.has("--no-build") });
process.exit(result.ok ? 0 : 1);
