import { useEffect, useState, type ComponentProps, type ReactNode } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Cloud,
  CloudOff,
  Cpu,
  Info,
  Laptop,
  Layers,
  LogOut,
  SlidersHorizontal,
  Trash2,
  UserRound,
  X,
} from "lucide-react";
import { MachinesSection, ModelProviders } from "@hook/chat";
import { Dialog, ModelFallbackDialog, ThemeChoice, type Theme } from "@hook/ui";

import { mobile } from "../lib/api";
import { BACK_LAYER, useBackHandler } from "../lib/back";
import { useMobileChat } from "../store/useMobileChat";

function textOf(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return "Something went wrong.";
}

/** Android Back dismisses the model dialog before the Settings page. */
function PhoneModelFallbackDialog(props: ComponentProps<typeof ModelFallbackDialog>) {
  useBackHandler(BACK_LAYER.dialog, props.open, props.onClose);
  return <ModelFallbackDialog {...props} className="phone-model-dialog" />;
}

/** The same provider workflow as desktop, connected to this phone's store. */
function ProviderForm() {
  const settings = useMobileChat((s) => s.settings);
  const saveProvider = useMobileChat((s) => s.saveProvider);
  const deleteProvider = useMobileChat((s) => s.deleteProvider);
  return (
    <ModelProviders
      providers={settings?.providers ?? []}
      saveProvider={saveProvider}
      deleteProvider={deleteProvider}
      discoverModels={mobile.customModels}
      onSetupEvent={mobile.trackEvent}
      openUrl={(url) => { void mobile.openUrl(url); }}
      openRouter={() => mobile.openRouter()}
      layout="phone"
      FallbackDialog={PhoneModelFallbackDialog}
      description="Connect an OpenAI-compatible provider with tool calling. Keys are stored in this app and sent only to their provider. Available models appear in the chat's model picker."
    />
  );
}

/**
 * Settings, as a sheet.
 *
 * A phone has one account, its prepaid credit balance, the account-wide sync
 * switch, its own model endpoint and the switch that changes how a reply is
 * drawn. Everything else the
 * desktop's sheet holds — projects folder, updates, import — belongs to a
 * machine that owns files, and this one does not.
 */
type SettingsPageId =
  | "general"
  | "conversations"
  | "account"
  | "models"
  | "sync"
  | "devices"
  | "about";

export function SettingsSheet({
  onClose,
  initialPage = null,
}: {
  onClose: () => void;
  initialPage?: "models" | null;
}) {
  const auth = useMobileChat((s) => s.auth);
  const settings = useMobileChat((s) => s.settings);
  const sync = useMobileChat((s) => s.sync);
  const setAdvanced = useMobileChat((s) => s.setAdvanced);
  const setCompaction = useMobileChat((s) => s.setCompaction);
  const setTheme = useMobileChat((s) => s.setTheme);
  const setAnalyticsEnabled = useMobileChat((s) => s.setAnalyticsEnabled);
  // The slider paints at once and the backend persists it on release: a
  // percentage that fired an account request per pixel would be a hundred
  // writes for one choice.
  const [compactAt, setCompactAt] = useState<number | null>(null);
  const compactPercent = compactAt ?? settings?.compactAtPercent ?? 70;
  const [themeBusy, setThemeBusy] = useState(false);
  const [themeError, setThemeError] = useState<string | null>(null);
  const [page, setPage] = useState<SettingsPageId | null>(initialPage ?? null);
  const changeTheme = async (theme: Theme) => {
    setThemeBusy(true);
    setThemeError(null);
    try {
      await setTheme(theme);
    } catch (error) {
      setThemeError(textOf(error));
    } finally {
      setThemeBusy(false);
    }
  };
  const setCloudSync = useMobileChat((s) => s.setCloudSync);
  const refreshSync = useMobileChat((s) => s.refreshSync);
  const devices = useMobileChat((s) => s.devices);
  const renameDevice = useMobileChat((s) => s.renameDevice);
  const setDeviceRemote = useMobileChat((s) => s.setDeviceRemote);
  const removeDevice = useMobileChat((s) => s.removeDevice);
  const refreshAuth = useMobileChat((s) => s.refreshAuth);
  const signOut = useMobileChat((s) => s.signOut);
  const deleteAccount = useMobileChat((s) => s.deleteAccount);
  const [version, setVersion] = useState("");
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [analyticsConfirmOpen, setAnalyticsConfirmOpen] = useState(false);
  const [analyticsBusy, setAnalyticsBusy] = useState(false);
  const [analyticsError, setAnalyticsError] = useState<string | null>(null);
  const [deleteText, setDeleteText] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  useBackHandler(BACK_LAYER.sheet, true, () => {
    if (page) setPage(null);
    else onClose();
  });
  useBackHandler(BACK_LAYER.dialog, deleteOpen, () => {
    if (!deleting) setDeleteOpen(false);
  });
  useBackHandler(BACK_LAYER.dialog, analyticsConfirmOpen, () => {
    if (!analyticsBusy) setAnalyticsConfirmOpen(false);
  });

  useEffect(() => {
    void mobile.appInfo().then((info) => setVersion(info.version)).catch(() => undefined);
    void refreshSync();
    // The account's balance and sync state are server state; ask before drawing them.
    void refreshAuth();
  }, [refreshSync, refreshAuth]);

  const credits = useMobileChat((s) => s.credits);

  const pages: {
    id: SettingsPageId;
    label: string;
    description: string;
    icon: ReactNode;
  }[] = [
    {
      id: "general",
      label: "General",
      description: "Appearance and how much a conversation shows.",
      icon: <SlidersHorizontal strokeWidth={1.8} />,
    },
    {
      id: "conversations",
      label: "Conversations",
      description: "How a long conversation is kept small.",
      icon: <Layers strokeWidth={1.8} />,
    },
    {
      id: "account",
      label: "Account & Credits",
      description: auth?.email ?? "Your account and prepaid balance.",
      icon: <UserRound strokeWidth={1.8} />,
    },
    {
      id: "models",
      label: "Models",
      description: "Hook's models or an endpoint you provide.",
      icon: <Cpu strokeWidth={1.8} />,
    },
    {
      id: "sync",
      label: "Data & Sync",
      description: "Keep chats on this phone or in the account.",
      icon: <Cloud strokeWidth={1.8} />,
    },
    {
      id: "devices",
      label: "Devices",
      description: "Computers that can run work.",
      icon: <Laptop strokeWidth={1.8} />,
    },
    {
      id: "about",
      label: "About",
      description: "Version and the license Hook is offered under.",
      icon: <Info strokeWidth={1.8} />,
    },
  ];
  const current = page ? pages.find((entry) => entry.id === page) : null;

  const renderPage = () => {
    if (page === "general") {
      return (
        <>
          <div className="settings-block">
            <div className="settings-label">Appearance</div>
            <ThemeChoice
              value={settings?.theme ?? "light"}
              onChange={(theme) => void changeTheme(theme)}
              disabled={!settings || themeBusy}
            />
            {themeError && (
              <p className="settings-help" role="alert">
                {themeError}
              </p>
            )}
          </div>

          <label className="setting-row">
            <span className="setting-copy">
              <strong>Advanced mode</strong>
              <em>
                Show every message, what the agent thought and which tools it
                used, and add the coding-agent controls. Shared by this account,
                so your computer follows it.
              </em>
            </span>
            <input
              type="checkbox"
              className="switch"
              checked={Boolean(settings?.advancedMode)}
              onChange={(event) => void setAdvanced(event.target.checked)}
            />
          </label>
        </>
      );
    }

    if (page === "conversations") {
      return (
        <>
          <label className="setting-row">
            <span className="setting-copy">
              <strong>Automatic compaction</strong>
              <em>
                Fold a long conversation into one summary once a request would
                fill {compactPercent}% of the model&apos;s context window.
                Nothing is deleted; the last few turns stay word for word.
                Shared by this account.
              </em>
            </span>
            <input
              type="checkbox"
              className="switch"
              checked={settings?.compactAuto ?? true}
              onChange={(event) =>
                void setCompaction(
                  event.target.checked,
                  compactPercent,
                  settings?.compactSelf ?? true,
                )
              }
            />
          </label>

          <div className="settings-block">
            <div className="settings-label">
              <span>Fold at</span>
              <span className="settings-tag">{compactPercent}%</span>
            </div>
            <input
              type="range"
              className="slider"
              min={40}
              max={95}
              step={5}
              value={compactPercent}
              disabled={!settings?.compactAuto}
              aria-label="Fold at this share of the context window"
              onChange={(event) => setCompactAt(Number(event.target.value))}
              onPointerUp={() =>
                void setCompaction(
                  settings?.compactAuto ?? true,
                  compactPercent,
                  settings?.compactSelf ?? true,
                )
              }
              onKeyUp={() =>
                void setCompaction(
                  settings?.compactAuto ?? true,
                  compactPercent,
                  settings?.compactSelf ?? true,
                )
              }
            />
            <p className="settings-help">
              Higher means fewer, larger folds; lower means more, smaller ones.
              The summary is hidden from the conversation unless advanced mode is
              on.
            </p>
          </div>

          <label className="setting-row">
            <span className="setting-copy">
              <strong>The agent folds itself</strong>
              <em>
                A long task can fill the window between turns. With this on, the
                agent is told how full the conversation is while it works, and
                can fold it with a summary of its own writing at a natural
                stopping point. What it folds stays stored.
              </em>
            </span>
            <input
              type="checkbox"
              className="switch"
              checked={settings?.compactSelf ?? true}
              onChange={(event) =>
                void setCompaction(
                  settings?.compactAuto ?? true,
                  compactPercent,
                  event.target.checked,
                )
              }
            />
          </label>
        </>
      );
    }

    if (page === "account") {
      return (
        <>
          <div className="settings-block">
            <div className="settings-label">
              <span>Credits</span>
              <span className="settings-tag">
                {credits ? `$${credits.balance.toFixed(2)}` : "…"}
              </span>
            </div>
            <p className="settings-help">
              {(credits?.balance ?? 0) <= 0
                ? "Hook's models are paid for from this balance, so they stay hidden while it is empty. Add your own provider on Models to use Hook."
                : "For Hook's own models, spent per request at the model's posted price."}
            </p>
          </div>

          <button
            className="btn btn-danger setting-signout"
            onClick={() => {
              void signOut();
              onClose();
            }}
          >
            <LogOut strokeWidth={1.8} />
            Sign out
          </button>

          {auth?.signedIn && (
            <div className="settings-block">
              <div className="settings-label">
                <span>Delete account</span>
                <Trash2 strokeWidth={1.8} />
              </div>
              <p className="settings-help">
                Permanently delete your Hook account, your chats, memory,
                pictures, Workspace projects, provider keys and credits.
              </p>
              <button
                className="btn btn-danger"
                onClick={() => {
                  setDeleteText("");
                  setDeleteError(null);
                  setDeleteOpen(true);
                }}
              >
                <Trash2 strokeWidth={1.8} />
                Delete account
              </button>
            </div>
          )}

          <Dialog
            open={deleteOpen}
            title="Delete your Hook account?"
            description="This cannot be undone. Your account, chats, memory, pictures, Workspace projects, provider keys and any remaining credits are deleted. Other people's projects you joined stay with them; your comments and assignments are removed."
            onClose={() => {
              if (!deleting) setDeleteOpen(false);
            }}
            footer={
              <>
                <button
                  className="btn btn-ghost"
                  disabled={deleting}
                  onClick={() => setDeleteOpen(false)}
                >
                  Cancel
                </button>
                <button
                  className="btn btn-danger"
                  disabled={deleting || deleteText.trim().toUpperCase() !== "DELETE"}
                  onClick={() => {
                    setDeleting(true);
                    setDeleteError(null);
                    void deleteAccount()
                      .then(() => {
                        setDeleteOpen(false);
                        onClose();
                      })
                      .catch((error) => setDeleteError(textOf(error)))
                      .finally(() => setDeleting(false));
                  }}
                >
                  <Trash2 strokeWidth={1.8} />
                  {deleting ? "Deleting…" : "Delete account"}
                </button>
              </>
            }
          >
            <label className="dlg-field">
              <span>Type DELETE to confirm</span>
              <input
                className="text-input"
                value={deleteText}
                onChange={(event) => setDeleteText(event.target.value)}
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                placeholder="DELETE"
              />
            </label>
            <p className="dlg-hint">
              The copy on this phone is deleted too. Signing in again creates a new
              account.
            </p>
            {deleteError && (
              <p className="settings-help" role="alert">
                {deleteError}
              </p>
            )}
          </Dialog>
        </>
      );
    }

    if (page === "models") {
      return <ProviderForm />;
    }

    if (page === "sync") {
      const analyticsOn = settings?.analyticsEnabled !== false;
      return (
        <>
          <div className="settings-block">
            <div className="settings-label">
              <span>Cloud sync</span>
              {settings?.cloudSync === false ? <CloudOff strokeWidth={1.8} /> : null}
            </div>
            <label className="setting-row">
              <span className="setting-copy">
                <strong>Sync my chats to the cloud</strong>
                <em>
                  {settings?.cloudSync === false
                    ? "Off - new changes stay on this phone."
                    : sync?.message ??
                      (sync?.state === "syncing"
                        ? "Syncing..."
                        : `${sync?.cursor ?? 0} changes up to date`)}
                </em>
              </span>
              <input
                type="checkbox"
                className="switch"
                checked={settings?.cloudSync !== false}
                onChange={(event) => void setCloudSync(event.target.checked)}
              />
            </label>
            <p className="settings-help">
              The switch belongs to the account, so turning it off here also
              turns it off on your computers.
            </p>
          </div>

          <div className="settings-block">
            <div className="settings-label">
              <span>Usage analytics</span>
              <span className="settings-tag">{analyticsOn ? "On" : "Off"}</span>
            </div>
            <label className="setting-row">
              <span className="setting-copy">
                <strong>Share anonymous usage data</strong>
                <em>
                  Sends anonymous usage counts — which version you open and
                  actions like adding a provider or starting a turn — so we can
                  improve Hook. No messages, files, folder paths, provider
                  address, model name or API key.
                </em>
              </span>
              <input
                type="checkbox"
                className="switch"
                checked={analyticsOn}
                disabled={analyticsBusy}
                onChange={(event) => {
                  setAnalyticsError(null);
                  if (event.target.checked) {
                    void setAnalyticsEnabled(true).catch((error) =>
                      setAnalyticsError(textOf(error)),
                    );
                  } else {
                    setAnalyticsConfirmOpen(true);
                  }
                }}
              />
            </label>
            {analyticsError && (
              <p className="settings-help" role="alert">
                {analyticsError}
              </p>
            )}
          </div>

          <Dialog
            open={analyticsConfirmOpen}
            title="Turn off usage analytics?"
            description="Hook uses this data internally, only to improve the product. It is anonymous usage counts — it never includes your messages, files, folder paths, provider address, model name or API key."
            onClose={() => {
              if (!analyticsBusy) setAnalyticsConfirmOpen(false);
            }}
            footer={
              <>
                <button
                  className="btn btn-ghost"
                  disabled={analyticsBusy}
                  onClick={() => setAnalyticsConfirmOpen(false)}
                >
                  Keep analytics on
                </button>
                <button
                  className="btn btn-danger"
                  disabled={analyticsBusy}
                  onClick={() => {
                    setAnalyticsBusy(true);
                    void setAnalyticsEnabled(false)
                      .then(() => setAnalyticsConfirmOpen(false))
                      .catch((error) => setAnalyticsError(textOf(error)))
                      .finally(() => setAnalyticsBusy(false));
                  }}
                >
                  {analyticsBusy ? "Turning off…" : "Turn off analytics"}
                </button>
              </>
            }
          >
            <p className="dlg-hint">
              If you turn it off, this phone stops sending analytics until you
              turn it back on.
            </p>
            {analyticsError && (
              <p className="settings-help" role="alert">
                {analyticsError}
              </p>
            )}
          </Dialog>
        </>
      );
    }

    if (page === "devices") {
      return (
        <div className="settings-block">
          <div className="settings-label">
            <span>Your machines</span>
            <span className="settings-tag">
              {devices?.state === "online" ? "Connected" : "..."}
            </span>
          </div>
          <p className="settings-help">
            Start coding work on a computer without being at it. Hook on that
            computer appears here while it is running.
          </p>
          <MachinesSection
            machines={devices?.devices ?? []}
            selfId={devices?.selfId ?? ""}
            state={devices?.state ?? "connecting"}
            message={devices?.message}
            onRename={(id, name) => renameDevice(id, name)}
            onSetRemote={(id, allowed) => setDeviceRemote(id, allowed)}
            onRemove={(id) => removeDevice(id)}
          />
        </div>
      );
    }

    return (
      <>
        <div className="setting-row setting-static">
          <span className="setting-copy">
            <strong>Version</strong>
            <em>{version || "..."}</em>
          </span>
        </div>
        <div className="settings-block">
          <div className="settings-label">License</div>
          <p className="settings-help">
            Hook is free software under the GNU Affero General Public License
            v3.0. Copyright © 2026 Ben Timor.
          </p>
        </div>
      </>
    );
  };

  return (
    <div className="sheet-backdrop" onMouseDown={onClose}>
      <div
        className="sheet sheet-tall"
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="sheet-grip" aria-hidden="true" />
        <header className="sheet-head">
          {page ? (
            <button
              className="icon-btn settings-back"
              title="Back"
              aria-label="Back to Settings"
              onClick={() => setPage(null)}
            >
              <ChevronLeft strokeWidth={2} />
            </button>
          ) : null}
          <div className="sheet-heading">
            <div className="sheet-title">{current?.label ?? "Settings"}</div>
            <div className="sheet-note">
              {current?.description ?? auth?.email ?? "Signed out"}
            </div>
          </div>
          <button className="icon-btn" title="Close" onClick={onClose}>
            <X strokeWidth={2} />
          </button>
        </header>

        <div className="sheet-body settings">
          {page === null ? (
            <div className="settings-page-list">
              {[
                ["Personal", ["general", "account", "models"]],
                ["Your data", ["sync"]],
                ["Your devices", ["devices"]],
                ["Hook", ["about"]],
              ].map(([group, ids]) => (
                <div className="settings-page-group" key={group as string}>
                  <div className="settings-page-group-label">{group}</div>
                  {(ids as SettingsPageId[]).map((id) => {
                    const entry = pages.find((candidate) => candidate.id === id)!;
                    return (
                      <button
                        key={id}
                        className="settings-page-row"
                        onClick={() => setPage(id)}
                      >
                        <span className="settings-page-icon" aria-hidden="true">
                          {entry.icon}
                        </span>
                        <span className="settings-page-copy">
                          <strong>{entry.label}</strong>
                          <em>{entry.description}</em>
                        </span>
                        <ChevronRight
                          className="settings-page-chevron"
                          strokeWidth={1.8}
                          aria-hidden="true"
                        />
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          ) : (
            <div className="settings-page-body">{renderPage()}</div>
          )}
        </div>
      </div>
    </div>
  );
}
