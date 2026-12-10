import {
  projectTreeItems,
  type TreeContents,
  type TreeItem,
} from "./workspaceTree.ts";

export type ProjectItem = TreeItem & {
  updatedAt: number;
  ancestors: string[];
  location: string;
};

/** Match the sidebar's depth-first order while keeping folder paths searchable. */
export function projectOverviewItems(
  contents: TreeContents,
  projectId: string,
): ProjectItem[] {
  const tree = projectTreeItems(contents, projectId);
  const byId = new Map(tree.map((item) => [item.id, item]));
  const modified = new Map(
    Object.values(contents)
      .flat()
      .map((item) => [item.id, item.updatedAt]),
  );
  const ordered: TreeItem[] = [];
  const seen = new Set<string>();
  const visit = (item: TreeItem) => {
    if (seen.has(item.id)) return;
    seen.add(item.id);
    ordered.push(item);
    if (item.kind === "folder")
      tree.filter((child) => child.parentId === item.id).forEach(visit);
  };
  tree.filter((item) => item.parentId === null).forEach(visit);
  tree.forEach(visit);
  return ordered.map((item) => {
    const ancestors: string[] = [];
    const visited = new Set([item.id]);
    let parent = item.parentId;
    while (parent && !visited.has(parent)) {
      visited.add(parent);
      ancestors.unshift(parent);
      parent = byId.get(parent)?.parentId ?? null;
    }
    return {
      ...item,
      updatedAt: modified.get(item.id) ?? 0,
      ancestors,
      location: ancestors
        .map((id) => byId.get(id)?.label)
        .filter(Boolean)
        .join(" / "),
    };
  });
}
