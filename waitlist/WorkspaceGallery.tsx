import { useEffect, useId, useRef, useState } from "react";
import { Columns3, FileText, Lightbulb, MessageCircle, Milestone } from "lucide-react";
import { useInView } from "motion/react";
import board from "./scene/workspace-boards.webp?no-inline";
import doc from "./scene/workspace-docs.webp?no-inline";
import roadmap from "./scene/workspace-roadmaps.webp?no-inline";
import brainstorm from "./scene/workspace-brainstorm.webp?no-inline";
import askDraft from "./scene/workspace-ask-draft.webp?no-inline";
import askReply from "./scene/workspace-ask-reply.webp?no-inline";

const previews = [
  { id: "boards", label: "Boards", icon: Columns3, src: board, alt: "A sprint board with task owners, statuses, due dates, and progress" },
  { id: "docs", label: "Docs", icon: FileText, src: doc, alt: "A shared brand brief with a highlighted sentence, a callout, and a formatting toolbar" },
  { id: "roadmaps", label: "Roadmaps", icon: Milestone, src: roadmap, alt: "A release timeline showing milestone dates and progress" },
  { id: "brainstorm", label: "Brainstorm", icon: Lightbulb, src: brainstorm, alt: "A brainstorm map connecting six ideas to a central topic" },
  { id: "ask", label: "Ask Hook", icon: MessageCircle, src: askReply, alt: "Hook answers a question about in-progress tasks alongside the sprint board" },
] as const;

const previewSize = { width: 1596, height: 860 };

export function WorkspaceGallery({ lazy = false }: { lazy?: boolean }) {
  const [selected, select] = useState(0);
  const [visible, setVisible] = useState(false);
  const gallery = useRef<HTMLElement>(null);
  const radioGroup = useId();
  const inView = useInView(gallery, { amount: 0.2 });

  useEffect(() => {
    const updateVisibility = () => setVisible(!document.hidden);
    updateVisibility();
    document.addEventListener("visibilitychange", updateVisibility);
    return () => document.removeEventListener("visibilitychange", updateVisibility);
  }, []);

  return (
    <section ref={gallery} className="workspace-gallery" aria-label="Workspace previews" data-visible={visible && inView}>
      <div className="workspace-views" role="radiogroup" aria-label="Workspace slides">
        {previews.map(({ id, label, icon: Icon }, index) => (
          <label key={id} data-preview={id}>
            <input type="radio" name={radioGroup} checked={index === selected} onChange={() => select(index)} />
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
      <div className="workspace-stage">
        {previews.map((preview, index) => {
          const active = selected === index;
          return (
            <figure key={preview.id} className="workspace-shot" data-active={active} aria-hidden={!active}>
              <img src={preview.src} alt={preview.alt} {...previewSize}
                loading={lazy ? "lazy" : undefined}
                fetchPriority={index === 0 && !lazy ? "high" : "low"} />
              {preview.id === "ask" && (
                <>
                  <img className="workspace-demo-frame workspace-demo-draft" src={askDraft}
                    alt="" {...previewSize} fetchPriority="low" loading={lazy ? "lazy" : undefined} />
                  <img className="workspace-demo-frame workspace-demo-closed" src={board}
                    alt="" {...previewSize} fetchPriority="low" loading={lazy ? "lazy" : undefined} />
                </>
              )}
            </figure>
          );
        })}
      </div>
    </section>
  );
}
