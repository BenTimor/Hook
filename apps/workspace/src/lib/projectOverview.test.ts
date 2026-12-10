import test from "node:test";
import assert from "node:assert/strict";
import { projectOverviewItems } from "./projectOverview.ts";
import type { TreeContents } from "./workspaceTree.ts";

test("the project library shows every document and follows the sidebar through nested folders", () => {
  const contents: TreeContents = {
    folders: [
      {
        id: "design",
        projectId: "p",
        parentId: null,
        name: "Design",
        position: 0,
        updatedAt: 1,
        seq: 1,
      },
      {
        id: "research",
        projectId: "p",
        parentId: "design",
        name: "Research",
        position: 0,
        updatedAt: 1,
        seq: 1,
      },
    ],
    boards: [],
    roadmaps: [],
    brainstorms: [],
    documents: Array.from({ length: 7 }, (_, index) => ({
      id: `doc${index}`,
      projectId: "p",
      folderId: index === 0 ? "research" : null,
      title: `Document ${index}`,
      position: index + 1,
      createdAt: index,
      updatedAt: index,
      updatedBy: null,
      rev: 1,
      seq: index + 1,
    })),
  };
  const before = projectOverviewItems(contents, "p");
  assert.deepEqual(
    before.map((item) => item.id),
    [
      "design",
      "research",
      "doc0",
      "doc1",
      "doc2",
      "doc3",
      "doc4",
      "doc5",
      "doc6",
    ],
  );
  assert.equal(before[2].location, "Design / Research");
  assert.deepEqual(before[2].ancestors, ["design", "research"]);
  contents.documents[0].updatedAt = 999999;
  assert.deepEqual(
    projectOverviewItems(contents, "p").map((item) => item.id),
    before.map((item) => item.id),
  );
});

test("orphaned and cyclic legacy folders never hide content or loop the library", () => {
  const contents: TreeContents = {
    boards: [],
    documents: [],
    roadmaps: [],
    brainstorms: [],
    folders: [
      {
        id: "orphan",
        projectId: "p",
        parentId: "gone",
        name: "Orphan",
        position: 0,
        updatedAt: 1,
        seq: 1,
      },
      {
        id: "a",
        projectId: "p",
        parentId: "b",
        name: "A",
        position: 1,
        updatedAt: 1,
        seq: 1,
      },
      {
        id: "b",
        projectId: "p",
        parentId: "a",
        name: "B",
        position: 2,
        updatedAt: 1,
        seq: 1,
      },
      {
        id: "other",
        projectId: "other",
        parentId: null,
        name: "Other project",
        position: 0,
        updatedAt: 1,
        seq: 1,
      },
    ],
  };
  const items = projectOverviewItems(contents, "p");
  assert.deepEqual(
    items.map((item) => item.id),
    ["orphan", "a", "b"],
  );
  assert.equal(items[0].location, "");
  assert.ok(items.every((item) => !item.ancestors.includes(item.id)));
});
