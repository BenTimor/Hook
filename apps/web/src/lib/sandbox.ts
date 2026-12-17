/**
 * The sandbox Worker, as this app's build sees it.
 *
 * `hook-code` starts one of these per script and terminates it afterwards; the
 * page's only job is to say where the worker script is. Written as
 * `new Worker(new URL(…))` because that is the form Vite can see: it emits the
 * file in a build and serves it in dev, which a URL string would not.
 */
export function sandboxWorker(): Worker {
  return new Worker(new URL("./sandbox.worker.ts", import.meta.url), { type: "module" });
}
