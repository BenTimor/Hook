import { useEffect, useState } from "react";
import {
  Cloud,
  CloudOff,
  Cpu,
  Info,
  KeyRound,
  LogOut,
  RefreshCw,
  SlidersHorizontal,
  UserRound,
} from "lucide-react";

import {
  Dialog,
  ModelFallbackDialog,
  SettingsLayout,
  Switch,
  ThemeChoice,
  applyTheme,
  type SettingsPage,
  type Theme,
} from "@hook/ui";

import { api, openExternal, type AuthView, type CreditBalance, type SettingsView, type SyncView } from "../lib/bridge";

function textOf(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return "Something went wrong.";
}

function WorkspaceCredits() {
  const [credits, setCredits] = useState<CreditBalance | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    void api.creditsBalance()
      .then((balance) => { if (alive) setCredits(balance); })
      .catch((caught) => { if (alive) setError(textOf(caught)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [refresh]);

  return <section className="ws-settings-block ws-credits-card" aria-label="Credits" aria-busy={loading}>
    <div className="ws-settings-label"><span>Credits</span><span className="ws-settings-tag">{credits ? credits.enforced ? "Prepaid balance" : "Metering off" : loading ? "Loading…" : "Unavailable"}</span></div>
    <strong className="ws-credits-amount" aria-live="polite">{credits ? `$${credits.balance.toFixed(2)}` : "—"}</strong>
    <span className="ws-credits-caption">For Hook's own models</span>
    {credits?.enforced && credits.balance <= 0 ? <p className="ws-settings-help bad">The balance is empty, so Hook's models refuse requests.</p> : null}
    {error ? <p className="ws-settings-help bad" role="alert">Could not refresh your balance. {error}</p> : null}
    <div className="ws-settings-actions">
      <button type="button" className="btn btn-primary" onClick={() => void openExternal("https://hookcode.io/")} title="Where credits are bought">Add credits</button>
      <button type="button" className="btn btn-ghost" disabled={loading} onClick={() => setRefresh((value) => value + 1)}><RefreshCw strokeWidth={1.9} />{loading ? "Refreshing…" : "Refresh balance"}</button>
    </div>
  </section>;
}

const SOURCE_URL = "https://github.com/BenTimor/Hook";
const LICENSE_URL = `${SOURCE_URL}/blob/main/LICENSE`;
const NOTICES_URL = `${SOURCE_URL}/blob/main/THIRD_PARTY_NOTICES.md`;

/**
 * Hook Workspace's settings.
 *
 * The account, credit balance and cloud-sync switch are shared with Hook; the model
 * endpoint belongs to this product on this computer. The layout is the same
 * one Hook uses, with the pages this product actually has.
 */
export function WorkspaceSettings({
  open,
  onClose,
  onSignOut,
}: {
  open: boolean;
  onClose: () => void;
  onSignOut: () => Promise<void>;
}) {
  const [settings, setSettings] = useState<SettingsView | null>(null);
  const [auth, setAuth] = useState<AuthView | null>(null);
  const [sync, setSync] = useState<SyncView | null>(null);
  const [version, setVersion] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [model, setModel] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [manualModel, setManualModel] = useState(false);
  const [fallbackOpen, setFallbackOpen] = useState(false);
  const [busy, setBusy] = useState<
    "load" | "save" | "remove" | "sync" | "theme" | "logout" | null
  >(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setError(null);
    setNotice(null);
    setApiKey("");
    setModels([]);
    setFallbackOpen(false);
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
        setBaseUrl(nextSettings.customProvider?.baseUrl ?? "");
        setModel(nextSettings.customProvider?.model ?? "");
        setManualModel(Boolean(nextSettings.customProvider?.model));
      })
      .catch((caught) => {
        if (alive) setError(textOf(caught));
      });
    return () => {
      alive = false;
    };
  }, [open]);

  const free = settings?.plan === "free";

  const signOut = async () => {
    setBusy("logout");
    setError(null);
    setNotice(null);
    try {
      await onSignOut();
      onClose();
    } catch (caught) {
      setError(textOf(caught));
    } finally {
      setBusy(null);
    }
  };

  const changeTheme = async (theme: Theme) => {
    const previous = settings;
    applyTheme(theme);
    setSettings(previous ? { ...previous, theme } : previous);
    setBusy("theme");
    setError(null);
    setNotice(null);
    try {
      const next = await api.setTheme(theme);
      setSettings(next);
      applyTheme(next.theme);
    } catch (caught) {
      applyTheme(previous?.theme ?? "light");
      setSettings(previous);
      setError(textOf(caught));
    } finally {
      setBusy(null);
    }
  };

  const saveProvider = async () => {
    setBusy("save");
    setError(null);
    setNotice(null);
    try {
      const next = await api.setCustomProvider(baseUrl, apiKey, model);
      setSettings(next);
      setApiKey("");
      setNotice("Saved on this computer. The next message uses it.");
    } catch (caught) {
      setError(textOf(caught));
    } finally {
      setBusy(null);
    }
  };

  const loadModels = async () => {
    setBusy("load");
    setError(null);
    setNotice(null);
    try {
      const list = await api.customModels(baseUrl, apiKey);
      setModels(list);
      if (list.length) {
        setManualModel(false);
        setNotice(
          `${list.length} model${list.length === 1 ? "" : "s"} found. Choose one.`,
        );
      } else {
        setManualModel(true);
        setFallbackOpen(true);
      }
    } catch (caught) {
      setManualModel(true);
      setFallbackOpen(true);
      setError(textOf(caught));
    } finally {
      setBusy(null);
    }
  };

  const modelOptions =
    model && !models.includes(model) ? [model, ...models] : models;
  const syncOff = settings?.cloudSync === false;
  const theme: Theme = settings?.theme ?? "light";

  const pages: SettingsPage[] = [
    {
      id: "general",
      label: "General",
      description: "The palette this product uses on this computer.",
      group: "Personal",
      icon: <SlidersHorizontal strokeWidth={1.8} />,
      content: (
        <section className="ws-settings-block">
          <div className="ws-settings-label">
            <span>Appearance</span>
            <span className="ws-settings-tag">
              {theme === "dark" ? "Dark" : "Light"}
            </span>
          </div>
          <ThemeChoice
            value={theme}
            onChange={(next) => void changeTheme(next)}
            disabled={busy !== null}
          />
          <p className="ws-settings-help">
            The palette belongs to this product on this computer. A document
            still exports and prints on white paper.
          </p>
        </section>
      ),
    },
    {
      id: "account",
      label: "Account & Credits",
      description: "Your account and prepaid balance.",
      group: "Personal",
      icon: <UserRound strokeWidth={1.8} />,
      content: (
        <>
          <section className="ws-settings-block">
            <div className="ws-settings-label">
              <span>Account</span>
            </div>
            <div className="ws-account-row">
              <span className="ws-account-badge" aria-hidden="true">
                <UserRound strokeWidth={1.8} />
              </span>
              <span className="ws-account-identity">
                <strong>{auth?.name || "Signed in"}</strong>
                <span>{auth?.email ?? "This product's account"}</span>
              </span>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => void signOut()}
                disabled={busy !== null}
              >
                <LogOut strokeWidth={1.9} />
                {busy === "logout" ? "Signing out…" : "Sign out"}
              </button>
            </div>
            <p className="ws-settings-help">
              Hook Workspace shares the account, conversations and cloud-sync
              switch with Hook.{" "}
              <button
                className="inline-link"
                onClick={() => void openExternal("https://hookcode.io/")}
              >
                Manage access on hookcode.io
              </button>
              .
            </p>
            {error ? <p className="ws-settings-help bad" role="alert">{error}</p> : null}
          </section>
          <WorkspaceCredits />
        </>
      ),
    },
    {
      id: "models",
      label: "Models",
      description: "Hook's models, or an OpenAI-compatible endpoint you provide.",
      group: "Personal",
      icon: <Cpu strokeWidth={1.8} />,
      content: (
        <section className="ws-settings-block">
          <div className="ws-settings-label">
            <span>Model access</span>
            <span className="ws-settings-tag">
              {settings?.customProvider ? "Your provider" : "Hook's models"}
            </span>
          </div>
          <p className="ws-settings-help">
            Use your own OpenAI-compatible endpoint instead of Hook's models; it
            must speak the chat-completions API including tool calling. The key is
            saved in this product's folder on this computer, sent only to the
            endpoint you enter, and never uploaded or synced. Hook and HookChat
            keep their own.
            {free
              ? " On the free plan this also lifts the 100-message limit and lets the desktop app start coding agents; Hook does not meter requests that go to your provider."
              : ""}
          </p>
          <label className="ws-settings-field">
            <span>Endpoint</span>
            <input
              className="text-input"
              spellCheck={false}
              autoComplete="off"
              placeholder="https://api.openai.com/v1"
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
            />
          </label>
          <label className="ws-settings-field">
            <span>API key</span>
            <input
              className="text-input"
              type="password"
              spellCheck={false}
              autoComplete="off"
              placeholder={
                settings?.customProvider?.hasKey
                  ? "Saved - leave blank to keep it"
                  : "sk-..."
              }
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
            />
          </label>
          {modelOptions.length > 0 && !manualModel ? (
            <label className="ws-settings-field">
              <span>Model</span>
              <select
                className="text-input ws-provider-select"
                value={model}
                onChange={(event) => setModel(event.target.value)}
              >
                <option value="">Choose a model</option>
                {modelOptions.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="inline-link"
                onClick={() => setManualModel(true)}
              >
                Enter a model name instead
              </button>
            </label>
          ) : manualModel || model ? (
            <label className="ws-settings-field">
              <span>
                Model{" "}
                {manualModel && modelOptions.length === 0 ? (
                  <em className="ws-provider-optional">(Optional)</em>
                ) : null}
              </span>
              <input
                className="text-input"
                spellCheck={false}
                autoComplete="off"
                placeholder="gpt-4o-mini"
                value={model}
                onChange={(event) => setModel(event.target.value)}
              />
              {modelOptions.length > 0 ? (
                <button
                  type="button"
                  className="inline-link"
                  onClick={() => setManualModel(false)}
                >
                  Use the model list
                </button>
              ) : null}
            </label>
          ) : (
            <p className="ws-settings-help">
              Find the endpoint's models after filling in the connection, or{" "}
              <button
                type="button"
                className="inline-link"
                onClick={() => setManualModel(true)}
              >
                enter a model name manually
              </button>
              .
            </p>
          )}
          <div className="ws-settings-actions">
            <button
              className="btn"
              disabled={busy !== null || !baseUrl.trim()}
              onClick={() => void loadModels()}
            >
              {busy === "load"
                ? "Finding models..."
                : modelOptions.length
                  ? "Refresh models"
                  : "Find models"}
            </button>
            <button
              className="btn btn-primary"
              disabled={busy !== null || !baseUrl.trim() || !model.trim()}
              onClick={() => void saveProvider()}
            >
              <KeyRound strokeWidth={1.9} />
              {busy === "save" ? "Saving..." : "Save"}
            </button>
            {settings?.customProvider ? (
              <button
                className="btn btn-ghost"
                disabled={busy !== null}
                onClick={() => {
                  setBusy("remove");
                  setError(null);
                  setNotice(null);
                  void api
                    .clearCustomProvider()
                    .then((next) => {
                      setSettings(next);
                      setNotice("Removed. Hook's own models are used again.");
                    })
                    .catch((caught) => setError(textOf(caught)))
                    .finally(() => setBusy(null));
                }}
              >
                Remove
              </button>
            ) : null}
          </div>
          {error ? <p className="ws-settings-help bad">{error}</p> : null}
          {notice ? <p className="ws-settings-help">{notice}</p> : null}

          <ModelFallbackDialog
            open={fallbackOpen}
            provider={baseUrl.trim()}
            onClose={() => setFallbackOpen(false)}
            onConfirm={(nextModel) => {
              setError(null);
              setModel(nextModel);
              setManualModel(true);
              setFallbackOpen(false);
            }}
          />
        </section>
      ),
    },
    {
      id: "data",
      label: "Data & Sync",
      description: "Keep conversations on this computer, or in the account.",
      group: "Your data",
      icon: <Cloud strokeWidth={1.8} />,
      content: (
        <section className="ws-settings-block">
          <div className="ws-settings-label">
            <span>Cloud sync</span>
            {free || !sync?.enabled ? (
              <CloudOff strokeWidth={1.8} />
            ) : (
              <Cloud strokeWidth={1.8} />
            )}
          </div>
          {free ? (
            <p className="ws-settings-help">
              Cloud sync is part of a paid plan. Conversations started in Hook
              Workspace stay on this computer, and Hook marks them as not in the
              cloud.
            </p>
          ) : (
            <>
              <label className="settings-toggle-row">
                <span className="settings-toggle-copy">
                  Sync my chats to the cloud
                </span>
                <Switch
                  label="Sync my chats to the cloud"
                  checked={!syncOff}
                  disabled={busy !== null}
                  onChange={(enabled) => {
                    setBusy("sync");
                    setError(null);
                    void api
                      .setCloudSync(enabled)
                      .then(async (next) => {
                        setSettings(next);
                        setSync(await api.syncStatus());
                      })
                      .catch((caught) => setError(textOf(caught)))
                      .finally(() => setBusy(null));
                  }}
                />
              </label>
              <p className="ws-settings-help">
                The switch belongs to the account, so it applies to Hook and
                HookChat too. When it is off, new conversations stay on this
                computer.
                {sync?.state === "syncing" ? " Saving your latest changes..." : ""}
              </p>
            </>
          )}
        </section>
      ),
    },
    {
      id: "about",
      label: "About",
      description: "Version and the terms Hook Workspace is offered under.",
      group: "Hook",
      icon: <Info strokeWidth={1.8} />,
      content: (
        <section className="ws-settings-block">
          <div className="ws-settings-label">
            <span>Hook Workspace</span>
            <span className="ws-settings-tag">{version || "..."}</span>
          </div>
          <p className="ws-settings-help">
            Free software under the GNU Affero General Public License v3.0.
            Copyright © 2026 Ben Timor.
          </p>
          <div className="ws-settings-actions">
            <button className="btn" onClick={() => void openExternal(SOURCE_URL)}>
              Source code
            </button>
            <button className="btn" onClick={() => void openExternal(LICENSE_URL)}>
              License
            </button>
            <button className="btn" onClick={() => void openExternal(NOTICES_URL)}>
              Third-party notices
            </button>
          </div>
        </section>
      ),
    },
  ];

  return (
    <Dialog
      open={open}
      title="Settings"
      description={auth?.email ?? "Signed in to Hook"}
      onClose={onClose}
      width={920}
      className="settings-dialog ws-settings-dialog"
      bodyClassName="settings-dialog-body"
    >
      <SettingsLayout
        pages={pages}
        storageKey="hook.workspace.settings.page"
      />
    </Dialog>
  );
}
