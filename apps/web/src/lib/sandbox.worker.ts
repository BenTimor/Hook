/**
 * The page that runs a script.
 *
 * This file exists so Vite owns the worker: `sandboxWorker()` creates it with
 * `new Worker(new URL("./sandbox.worker.ts", import.meta.url))`, which the build
 * resolves, fingerprints and emits. Everything below is `@hook/sandbox`'s.
 */
import "@hook/sandbox/worker";
