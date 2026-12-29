/**
 * chrome://hook-settings: the browser's Settings page for Hook.
 *
 * The same pages every Hook product's Settings draws — the shared surface in
 * `packages/chat/src/settings` on `@hook/ui` tokens — wired to this browser's
 * host through the channel routes the browser process exposes on the
 * PageHandler (`GetPreferences`, `SetPreferences`, `SettingsAction`). It is
 * what the "Hook" entry in chrome://settings opens.
 *
 * A page a host cannot back is not listed (the rule `settingsPages` states):
 * there is no Devices page here, because the browser's host has no project
 * folder and drives no other machine from its own settings.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";

import {
  AboutSection,
  AccountSection,
  AnalyticsSettingsSection,
  CloudSyncSettings,
  CompactionSection,
  CreditsSection,
  ExtensionsSettingsSection,
  GeneralSettings,
  MemorySettingsSection,
  ModelProviders,
  UpdatesSection,
  providerDescription,
  settingsPages,
  startOpenRouterHeadless,
  type MemoryApi,
  type MemoryViewInfo,
  type ModelProviderInput,
  type ProviderImportCandidate,
} from "@hook/chat";
import { SettingsLayout, applyTheme } from "@hook/ui";

import { hookHandler, type HookPageHandler } from "./mojom";

interface ProviderInfo {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  models: string[];
  hasKey: boolean;
}

interface Preferences {
  theme?: string;
  analyticsEnabled?: boolean;
  advancedMode?: boolean;
  compactAuto?: boolean;
  compactAtPercent?: number;
  compactSelf?: boolean;
  signedIn?: boolean;
  email?: string | null;
  name?: string | null;
  local?: boolean;
  localOnly?: boolean;
  plan?: string | null;
  cloudSync?: boolean;
  providers?: ProviderInfo[];
  model?: string | null;
  thinking?: string | null;
  version?: string;
  credits?: { balance?: number; enforced?: boolean } | null;
}

interface SyncState {
  enabled: boolean;
  available: boolean;
  reason?: string | null;
  state: string;
  pending: number;
  message?: string | null;
}

function parseJson<T>(text: string, what: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`Hook sent ${what} the page could not read.`);
  }
}

/** One of the host's settings actions, answered as parsed JSON. */
async function action<T>(
  handler: HookPageHandler,
  name: string,
  body: unknown = {},
): Promise<T> {
  if (!handler.settingsAction) throw new Error("This browser build is too old for Hook settings.");
  const reply = await handler.settingsAction(name, JSON.stringify(body));
  if (reply.error) throw new Error(reply.error);
  return parseJson<T>(reply.json, "an answer");
}

function SettingsPage({ handler }: { handler: HookPageHandler }) {
  const [prefs, setPrefs] = useState<Preferences | null>(null);
  const [sync, setSync] = useState<SyncState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!handler.getPreferences) {
      setLoadError("This browser build is too old for Hook settings. Rebuild Hook Browser.");
      return;
    }
    try {
      const reply = await handler.getPreferences();
      if (reply.error) throw new Error(reply.error);
      const next = parseJson<Preferences>(reply.json, "a settings view");
      setPrefs(next);
      setLoadError(null);
      applyTheme(next.theme);
    } catch (failure) {
      setLoadError(String(failure instanceof Error ? failure.message : failure));
    }
  }, [handler]);

  const loadSync = useCallback(async () => {
    try {
      const reply = await action<{ sync: SyncState }>(handler, "sync");
      setSync(reply.sync);
    } catch {
      // A host that cannot tell the sync state draws the switch as the
      // preferences say; the page is not an error page for it.
    }
  }, [handler]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    void loadSync();
    const timer = window.setInterval(() => void loadSync(), 5000);
    return () => window.clearInterval(timer);
  }, [loadSync]);

  const save = useCallback(
    async (patch: Partial<Preferences>) => {
      if (!handler.setPreferences) return;
      setBusy(true);
      setError(null);
      try {
        const reply = await handler.setPreferences(JSON.stringify(patch));
        if (reply.error) throw new Error(reply.error);
        const next = parseJson<Preferences>(reply.json, "a settings view");
        setPrefs(next);
        applyTheme(next.theme);
      } catch (failure) {
        setError(String(failure instanceof Error ? failure.message : failure));
      } finally {
        setBusy(false);
      }
    },
    [handler],
  );

  const memoryApi = useMemo<MemoryApi>(
    () => ({
      async list(): Promise<MemoryViewInfo> {
        const reply = await action<{ memory: MemoryViewInfo }>(handler, "memory", { op: "list" });
        return reply.memory;
      },
      async save(text, pinned): Promise<MemoryViewInfo> {
        const reply = await action<{ memory: MemoryViewInfo }>(handler, "memory", { op: "save", text, pinned });
        return reply.memory;
      },
      async update(id, text, pinned): Promise<MemoryViewInfo> {
        const reply = await action<{ memory: MemoryViewInfo }>(handler, "memory", { op: "update", id, text, pinned });
        return reply.memory;
      },
      async delete(id): Promise<MemoryViewInfo> {
        const reply = await action<{ memory: MemoryViewInfo }>(handler, "memory", { op: "delete", id });
        return reply.memory;
      },
      async clear(): Promise<MemoryViewInfo> {
        const reply = await action<{ memory: MemoryViewInfo }>(handler, "memory", { op: "clear" });
        return reply.memory;
      },
      async setEnabled(enabled): Promise<MemoryViewInfo> {
        const reply = await action<{ memory: MemoryViewInfo }>(handler, "memory", { op: "enabled", enabled });
        return reply.memory;
      },
    }),
    [handler],
  );

  if (loadError) {
    return (
      <div className="hook-settings-boot" role="alert">
        <p>Hook settings could not be loaded: {loadError}</p>
        <p>
          <button className="btn" onClick={() => void load()}>
            Try again
          </button>
        </p>
      </div>
    );
  }
  if (!prefs) {
    return <p className="hook-settings-boot">Loading Hook settings…</p>;
  }

  const theme = prefs.theme === "dark" ? "dark" : "light";
  const signedIn = Boolean(prefs.signedIn);
  const local = Boolean(prefs.local || prefs.localOnly);
  const shared = signedIn && prefs.cloudSync !== false;

  const pages = settingsPages({
    general: (
      <GeneralSettings
        theme={theme}
        onTheme={(next) => void save({ theme: next })}
        themeBusy={busy}
        themeError={error}
        appearanceHelp="Dark mode paints Hook's dock in this browser and this page. It belongs to Hook Browser on this computer, not to your account; Hook and Hook Workspace choose their own."
        advancedMode={Boolean(prefs.advancedMode)}
        onAdvanced={(checked) => void save({ advancedMode: checked })}
      />
    ),
    conversations: (
      <CompactionSection
        auto={prefs.compactAuto ?? true}
        atPercent={prefs.compactAtPercent ?? 70}
        self={prefs.compactSelf ?? true}
        onChange={(auto, atPercent, self) =>
          void save({ compactAuto: auto, compactAtPercent: atPercent, compactSelf: self })
        }
      />
    ),
    account: (
      <>
        <AccountSection
          account={{
            signedIn,
            name: prefs.name,
            email: prefs.email,
            local,
          }}
          busy={busy}
          onSignIn={() => {
            // Signing in is the device flow the chrome://hook page shows (the
            // card and the code live there).
            window.location.href = "chrome://hook/";
          }}
          onSignOut={() => {
            setBusy(true);
            void action(handler, "sign-out")
              .then(() => window.location.reload())
              .catch((failure) => {
                setBusy(false);
                setError(String(failure instanceof Error ? failure.message : failure));
              });
          }}
        />
        {signedIn ? (
          <CreditsSection
            credits={
              prefs.credits
                ? {
                    balance: Number(prefs.credits.balance ?? 0),
                    enforced: Boolean(prefs.credits.enforced),
                  }
                : null
            }
            onRefresh={() => void load()}
          />
        ) : null}
      </>
    ),
    models: (
      <ModelProviders
        providers={(prefs.providers ?? []).map((provider) => ({
          id: provider.id,
          name: provider.name,
          baseUrl: provider.baseUrl,
          model: provider.model,
          models: provider.models ?? [],
          hasKey: provider.hasKey,
        }))}
        description={providerDescription(shared)}
        onSetupEvent={async (...event) => {
          const [kind, detail] = event;
          await action(handler, "providers-analytics", { kind, detail });
        }}
        openUrl={(url) => {
          window.open(url, "_blank", "noopener,noreferrer");
        }}
        openRouter={() => startOpenRouterHeadless()}
        scanImports={async () => {
          const reply = await action<{ imports?: ProviderImportCandidate[] }>(
            handler,
            "providers-imports",
            {},
          );
          return reply.imports ?? [];
        }}
        saveProvider={async (input: ModelProviderInput) => {
          const reply = await action<{ settings: Preferences }>(handler, "providers-save", input);
          setPrefs(reply.settings);
          applyTheme(reply.settings.theme);
        }}
        deleteProvider={async (id: string) => {
          const reply = await action<{ settings: Preferences }>(handler, "providers-delete", { id });
          setPrefs(reply.settings);
          applyTheme(reply.settings.theme);
        }}
        discoverModels={async (baseUrl, apiKey, providerId) => {
          const reply = await action<{ models: string[] }>(handler, "providers-models", {
            baseUrl,
            apiKey,
            providerId: providerId ?? undefined,
          });
          return reply.models ?? [];
        }}
      />
    ),
    memory: (
      <MemorySettingsSection
        api={memoryApi}
        subscribe={(listener) => {
          // Another computer wrote a memory: the host's sync does not push into
          // this page, so a slow poll is the refresh it has.
          const timer = window.setInterval(listener, 15000);
          return () => window.clearInterval(timer);
        }}
      />
    ),
    data: (
      <>
        <CloudSyncSettings
          signedIn={signedIn}
          enabled={prefs.cloudSync !== false}
          local={local}
          available={sync?.available ?? true}
          state={sync?.state ?? "idle"}
          pending={sync?.pending ?? 0}
          message={sync?.message ?? null}
          busy={busy}
          onToggle={(enabled) => {
            setBusy(true);
            setError(null);
            void action(handler, "sync-set", { enabled })
              .then((reply) => {
                setSync((reply as { sync: SyncState }).sync);
                return load();
              })
              .catch((failure) =>
                setError(String(failure instanceof Error ? failure.message : failure)),
              )
              .finally(() => setBusy(false));
          }}
          onSyncNow={() => {
            void action(handler, "sync-now").then(() => loadSync());
          }}
        />
        <AnalyticsSettingsSection
          enabled={prefs.analyticsEnabled !== false}
          onChange={(enabled) => save({ analyticsEnabled: enabled })}
        />
      </>
    ),
    extensions: (
      <ExtensionsSettingsSection
        extensions={[]}
        unavailable="Extensions are installed in Hook's own Settings with a folder or .zip on a computer's disk; this page has no file picker. The chats in Hook Browser still use the extensions enabled for Hook Browser's host."
      />
    ),
    about: (
      <>
        <UpdatesSection
          version={prefs.version ?? "…"}
          update={{
            current: prefs.version ?? "…",
            latest: prefs.version ?? "…",
            minimum: "0.0.0",
            channel: "manual",
            available: false,
          }}
          note="Hook Browser updates with its own installer. This is the version of the Hook host the browser runs."
        />
        <AboutSection version={prefs.version} />
      </>
    ),
  });

  return (
    <>
      {error ? (
        <p className="hook-settings-error" role="alert">
          {error}
        </p>
      ) : null}
      <SettingsLayout pages={pages} storageKey="hook.browser.settings.page" />
    </>
  );
}

/** Mounts the Settings page into chrome://hook-settings. */
export async function mountSettings(host: HTMLElement): Promise<void> {
  const root = createRoot(host);
  const handler = await hookHandler();
  if (!handler) {
    root.render(<p className="hook-settings-boot">Hook settings are only available in Hook Browser.</p>);
    return;
  }
  root.render(<SettingsPage handler={handler} />);
}
