import { useEffect, useState, type ComponentProps, type ReactNode } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Cloud,
  CloudOff,
  Cpu,
  Info,
  Laptop,
  LogOut,
  SlidersHorizontal,
  UserRound,
  X,
} from "lucide-react";
import { MachinesSection, ModelProviders } from "@hook/chat";
import { ModelFallbackDialog, ThemeChoice, type Theme } from "@hook/ui";

import { mobile } from "../lib/api";
import { BACK_LAYER, useBackHandler } from "../lib/back";
import { useMobileChat } from "../store/useMobileChat";

function textOf(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return "Something went wrong.";
}

function planName(plan: string | null | undefined): string {
  if (plan === "free") return "Free";
  if (plan === "plus") return "Hook Plus";
  if (plan === "pro") return "Hook Pro";
  return "Preview";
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
      layout="phone"
      FallbackDialog={PhoneModelFallbackDialog}
      description="Connect an OpenAI-compatible provider with tool calling. Keys are stored in this app and sent only to their provider. Available models appear in the chat's model picker."
    />
  );
}

/**
 * Settings, as a sheet.
 *
 * A phone has one account, a plan, the account-wide sync switch, its own model
 * endpoint and the switch that changes how a reply is drawn. Everything else the
 * desktop's sheet holds — projects folder, updates, import — belongs to a
 * machine that owns files, and this one does not.
 */
type SettingsPageId =
  | "general"
  | "account"
  | "models"
  | "sync"
  | "devices"
  | "about";

export function SettingsSheet({ onClose }: { onClose: () => void }) {
  const auth = useMobileChat((s) => s.auth);
  const settings = useMobileChat((s) => s.settings);
  const sync = useMobileChat((s) => s.sync);
  const setAdvanced = useMobileChat((s) => s.setAdvanced);
  const setTheme = useMobileChat((s) => s.setTheme);
  const [themeBusy, setThemeBusy] = useState(false);
  const [themeError, setThemeError] = useState<string | null>(null);
  const [page, setPage] = useState<SettingsPageId | null>(null);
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
  const [version, setVersion] = useState("");

  useBackHandler(BACK_LAYER.sheet, true, () => {
    if (page) setPage(null);
    else onClose();
  });

  useEffect(() => {
    void mobile.appInfo().then((info) => setVersion(info.version)).catch(() => undefined);
    void refreshSync();
    // The plan and the free window are account state; ask before drawing them.
    void refreshAuth();
  }, [refreshSync, refreshAuth]);

  const free = settings?.plan === "free";
  const quota = auth?.quota;
  const used = quota?.used ?? 0;
  const limit = quota?.limit ?? 100;
  const percent = Math.min(100, Math.round((used / Math.max(1, limit)) * 100));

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
      id: "account",
      label: "Account & Plan",
      description: auth?.email ?? "Your account and plan.",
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

    if (page === "account") {
      return (
        <>
          <div className="settings-block">
            <div className="settings-label">
              <span>Plan</span>
              <span className="settings-tag">{planName(settings?.plan)}</span>
            </div>
            {free && settings?.customProvider ? (
              <p className="settings-help">
                Your own model provider is in use, so Hook's 100-message limit
                does not apply on this phone. Cloud sync is still part of a paid
                plan.
              </p>
            ) : free ? (
              <>
                <div className="phone-quota-head">
                  <strong>
                    {used} of {limit}
                  </strong>
                  <span>messages in the last 24 hours</span>
                </div>
                <div className="phone-quota" aria-hidden="true">
                  <span data-full={used >= limit} style={{ width: `${percent}%` }} />
                </div>
                <p className="settings-help">
                  The free plan keeps your conversations on this phone and does
                  not include coding agents. Hook's model service counts
                  messages; add your own endpoint on Models to use it without
                  that limit.
                </p>
              </>
            ) : (
              <p className="settings-help">
                Cloud sync and coding agents are included. Hook's model service
                has no daily message limit on this plan.
              </p>
            )}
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
        </>
      );
    }

    if (page === "models") {
      return <ProviderForm />;
    }

    if (page === "sync") {
      return (
        <div className="settings-block">
          <div className="settings-label">
            <span>Cloud sync</span>
            {free ? <CloudOff strokeWidth={1.8} /> : null}
          </div>
          {free ? (
            <p className="settings-help">
              Cloud sync is part of a paid plan. Your chats stay on this phone;
              the list marks each one that is not in the cloud.
            </p>
          ) : (
            <>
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
            </>
          )}
        </div>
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
