import { create } from "zustand";

/** The places this window can be: Hook Chat, and Hook Workspace. */
export type Space = "chat" | "workspace";

/** Where the window was last time, so reopening lands in the same space. */
const LAST_SPACE_KEY = "hook.shell.space";

function readLastSpace(): Space {
  try {
    return localStorage.getItem(LAST_SPACE_KEY) === "workspace" ? "workspace" : "chat";
  } catch {
    return "chat";
  }
}

function remember(space: Space) {
  try {
    localStorage.setItem(LAST_SPACE_KEY, space);
  } catch {
    // A window that cannot write its preferences still switches spaces.
  }
}

/**
 * Which space the window is showing, and the little that belongs to the frame
 * rather than to either half: which space is open, and a Workspace document a
 * preview asked to open.
 *
 * The two halves are the products' own trees (`useChatStore`,
 * `useWorkspaceStore`); this is only the frame around them, kept apart so a
 * space change does not wake either store.
 */
interface ShellState {
  space: Space;
  /** A Workspace document the preview asked to open; the host clears it once open. */
  workspaceTarget: { projectId: string; documentId: string } | null;
  /** Workspace has been opened at least once: after that it stays mounted, hidden. */
  workspaceReady: boolean;
  show: (space: Space) => void;
  openWorkspaceDocument: (target: { projectId: string; documentId: string }) => void;
  clearWorkspaceTarget: () => void;
}

const first = readLastSpace();

export const useShellStore = create<ShellState>((set, get) => ({
  space: first,
  workspaceTarget: null,
  workspaceReady: first === "workspace",
  show: (space) => {
    remember(space);
    set({ space, workspaceReady: get().workspaceReady || space === "workspace" });
  },
  openWorkspaceDocument: (target) => {
    remember("workspace");
    set({ space: "workspace", workspaceReady: true, workspaceTarget: target });
  },
  clearWorkspaceTarget: () => set({ workspaceTarget: null }),
}));
