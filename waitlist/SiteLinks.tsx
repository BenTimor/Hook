import { useEffect, useRef, useState } from "react";
import { ChevronDown, Ellipsis } from "lucide-react";
import { chatWeb, guidePaths, pages, workspaceWeb } from "./publicContent";

export function ProductLinks() {
  return (
    <nav className="product-links" aria-label="Hook apps">
      <a className="product-link" href={chatWeb}>Chat</a>
      <a className="product-link" href={workspaceWeb}>Workspace</a>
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

export function LandingFooter() {
  return (
    <footer className="home-footer">
      <a className="wordmark" href="/" aria-label="Hook home">Hook</a>
      <nav aria-label="Legal and contact"><SiteLinks /></nav>
    </footer>
  );
}

export function SiteLinksDropdown() {
  const [mode, setMode] = useState<"closed" | "hover" | "pinned">("closed");
  const nav = useRef<HTMLDivElement>(null);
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
    <div ref={nav} className="site-links info-menu"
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
        <summary aria-label="Info" ref={button} onClick={(event) => {
          event.preventDefault();
          setMode(mode === "pinned" ? "closed" : "pinned");
        }}>
          <span>Info</span><ChevronDown className="site-links-chevron" size={15} aria-hidden="true" />
          <Ellipsis className="info-more" size={17} aria-hidden="true" />
        </summary>
        <div className="site-links-panel">
          {guidePaths.map((path) => <a key={path} href={path}>{path === "/faq" ? "FAQ" : pages[path].title}</a>)}
          <SiteLinks />
        </div>
      </details>
    </div>
  );
}
