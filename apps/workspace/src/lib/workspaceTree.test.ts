import test from "node:test";
import assert from "node:assert/strict";
import { canMoveInto, placeTreeItem, projectTreeItems, withDocumentTreeMetadata, type TreeContents } from "./workspaceTree.ts";
import type { Change, DocumentMeta, Folder } from "./types.ts";

const document = (id: string, createdAt: number, position?: number): DocumentMeta => ({
  id, projectId: "p", folderId: null, title: id, createdAt, updatedAt: createdAt,
  position, rev: 1, updatedBy: null, seq: 1,
});
const folder = (id: string, parentId: string | null = null): Folder => ({
  id, parentId, projectId: "p", name: id, position: 0, updatedAt: 1, seq: 1,
});
const contents = (values: Partial<TreeContents> = {}): TreeContents => ({
  folders: [], boards: [], documents: [], roadmaps: [], brainstorms: [], ...values,
});

test("a fetch, rename or edit does not change the order of existing documents", () => {
  const first = document("older", 1);
  const second = document("newer", 2);
  const before = projectTreeItems(contents({ documents: [first, second] }), "p").map((item) => item.id);
  const after = projectTreeItems(contents({ documents: [second, { ...first, title: "Renamed", updatedAt: 999, seq: 999 }] }), "p").map((item) => item.id);
  assert.deepEqual(before, ["newer", "older"]);
  assert.deepEqual(after, before);
});

const legacyChange = ({ createdAt, position, ...item }: DocumentMeta): Change => ({
  ...item, kind: "document", deleted: false,
});

test("cold-start legacy feed resolves creation order before opening any document", async () => {
  const docs = [document("a-old", 1), document("b-test", 2), document("c-new", 3)];
  const feed = docs.map(legacyChange);
  let loads = 0;
  const changes = await withDocumentTreeMetadata(feed, {}, async (projectId) => {
    assert.equal(projectId, "p");
    loads += 1;
    // A listing may be sorted by last edit, independently of creation order.
    return { documents: [docs[1], docs[0], docs[2]] };
  });
  assert.equal(loads, 1, "one metadata request per project, not per document");
  const loaded = changes as unknown as DocumentMeta[];
  const order = (documents: DocumentMeta[]) => projectTreeItems(contents({ documents }), "p").map((item) => item.id);
  const before = order(loaded);
  assert.deepEqual(before, ["c-new", "b-test", "a-old"]);
  for (const doc of docs) {
    assert.deepEqual(order(loaded.map((item) => item.id === doc.id ? { ...item, ...doc } : item)), before);
  }
  assert.equal(feed[0].createdAt, undefined, "the feed itself is not mutated");
});

test("known creation times and complete feeds need no metadata requests", async () => {
  const doc = document("known", 7, 1);
  const fresh = { ...legacyChange(document("fresh", 8, 0)), createdAt: 8, position: 0 };
  const deleted = { ...legacyChange(document("removed", 9)), deleted: true };
  const changes = await withDocumentTreeMetadata([legacyChange(doc), fresh, deleted], { p: [doc] }, async () => {
    assert.fail("opening or refreshing a known document must not refetch the listing");
  });
  assert.equal(changes[0].createdAt, 7);
  assert.equal(changes[1], fresh);
  assert.equal(changes[2], deleted);
});

test("failed metadata loads do not introduce incomplete rows into the tree", async () => {
  const changes = [legacyChange(document("doc", 1))];
  await assert.rejects(withDocumentTreeMetadata(changes, {}, async () => { throw new Error("Offline"); }), /Offline/);
  await assert.rejects(withDocumentTreeMetadata(changes, {}, async () => ({ documents: [] })), /document order/);
});

test("manual positions order mixed item types and a new head stays first", () => {
  const items = projectTreeItems(contents({
    folders: [{ ...folder("folder"), position: 2 }],
    documents: [document("manual-first", 1, 0), document("new", 3, -1)],
  }), "p");
  assert.deepEqual(items.map((item) => item.id), ["new", "manual-first", "folder"]);
  const reordered = placeTreeItem(items, items[2], null, "manual-first");
  assert.deepEqual(reordered.map((item) => item.id), ["new", "folder", "manual-first"]);
  assert.deepEqual(items.map((item) => item.id), ["new", "manual-first", "folder"]);
});

test("a move can enter a folder or return to the project without moving its contents", () => {
  const items = projectTreeItems(contents({ folders: [folder("parent")], documents: [document("doc", 1)] }), "p");
  const doc = items.find((item) => item.id === "doc")!;
  assert.equal(placeTreeItem(items, doc, "parent", null)[0].parentId, "parent");
  const nested = { ...doc, parentId: "parent" };
  assert.equal(placeTreeItem([items[1], nested], nested, null, "parent")[0].parentId, null);
});

test("folders cannot be dragged inside themselves, descendants or another project", () => {
  const items = projectTreeItems(contents({ folders: [folder("parent"), folder("child", "parent")] }), "p");
  const parent = items.find((item) => item.id === "parent")!;
  assert.equal(canMoveInto(items, parent, "parent"), false);
  assert.equal(canMoveInto(items, parent, "child"), false);
  assert.equal(canMoveInto(items, parent, "missing"), false);
  assert.throws(() => placeTreeItem(items, parent, "child", null));
});

test("orphaned work stays visible at the project root", () => {
  const item = { ...document("doc", 1), folderId: "removed-folder" };
  assert.equal(projectTreeItems(contents({ documents: [item] }), "p")[0].parentId, null);
});
