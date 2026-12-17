/**
 * Everything this tab keeps, in the browser's own store.
 *
 * One object store, one key per document. The engine decides what a document
 * means; this file only moves JSON in and out, so a new document type is a new
 * key and nothing else.
 *
 * IndexedDB and not `localStorage`: a conversation outgrows a 5 MB string store,
 * and a write here is a transaction rather than a synchronous string copy that
 * blocks the frame the answer is being drawn on.
 */

const DATABASE = "hook-web";
const STORE = "documents";
const VERSION = 1;

let opening: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  if (opening) return opening;
  opening = new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE)) {
        database.createObjectStore(STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB refused to open"));
  });
  return opening;
}

/** One document, or `null` when it has never been written. */
export async function load(key: string): Promise<unknown> {
  const database = await open();
  return new Promise((resolve, reject) => {
    const request = database.transaction(STORE, "readonly").objectStore(STORE).get(key);
    request.onsuccess = () => resolve(request.result ?? null);
    request.onerror = () => reject(request.error ?? new Error("the read failed"));
  });
}

/** Writes one document. `null` deletes it, which is what "forget this" means. */
export async function save(key: string, value: unknown): Promise<void> {
  const database = await open();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE, "readwrite");
    const store = transaction.objectStore(STORE);
    if (value === null || value === undefined) {
      store.delete(key);
    } else {
      store.put(value, key);
    }
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("the write failed"));
  });
}

/** Deletes the whole database, for "delete everything". */
export async function erase(): Promise<void> {
  const database = await open();
  database.close();
  opening = null;
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(DATABASE);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error("the delete failed"));
    request.onblocked = () => resolve();
  });
}
