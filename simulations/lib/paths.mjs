import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The repository root (simulations/lib/paths.mjs → ../..). */
export const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
/** Where a run leaves its sandbox, video and report. Gitignored. */
export const runsRoot = resolve(repoRoot, "simulations", ".runs");
