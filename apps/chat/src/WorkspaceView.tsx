import { Workspace } from "../../workspace/src/App";
import type { AuthView } from "../../workspace/src/lib/bridge";

import { useChatStore } from "./store/useChatStore";
import { isMac } from "./lib/utils";
import type { AuthView as ChatAuthView } from "./lib/types";

/**
 * Hook Workspace, rendered inside the chat window.
 *
 * This is the Workspace product's own `Workspace` tree — its store, boards,
 * documents, properties, templates, editor and preferences — not a second
 * implementation of any of them. What the chat product adds is the window it
 * lives in: the rail beside it chooses the space, and this half is embedded in
 * that window's frame (`embedded`) instead of drawing a window card of its
 * own, so the two spaces share one rail, one frame and one Settings.
 */
export function WorkspaceView({
  auth,
  maximized,
  onAuth,
  onOpenSettings,
  initialOpen,
  onInitialOpenDone,
}: {
  auth: ChatAuthView;
  maximized: boolean;
  onAuth: (view: ChatAuthView) => void;
  /** The one Settings of the window: the host's, opened on a page. */
  onOpenSettings?: (page?: string | null) => void;
  initialOpen?: { projectId: string; documentId: string } | null;
  onInitialOpenDone?: () => void;
}) {
  const addProvider = useChatStore((s) => s.openProviderOnboarding);
  return (
    <Workspace
      auth={auth}
      onAddProvider={addProvider}
      setAuth={(view: AuthView) => onAuth(view as ChatAuthView)}
      maximized={maximized}
      windowControls={!isMac}
      embedded
      onOpenSettings={onOpenSettings}
      initialOpen={initialOpen}
      onInitialOpenDone={onInitialOpenDone}
    />
  );
}
