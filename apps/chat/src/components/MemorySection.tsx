import { useMemo } from "react";

import { MemorySettingsSection } from "@hook/chat";

import { api, onSyncEvent } from "../lib/bridge";
import { useChatStore } from "../store/useChatStore";

/** What the chat remembers between conversations. */
export function MemorySection() {
  const select = useChatStore((s) => s.select);
  const closeSettings = useChatStore((s) => s.closeSettings);

  const memoryApi = useMemo(
    () => ({
      list: () => api.memoryList(),
      save: (text: string, pinned: boolean) => api.memorySave(text, pinned),
      update: (id: string, text: string | null, pinned: boolean | null) =>
        api.memoryUpdate(id, text, pinned),
      delete: (id: string) => api.memoryDelete(id),
      clear: () => api.memoryClear(),
      setEnabled: (enabled: boolean) => api.memorySetEnabled(enabled),
    }),
    [],
  );

  const subscribe = useMemo(
    () => (listener: () => void) =>
      onSyncEvent((event) => {
        if (event.memory) listener();
      }),
    [],
  );

  return (
    <MemorySettingsSection
      api={memoryApi}
      subscribe={subscribe}
      onOpenChat={(chatId) => {
        closeSettings();
        void select(chatId);
      }}
    />
  );
}
