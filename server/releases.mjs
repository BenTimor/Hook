import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";

/**
 * The published version index: what the website and Hook itself read to learn
 * which versions exist, the floor, and what the Microsoft Store offers.
 *
 *   DOWNLOAD_DIR/
 *     releases.json                 the index (written last, swapped atomically)
 *     Hook-0.2.0-setup.exe          the installer the index names
 *     Hook-setup.exe, latest.json   legacy single-slot layout (read-only fallback)
 *
 * The service serves an installer from here for the one-line install command
 * on the website (GET /api/download/windows), which runs before anyone has an
 * account: Hook works without one. The index is the only thing that decides
 * which bytes exist, because an entry only counts while the build it names is
 * present — that is what stops the index from advertising a version that was
 * never published.
 *
 * Publishing a release never removes or overwrites the version the index
 * currently names: the new executable is uploaded under its own name first,
 * and only then does the index start pointing at it.
 */
export const RELEASE_FILE = "Hook-setup.exe";
export const RELEASE_MANIFEST = "latest.json";
export const RELEASE_INDEX = "releases.json";

/**
 * Each product publishes its own immutable index next to the chat app's.
 * The chat app keeps the historical file name because installed clients build
 * the URL themselves; a new product must never need a client update to find
 * its own slot.
 */
export const PRODUCT_INDEX = {
  chat: RELEASE_INDEX,
  workspace: "releases.workspace.json",
  browser: "releases.browser.json",
};

export function productIndexName(product = "chat") {
  return PRODUCT_INDEX[product] ?? null;
}
export const RELEASE_CONFIG = "release.config.json";

export function releaseDir(env) {
  return resolve(env.DOWNLOAD_DIR || "data/releases");
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** `1.2.3`, `v1.2.3`, `1.2.3-beta.1`: enough ordering for release slots. */
export function parseVersion(value) {
  if (typeof value !== "string") return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
    value.trim(),
  );
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
  };
}

export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return 0;
  for (const key of ["major", "minor", "patch"]) {
    if (left[key] !== right[key]) return left[key] - right[key];
  }
  // A prerelease sorts before the same version without one.
  if (left.prerelease === right.prerelease) return 0;
  if (left.prerelease === null) return 1;
  if (right.prerelease === null) return -1;
  return left.prerelease.localeCompare(right.prerelease);
}

function installerPath(dir, file) {
  // Version slots are looked up in the index, never built from user input; a
  // stray separator or traversal in a hand-edited index must still not escape.
  if (typeof file !== "string" || basename(file) !== file) return null;
  const path = join(dir, file);
  return existsSync(path) ? path : null;
}

function normalizeRelease(dir, version, entry) {
  if (!entry || typeof entry !== "object") return null;
  const file = installerPath(dir, entry.file);
  if (!file) return null;
  let size = Number.isSafeInteger(entry.size) ? entry.size : null;
  if (size === null) {
    try {
      size = statSync(file).size;
    } catch {
      return null;
    }
  }
  return {
    version,
    file: entry.file,
    size,
    sha256: typeof entry.sha256 === "string" ? entry.sha256 : null,
    commit: typeof entry.commit === "string" ? entry.commit : null,
    builtAt: typeof entry.builtAt === "string" ? entry.builtAt : null,
    notes: typeof entry.notes === "string" ? entry.notes : null,
    sourceHash: typeof entry.sourceHash === "string" ? entry.sourceHash : null,
  };
}

function legacyRelease(env) {
  const dir = releaseDir(env);
  const file = join(dir, RELEASE_FILE);
  if (!existsSync(file)) return null;
  let size = null;
  try {
    const stat = statSync(file);
    if (stat.isFile()) size = stat.size;
  } catch {
    return null;
  }
  const manifest = readJson(join(dir, RELEASE_MANIFEST)) ?? {};
  return {
    version: typeof manifest.version === "string" ? manifest.version : "0.0.0",
    file: RELEASE_FILE,
    size: Number.isSafeInteger(manifest.size) ? manifest.size : size,
    sha256: typeof manifest.sha256 === "string" ? manifest.sha256 : null,
    commit: typeof manifest.commit === "string" ? manifest.commit : null,
    builtAt: typeof manifest.builtAt === "string" ? manifest.builtAt : null,
    notes: typeof manifest.notes === "string" ? manifest.notes : null,
    sourceHash: typeof manifest.sourceHash === "string" ? manifest.sourceHash : null,
  };
}

function readConfig(env) {
  return readJson(resolve(env.RELEASE_CONFIG || RELEASE_CONFIG)) ?? {};
}

function productConfig(allConfig, product) {
  return product === "chat"
    ? allConfig
    : (allConfig.products?.[product] ?? {});
}

function readMinimum(config, latest) {
  const configured =
    typeof config.minimumVersion === "string" ? config.minimumVersion : null;
  if (!configured || !parseVersion(configured)) return "0.0.0";
  // Never force a version that cannot be downloaded: if the minimum is ahead of
  // the newest build (or ahead of every build), the newest build is the floor.
  if (latest && compareVersions(configured, latest.version) > 0) return latest.version;
  return configured;
}

/**
 * The Store channel moves on its own schedule: a direct build can ship days
 * before Microsoft certifies the same version. Store builds only see updates
 * once `store.latest` names a version that is actually live in the Store.
 */
function readStore(config) {
  const storeConfig =
    config.store && typeof config.store === "object" ? config.store : {};
  const latest =
    typeof storeConfig.latest === "string" && parseVersion(storeConfig.latest)
      ? storeConfig.latest
      : null;
  if (!latest) return { latest: null, minimum: null };

  let minimum =
    typeof storeConfig.minimumVersion === "string" &&
    parseVersion(storeConfig.minimumVersion)
      ? storeConfig.minimumVersion
      : "0.0.0";
  // Same rule as the direct channel: never force a version the Store does not
  // have. Raising the Store floor past its newest release falls back to it.
  if (compareVersions(minimum, latest) > 0) minimum = latest;
  return { latest, minimum };
}

/**
 * The Microsoft Store listing a product installs from, or null when it has
 * none. The id is not a secret — the Store app needs it as a query parameter —
 * and the listing is whitelisted, so opening it is not what grants access:
 * Microsoft checks the account there. The website links it from the landing
 * hero and never links an installer.
 */
export function storeListing(env, product = "chat") {
  const config = productConfig(readConfig(env), product);
  const store =
    config.store && typeof config.store === "object" ? config.store : {};
  const productId =
    typeof store.productId === "string" ? store.productId.trim() : "";
  if (!productId) return null;
  return {
    productId,
    url: `ms-windows-store://pdp/?productid=${encodeURIComponent(productId)}`,
  };
}

/**
 * Everything the website and the desktop updater need, and nothing secret.
 *
 * `latest` and `releases` describe which versions were published; `minimum` is
 * the oldest version allowed to keep working, and comes from the committed
 * `release.config.json` so it can be raised without rebuilding the app. Neither
 * carries a URL: the bytes come from the Microsoft Store.
 */
export function releaseIndex(env, product = "chat") {
  const dir = releaseDir(env);
  const config = productConfig(readConfig(env), product);
  const index = readJson(join(dir, productIndexName(product) ?? RELEASE_INDEX));

  let releases = [];
  if (index && index.releases && typeof index.releases === "object") {
    releases = Object.entries(index.releases)
      .map(([version, entry]) => normalizeRelease(dir, version, entry))
      .filter(Boolean)
      .sort((a, b) => compareVersions(b.version, a.version));
  }
  if (releases.length === 0 && product === "chat") {
    const legacy = legacyRelease(env);
    if (legacy) releases = [legacy];
  }

  // The explicit `latest` wins when it still resolves; otherwise the highest
  // version that actually has a file on disk does.
  const declared =
    index && typeof index.latest === "string"
      ? releases.find((release) => release.version === index.latest)
      : null;
  const latest = declared ?? releases[0] ?? null;
  if (latest) {
    // Keep the array consistent with the advertised latest.
    releases = [latest, ...releases.filter((release) => release !== latest)];
  }

  return {
    latest: latest?.version ?? null,
    minimum: readMinimum(config, latest),
    store: readStore(config),
    updatedAt:
      index && typeof index.updatedAt === "string"
        ? index.updatedAt
        : (latest?.builtAt ?? null),
    releases,
  };
}

/**
 * Resolve a downloadable installer. `version` is matched against the index
 * (never turned into a path), so an unknown or malformed value simply misses.
 * A product with no published index has nothing to serve; the chat app is the
 * one exception, and its historical single-slot layout still answers.
 */
export function releaseFile(env, version = null, product = "chat") {
  if (!productIndexName(product)) return null;
  const index = releaseIndex(env, product);
  const entry = version
    ? index.releases.find((release) => release.version === version)
    : index.releases[0];
  if (!entry) return null;
  return installerPath(releaseDir(env), entry.file);
}

/**
 * The public version history: what the website, the install script and the
 * desktop updater read.
 *
 * No installer URL travels in it: the one-line install command builds that URL
 * from the version it names (`/api/download/windows?version=`). Windows
 * installs and updates through the Microsoft Store once a build has one, so
 * the server publishes versions, the floor and the Store listing.
 */
export function publicReleaseInfo(env, product = "chat") {
  const name = productIndexName(product);
  if (!name) return null;
  // A product that has never shipped has no index: answer 404 rather than an
  // empty release list that would look like "no update available". The chat app
  // is the exception: its historical single-slot layout has no releases.json and
  // still has to answer.
  if (product !== "chat" && !existsSync(join(releaseDir(env), name))) return null;
  const index = releaseIndex(env, product);
  return {
    latest: index.latest,
    minimum: index.minimum,
    // The Microsoft Store channel has its own latest/floor because Store
    // certification lags behind direct builds.
    store: index.store,
    updatedAt: index.updatedAt,
    releases: index.releases.map((release) => ({
      version: release.version,
      // The release tooling merges the published history back into a new
      // index; without the file name it cannot keep old installers.
      file: release.file,
      size: release.size,
      sha256: release.sha256,
      commit: release.commit,
      builtAt: release.builtAt,
      notes: release.notes,
      sourceHash: release.sourceHash,
    })),
  };
}
