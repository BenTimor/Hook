import { useEffect, useRef, useState } from "react";
import { ChevronDown, Ellipsis } from "lucide-react";
import { chatWeb, discordInvite, guidePaths, pages, workspaceWeb } from "./publicContent";

/** A local vector mark keeps the community link independent of third-party scripts. */
export function DiscordLink({ compact = false }: { compact?: boolean }) {
  return <a className="discord-link" data-compact={compact || undefined} href={discordInvite}
    target="_blank" rel="noopener noreferrer" aria-label="Join Hook on Discord (opens in a new tab)" title="Join Hook on Discord">
    <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
      <path fillRule="evenodd" d="M19.7 4.6a18 18 0 0 0-4.5-1.4l-.6 1.2a16 16 0 0 0-5.2 0l-.6-1.2a18 18 0 0 0-4.5 1.4C1.5 8.7.7 12.7 1.1 16.7a18 18 0 0 0 5.5 2.8l1.1-1.8-1.7-.8.4-.3c3.6 1.7 7.6 1.7 11.2 0l.4.3-1.7.8 1.1 1.8a18 18 0 0 0 5.5-2.8c.5-4.6-.8-8.5-3.2-12.1ZM8.4 14.8c-1 0-1.8-.9-1.8-2s.8-2 1.8-2 1.8.9 1.8 2-.8 2-1.8 2Zm7.2 0c-1 0-1.8-.9-1.8-2s.8-2 1.8-2 1.8.9 1.8 2-.8 2-1.8 2Z" clipRule="evenodd" />
    </svg>
    {!compact && <span>Discord</span>}
  </a>;
}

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
      <nav aria-label="Community, legal and contact"><DiscordLink /><span aria-hidden="true">·</span><SiteLinks /></nav>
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
