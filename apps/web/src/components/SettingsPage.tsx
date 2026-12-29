/**
 * Hook in a tab: its Settings.
 *
 * The page list, the controls and the section markup are the desktop's — the
 * shared pieces in `@hook/chat` are the same ones the chat window and Hook
 * Workspace render. What differs is only what a tab *has*: one endpoint, the
 * shared browser account, memory in this browser, and the relay's machine list.
 */

import { useEffect, useMemo, useState } from "react";
import { HardDrive, Trash2 } from "lucide-react";
import { startWebSignIn } from "@hook/account";
import { SettingsLayout } from "@hook/ui";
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
  UpdatesSection,
  providerDescription,
  providerHttpFailure,
  settingsPages,
  startOpenRouterHeadless,
  type CreditBalanceInfo,
  type DevicesViewInfo,
  type MemoryApi,
  type ModelProvider,
} from "@hook/chat";

import type { Endpoint, Settings } from "../lib/engine";
import { byokRoot, request } from "../lib/api";
import { track } from "../lib/analytics";
import { view as relayView } from "../lib/relay";
import { version as webVersion } from "../../package.json";

/** What the page needs from the app, and nothing more. */
export interface SettingsHandlers {
  settings: Settings | null;
  /** A page to land on (the "Set up a provider" banner asks for "models"). */
  initialPage?: string | null;
  /** Signed in, with the account's name and email when known. */
  account: { signedIn: boolean; name?: string | null; email?: string | null };
  credits: CreditBalanceInfo | null;
  creditsLoading: boolean;
  creditsError?: string | null;
  onRefreshCredits: () => void;
  onSave: (settings: Settings) => Promise<void>;
  onEndpoint: (endpoint: Endpoint | null) => Promise<void>;
  onSignOut: () => Promise<void>;
  authError?: string | null;
  memory: MemoryApi;
  onMemoryChanged: () => void;
  onOpenChat: (chatId: string) => void;
  footprint: { chats: number; messages: number; memories: number } | null;
  onWipe: () => void;
  /** The sync line, so "it is not syncing" is visible here too. */
  sync: { phase: "off" | "idle" | "syncing" | "synced" | "failed"; note: string };
  onSync: () => void;
}

export function SettingsPage(handlers: SettingsHandlers) {
  const pages = settingsPages({
    general: <GeneralPage {...handlers} />,
    conversations: <ConversationsPage {...handlers} />,
    account: <AccountPage {...handlers} />,
    models: <WebModelProviders {...handlers} />,
    memory: (
      <MemorySettingsSection
        api={handlers.memory}
        onOpenChat={handlers.onOpenChat}
        onChanged={handlers.onMemoryChanged}
      />
    ),
    data: <DataPage {...handlers} />,
    devices: <DevicesPage {...handlers} />,
    extensions: (
      <ExtensionsSettingsSection
        extensions={[]}
        unavailable="Extensions are installed in Hook on a computer. A browser tab cannot run them."
      />
    ),
    about: (
      <>
        <UpdatesSection
          version={webVersion}
          update={{
            current: webVersion,
            latest: webVersion,
            minimum: "0.0.0",
            channel: "manual",
            available: false,
          }}
          note="Hook Web updates when this page is reloaded. Your chats and projects stay where they are."
        />
        <AboutSection version={webVersion} />
      </>
    ),
  });
  return (
    <SettingsLayout
      pages={pages}
      storageKey="hook.web.settings.page"
      initialPage={handlers.initialPage}
    />
  );
}

// ---- General -------------------------------------------------------------

function GeneralPage({ settings, onSave }: SettingsHandlers) {
  const theme = settings?.theme === "dark" ? "dark" : "light";
  return (
    <GeneralSettings
      theme={theme}
      onTheme={(next) => void onSave({ ...(settings ?? {}), theme: next })}
      appearanceHelp="Dark mode paints this tab and the Workspace view inside it. It does not change what a document exports or prints: paper stays white."
      advancedMode={Boolean(settings?.advanced)}
      onAdvanced={(checked) =>
        void onSave({ ...(settings ?? {}), advanced: checked })
      }
    />
  );
}

// ---- Conversations -------------------------------------------------------

function ConversationsPage({ settings, onSave }: SettingsHandlers) {
  return (
    <CompactionSection
      auto={settings?.compact_auto ?? true}
      atPercent={settings?.compact_at_percent ?? 70}
      self={settings?.compact_self ?? true}
      onChange={(auto, atPercent, self) =>
        void onSave({
          ...(settings ?? {}),
          compact_auto: auto,
          compact_at_percent: atPercent,
          compact_self: self,
        })
      }
    />
  );
}

// ---- Account -------------------------------------------------------------

function AccountPage({
  account,
  authError,
  onSignOut,
  credits,
  creditsLoading,
  creditsError,
  onRefreshCredits,
}: SettingsHandlers) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(authError ?? null);

  useEffect(() => {
    setError(authError ?? null);
  }, [authError]);

  async function signIn() {
    setBusy(true);
    setError(null);
    try {
      await startWebSignIn();
    } catch {
      setError("We couldn’t open Google sign-in. Please try again.");
      setBusy(false);
    }
  }

  async function signOut() {
    setBusy(true);
    setError(null);
    try {
      await onSignOut();
    } catch {
      setError("We couldn’t sign you out. Please try again.");
      setBusy(false);
    }
  }

  return (
    <>
      <AccountSection
        account={account}
        busy={busy}
        error={error}
        onSignIn={() => void signIn()}
        onSignOut={() => void signOut()}
      />
      {account.signedIn ? (
        <CreditsSection
          credits={credits}
          loading={creditsLoading}
          error={creditsError}
          onRefresh={onRefreshCredits}
          refreshDisabled={creditsLoading}
        />
      ) : null}
    </>
  );
}

// ---- Models --------------------------------------------------------------

function endpointName(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return "Your endpoint";
  }
}

export function WebModelProviders({
  settings, account, onEndpoint, variant = "settings", onBack, onContinue,
}: Pick<SettingsHandlers, "settings" | "account" | "onEndpoint"> & {
  variant?: "settings" | "onboarding";
  onBack?: () => void;
  onContinue?: () => void;
}) {
  const endpoint = settings?.endpoint ?? null;
  const endpointId = "endpoint";

  const providers: ModelProvider[] = endpoint
    ? [
        {
          id: endpointId,
          name: endpointName(endpoint.base_url),
          baseUrl: endpoint.base_url,
          model: endpoint.models[0] ?? "",
          models: endpoint.models,
          hasKey: Boolean(endpoint.key),
        },
      ]
    : [];

  const modelApi = useMemo(
    () => ({
      saveProvider: async (input: {
        id?: string | null;
        name: string;
        baseUrl: string;
        apiKey?: string;
        model: string;
        models?: string[];
      }) => {
        const models =
          input.models && input.models.length > 0
            ? input.models
            : [input.model];
        const key =
          input.apiKey?.trim() || endpoint?.key || "";
        await onEndpoint({
          base_url: input.baseUrl.trim(),
          models,
          key,
        });
      },
      deleteProvider: async () => {
        await onEndpoint(null);
      },
      discoverModels: async (
        baseUrl: string,
        apiKey: string,
        providerId?: string | null,
      ) => {
        const saved = providerId === endpointId ? endpoint : null;
        const root = (baseUrl.trim() || saved?.base_url || "")
          .replace(/\/+$/, "");
        if (!root) {
          track("byok_connect_failed", "invalid_configuration");
          throw new Error("Enter the endpoint's address first.");
        }
        const key = apiKey.trim() || saved?.key || "";
        const relayed = /^https:\/\//i.test(root);
        let response: Response;
        try {
          response = await fetch(
            relayed ? `${byokRoot()}/v1/models` : `${root}/models`,
            {
              headers: {
                ...(key ? { Authorization: `Bearer ${key}` } : {}),
                ...(relayed ? { "x-hook-upstream": root } : {}),
              },
              credentials: "omit",
            },
          );
        } catch {
          track("byok_connect_failed", "unreachable");
          throw new Error(
            "That endpoint did not answer a call from this page. Check its URL and CORS policy, or add it in Hook on your computer instead.",
          );
        }
        if (!response.ok) {
          track("byok_connect_failed", providerHttpFailure(response.status));
          throw new Error(`The endpoint answered ${response.status}.`);
        }
        const body = (await response.json().catch(() => null)) as
          | { data?: ({ id?: string } | string)[]; models?: ({ id?: string } | string)[] }
          | ({ id?: string } | string)[]
          | null;
        const rows = Array.isArray(body)
          ? body
          : Array.isArray(body?.data)
            ? body.data
            : Array.isArray(body?.models)
              ? body.models
              : [];
        const ids = rows
          .map((entry) => (typeof entry === "string" ? entry : entry?.id))
          .filter((id): id is string => Boolean(id && id.trim()))
          .map((id) => (id as string).trim());
        if (!ids.length) {
          track("byok_connect_failed", "bad_response");
          throw new Error("That endpoint listed no models.");
        }
        track("byok_models_loaded");
        return [...new Set(ids)];
      },
    }),
    [endpoint, onEndpoint],
  );

  const shared = Boolean(account.signedIn && settings?.cloud_sync !== false);
  return (
    <ModelProviders
      providers={providers}
      saveProvider={modelApi.saveProvider}
      deleteProvider={modelApi.deleteProvider}
      discoverModels={modelApi.discoverModels}
      onSetupEvent={track}
      description={providerDescription(shared, "this browser's storage")}
      variant={variant}
      showStepNumbers={false}
      onBack={onBack}
      backLabel={account.signedIn ? "Sign out" : "Back"}
      onContinue={onContinue}
      openUrl={(url) => {
        window.open(url, "_blank", "noopener,noreferrer");
      }}
      openRouter={() => startOpenRouterHeadless()}
    />
  );
}

// ---- Data & Sync ---------------------------------------------------------

function DataPage({
  settings,
  account,
  onSave,
  sync,
  onSync,
  footprint,
  onWipe,
}: SettingsHandlers) {
  const enabled = settings?.cloud_sync !== false;
  const state =
    sync.phase === "syncing"
      ? "syncing"
      : sync.phase === "failed"
        ? "error"
        : "idle";

  return (
    <>
      <CloudSyncSettings
        signedIn={account.signedIn}
        enabled={enabled}
        available={true}
        state={state}
        pending={0}
        message={sync.phase === "failed" ? sync.note : null}
        onToggle={(next) => {
          void onSave({ ...(settings ?? {}), cloud_sync: next }).then(() => {
            if (account.signedIn) {
              track(next ? "sync_enabled" : "sync_disabled");
            }
          });
        }}
        onSyncNow={onSync}
        busy={sync.phase === "syncing"}
      />

      <ImportHistorySection
        unavailable="Importing a ChatGPT or Claude export runs in Hook on your computer, not in this browser tab."
      />

      <AnalyticsSettingsSection
        enabled={settings?.analytics_enabled !== false}
        onChange={async (next) => {
          await onSave({ ...(settings ?? {}), analytics_enabled: next });
        }}
      />

      <section className="sheet-section">
        <div className="sheet-label">
          <HardDrive strokeWidth={1.9} />
          <span>In this browser</span>
        </div>
        {footprint ? (
          <p className="sheet-help">
            {footprint.chats} conversation{footprint.chats === 1 ? "" : "s"},{" "}
            {footprint.messages} message{footprint.messages === 1 ? "" : "s"},{" "}
            {footprint.memories} memor{footprint.memories === 1 ? "y" : "ies"}.
          </p>
        ) : (
          <p className="sheet-help">Counting…</p>
        )}
        <p className="sheet-help">
          {account.signedIn
            ? "Conversations and memories are also on your account, so deleting them here deletes them for good."
            : "Nothing here has ever left this browser."}
        </p>
        <button type="button" className="btn btn-danger" onClick={onWipe}>
          <Trash2 strokeWidth={1.9} />
          Delete everything in this browser
        </button>
      </section>
    </>
  );
}

// ---- Devices & Projects --------------------------------------------------

function relayDevices(signedIn: boolean): DevicesViewInfo | null {
  if (!signedIn) return null;
  const current = relayView();
  return {
    state: current.state,
    message: current.message,
    selfId: current.selfId,
    selfName: current.selfName,
    devices: current.devices.map((device) => ({
      id: String(device.id ?? ""),
      name: String(device.name ?? "Unknown device"),
      kind: String(device.kind ?? "desktop"),
      platform: typeof device.platform === "string" ? device.platform : null,
      arch: typeof device.arch === "string" ? device.arch : null,
      appVersion: typeof device.appVersion === "string" ? device.appVersion : null,
      product: typeof device.product === "string" ? device.product : null,
      canHost: Boolean(device.canHost),
      online: Boolean(device.online),
      hostOnline: Boolean(device.hostOnline),
      role: typeof device.role === "string" ? device.role : undefined,
      remoteAllowed: Boolean(device.remoteAllowed),
      lastSeen: typeof device.lastSeen === "string" ? device.lastSeen : null,
      capabilities:
        device.capabilities && typeof device.capabilities === "object"
          ? (device.capabilities as Record<string, unknown>)
          : null,
      specs:
        device.specs && typeof device.specs === "object"
          ? (device.specs as { cpuCores?: number; projects?: number })
          : null,
    })),
  };
}

function DevicesPage({ account }: SettingsHandlers) {
  const [devices, setDevices] = useState<DevicesViewInfo | null>(() =>
    relayDevices(account.signedIn),
  );

  useEffect(() => {
    const refresh = () => setDevices(relayDevices(account.signedIn));
    refresh();
    if (!account.signedIn) return;
    const timer = window.setInterval(refresh, 2000);
    return () => window.clearInterval(timer);
  }, [account.signedIn]);

  const refresh = () => setDevices(relayDevices(account.signedIn));

  return (
    <>
      <MachinesSettingsSection
        signedIn={account.signedIn}
        devices={devices}
        onRename={
          account.signedIn
            ? async (id, name) => {
                await request(
                  "PATCH",
                  `/api/devices/${encodeURIComponent(id)}`,
                  JSON.stringify({ name }),
                );
                refresh();
              }
            : undefined
        }
        onSetRemote={
          account.signedIn
            ? async (id, allowed) => {
                await request(
                  "PATCH",
                  `/api/devices/${encodeURIComponent(id)}`,
                  JSON.stringify({ remoteAllowed: allowed }),
                );
                refresh();
              }
            : undefined
        }
        onRemove={
          account.signedIn
            ? async (id) => {
                await request(
                  "DELETE",
                  `/api/devices/${encodeURIComponent(id)}`,
                  null,
                );
                refresh();
              }
            : undefined
        }
      />

      <section className="sheet-section">
        <div className="sheet-label">
          <span>Projects folder</span>
        </div>
        <p className="sheet-help">
          A browser tab has no folder on this computer. Projects a chat creates
          on a computer are available to every product signed in to your account.
        </p>
      </section>
    </>
  );
}
