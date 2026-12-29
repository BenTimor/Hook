import { useEffect } from "react";
import {
  AccountSection,
  AnalyticsSettingsSection,
  CloudSyncSettings,
  CompactionSection,
  CreditsSection,
  GeneralSettings,
  MachinesSettingsSection,
  ModelProviders,
  ProjectsFolderSection,
  UpdatesSection,
  providerDescription,
  settingsPages,
} from "@hook/chat";
import {
  Dialog,
  SettingsLayout,
  type Theme,
} from "@hook/ui";

import { api, openExternal } from "../lib/bridge";
import { useChatStore } from "../store/useChatStore";
import { useUpdateStore } from "../store/useUpdateStore";
import { ExtensionsSection } from "./ExtensionsSection";
import { ImportSection } from "./ImportSection";
import { MemorySection } from "./MemorySection";
import { AboutSection } from "./AboutSection";

/** The shared provider form, connected to the desktop's settings store. */
function ModelSection() {
  const settings = useChatStore((s) => s.settings);
  const saveProvider = useChatStore((s) => s.saveProvider);
  const deleteProvider = useChatStore((s) => s.deleteProvider);
  const shared = Boolean(settings?.cloudSync);
  return (
    <ModelProviders
      providers={settings?.providers ?? []}
      saveProvider={saveProvider}
      deleteProvider={deleteProvider}
      discoverModels={api.customModels}
      onSetupEvent={api.trackEvent}
      openUrl={(url) => { void openExternal(url); }}
      openRouter={() => api.openRouter()}
      scanImports={() => api.providerImports()}
      description={providerDescription(shared)}
    />
  );
}

/** The account's live sync state, polled while the sheet is open. */
function ChatSyncSettings() {
  const settings = useChatStore((s) => s.settings);
  const sync = useChatStore((s) => s.sync);
  const setCloudSync = useChatStore((s) => s.setCloudSync);
  const refreshSync = useChatStore((s) => s.refreshSync);
  const local = useChatStore((s) => s.auth?.local ?? false);
  const signedIn = useChatStore((s) => Boolean(s.auth?.signedIn));

  useEffect(() => {
    if (local) return;
    void refreshSync();
    const timer = window.setInterval(() => void refreshSync(), 5000);
    return () => window.clearInterval(timer);
  }, [local, refreshSync]);

  return (
    <CloudSyncSettings
      signedIn={signedIn}
      enabled={settings?.cloudSync ?? true}
      local={local}
      available={sync?.available ?? true}
      state={sync?.state ?? "idle"}
      pending={sync?.pending ?? 0}
      message={sync?.message ?? null}
      onToggle={(enabled) => void setCloudSync(enabled)}
      onSyncNow={() => void api.syncNow()}
    />
  );
}

export function SettingsSheet() {
  const open = useChatStore((s) => s.settingsOpen);
  const settingsPage = useChatStore((s) => s.settingsPage);
  const close = useChatStore((s) => s.closeSettings);
  const settings = useChatStore((s) => s.settings);
  const chooseProjectsDir = useChatStore((s) => s.chooseProjectsDir);
  const setAdvancedMode = useChatStore((s) => s.setAdvancedMode);
  const setCompaction = useChatStore((s) => s.setCompaction);
  const setTheme = useChatStore((s) => s.setTheme);
  const setAnalyticsEnabled = useChatStore((s) => s.setAnalyticsEnabled);
  const deleteProject = useChatStore((s) => s.deleteProject);
  const restoreProject = useChatStore((s) => s.restoreProject);
  const loadModels = useChatStore((s) => s.loadModels);
  const credits = useChatStore((s) => s.credits);
  const devices = useChatStore((s) => s.devices);
  const renameDevice = useChatStore((s) => s.renameDevice);
  const setDeviceRemote = useChatStore((s) => s.setDeviceRemote);
  const removeDevice = useChatStore((s) => s.removeDevice);
  const auth = useChatStore((s) => s.auth);
  const authBusy = useChatStore((s) => s.authBusy);
  const signOut = useChatStore((s) => s.signOut);
  const useLocally = useChatStore((s) => s.useLocally);
  const version = useChatStore((s) => s.info?.version);
  const update = useUpdateStore((s) => s.info);
  const checking = useUpdateStore((s) => s.checking);
  const installing = useUpdateStore((s) => s.installing);
  const closing = useUpdateStore((s) => s.closing);
  const checkUpdate = useUpdateStore((s) => s.check);
  const installUpdate = useUpdateStore((s) => s.install);

  const theme: Theme = settings?.theme ?? "light";

  const pages = settingsPages({
    general: (
      <GeneralSettings
        theme={theme}
        onTheme={(next) => void setTheme(next)}
        advancedMode={Boolean(settings?.advancedMode)}
        onAdvanced={(checked) => void setAdvancedMode(checked)}
      />
    ),
    conversations: (
      <CompactionSection
        auto={settings?.compactAuto ?? true}
        atPercent={settings?.compactAtPercent ?? 70}
        self={settings?.compactSelf ?? true}
        onChange={(auto, atPercent, self) =>
          void setCompaction(auto, atPercent, self)
        }
      />
    ),
    account: (
      <>
        <AccountSection
          account={{
            signedIn: Boolean(auth?.signedIn),
            name: auth?.name,
            email: auth?.email,
            local: auth?.local,
          }}
          busy={authBusy}
          onSignIn={() => void useLocally(false)}
          onSignOut={() => void signOut()}
          onOpenUrl={(url) => void openExternal(url)}
        />
        {auth?.signedIn && (
          <CreditsSection
            credits={credits}
            onRefresh={() => void loadModels()}
          />
        )}
      </>
    ),
    models: <ModelSection />,
    memory: <MemorySection />,
    data: (
      <>
        <ChatSyncSettings />
        <ImportSection />
        <AnalyticsSettingsSection
          enabled={settings?.analyticsEnabled !== false}
          onChange={(enabled) => setAnalyticsEnabled(enabled)}
        />
      </>
    ),
    devices: (
      <>
        <MachinesSettingsSection
          signedIn={Boolean(auth?.signedIn)}
          devices={devices}
          onRename={(id, name) => renameDevice(id, name)}
          onSetRemote={(id, allowed) => setDeviceRemote(id, allowed)}
          onRemove={(id) => removeDevice(id)}
        />
        <ProjectsFolderSection
          projectsDir={settings?.projectsDir ?? "..."}
          projects={settings?.projects ?? []}
          trashed={settings?.trashed ?? []}
          onChooseDir={() => void chooseProjectsDir()}
          onOpenDir={() => settings && void api.openPath(settings.projectsDir)}
          onDeleteProject={(id) => deleteProject(id)}
          onRestoreProject={(id) => restoreProject(id)}
        />
      </>
    ),
    extensions: <ExtensionsSection />,
    about: (
      <>
        <UpdatesSection
          version={version}
          update={update}
          checking={checking}
          installing={installing}
          closing={closing}
          onCheck={() => void checkUpdate()}
          onInstall={() => void installUpdate()}
        />
        <AboutSection version={update?.current ?? version} />
      </>
    ),
  });

  return (
    <Dialog
      open={open}
      title="Settings"
      description={auth?.signedIn ? auth.email ?? "Signed in" : "This computer only"}
      onClose={close}
      width={920}
      className="settings-dialog"
      bodyClassName="settings-dialog-body"
    >
      <SettingsLayout
        pages={pages}
        storageKey="hook.chat.settings.page"
        initialPage={settingsPage}
      />
    </Dialog>
  );
}
