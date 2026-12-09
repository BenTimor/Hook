import test from "node:test";
import assert from "node:assert/strict";
import { sameWorking } from "./boardFilters.ts";
import type { BoardWorkingState } from "./types.ts";

const base: BoardWorkingState = { filters: [{ id: "first", field: "status", op: "is", value: ["todo", "doing"] }],
  hiddenColumns: ["a", "b"], columnOrder: [], sort: { field: "title", direction: "asc" }, groupBy: "status", layout: "table" };
test("opening a normalized view does not produce false unsaved changes", () => {
  const loaded: BoardWorkingState = { layout: "table", groupBy: "status", sort: { direction: "asc", field: "title" },
    columnOrder: ["status", "assignee"], hiddenColumns: ["b", "a"],
    filters: [{ value: ["doing", "todo"], op: "is", field: "status", id: "different-generated-id" }] };
  assert.equal(sameWorking(base, loaded, ["status", "assignee"]), true);
});
test("adding an assignee filter is a real change and resetting it clears the difference", () => {
  const modified: BoardWorkingState = { ...base, filters: [...base.filters, { id: "assignee", field: "assignee", op: "is", value: "me" }] };
  assert.equal(sameWorking(base, modified), false);
  assert.equal(sameWorking(base, { ...modified, filters: modified.filters.filter((rule) => rule.field !== "assignee") }), true);
  assert.equal(sameWorking(base, { ...base, layout: "board" }), false);
  assert.equal(sameWorking(base, { ...base, sort: null }), false);
});
test("date range order and column order retain their meaning", () => {
  const range: BoardWorkingState = { ...base, filters: [{ id: "date", field: "due", op: "between", value: ["2026-12-01", "2026-12-09"] }] };
  assert.equal(sameWorking(range, { ...range, filters: [{ ...range.filters[0], value: ["2026-12-09", "2026-12-01"] }] }), false);
  assert.equal(sameWorking(base, { ...base, columnOrder: ["assignee", "status"] }, ["status", "assignee"]), false);
});
