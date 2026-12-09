import test from "node:test";
import assert from "node:assert/strict";
import { BoardPreferenceWriter } from "./boardPreferenceWriter.ts";
import type { BoardPrefs, BoardPrefsResponse } from "./types.ts";

const prefs = (value: string): BoardPrefs => ({ active: { viewId: null }, views: [], working: {
  filters: [{ id: "f", field: "title", op: "contains", value }], hiddenColumns: [], columnOrder: [],
  sort: null, groupBy: null, layout: "table",
} });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
test("an older save response never overwrites a newer draft; revisions stay serialized", async () => {
  const first = deferred<BoardPrefsResponse>();
  const calls: number[] = [], acknowledged: BoardPrefs[] = [];
  const writer = new BoardPreferenceWriter(async (state, rev) => {
    calls.push(rev);
    return calls.length === 1 ? first.promise : { state, rev: rev + 1 };
  }, (_status, state) => { if (state) acknowledged.push(state); });
  writer.schedule(prefs("old"), true);
  writer.schedule(prefs("new"));
  first.resolve({ state: prefs("old"), rev: 1 });
  await writer.flush();
  assert.deepEqual(calls, [0, 1]);
  assert.deepEqual(acknowledged, [prefs("new")]);
});
test("leaving a board flushes the newest debounced draft", async () => {
  const saved: BoardPrefs[] = [];
  const writer = new BoardPreferenceWriter(async (state, rev) => { saved.push(state); return { state, rev: rev + 1 }; }, () => {});
  writer.schedule(prefs("first"));
  writer.schedule(prefs("last"));
  await writer.flush();
  assert.deepEqual(saved, [prefs("last")]);
  assert.equal(writer.isSaved, true, "visibility changes can proceed only after pending writes settle");
});
test("failed saves retain the latest draft and can be retried without undoing it", async () => {
  let offline = true;
  const acknowledged: BoardPrefs[] = [], statuses: string[] = [];
  const writer = new BoardPreferenceWriter(async (state, rev) => {
    if (offline) throw new Error("Offline");
    return { state, rev: rev + 1 };
  }, (status, state) => { statuses.push(status); if (state) acknowledged.push(state); });
  writer.schedule(prefs("keep me"), true);
  await writer.flush();
  assert.ok(statuses.includes("error"));
  assert.deepEqual(acknowledged, []);
  assert.equal(writer.isSaved, false, "failed drafts must block a visibility change");
  offline = false;
  await writer.retry();
  assert.deepEqual(acknowledged, [prefs("keep me")]);
});
