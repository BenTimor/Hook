/**
 * Hook Workspace's mark as a line icon: the same three shapes as
 * `WorkspaceMark` — circle, square, triangle (triangle, square, circle read
 * from the right) — drawn in one stroke at the weight of the interface's other
 * icons instead of a filled tile, so it can sit beside a Lucide glyph in the
 * app rail without reading as a second logo.
 *
 * Three small marks need air between them to stay three: the shapes are sized
 * so a 1.2-unit gap survives at the 24px the rail draws this icon at.
 */
export function WorkspaceIcon({
  className,
  size = 19,
  strokeWidth = 1.8,
}: {
  className?: string;
  size?: number;
  strokeWidth?: number;
}) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="3.63" cy="12" r="2.68" />
      <rect x="9.31" y="9.32" width="5.37" height="5.37" rx="1.1" />
      <path d="M17.68 15.1h5.37l-2.69-5.6z" />
    </svg>
  );
}
