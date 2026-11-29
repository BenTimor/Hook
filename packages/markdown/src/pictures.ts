import { useEffect, useSyncExternalStore } from "react";

/**
 * Pictures a document names by id.
 *
 * A document is Markdown, and Markdown travels as text — over the account, into
 * a phone, into a chat reply. So a picture inside one is a reference:
 *
 *     ![A red panda](hook:picture/pic_0123456789abcdef01234567)
 *
 * The id is the picture (its bytes' digest, `crates/hook-core/src/pictures.rs`),
 * which is what makes one picture one name in a chat, in a document, on another
 * computer, and in a tool call. The bytes themselves are never in the Markdown:
 * they live in the picture store, and a document that embedded them used to
 * fill its 512 KB with two pictures.
 *
 * That leaves one job here: turn an id into something an `<img>` can draw, once
 * per session. A product registers [`setPictureLoader`] at startup (one bridge
 * call, or the browser's channel); everything that renders the dialect then
 * works with no props, which keeps the components store-free.
 */

/** The address scheme of a picture reference. */
export const PICTURE_PREFIX = "hook:picture/";

/** A picture id: 96 bits of digest, the same rule the backend uses. */
const PICTURE_ID = /^pic_[0-9a-f]{24}$/;

/** The id a Markdown image address names, or null when it names something else. */
export function pictureRef(source: string): string | null {
  const trimmed = source.trim();
  if (!trimmed.startsWith(PICTURE_PREFIX)) return null;
  const id = trimmed.slice(PICTURE_PREFIX.length);
  return PICTURE_ID.test(id) ? id : null;
}

/** The address that puts a picture in a document. */
export function pictureRefFor(id: string): string {
  return `${PICTURE_PREFIX}${id}`;
}

/**
 * The address an `<img>` in a document may carry.
 *
 * A picture reference passes through **unchanged** — the element it becomes
 * (`PictureImage`) is what turns the id into bytes. Handing on the id alone
 * would leave the component with a `src` it does not recognise, which is how a
 * picture in a document's preview turned into its caption. Everything else is
 * the old filter: an absolute web address or an embedded picture, or nothing.
 */
export function documentImageUrl(source: string, embed: (value: string) => string | undefined): string {
  if (pictureRef(source)) return source;
  return embed(source) ?? "";
}

type Loader = (id: string) => Promise<string | undefined>;

let loader: Loader | null = null;
/** id → data URL. The session's copy; the store on disk is the durable one. */
const cache = new Map<string, string>();
/** Ids the loader could not answer: asked once, not on every render. */
const missing = new Set<string>();
/** One request per id, however many surfaces ask at once. */
const inFlight = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

/**
 * How this product reaches the bytes. Called once at startup; the last
 * registration wins, which is what a module reload needs.
 */
export function setPictureLoader(next: Loader | null) {
  loader = next;
  // A different loader may know pictures this one did not.
  missing.clear();
  notify();
}

/** Keep a picture this session already has, without asking anyone. */
export function rememberPicture(id: string, source: string) {
  if (cache.get(id) === source) return;
  cache.set(id, source);
  missing.delete(id);
  notify();
}

/** The picture, if this session has it already. */
export function cachedPicture(id: string): string | undefined {
  return cache.get(id);
}

/** Forget everything loaded: a sign-out, and the tests. */
export function clearPictures() {
  cache.clear();
  missing.clear();
  inFlight.clear();
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Load every id this surface is about to draw. Answers when each is known (or
 * known to be missing), so a caller that measures a page — a PDF export — can
 * wait for the pictures before it does.
 */
export async function ensurePictures(ids: Iterable<string>): Promise<void> {
  const wanted = [...ids].filter((id) => !cache.has(id) && !missing.has(id) && PICTURE_ID.test(id));
  if (!wanted.length) return;
  await Promise.all(
    wanted.map((id) => {
      const existing = inFlight.get(id);
      if (existing) return existing;
      const request = (async () => {
        try {
          if (!loader) return;
          const source = await loader(id);
          if (source) {
            cache.set(id, source);
            notify();
          } else {
            missing.add(id);
            notify();
          }
        } catch {
          // A picture that cannot be fetched is drawn as its caption; asking
          // again is the next render's business, not this one's.
          missing.add(id);
          notify();
        } finally {
          inFlight.delete(id);
        }
      })();
      inFlight.set(id, request);
      return request;
    }),
  );
}

/** Every picture id in a run of Markdown: what a page is about to draw. */
export function pictureIdsIn(markdown: string): string[] {
  const found = new Set<string>();
  let at = 0;
  while (true) {
    const hit = markdown.indexOf(PICTURE_PREFIX, at);
    if (hit < 0) break;
    const start = hit + PICTURE_PREFIX.length;
    const id = markdown.slice(start, start + 28);
    if (PICTURE_ID.test(id)) found.add(id);
    at = start;
  }
  return [...found];
}

/**
 * The data URL for one picture, loading it when it is not here yet.
 *
 * `useSyncExternalStore` rather than state so every surface drawing the same
 * picture redraws together when it arrives, and so a picture already in the
 * cache is drawn on the first paint.
 */
export function usePictureSource(id: string | null | undefined): string | undefined {
  const source = useSyncExternalStore(
    subscribe,
    () => (id ? cache.get(id) : undefined),
    () => undefined,
  );
  useEffect(() => {
    if (!id || cache.has(id) || missing.has(id)) return;
    void ensurePictures([id]);
  }, [id]);
  return source;
}

/** True once the loader has said this picture is not coming. */
export function pictureMissing(id: string): boolean {
  return missing.has(id) && !cache.has(id);
}
