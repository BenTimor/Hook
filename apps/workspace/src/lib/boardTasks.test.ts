import test from "node:test";
import assert from "node:assert/strict";
import { reorderVisibleTasks, sortBoardTasks, withTaskCreationTimes } from "./boardTasks.ts";
import type { Change, Task } from "./types.ts";

const task = (id: string, createdAt: number, seq = 1): Task => ({
  id, projectId: "p", boardId: "b", title: id, description: "", status: "todo", assignee: null, assignees: [],
  fields: {}, position: 0, createdBy: "me", createdAt, updatedAt: 1, seq,
});
test("feed edits and list responses use the same immutable task tie-breaker", () => {
  const first = task("first", 1, 99), second = task("second", 2, 5);
  assert.deepEqual(sortBoardTasks([second, first]).map((t) => t.id), ["first", "second"]);
  assert.deepEqual(sortBoardTasks([{ ...first, seq: 1000 }, second]).map((t) => t.id), ["first", "second"]);
  assert.deepEqual(sortBoardTasks([task("z", 1), task("a", 1)]).map((t) => t.id), ["a", "z"]);
  // SQLite orders opaque ASCII ids by bytes, independent of the user's locale.
  assert.deepEqual(sortBoardTasks([task("tk_a", 1), task("tk_Z", 1), task("tk_-", 1), task("tk__", 1)]).map((t) => t.id), ["tk_-", "tk_Z", "tk__", "tk_a"]);
});
test("a filtered reorder preserves hidden slots and all task data", () => {
  const tasks = [task("a", 1), task("hidden", 2), task("b", 3), task("also-hidden", 4)];
  const next = reorderVisibleTasks(tasks, ["b", "a"]);
  assert.deepEqual(next.map((t) => t.id), ["b", "hidden", "a", "also-hidden"]);
  assert.deepEqual(next.map((t) => t.position), [0, 1, 2, 3]);
  assert.equal(next[1].description, tasks[1].description);
  assert.deepEqual(tasks.map((t) => t.id), ["a", "hidden", "b", "also-hidden"]);
  assert.equal(reorderVisibleTasks(tasks, ["b", "b", "missing", "a"]).length, tasks.length);
});
test("legacy updates enrich the visible board once without fetching closed boards", async () => {
  const tasks = [task("a", 1, 30), task("b", 2, 20)];
  const changes: Change[] = tasks.map(({ createdAt, ...t }) => ({ ...t, kind: "task", deleted: false }));
  let loads = 0;
  const completed = await withTaskCreationTimes(changes, {}, async () => { loads++; return { tasks }; }, "b");
  assert.equal(loads, 1);
  assert.deepEqual(sortBoardTasks(completed as unknown as Task[]).map((t) => t.id), ["a", "b"]);
  await withTaskCreationTimes(changes, { b: tasks }, async () => assert.fail("known tasks need no metadata request"), "b");
});

test("cold start never fetches historical task parents or blocks other project items", async () => {
  const { createdAt, ...orphan } = task("orphan", 1);
  const changes: Change[] = [
    { ...orphan, boardId: "deleted-board", kind: "task", deleted: false },
    { kind: "document", id: "doc", projectId: "p", createdAt: 1, seq: 2, updatedAt: 1, deleted: false },
    { kind: "board", id: "live-board", projectId: "p", seq: 3, updatedAt: 1, deleted: false },
  ];
  const completed = await withTaskCreationTimes(changes, {}, async () => assert.fail("startup must not look up closed task parents"), null);
  assert.deepEqual(completed, changes);
  await withTaskCreationTimes(changes, {}, async () => assert.fail("a different open board must not fetch the deleted one"), "live-board");
});

test("missing, forbidden and unavailable task metadata leave the change feed usable", async () => {
  const { createdAt, ...item } = task("task", 1);
  const changes: Change[] = [{ ...item, kind: "task", deleted: false }];
  for (const status of [404, 403, 503]) {
    const completed = await withTaskCreationTimes(changes, {}, async () => {
      throw Object.assign(new Error("That item no longer exists."), { status });
    }, "b");
    assert.deepEqual(completed, changes);
  }
  assert.deepEqual(await withTaskCreationTimes(changes, {}, async () => ({ tasks: [] }), "b"), changes);
  const deletedBoard: Change = { kind: "board", id: "b", projectId: "p", seq: 2, updatedAt: 2, deleted: true };
  await withTaskCreationTimes([...changes, deletedBoard], {}, async () => assert.fail("a board deletion must not trigger a lookup"), "b");
});
