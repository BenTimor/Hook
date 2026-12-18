import { FileText, FolderClosed } from "lucide-react";

import type { ChatPath } from "./types";
import "./chat.css";

/**
 * The tail of a path: what a chip has room for. The whole path is its `title`,
 * so a long one is a hover away and two files with the same name are told apart
 * by pointing at them.
 */
export function pathLabel(entry: ChatPath): string {
  const parts = entry.path.split(/[\\/]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : entry.path;
}

/**
 * The files and folders a message points the agent at, drawn above what the
 * person wrote. A path is part of the message, not of the conversation: it sits
 * on the message it was attached to and nowhere else.
 */
export function MessagePaths({ paths }: { paths?: ChatPath[] }) {
  if (!paths || paths.length === 0) return null;
  return (
    <div className="msg-paths">
      {paths.map((entry) => (
        <span className="msg-path" key={entry.path} title={entry.path}>
          {entry.kind === "folder" ? (
            <FolderClosed size={12} strokeWidth={1.9} />
          ) : (
            <FileText size={12} strokeWidth={1.9} />
          )}
          <span className="msg-path-label" dir="auto">
            {pathLabel(entry)}
          </span>
        </span>
      ))}
    </div>
  );
}
