import { useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Flag, X } from "lucide-react";

import {
  DocumentExportDialog,
  PreviewQuickActions,
  ReportContentDialog,
  WorkspacePreview,
  reportableFrom,
  type DocumentExportRequest,
  type DocumentExportResult,
  type WorkspaceDocument,
  type WorkspacePreviewBody,
} from "@hook/chat";
import {
  DocumentMarkdown,
  ensurePictures,
  embedsReady,
  paginateMarkdown,
  pictureIdsIn,
  readDocumentMeta,
  splitMarkdownPages,
  withDocumentMeta,
} from "@hook/markdown";
import {
  laidOut,
  layOutForPrint,
  paperSheet,
  picturesReady,
  printDialog,
  withPaper,
} from "../../../workspace/src/lib/pdf";

import { mobile } from "../lib/api";
import { BACK_LAYER, useBackHandler } from "../lib/back";
import { useMobileChat } from "../store/useMobileChat";

/**
 * The preview, as a sheet.
 *
 * The desktop gives a Workspace board a 440px column beside the chat; a phone
 * has nowhere to put that column, so the same renderer comes up from the
 * bottom over the conversation and can be dismissed by swiping it away. What
 * it draws is identical — `WorkspacePreview` takes the JSON `workspace_preview`
 * returned and owns no frame.
 */
export function PreviewSheet({
  onOpenWorkspace,
}: {
  onOpenWorkspace?: (document: WorkspaceDocument) => void;
}) {
  const preview = useMobileChat((s) => s.preview);
  const open = useMobileChat((s) => s.previewOpen);
  const setOpen = useMobileChat((s) => s.setPreviewOpen);
  const [reporting, setReporting] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportChanged, setExportChanged] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [printPages, setPrintPages] = useState<
    { number: number; markdown: string; layout: "portrait" | "landscape" }[] | null
  >(null);
  const sheet = useRef<HTMLDivElement>(null);

  // The gesture closes the sheet before it closes the chat, and the report
  // dialog before the sheet.
  useBackHandler(BACK_LAYER.sheet, open, () => setOpen(false));
  useBackHandler(BACK_LAYER.dialog, open && reporting, () => setReporting(false));

  const previewDocument =
    preview?.active && preview.kind === "document" ? preview.document : undefined;
  const pageSize = previewDocument
    ? readDocumentMeta(previewDocument.markdown).pages ?? "a4"
    : "a4";
  const totalPages = useMemo(() => {
    if (!previewDocument) return 1;
    return splitMarkdownPages(paginateMarkdown(previewDocument.markdown, pageSize)).length;
  }, [previewDocument, pageSize]);

  if (!preview?.active || !open) return null;

  const page = preview.kind === "page";
  const body: WorkspacePreviewBody = {
    kind: preview.kind === "page" ? "board" : (preview.kind ?? "board"),
    document: preview.document,
    task: preview.task,
    comments: preview.comments,
    board: preview.board,
    tasks: preview.tasks,
    roadmap: preview.roadmap,
    milestones: preview.milestones,
    brainstorm: preview.brainstorm,
    ideas: preview.ideas,
  };
  const reportTarget = page ? null : reportableFrom(body);
  const canReport = Boolean(reportTarget && reportTarget.excerpt.trim());

  const openExport = () => {
    if (!previewDocument) return;
    setExportChanged(false);
    setExportOpen(true);
    void mobile
      .wsRequest("GET", `/documents/${previewDocument.id}`)
      .then((result) => {
        const current = (result as { document?: WorkspaceDocument }).document;
        if (current && current.rev !== previewDocument.rev) setExportChanged(true);
      })
      .catch(() => {
        // A preview from a sleeping host can still export the copy on screen.
      });
  };

  const runExport = async (request: DocumentExportRequest): Promise<DocumentExportResult> => {
    if (!previewDocument || exporting) return { ok: false, error: "Another export is already running." };
    const markdown = previewDocument.markdown;
    const size = readDocumentMeta(markdown).pages ?? "a4";
    setExporting(true);
    const paper = withPaper(size);
    try {
      const all = splitMarkdownPages(paginateMarkdown(markdown, size));
      const wanted = request.pages ?? all.map((page) => page.number);
      const chosen = all
        .filter((page) => wanted.includes(page.number))
        .map((page) => ({
          number: page.number,
          markdown: withDocumentMeta(markdown, page.markdown),
          layout: page.layout,
        }));
      setPrintPages(chosen);
      const printMarkdown = chosen.map((page) => page.markdown).join("\n");
      await laidOut();
      await ensurePictures(pictureIdsIn(printMarkdown));
      await picturesReady();
      if (sheet.current) {
        await layOutForPrint(sheet.current, () => embedsReady(), paperSheet(size).widthIn);
      }
      const result = await mobile.exportPdf(request.fileName, paperSheet(size));
      if (!result.direct) await printDialog();
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "Could not export this PDF.",
      };
    } finally {
      paper();
      setExporting(false);
      setPrintPages(null);
    }
  };

  return (
    <div className="sheet-backdrop" onMouseDown={() => setOpen(false)}>
      <div
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-label={preview.title ?? "Preview"}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="sheet-grip" aria-hidden="true" />
        <header className="sheet-head">
          <div className="sheet-heading">
            <div className="sheet-title">{preview.title ?? "Preview"}</div>
            <div className="sheet-note">
              {page
                ? preview.deviceName || "Preview"
                : "Hook Workspace"}
            </div>
          </div>
          {previewDocument && (
            <PreviewQuickActions
              onOpenWorkspace={onOpenWorkspace ? () => {
                setOpen(false);
                onOpenWorkspace(previewDocument);
              } : undefined}
              onExport={openExport}
              exporting={exporting}
            />
          )}
          {canReport && reportTarget ? (
            <button
              className="icon-btn"
              title={`Report this ${reportTarget.kind}`}
              onClick={() => setReporting(true)}
            >
              <Flag strokeWidth={1.8} />
            </button>
          ) : null}
          <button className="icon-btn" title="Close" onClick={() => setOpen(false)}>
            <X strokeWidth={2} />
          </button>
        </header>

        <div className="sheet-body">
          {page ? (
            preview.url ? (
              <iframe
                className="phone-preview-frame"
                title={preview.title ?? "Preview"}
                src={`${preview.url}${preview.url.includes("?") ? "&" : "?"}v=${preview.version ?? 0}`}
                sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
              />
            ) : (
              <p className="settings-help">
                This preview lives on {preview.deviceName || "another machine"}. It
                will load when that machine is connected.
              </p>
            )
          ) : (
            <WorkspacePreview body={body} linkMode="tap" />
          )}
        </div>

        {reporting && reportTarget ? (
          <ReportContentDialog
            target={reportTarget}
            onClose={() => setReporting(false)}
            submit={(input) =>
              mobile.reportContent({
                chatId: preview.chatId,
                target: {
                  kind: reportTarget.kind,
                  id: reportTarget.id,
                  projectId: reportTarget.projectId,
                  title: reportTarget.title,
                },
                reason: input.reason,
                note: input.note,
                content: reportTarget.excerpt,
              })
            }
          />
        ) : null}

        {previewDocument && (
          <DocumentExportDialog
            open={exportOpen}
            title={previewDocument.title}
            totalPages={totalPages}
            changed={exportChanged}
            onClose={() => setExportOpen(false)}
            onExport={runExport}
          />
        )}

        {printPages !== null &&
          createPortal(
            <div className="ws-print" ref={sheet} data-pages={pageSize}>
              {printPages.map((page) => (
                <section
                  className="ws-print-page"
                  data-page={page.number}
                  data-layout={page.layout}
                  key={page.number}
                >
                  <DocumentMarkdown markdown={page.markdown} imageLoading="eager" />
                  <footer className="ws-print-page-footer">Page {page.number}</footer>
                </section>
              ))}
            </div>,
            document.body,
          )}
      </div>
    </div>
  );
}
