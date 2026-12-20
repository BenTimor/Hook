import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, Ellipsis } from "lucide-react";
import { chatWeb, guidePaths, mobilePath, pages, workspacePath, workspaceWeb } from "./publicContent";

export function ProductLinks({ current, canOpenApps = false }: {
  current?: "workspace" | "mobile";
  canOpenApps?: boolean;
}) {
  const publicLinks = (
    <>
      <a className="product-link" href={workspacePath} aria-current={current === "workspace" ? "page" : undefined}>Workspace</a>
      <span className="browser-coming-soon">Browser <span>Soon</span></span>
      <a className="product-link" href={mobilePath} aria-current={current === "mobile" ? "page" : undefined}>Mobile</a>
    </>
  );

  return (
    <nav className="product-links" aria-label="Hook products">
      {canOpenApps ? (
        <>
          <a className="product-link" href={chatWeb}>Chat</a>
          <a className="product-link" href={workspaceWeb}>Workspace</a>
          <SiteDropdown label="Products" kind="product-menu">
            <a href="/" aria-current={!current ? "page" : undefined}>Chat</a>
            {publicLinks}
          </SiteDropdown>
        </>
      ) : publicLinks}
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
  return (
    <SiteDropdown label="Info" kind="info-menu">
      {guidePaths.map((path) => <a key={path} href={path}>{path === "/faq" ? "FAQ" : pages[path].title}</a>)}
      <SiteLinks />
    </SiteDropdown>
  );
}

function SiteDropdown({ label, kind, children }: {
  label: string;
  kind: "product-menu" | "info-menu";
  children: ReactNode;
}) {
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
    <div ref={nav} className={`site-links ${kind}`}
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
        <summary aria-label={label} ref={button} onClick={(event) => {
          event.preventDefault();
          setMode(mode === "pinned" ? "closed" : "pinned");
        }}>
          <span>{label}</span><ChevronDown className="site-links-chevron" size={15} aria-hidden="true" />
          {kind === "info-menu" && <Ellipsis className="info-more" size={17} aria-hidden="true" />}
        </summary>
        <div className="site-links-panel">{children}</div>
      </details>
    </div>
  );
}
