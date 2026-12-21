import { Download, ExternalLink } from "lucide-react";

/**
 * The way from a browser tab to the installed product.
 *
 * A tab is the whole product except one thing: it is not on the computer. The
 * chat tab's rail, Workspace's rail and Workspace's sign-in card each offer the
 * same link — the product's section on hookcode.io, in a new tab — drawn with
 * the family's quiet accent tint rather than a second primary action.
 *
 * `row` sits at the end of a rail, among rows; `pill` sits under a sign-in
 * button, where every other action is a pill.
 */
export function InstallCta({
  product,
  label,
  hint,
  shape = "row",
}: {
  /** The product's installation section on hookcode.io. */
  product: "chat" | "workspace";
  /** What the link says: "Get Hook for desktop". */
  label: string;
  /**
   * The words a rail this narrow has no room for ("for desktop"). They join
   * the tooltip and the accessible name; they never lengthen the row.
   */
  hint?: string;
  shape?: "row" | "pill";
}) {
  const sentence = `${label}${hint ? ` ${hint}` : ""} — opens in a new tab`;
  return (
    <a
      className="install-cta"
      data-shape={shape}
      href={`https://hookcode.io/#${product}`}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={sentence}
      title={sentence}
    >
      <Download className="install-cta-icon" strokeWidth={1.9} aria-hidden="true" />
      <span className="install-cta-label">{label}</span>
      <ExternalLink className="install-cta-arrow" strokeWidth={1.9} aria-hidden="true" />
    </a>
  );
}
