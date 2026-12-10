#!/usr/bin/env node
/**
 * Merge a freshly built manifest into the published release index.
 *
 *   node scripts/merge-release-index.mjs \
 *     --manifest release/latest.json \
 *     --out release/releases.json \
 *     --server https://hookcode.io \
 *     --keep 5 [--product workspace]
 *
 * The index is written last and swapped atomically on the server, so the
 * version users are downloading right now stays available until the new one
 * is complete. Older versions stay in the index (and on disk) for rollbacks.
 */
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { compareVersions } from "../server/releases.mjs";
import { productFromArgs } from "./products.mjs";

/**
 * Pure merge: the new build becomes `latest`, older entries are kept (newest
 * first) up to `keep`, and the result matches what `server/releases.mjs` reads.
 */
function installerName(release) {
  if (typeof release.file === "string") return release.file;
  // An index published before Hook became Store-only omitted `file` and carried
  // the installer route in `url` instead. The legacy slot has no version in its
  // URL; everything else is named after its version.
  if (typeof release.url !== "string" || !release.url.includes("version=")) {
    return "Hook-setup.exe";
  }
  return `Hook-${release.version}-setup.exe`;
}

export function mergeReleaseIndex(published, manifest, keep = 5) {
  const releases = {};
  for (const release of published) {
    if (!release?.version) continue;
    // Built field by field so an entry carried over from an older index cannot
    // keep the `url` that named the removed download route.
    releases[release.version] = {
      file: installerName(release),
      size: release.size,
      sha256: release.sha256,
      builtAt: release.builtAt,
      commit: release.commit ?? null,
      notes: release.notes ?? null,
      sourceHash: release.sourceHash ?? null,
    };
  }
  releases[manifest.version] = {
    file: manifest.file,
    size: manifest.size,
    sha256: manifest.sha256,
    builtAt: manifest.builtAt,
    commit: manifest.commit ?? null,
    notes: manifest.notes ?? null,
    sourceHash: manifest.sourceHash ?? null,
  };

  const versions = Object.keys(releases).sort((a, b) => compareVersions(b, a));
  for (const version of versions.slice(Math.max(1, keep))) delete releases[version];

  return {
    latest: manifest.version,
    updatedAt: manifest.builtAt,
    releases,
  };
}

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    if (!argv[index].startsWith("--")) continue;
    const key = argv[index].slice(2);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      args[key] = true;
    } else {
      args[key] = value;
      index += 1;
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const manifestPath = args.manifest;
  const outPath = args.out;
  const server = (args.server || "https://hookcode.io").replace(/\/+$/, "");
  const keep = Number(args.keep || 5);
  const product = productFromArgs(process.argv.slice(2));
  const indexPath =
    product.id === "chat" ? "/api/releases" : `/api/releases/${product.id}`;
  if (!manifestPath || !outPath) {
    console.error(
      "usage: node scripts/merge-release-index.mjs --manifest <file> --out <file> [--server url] [--keep 5] [--product id]",
    );
    process.exit(1);
  }

  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  if (!manifest.version || !manifest.file || !manifest.sha256) {
    throw new Error(`${manifestPath} is missing version, file or sha256`);
  }

  let published = [];
  try {
    const response = await fetch(`${server}${indexPath}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 404) {
      // Older deployments predate /api/releases; the first versioned publish
      // still has to work before the website catches up.
      console.warn(
        `warning: ${server}${indexPath} does not exist yet; starting a fresh index`,
      );
    } else {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      published = (await response.json()).releases ?? [];
    }
  } catch (error) {
    if (!args["allow-empty"]) {
      throw new Error(
        `could not read ${server}${indexPath} (${error.message}); refusing to replace the version history`,
      );
    }
    console.warn(`warning: starting a fresh release index (${error.message})`);
  }

  const index = mergeReleaseIndex(published, manifest, keep);
  await writeFile(outPath, `${JSON.stringify(index, null, 2)}\n`);
  console.log(
    `release index: ${Object.keys(index.releases).length} version(s), latest ${index.latest}`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`::error::${error instanceof Error ? error.message : error}`);
    process.exit(1);
  });
}
