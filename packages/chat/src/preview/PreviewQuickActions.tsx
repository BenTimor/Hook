import { FileDown, PanelTopOpen } from "lucide-react";

/**
 * The two actions a document preview always offers, in the same order and the
 * same place: the panel header on a desk, the sheet header on a phone.
 */
export function PreviewQuickActions({
  onOpenWorkspace,
  onExport,
  exporting = false,
}: {
  onOpenWorkspace?: () => void;
  onExport?: () => void;
  exporting?: boolean;
}) {
  if (!onOpenWorkspace && !onExport) return null;
  return (
    <div className="preview-quick-actions" role="toolbar" aria-label="Document actions">
      {onOpenWorkspace && (
        <button
          type="button"
          className="icon-btn preview-quick-action"
          title="Open in Workspace"
          aria-label="Open in Workspace"
          onClick={onOpenWorkspace}
        >
          <PanelTopOpen strokeWidth={1.8} />
        </button>
      )}
      {onExport && (
        <button
          type="button"
          className="icon-btn preview-quick-action"
          title="Export PDF"
          aria-label="Export PDF"
          disabled={exporting}
          onClick={onExport}
        >
          <FileDown strokeWidth={1.8} />
        </button>
      )}
    </div>
  );
}
