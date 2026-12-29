import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AboutSection,
  AccountSection,
  AnalyticsSettingsSection,
  CloudSyncSettings,
  CompactionSection,
  CreditsSection,
  ExtensionsSettingsSection,
  GeneralSettings,
  ImportHistorySection,
  MachinesSettingsSection,
  MemorySettingsSection,
  ModelProviders,
  ProjectsFolderSection,
  UpdatesSection,
  providerDescription,
  settingsPages,
  type CreditBalanceInfo,
  type DevicesViewInfo,
  type ImportApi,
  type InstalledExtensionInfo,
  type MemoryApi,
  type UpdateInfoLike,
} from "@hook/chat";
import {
  Dialog,
  SettingsLayout,
  applyTheme,
  isTauri,
  type Theme,
} from "@hook/ui";

import {
  api,
  onDevicesEvent,
  onImportEvent,
  openExternal,
  type AuthView,
  type SettingsView,
  type SyncView,
} from "../lib/bridge";

function textOf(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return "Something went wrong.";
}

/**
 * Hook Workspace's settings.
 *
 * The same pages, order, controls and shared sections Hook's chat window uses;
 * the backend is the same `hook-core` too, so what a page changes here is what
 * Hook on this computer shows.
 */
export function WorkspaceSettings({
  open,
  onClose,
  onSignOut,
  initialPage = null,
}: {
  open: boolean;
  onClose: () => void;
  onSignOut: () => Promise<void>;
  /** A page an outside link asked for ("models" from the chat dock's setup button). */
  initialPage?: string | null;
}) {
  const [settings, setSettings] = useState<SettingsView | null>(null);
  const [auth, setAuth] = useState<AuthView | null>(null);
  const [sync, setSync] = useState<SyncView | null>(null);
  const [devices, setDevices] = useState<DevicesViewInfo | null>(null);
  const [version, setVersion] = useState("");
  const [update, setUpdate] = useState<UpdateInfoLike | null>(null);
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [closing, setClosing] = useState(false);
  const [credits, setCredits] = useState<CreditBalanceInfo | null>(null);
  const [creditsLoading, setCreditsLoading] = useState(false);
  const [creditsError, setCreditsError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"logout" | "theme" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [themeError, setThemeError] = useState<string | null>(null);

  const loadCredits = useCallback(() => {
    setCreditsLoading(true);
    setCreditsError(null);
    void api
      .creditsBalance()
      .then((balance) => setCredits(balance))
      .catch((caught) => setCreditsError(textOf(caught)))
      .finally(() => setCreditsLoading(false));
  }, []);

  const refreshDevices = useCallback(() => {
    void api
      .devicesList()
      .then(setDevices)
      .catch(() => {});
  }, []);

  const refreshSync = useCallback(() => {
    void api
      .syncStatus()
      .then(setSync)
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setError(null);
    setThemeError(null);
    setUpdate(null);
    setCredits(null);
    setCreditsError(null);
    void Promise.all([
      api.getSettings(),
      api.authRefresh(),
      api.syncStatus(),
      api.appInfo(),
    ])
      .then(([nextSettings, nextAuth, nextSync, info]) => {
        if (!alive) return;
        applyTheme(nextSettings.theme);
        setSettings(nextSettings);
        setAuth(nextAuth);
        setSync(nextSync);
        setVersion(info.version);
      })
      .catch((caught) => {
        if (alive) setError(textOf(caught));
      });
    loadCredits();
    refreshDevices();
    return () => {
      alive = false;
    };
  }, [open, loadCredits, refreshDevices]);

  useEffect(() => {
    if (!open) return;
    return onDevicesEvent(setDevices);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const timer = window.setInterval(refreshSync, 5000);
    return () => window.clearInterval(timer);
  }, [open, refreshSync]);

  const signOut = async () => {
    setBusy("logout");
    setError(null);
    try {
      await onSignOut();
      onClose();
    } catch (caught) {
      setError(textOf(caught));
    } finally {
      setBusy(null);
    }
  };

  const signIn = () => {
    void api.authLogin().then(setAuth).catch((caught) => setError(textOf(caught)));
  };

  const changeTheme = async (theme: Theme) => {
    const previous = settings;
    applyTheme(theme);
    setSettings(previous ? { ...previous, theme } : previous);
    setBusy("theme");
    setThemeError(null);
    try {
      const next = await api.setTheme(theme);
      setSettings(next);
      applyTheme(next.theme);
    } catch (caught) {
      applyTheme(previous?.theme ?? "light");
      setSettings(previous);
      setThemeError(textOf(caught));
    } finally {
      setBusy(null);
    }
  };

  const setAdvanced = (enabled: boolean) => {
    void api
      .setAdvancedMode(enabled)
      .then(setSettings)
      .catch((caught) => setError(textOf(caught)));
  };

  const setCompaction = (auto: boolean, atPercent: number, self: boolean) => {
    void api
      .setCompaction(auto, atPercent, self)
      .then(setSettings)
      .catch((caught) => setError(textOf(caught)));
  };

  const memoryApi = useMemo<MemoryApi>(
    () => ({
      list: () => api.memoryList(),
      save: (text, pinned) => api.memorySave(text, pinned),
      update: (id, text, pinned) => api.memoryUpdate(id, text, pinned),
      delete: (id) => api.memoryDelete(id),
      clear: () => api.memoryClear(),
      setEnabled: (enabled) => api.memorySetEnabled(enabled),
    }),
    [],
  );

  const importApi = useMemo<ImportApi>(
    () => ({
      pick: (vendor) => api.pickImportFile(vendor),
      scan: (path) => api.importScan(path),
      apply: (path) => api.importApply(path),
      subscribe: (listener) => onImportEvent(listener),
    }),
    [],
  );

  const extensionApi = useMemo(
    () => ({
      pickSource: (kind: "folder" | "archive") => api.pickExtensionSource(kind),
      install: async (path: string) => {
        const next = await api.installExtension(path);
        setSettings(next);
        return (next.extensions ?? []) as InstalledExtensionInfo[];
      },
      setEnabled: async (id: string, enabled: boolean) => {
        const next = await api.setExtensionEnabled(id, enabled);
        setSettings(next);
        return (next.extensions ?? []) as InstalledExtensionInfo[];
      },
      remove: async (id: string) => {
        const next = await api.removeExtension(id);
        setSettings(next);
        return (next.extensions ?? []) as InstalledExtensionInfo[];
      },
      setSetting: async (id: string, key: string, value: unknown) => {
        const next = await api.setExtensionSetting(id, key, value);
        setSettings(next);
        return (next.extensions ?? []) as InstalledExtensionInfo[];
      },
    }),
    [],
  );

  const providers = (settings?.providers ?? []).map((provider) => ({
    id: provider.id ?? provider.baseUrl,
    name: provider.name ?? "Your provider",
    baseUrl: provider.baseUrl,
    model: provider.model,
    models: provider.models ?? [provider.model],
    hasKey: provider.hasKey,
  }));

  const signedIn = Boolean(auth?.signedIn);
  const desktop = isTauri();

  const checkUpdate = () => {
    setChecking(true);
    void api
      .checkUpdate()
      .then(setUpdate)
      .catch((caught) => setError(textOf(caught)))
      .finally(() => setChecking(false));
  };

  const installUpdate = () => {
    if (update?.channel === "store") {
      setClosing(true);
      void api
        .openStoreUpdate()
        .catch((caught) => setError(textOf(caught)))
        .finally(() => setClosing(false));
      return;
    }
    setInstalling(true);
    void api
      .installUpdate()
      .catch((caught) => setError(textOf(caught)))
      .finally(() => setInstalling(false));
  };

  const pages = settingsPages({
    general: (
      <GeneralSettings
        theme={settings?.theme ?? "light"}
        onTheme={(next) => void changeTheme(next)}
        themeBusy={busy === "theme"}
        themeError={themeError}
        appearanceHelp="Dark mode paints this window and the Workspace view inside it. It does not change what a document exports or prints: paper stays white."
        advancedMode={Boolean(settings?.advancedMode)}
        onAdvanced={setAdvanced}
      />
    ),
    conversations: (
      <CompactionSection
        auto={settings?.compactAuto ?? true}
        atPercent={settings?.compactAtPercent ?? 70}
        self={settings?.compactSelf ?? true}
        onChange={setCompaction}
      />
    ),
    account: (
      <>
        <AccountSection
          account={{
            signedIn,
            name: auth?.name,
            email: auth?.email,
            local: auth?.local,
          }}
          busy={busy === "logout"}
          error={error}
          onSignIn={signIn}
          onSignOut={() => void signOut()}
          onOpenUrl={(url) => void openExternal(url)}
        />
        {signedIn && (
          <CreditsSection
            credits={credits}
            loading={creditsLoading}
            error={creditsError}
            onRefresh={loadCredits}
            refreshDisabled={creditsLoading}
          />
        )}
      </>
    ),
    models: (
      <ModelProviders
        providers={providers}
        saveProvider={async (input) => {
          setSettings(await api.saveProvider(input));
        }}
        deleteProvider={async (id) => {
          setSettings(await api.deleteProvider(id));
        }}
        discoverModels={api.customModels}
        onSetupEvent={api.trackProviderSetup}
        description={providerDescription(settings?.cloudSync !== false)}
        openUrl={(url) => { void openExternal(url); }}
        openRouter={() => api.openRouter()}
        scanImports={() => api.providerImports()}
      />
    ),
    memory: <MemorySettingsSection api={memoryApi} />,
    data: (
      <>
        <CloudSyncSettings
          signedIn={signedIn}
          enabled={settings?.cloudSync !== false}
          local={auth?.local}
          available={sync?.available ?? true}
          state={sync?.state ?? "idle"}
          pending={sync?.pending ?? 0}
          message={sync?.message}
          onToggle={(enabled) => {
            void api
              .setCloudSync(enabled)
              .then((next) => {
                setSettings(next);
                refreshSync();
              })
              .catch((caught) => setError(textOf(caught)));
          }}
          onSyncNow={() => {
            void api.syncNow().then(refreshSync);
          }}
        />
        <ImportHistorySection
          api={desktop ? importApi : undefined}
          unavailable={
            desktop
              ? undefined
              : "Importing a ChatGPT or Claude export runs in Hook on a computer, not in this browser tab."
          }
          onOpenUrl={(url) => void openExternal(url)}
        />
        <AnalyticsSettingsSection
          enabled={settings?.analyticsEnabled !== false}
          onChange={(enabled) =>
            api
              .setAnalyticsEnabled(enabled)
              .then(setSettings)
              .catch((caught) => {
                throw new Error(textOf(caught));
              })
          }
        />
      </>
    ),
    devices: (
      <>
        <MachinesSettingsSection
          signedIn={signedIn}
          devices={devices}
          onRename={async (id, name) => {
            await api.renameDevice(id, name);
            refreshDevices();
          }}
          onSetRemote={async (id, allowed) => {
            await api.setDeviceRemote(id, allowed);
            refreshDevices();
          }}
          onRemove={async (id) => {
            await api.removeDevice(id);
            refreshDevices();
          }}
        />
        {desktop ? (
          <ProjectsFolderSection
            projectsDir={settings?.projectsDir ?? "..."}
            projects={settings?.projects ?? []}
            trashed={settings?.trashed ?? []}
            onChooseDir={() => {
              void api.pickFolder().then((path) => {
                if (!path) return;
                return api.setProjectsDir(path).then(setSettings);
              });
            }}
            onOpenDir={() => {
              if (settings?.projectsDir) void api.openPath(settings.projectsDir);
            }}
            onDeleteProject={async (id) => {
              setSettings(await api.deleteSettingsProject(id));
            }}
            onRestoreProject={async (id) => {
              setSettings(await api.restoreSettingsProject(id));
            }}
          />
        ) : (
          <section className="sheet-section">
            <div className="sheet-label">
              <span>Projects folder</span>
            </div>
            <p className="sheet-help">
              A browser tab has no folder on this computer. Hook Workspace on a
              computer keeps projects there and hands them to the agent.
            </p>
          </section>
        )}
      </>
    ),
    extensions: (
      <ExtensionsSettingsSection
        extensions={(settings?.extensions ?? []) as InstalledExtensionInfo[]}
        api={desktop ? extensionApi : undefined}
        unavailable={
          desktop
            ? undefined
            : "Extensions are installed in Hook on a computer. A browser tab cannot run them."
        }
      />
    ),
    about: (
      <>
        <UpdatesSection
          version={version}
          update={update}
          checking={checking}
          installing={installing}
          closing={closing}
          onCheck={checkUpdate}
          onInstall={installUpdate}
          note={
            desktop
              ? undefined
              : "Hook Workspace Web updates when this page is reloaded. Your projects stay on your account."
          }
        />
        <AboutSection
          version={update?.current ?? version}
          onOpenUrl={(url) => void openExternal(url)}
        />
      </>
    ),
  });

  return (
    <Dialog
      open={open}
      title="Settings"
      description={auth?.email ?? (signedIn ? "Signed in" : "This computer only")}
      onClose={onClose}
      width={920}
      className="settings-dialog"
      bodyClassName="settings-dialog-body"
    >
      <SettingsLayout
        pages={pages}
        storageKey="hook.workspace.settings.page"
        initialPage={initialPage}
      />
    </Dialog>
  );
}
