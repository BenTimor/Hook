import { useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";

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
  const button = useRef<HTMLButtonElement>(null);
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
      <button ref={button} type="button" aria-expanded={open} aria-controls="site-links-panel"
        onClick={() => setMode(mode === "pinned" ? "closed" : "pinned")}>
        Info <ChevronDown size={15} aria-hidden="true" />
      </button>
      <div id="site-links-panel" hidden={!open}><SiteLinks /></div>
    </nav>
  );
}
