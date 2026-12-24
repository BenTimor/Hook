import { ArrowUpRight, Play } from "lucide-react";

function MicrosoftStoreMark() {
  return (
    <svg viewBox="0 0 32 32" fill="none" aria-hidden="true">
      <path d="M6 10.5h20l1.5 17H4.5l1.5-17Z" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
      <path d="M11 11V8a5 5 0 0 1 10 0v3" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
      <path d="M11 15h4.3v4.3H11zm5.7 0H21v4.3h-4.3zM11 20.7h4.3V25H11zm5.7 0H21V25h-4.3z" fill="currentColor" />
    </svg>
  );
}

/** Store links share a compact, legible badge across product sections. */
export function StoreLink({ store, href, product }: {
  store: "microsoft" | "google";
  href: string;
  product: string;
}) {
  const name = store === "microsoft" ? "Microsoft Store" : "Google Play";
  return (
    <a className="store-link" href={href} target="_blank" rel="noopener noreferrer" aria-label={`Get ${product} from ${name} (opens in a new tab)`}>
      <span className="store-link-icon">{store === "microsoft" ? <MicrosoftStoreMark /> : <Play size={28} strokeWidth={1.6} aria-hidden="true" />}</span>
      <span className="store-link-copy"><small>{store === "microsoft" ? "Download from" : "Get it on"}</small><strong>{name}</strong></span>
      <ArrowUpRight className="store-link-arrow" size={16} strokeWidth={1.7} aria-hidden="true" />
    </a>
  );
}
