import type { Change, Task } from "./types";

/** Every task surface uses this order, including ties left by older boards. */
export function sortBoardTasks(tasks: readonly Task[]): Task[] {
  return [...tasks].sort((a, b) => a.position - b.position ||
    (a.createdAt ?? 0) - (b.createdAt ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Replace visible slots only: a filtered drag never drops or moves hidden rows. */
export function reorderVisibleTasks(tasks: readonly Task[], orderedIds: readonly string[]): Task[] {
  const current = sortBoardTasks(tasks);
  const byId = new Map(current.map((task) => [task.id, task]));
  const ids = [...new Set(orderedIds)].filter((id) => byId.has(id));
  const visible = new Set(ids);
  let index = 0;
  return current.map((task, position) => ({
    ...(visible.has(task.id) ? byId.get(ids[index++])! : task), position,
  }));
}

/** Enrich only the visible, loaded board. Closed boards get a complete list
 * before rendering, so historical task parents must never gate startup.
 * This metadata is optional: a missing parent or failed lookup cannot prevent
 * unrelated documents, folders and boards from reaching the store. */
export async function withTaskCreationTimes(
  changes: readonly Change[], tasks: Record<string, readonly Task[]>,
  load: (boardId: string) => Promise<{ tasks: Task[] }>,
  visibleBoardId: string | null,
): Promise<Change[]> {
  if (!visibleBoardId || changes.some((change) => change.kind === "board" && change.id === visibleBoardId && change.deleted)) return [...changes];
  const known = new Map(Object.values(tasks).flat().map((task) => [task.id, task]));
  const boards = new Set(changes.filter((change) => change.kind === "task" && !change.deleted &&
    change.boardId === visibleBoardId && !Number.isFinite(change.createdAt) && !Number.isFinite(known.get(change.id)?.createdAt))
    .map((change) => change.boardId as string));
  const lists = await Promise.allSettled([...boards].map(load));
  const metadata = new Map(lists.flatMap((result) => result.status === "fulfilled" ? result.value.tasks : []).map((task) => [task.id, task]));
  return changes.map((change) => {
    if (change.kind !== "task" || change.boardId !== visibleBoardId || change.deleted || Number.isFinite(change.createdAt)) return change;
    const existing = known.get(change.id)?.createdAt;
    const createdAt = Number.isFinite(existing) ? existing : metadata.get(change.id)?.createdAt;
    return Number.isFinite(createdAt) ? { ...change, createdAt } : change;
  });
}
