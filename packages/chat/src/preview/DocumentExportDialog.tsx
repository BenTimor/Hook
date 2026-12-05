import { useEffect, useMemo, useState } from "react";
import { Dialog } from "@hook/ui";
import { exportFileName, pageSelectionSummary, parsePageSelection } from "@hook/markdown";

import "./export-dialog.css";

export interface DocumentExportRequest {
  /** Null means every page. */
  pages: number[] | null;
  fileName: string;
}

export type DocumentExportResult =
  | { ok: true }
  | { ok: false; error: string };

/**
 * One PDF export dialog for every surface that shows a document.
 *
 * The host does the writing: a window has a silent PDF writer, a browser has a
 * print dialog and a phone has to say what it cannot do — but the question is
 * the same, so the answer cannot drift between them.
 */
export function DocumentExportDialog({
  open,
  title,
  totalPages,
  changed = false,
  onClose,
  onExport,
}: {
  open: boolean;
  title: string;
  totalPages: number;
  /** The panel's copy is older than the document it names. */
  changed?: boolean;
  onClose: () => void;
  onExport: (request: DocumentExportRequest) => Promise<DocumentExportResult>;
}) {
  const [range, setRange] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");

  useEffect(() => {
    if (!open) return;
    setRange("");
    setBusy(false);
    setFailure("");
  }, [open]);

  const entered = range.trim() !== "";
  const selection = useMemo(
    () => (entered ? parsePageSelection(range, totalPages) : null),
    [entered, range, totalPages],
  );
  const pages = selection ? selection.pages : null;
  const reason = selection?.error ?? "";
  const disabled = busy || Boolean(reason);
  const fileName = exportFileName(title, pages, totalPages);

  const exportNow = async () => {
    if (disabled) return;
    setBusy(true);
    setFailure("");
    try {
      const result = await onExport({ pages, fileName });
      if (result.ok) onClose();
      else setFailure(result.error);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Could not export this PDF.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      title="Export PDF"
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={
        <>
          <span id="doc-export-reason" className="doc-export-reason" role={reason ? "alert" : undefined}>
            {reason || failure}
          </span>
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" disabled={disabled} onClick={() => void exportNow()}>
            {busy ? "Exporting…" : entered ? "Export" : "Quick Export"}
          </button>
        </>
      }
    >
      <div className="doc-export">
        <fieldset className="doc-export-fieldset">
          <legend>Pages</legend>
          <label className="doc-export-range">
            <span>Pages to export</span>
            <input
              className="text-input"
              type="text"
              inputMode="numeric"
              dir="ltr"
              value={range}
              placeholder="1-3, 7, 9-12"
              aria-describedby={reason ? "doc-export-reason" : "doc-export-summary"}
              aria-invalid={Boolean(reason)}
              onChange={(event) => {
                setRange(event.target.value);
                setFailure("");
              }}
            />
          </label>
          <p id="doc-export-summary" className="doc-export-summary" aria-live="polite">
            {entered
              ? selection?.error
                ? selection.error
                : pageSelectionSummary(selection?.pages ?? [], totalPages)
              : `All ${totalPages} page${totalPages === 1 ? "" : "s"}`}
          </p>
          <p className="doc-export-hint">
            Leave empty to export every page. A PDF is always paginated; a continuous document uses A4.
          </p>
        </fieldset>

        {changed && (
          <p className="doc-export-changed" role="status">
            This document changed since the panel loaded. This export uses the version shown here.
          </p>
        )}
        {failure && (
          <p className="doc-export-error" role="alert">
            {failure}
          </p>
        )}
        <p className="doc-export-file">
          File: <strong>{fileName}</strong>
        </p>
      </div>
    </Dialog>
  );
}
