import { Workspace } from "../../workspace/src/App";
import type { AuthView } from "../../workspace/src/lib/bridge";

import { useChatStore } from "./store/useChatStore";
import { connectedProvider } from "./lib/onboarding";
import { isMac } from "./lib/utils";
import type { AuthView as ChatAuthView } from "./lib/types";

/**
 * Hook Workspace, rendered inside the chat window.
 *
 * This is the Workspace product's own `Workspace` tree — its store, boards,
 * documents, properties, templates, editor and preferences — not a second
 * implementation of any of them. What the chat product adds is the window it
 * lives in: the Windows buttons stay on Windows, and the native traffic lights
 * are left to macOS.
 */
export function WorkspaceView({
  auth,
  maximized,
  onAuth,
  onChat,
  initialOpen,
  onInitialOpenDone,
}: {
  auth: ChatAuthView;
  maximized: boolean;
  onAuth: (view: ChatAuthView) => void;
  onChat?: () => void;
  initialOpen?: { projectId: string; documentId: string } | null;
  onInitialOpenDone?: () => void;
}) {
  const hasProvider = useChatStore((s) => Boolean(connectedProvider(s.settings)));
  const addProvider = useChatStore((s) => s.openProviderOnboarding);
  return (
    <Workspace
      auth={auth}
      onAddProvider={!hasProvider ? addProvider : undefined}
      setAuth={(view: AuthView) => onAuth(view as ChatAuthView)}
      maximized={maximized}
      windowControls={!isMac}
      onChat={onChat}
      initialOpen={initialOpen}
      onInitialOpenDone={onInitialOpenDone}
    />
  );
}
