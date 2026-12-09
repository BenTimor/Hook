import type { Board, Brainstorm, Change, DocumentMeta, Folder, Roadmap } from "./types";

export type TreeKind = "folder" | "board" | "document" | "roadmap" | "brainstorm";
export interface TreeItem {
  kind: TreeKind;
  id: string;
  projectId: string;
  parentId: string | null;
  label: string;
  position: number;
  createdAt: number;
}
export interface TreeContents {
  folders: readonly Folder[];
  boards: readonly Board[];
  documents: readonly DocumentMeta[];
  roadmaps: readonly Roadmap[];
  brainstorms: readonly Brainstorm[];
}
const KINDS: TreeKind[] = ["folder", "board", "document", "roadmap", "brainstorm"];
const LISTS = { folder: "folders", board: "boards", document: "documents", roadmap: "roadmaps", brainstorm: "brainstorms" } as const;

/** Older change feeds omit creation times. Resolve them before showing new rows,
 * so opening a document cannot introduce its sort key for the first time. */
export async function withDocumentTreeMetadata(
  changes: readonly Change[],
  documents: Record<string, readonly DocumentMeta[]>,
  load: (projectId: string) => Promise<{ documents: DocumentMeta[] }>,
): Promise<Change[]> {
  const known = new Map(Object.values(documents).flat().map((item) => [item.id, item]));
  const projects = new Set(changes.filter((change) => change.kind === "document" && !change.deleted &&
    change.projectId && !Number.isFinite(change.createdAt) && !Number.isFinite(known.get(change.id)?.createdAt))
    .map((change) => change.projectId!));
  const listings = await Promise.all([...projects].map((projectId) => load(projectId)));
  const metadata = new Map(listings.flatMap((result) => result.documents).map((item) => [item.id, item]));
  return changes.map((change) => {
    if (change.kind !== "document" || change.deleted || !change.projectId || Number.isFinite(change.createdAt)) return change;
    const existing = known.get(change.id)?.createdAt;
    const createdAt = Number.isFinite(existing) ? existing : metadata.get(change.id)?.createdAt;
    if (!Number.isFinite(createdAt)) throw new Error("Could not load the document order. Try refreshing.");
    return { ...change, createdAt };
  });
}

/** One stable order across item types, independent of fetch and edit times. */
export function projectTreeItems(contents: TreeContents, projectId: string): TreeItem[] {
  const known = new Set(contents.folders.filter((folder) => folder.projectId === projectId).map((folder) => folder.id));
  const items = KINDS.flatMap((kind) => {
    const list = contents[LISTS[kind]];
    return list.filter((item) => item.projectId === projectId).map((item) => {
      const parent = "parentId" in item ? item.parentId : item.folderId;
      const createdAt = "createdAt" in item && Number.isFinite(item.createdAt) ? item.createdAt : 0;
      return {
        kind, id: item.id, projectId, parentId: parent && known.has(parent) ? parent : null,
        label: ("title" in item ? item.title : item.name) || "Untitled",
        position: item.position ?? -createdAt, createdAt,
      };
    });
  });
  return items.sort((left, right) => left.position - right.position ||
    KINDS.indexOf(left.kind) - KINDS.indexOf(right.kind) || right.createdAt - left.createdAt || left.id.localeCompare(right.id));
}

export function canMoveInto(items: readonly TreeItem[], item: TreeItem, parentId: string | null): boolean {
  const visited = new Set<string>();
  let parent = parentId;
  while (parent !== null) {
    if (parent === item.id || visited.has(parent)) return false;
    visited.add(parent);
    const folder = items.find((entry) => entry.kind === "folder" && entry.id === parent);
    if (!folder || folder.projectId !== item.projectId) return false;
    parent = folder.parentId;
  }
  return true;
}

/** A destination snapshot; the server applies the same move as one transaction. */
export function placeTreeItem(items: readonly TreeItem[], item: TreeItem, parentId: string | null, beforeId: string | null): TreeItem[] {
  if (!canMoveInto(items, item, parentId)) throw new Error("A folder cannot contain itself or its descendants.");
  const siblings = items.filter((entry) => entry.parentId === parentId && entry.id !== item.id);
  const at = beforeId === null ? siblings.length : siblings.findIndex((entry) => entry.id === beforeId);
  if (at < 0) throw new Error("The destination changed. Try moving the item again.");
  siblings.splice(at, 0, { ...item, parentId });
  return siblings.map((entry, position) => ({ ...entry, position }));
}
