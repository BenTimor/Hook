import { useEffect, useState } from "react";
import { Columns3, FileText, Lightbulb, MessageCircle, Milestone } from "lucide-react";
import board from "./scene/workspace-boards.webp?no-inline";
import doc from "./scene/workspace-docs.webp?no-inline";
import roadmap from "./scene/workspace-roadmaps.webp?no-inline";
import brainstorm from "./scene/workspace-brainstorm.webp?no-inline";
import askClosed from "./scene/workspace-ask-closed.webp?no-inline";
import askDraft from "./scene/workspace-ask-draft.webp?no-inline";
import askReply from "./scene/workspace-ask-reply.webp?no-inline";

const previews = [
  { id: "boards", label: "Boards", icon: Columns3, src: board, alt: "A sprint board with task owners, statuses, due dates, and progress" },
  { id: "docs", label: "Docs", icon: FileText, src: doc, alt: "A shared brand brief with a formatted table and a checklist" },
  { id: "roadmaps", label: "Roadmaps", icon: Milestone, src: roadmap, alt: "A release roadmap with four milestones along a timeline" },
  { id: "brainstorm", label: "Brainstorm", icon: Lightbulb, src: brainstorm, alt: "A brainstorm map connecting six ideas to a central topic" },
  { id: "ask", label: "Ask Hook", icon: MessageCircle, src: askReply, alt: "Hook answers a question about in-progress tasks alongside the sprint board" },
] as const;

export function WorkspaceGallery() {
  const [selected, select] = useState(0);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const updateVisibility = () => setVisible(!document.hidden);
    updateVisibility();
    document.addEventListener("visibilitychange", updateVisibility);
    return () => document.removeEventListener("visibilitychange", updateVisibility);
  }, []);

  return (
    <section className="workspace-gallery" aria-label="Workspace previews" data-visible={visible}>
      <div className="workspace-stage">
        {previews.map((preview, index) => {
          const active = selected === index;
          return (
            <figure key={preview.id} className="workspace-shot" data-active={active} aria-hidden={!active}>
              <img src={preview.src} alt={preview.alt} width="1440" height="810"
                fetchPriority={index === 0 ? "high" : "low"} />
              {preview.id === "ask" && (
                <>
                  <img className="workspace-demo-frame workspace-demo-draft" src={askDraft}
                    alt="" width="1440" height="810" fetchPriority="low" />
                  <img className="workspace-demo-frame workspace-demo-closed" src={askClosed}
                    alt="" width="1440" height="810" fetchPriority="low" />
                  <figcaption className="workspace-demo-caption">Which tasks are in progress?</figcaption>
                </>
              )}
            </figure>
          );
        })}
      </div>
      <div className="workspace-views" role="radiogroup" aria-label="Workspace slides">
        {previews.map(({ id, label, icon: Icon }, index) => (
          <label key={id} data-preview={id}>
            <input type="radio" name="workspace-preview" checked={index === selected} onChange={() => select(index)} />
            <span className="workspace-view-label"><Icon size={15} aria-hidden="true" />{label}</span>
            <span className="workspace-view-progress" aria-hidden="true">
              {index === selected && (
                <span className="workspace-progress-fill" onAnimationEnd={() => {
                  select(current => current === index ? (current + 1) % previews.length : current);
                }} />
              )}
            </span>
          </label>
        ))}
      </div>
    </section>
  );
}
