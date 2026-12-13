import { useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { guidePaths, pages, workspacePath } from "./publicContent";

export function ProductLinks({ workspaceCurrent = false }: { workspaceCurrent?: boolean }) {
  return (
    <nav className="product-links" aria-label="Products">
      <a className="workspace-link" href={workspacePath} aria-current={workspaceCurrent ? "page" : undefined}>
        Workspace
      </a>
      <span className="browser-coming-soon">Browser <span>Soon</span></span>
    </nav>
  );
}

export function SiteLinks() {
  return (
    <>
      <a href="/privacy" target="_blank" rel="noopener">Privacy</a>
      <span aria-hidden="true">·</span>
      <a href="/terms" target="_blank" rel="noopener">Terms</a>
      <span aria-hidden="true">·</span>
      <a href="mailto:support@hookcode.io">Contact</a>
    </>
  );
}

export function SiteLinksDropdown() {
  const [mode, setMode] = useState<"closed" | "hover" | "pinned">("closed");
  const nav = useRef<HTMLElement>(null);
  const button = useRef<HTMLElement>(null);
  const open = mode !== "closed";

  useEffect(() => {
    if (!open) return;
    function outside(event: PointerEvent) {
      if (!nav.current?.contains(event.target as Node)) setMode("closed");
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      if (nav.current?.contains(document.activeElement)) button.current?.focus();
      setMode("closed");
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  return (
    <nav ref={nav} className="site-links" aria-label="Legal and contact"
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse" && !open) setMode("hover");
      }}
      onPointerLeave={() => {
        if (mode === "hover" && !nav.current?.contains(document.activeElement)) setMode("closed");
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setMode("closed");
      }}
    >
      <details open={open}>
        <summary ref={button} onClick={(event) => {
          event.preventDefault();
          setMode(mode === "pinned" ? "closed" : "pinned");
        }}>
          Info <ChevronDown size={15} aria-hidden="true" />
        </summary>
        <div id="site-links-panel">
          {guidePaths.map((path) => <a key={path} href={path}>{path === "/faq" ? "FAQ" : pages[path].title}</a>)}
          <SiteLinks />
        </div>
      </details>
    </nav>
  );
}
