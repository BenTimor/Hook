import { useEffect, useRef, useState } from "react";
import { ChevronDown, Ellipsis } from "lucide-react";
import { chatWeb, discordInvite, guidePaths, pages, repository, workspaceWeb } from "./publicContent";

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

/** The repository is open source, so the mark sits beside the Discord link. */
export function GitHubLink({ compact = false }: { compact?: boolean }) {
  return <a className="github-link" data-compact={compact || undefined} href={repository}
    target="_blank" rel="noopener noreferrer" aria-label="Hook on GitHub (opens in a new tab)" title="Hook on GitHub">
    <svg width="20" height="20" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" focusable="false">
      <path d="M6.766 11.328c-2.063-.25-3.516-1.734-3.516-3.656 0-.781.281-1.625.75-2.188-.203-.515-.172-1.609.063-2.062.625-.078 1.468.25 1.968.703.594-.187 1.219-.281 1.985-.281.765 0 1.39.094 1.953.265.484-.437 1.344-.765 1.969-.687.218.422.25 1.515.046 2.047.5.593.766 1.39.766 2.203 0 1.922-1.453 3.375-3.547 3.64.531.344.89 1.094.89 1.954v1.625c0 .468.391.734.86.547C13.781 14.359 16 11.53 16 8.03 16 3.61 12.406 0 7.984 0 3.563 0 0 3.61 0 8.031a7.88 7.88 0 0 0 5.172 7.422c.422.156.828-.125.828-.547v-1.25c-.219.094-.5.156-.75.156-1.031 0-1.64-.562-2.078-1.609-.172-.422-.36-.672-.719-.719-.187-.015-.25-.093-.25-.187 0-.188.313-.328.625-.328.453 0 .844.281 1.25.86.313.452.64.655 1.031.655s.641-.14 1-.5c.266-.265.47-.5.657-.656"/>
    </svg>
    {!compact && <span>GitHub</span>}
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
      <nav aria-label="Community, legal and contact"><GitHubLink /><span aria-hidden="true">·</span><DiscordLink /><span aria-hidden="true">·</span><SiteLinks /></nav>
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
