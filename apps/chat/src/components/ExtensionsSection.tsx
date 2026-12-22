import { useMemo } from "react";

import { ExtensionsSettingsSection } from "@hook/chat";

import { api } from "../lib/bridge";
import { useChatStore } from "../store/useChatStore";

/**
 * Installed extensions, their declared permissions and the switch that starts
 * them. Installing copies to this computer disabled; enabling is the consent
 * step. The backend still enforces every permission at the host boundary.
 */
export function ExtensionsSection() {
  const settings = useChatStore((s) => s.settings);
  const extensions = settings?.extensions ?? [];

  const extensionApi = useMemo(
    () => ({
      pickSource: (kind: "folder" | "archive") => api.pickExtensionSource(kind),
      install: async (path: string) => {
        const next = await api.installExtension(path);
        useChatStore.setState({ settings: next });
        return next.extensions;
      },
      setEnabled: async (id: string, enabled: boolean) => {
        const next = await api.setExtensionEnabled(id, enabled);
        useChatStore.setState({ settings: next });
        return next.extensions;
      },
      remove: async (id: string) => {
        const next = await api.removeExtension(id);
        useChatStore.setState({ settings: next });
        return next.extensions;
      },
      setSetting: async (id: string, key: string, value: unknown) => {
        const next = await api.setExtensionSetting(id, key, value);
        useChatStore.setState({ settings: next });
        return next.extensions;
      },
    }),
    [],
  );

  return (
    <ExtensionsSettingsSection extensions={extensions} api={extensionApi} />
  );
}
