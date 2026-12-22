import { useMemo } from "react";
import { toast } from "sonner";

import { ImportHistorySection } from "@hook/chat";

import { api, onImportEvent, openExternal } from "../lib/bridge";
import { useChatStore } from "../store/useChatStore";

/** Bringing history over from another assistant. */
export function ImportSection() {
  const refreshChats = useChatStore((s) => s.refreshChats);
  const select = useChatStore((s) => s.select);
  const closeSettings = useChatStore((s) => s.closeSettings);

  const importApi = useMemo(
    () => ({
      pick: (vendor: "chatgpt" | "claude") => api.pickImportFile(vendor),
      scan: (path: string) => api.importScan(path),
      apply: (path: string) => api.importApply(path),
      subscribe: (listener: Parameters<typeof onImportEvent>[0]) => onImportEvent(listener),
    }),
    [],
  );

  return (
    <ImportHistorySection
      api={importApi}
      onOpenUrl={(url) => void openExternal(url)}
      onImported={(result) => {
        void refreshChats();
        toast.success(
          result.imported + result.updated === 1
            ? "Imported 1 conversation"
            : `Imported ${(result.imported + result.updated).toLocaleString()} conversations`,
        );
      }}
      onOpenChat={(chatId) => {
        closeSettings();
        void select(chatId);
      }}
    />
  );
}
