/**
 * The sidebar's list: search results, or conversations by age, or the two
 * sentences an empty list gets.
 *
 * The frame around it (the wordmark, New chat, the search field, the foot) is the
 * app's, because that is where the products differ — the desktop has a
 * Chat/Workspace switch and a sub-agent tree, the tab has neither.
 */

import type { ReactNode } from "react";
import { Pin } from "lucide-react";

import { ChatRow, type RowActions } from "./ChatRow";
import type { ShellChat, ShellGroup, ShellHit } from "./types";

interface Props<T extends ShellChat> {
  groups: ShellGroup<T>[];
  activeId: string | null;
  onSelect: (id: string) => void;
  /** The verbs for one row. Absent means rows are read-only. */
  actions?: (chat: T) => RowActions;
  /** Search results, when a query is in the field; `null` means no query. */
  hits?: ShellHit<T>[] | null;
  /** What to say when a query matched nothing. */
  noMatches?: (query: string) => ReactNode;
  /** Shown under the list, after the groups: the sub-agent tree. */
  after?: ReactNode;
}

export function ChatList<T extends ShellChat>({
  groups,
  activeId,
  onSelect,
  actions,
  hits,
  noMatches,
  after,
}: Props<T>) {
  const row = (chat: T) => {
    const verbs = actions?.(chat) ?? {};
    return (
      <ChatRow
        key={chat.id}
        chat={chat}
        active={chat.id === activeId}
        actions={{ onSelect: () => onSelect(chat.id), ...verbs }}
      />
    );
  };

  if (hits !== null && hits !== undefined) {
    if (!hits.length) {
      return <div className="sidebar-empty">{noMatches?.("") ?? "No matches."}</div>;
    }
    return (
      <>
        {hits.map((hit) => (
          <button
            key={hit.chat.id}
            className="result"
            data-active={hit.chat.id === activeId}
            onClick={() => onSelect(hit.chat.id)}
          >
            <span className="result-title">
              {hit.chat.pinned && <Pin className="row-pin" strokeWidth={2} />}
              {hit.chat.title}
            </span>
            <span className="hit-snippet">{hit.snippet}</span>
          </button>
        ))}
      </>
    );
  }

  if (!groups.length) {
    return (
      <div className="sidebar-empty">
        No conversations yet.
        <br />
        Ask something to start one.
      </div>
    );
  }

  return (
    <>
      {groups.map((group) => (
        <div key={group.label}>
          <div className="group-label">{group.label}</div>
          {group.chats.map((chat) => row(chat))}
        </div>
      ))}
      {after}
    </>
  );
}
