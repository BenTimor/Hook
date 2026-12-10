import { FileText, Folder, KanbanSquare, Lightbulb, Route } from "lucide-react";

import type { ProjectItem } from "../lib/projectOverview";
import { useWorkspaceStore } from "../store/useWorkspaceStore";
import { QuickPreview } from "./QuickPreview";

const EMPTY: never[] = [];
const ICONS = {
  board: KanbanSquare,
  document: FileText,
  roadmap: Route,
  brainstorm: Lightbulb,
  folder: Folder,
};

/** Favorite thumbnails use real content, without opening or editing an item. */
export function ProjectFavoritePreview({
  item,
  items,
}: {
  item: ProjectItem;
  items: readonly ProjectItem[];
}) {
  const milestones = useWorkspaceStore(
    (state) => state.milestones[item.projectId] ?? EMPTY,
  );
  const ideas = useWorkspaceStore(
    (state) => state.brainstormIdeas[item.projectId] ?? EMPTY,
  );

  if (item.kind === "board" || item.kind === "document") {
    return (
      <QuickPreview kind={item.kind} id={item.id} updatedAt={item.updatedAt} />
    );
  }

  const roadmap = milestones
    .filter((milestone) => milestone.roadmapId === item.id)
    .sort((a, b) => a.position - b.position)
    .slice(0, 3);
  const brainstorm = ideas
    .filter((idea) => idea.brainstormId === item.id)
    .sort((a, b) => a.position - b.position)
    .slice(0, 3);
  const children = items
    .filter((child) => child.parentId === item.id)
    .slice(0, 3);
  const entries =
    item.kind === "roadmap"
      ? roadmap
      : item.kind === "brainstorm"
        ? brainstorm
        : children;
  const Icon = ICONS[item.kind];

  return (
    <div className="ws-quick-preview ws-favorite-summary" aria-hidden="true">
      {!entries.length ? (
        <span className="ws-preview-placeholder">
          <Icon />
          {item.kind === "roadmap"
            ? "No milestones yet"
            : item.kind === "brainstorm"
              ? "No ideas yet"
              : "Empty folder"}
        </span>
      ) : item.kind === "roadmap" ? (
        <div className="ws-favorite-roadmap">
          {roadmap.map((milestone) => (
            <span key={milestone.id}>
              <i data-status={milestone.status} />
              <strong dir="auto">{milestone.title}</strong>
              {milestone.dueDate ? <small>{milestone.dueDate}</small> : null}
            </span>
          ))}
        </div>
      ) : item.kind === "brainstorm" ? (
        <div className="ws-favorite-brainstorm">
          <strong dir="auto">{item.label}</strong>
          <div>
            {brainstorm.map((idea) => (
              <span key={idea.id} dir="auto">
                {idea.text}
              </span>
            ))}
          </div>
        </div>
      ) : (
        <div className="ws-favorite-folder">
          {children.map((child) => {
            const ChildIcon = ICONS[child.kind];
            return (
              <span key={child.id}>
                <ChildIcon />
                <span dir="auto">{child.label}</span>
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}
