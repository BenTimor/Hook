/**
 * The chat product's shell: the sidebar, its rows, and the hero above an empty
 * conversation.
 *
 * These were `apps/chat/src/components` and read the desktop's store directly,
 * which is fine for one product and wrong for two. Hook in a browser tab
 * (`apps/web`) is the same product on a different engine, so the markup and the
 * class names are shared here and each app supplies its own state: a prop-driven
 * shell cannot drift from the window it draws in, and `@hook/chat/window.css` is
 * the stylesheet both import.
 *
 * What is *not* here is anything a product owns: the search debounce, the
 * sub-agent tree, the legacy coding-chat menu items. A row takes an `actions`
 * object of callbacks and two slots (`badge`, `meta`), so an app adds its own
 * verbs without this file learning what a coding chat is.
 */

import type { LucideIcon } from "lucide-react";

/** One row in the list. `updatedAt` is what groups it. */
export interface ShellChat {
  id: string;
  title: string;
  /** Milliseconds since the epoch. */
  updatedAt: number;
  pinned?: boolean;
  /** A turn is running in this conversation right now. */
  busy?: boolean;
  /** This conversation is only on this computer. */
  unsynced?: boolean;
}

export interface ShellGroup<T extends ShellChat = ShellChat> {
  label: string;
  chats: T[];
}

/** A search result: the row, plus the line that matched. */
export interface ShellHit<T extends ShellChat = ShellChat> {
  chat: T;
  snippet: string;
}

export interface ShellSuggestion {
  icon: LucideIcon;
  label: string;
}

const DAY = 24 * 60 * 60 * 1000;

/**
 * Conversations by age, pinned first and out of the buckets.
 *
 * The clock is the device's: "Today" is the person's today, which is why this is
 * not computed on the server.
 */
export function groupChats<T extends ShellChat>(chats: T[]): ShellGroup<T>[] {
  const pinned = chats.filter((chat) => chat.pinned);
  const rest = chats.filter((chat) => !chat.pinned);

  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const today = startOfToday.getTime();

  const buckets: ShellGroup<T>[] = [
    { label: "Today", chats: [] },
    { label: "Yesterday", chats: [] },
    { label: "Previous 7 days", chats: [] },
    { label: "Previous 30 days", chats: [] },
    { label: "Older", chats: [] },
  ];

  for (const chat of rest) {
    const at = chat.updatedAt;
    if (at >= today) buckets[0].chats.push(chat);
    else if (at >= today - DAY) buckets[1].chats.push(chat);
    else if (at >= today - 7 * DAY) buckets[2].chats.push(chat);
    else if (at >= today - 30 * DAY) buckets[3].chats.push(chat);
    else buckets[4].chats.push(chat);
  }

  const out: ShellGroup<T>[] = [];
  if (pinned.length) out.push({ label: "Pinned", chats: pinned });
  for (const bucket of buckets) {
    if (bucket.chats.length) out.push(bucket);
  }
  return out;
}
