import { ArrowLeft } from "lucide-react";

import { DocumentMarkdown } from "@hook/markdown";

/** A document opened from the phone's preview, as a screen of its own. */
export function WorkspaceDocumentScreen({
  document,
  onClose,
}: {
  document: { id: string; title: string; markdown: string; rev: number };
  onClose: () => void;
}) {
  return (
    <div className="workspace-document-screen">
      <header className="workspace-document-head">
        <button type="button" className="icon-btn" aria-label="Back to chat" title="Back to chat" onClick={onClose}>
          <ArrowLeft strokeWidth={1.9} />
        </button>
        <div className="workspace-document-heading">
          <strong>{document.title}</strong>
          <span>Hook Workspace</span>
        </div>
      </header>
      <div className="workspace-document-body">
        <DocumentMarkdown
          markdown={document.markdown}
          linkMode="tap"
          onOpen={(url) => window.open(url, "_blank", "noopener,noreferrer")}
        />
      </div>
    </div>
  );
}
