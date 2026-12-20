import { useEffect, useState } from "react";
import {
  ArrowUpCircle,
  Brain,
  Cloud,
  CloudOff,
  Cpu,
  FolderOpen,
  Info,
  Laptop,
  Layers,
  LogIn,
  LogOut,
  Puzzle,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
  UserRound,
} from "lucide-react";

import { api, openExternal } from "../lib/bridge";
import type { Project, TrashedProject } from "../lib/types";
import { useChatStore } from "../store/useChatStore";
import { useUpdateStore } from "../store/useUpdateStore";
import { ExtensionsSection } from "./ExtensionsSection";
import { ImportSection } from "./ImportSection";
import { MemorySection } from "./MemorySection";
import { AboutSection } from "./AboutSection";
import {
  Dialog,
  SettingsLayout,
  Switch,
  ThemeChoice,
  type SettingsPage,
  type Theme,
} from "@hook/ui";
import { MachinesSection, ModelProviders } from "@hook/chat";

function textOf(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return "Something went wrong.";
}

/** "goes for good in 6 days", rounded up so it never says a day it has already left. */
function daysLeft(expiresAt: number): string {
  const days = Math.ceil((expiresAt - Date.now()) / (24 * 60 * 60 * 1000));
  if (days <= 0) return "Goes for good today";
  if (days === 1) return "Goes for good tomorrow";
  return `Goes for good in ${days} days`;
}

/**
 * The projects folder's contents, with a way to remove one, and what was
 * removed in the last week with a way to bring it back.
 *
 * Removing is how a project leaves the account: deleting the folder in Explorer
 * only reset this device, because the account's row stayed and the next pull
 * created the folder again. The folder moves into this product's trash and stays
 * there for seven days, so a mistake is a Restore rather than a lost afternoon.
 * Nothing uploads the files themselves, so the trash is the only copy while a
 * project sits in it.
 */
function ProjectList({
  projects,
  trashed,
}: {
  projects: Project[];
  trashed: TrashedProject[];
}) {
  const deleteProject = useChatStore((s) => s.deleteProject);
  const restoreProject = useChatStore((s) => s.restoreProject);
  const [removing, setRemoving] = useState<Project | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  if (!projects.length && !trashed.length) {
    return (
      <p className="sheet-help muted">
        No projects yet. Ask for something and the chat agent will create one.
      </p>
    );
  }

  const remove = async (project: Project) => {
    setBusy(true);
    setError("");
    try {
      await deleteProject(project.id);
      setRemoving(null);
    } catch (reason) {
      setError(textOf(reason));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {projects.length > 0 && (
        <ul className="project-list">
          {projects.map((project) => (
            <li key={project.id}>
              <div className="project-head">
                <div className="project-copy">
                  <div className="project-name">{project.name}</div>
                  <div className="project-desc">
                    {project.description || (
                      <span className="muted">No description yet</span>
                    )}
                  </div>
                </div>
                <button
                  className="project-remove"
                  title={`Remove ${project.name}`}
                  aria-label={`Remove ${project.name}`}
                  onClick={() => {
                    setError("");
                    setRemoving(project);
                  }}
                >
                  <Trash2 strokeWidth={1.9} />
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {trashed.length > 0 && (
        <div className="project-trash">
          <p className="sheet-help">
            Deleted in the last week. A project's folder goes back exactly as it
            was; after seven days its copy is gone and only the code saved to
            your account is left.
          </p>
          <ul className="project-list">
            {trashed.map((project) => (
              <li key={project.id} className="project-trashed">
                <div className="project-copy">
                  <div className="project-name">{project.name}</div>
                  <div className="project-desc muted">
                    {daysLeft(project.expiresAt)}
                  </div>
                </div>
                <button
                  className="btn btn-ghost project-restore"
                  disabled={busy}
                  onClick={() => {
                    setBusy(true);
                    void restoreProject(project.id).finally(() =>
                      setBusy(false),
                    );
                  }}
                >
                  Restore
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {removing && (
        <div className="project-confirm">
          <p>
            Remove <strong>{removing.name}</strong> from Hook? It leaves this list
            and your account. Its folder moves to the trash for seven days, so
            you can restore it here — or ask the agent to. After that it is gone;
            nothing was uploaded, so the trash is the only copy.
          </p>
          {error && <p className="project-error">{error}</p>}
          <div className="project-confirm-actions">
            <button
              className="btn btn-ghost"
              disabled={busy}
              onClick={() => setRemoving(null)}
            >
              Cancel
            </button>
            <button
              className="btn"
              disabled={busy}
              onClick={() => void remove(removing)}
            >
              {busy ? "Removing…" : "Move to trash"}
            </button>
          </div>
        </div>
      )}
    </>
  );
}

/**
 * Credits: what this account can spend on Hook's models.
 *
 * There are no plans. The balance is shown in dollars because that is what a
 * person is spending; the ledger behind it is micro-USD (`server/credits.mjs`).
 * Buying credits is not open yet — there is no purchase screen — so the button
 * says so instead of sending someone to a page that cannot take their money.
 */
function CreditsSection() {
  const credits = useChatStore((s) => s.credits);
  const auth = useChatStore((s) => s.auth);
  const loadModels = useChatStore((s) => s.loadModels);
  const [note, setNote] = useState(false);

  if (!auth?.signedIn) return null;

  const empty = (credits?.balance ?? 0) <= 0;

  return (
    <section className="credits-card">
      <div className="credits-card-head">
        <span>Credits</span>
        <span className="status" data-on={(credits?.balance ?? 0) > 0}>
          {credits
            ? credits.enforced
              ? "Prepaid balance"
              : "Metering off"
            : "…"}
        </span>
      </div>

      <strong className="credits-amount">
        {credits ? `$${credits.balance.toFixed(2)}` : "…"}
      </strong>
      <span className="credits-caption">For Hook's own models</span>

      <p className="sheet-help">
        {empty
          ? "Hook's models are paid for from this balance, so they stay hidden while it is empty. Add your own provider in Settings → Models to use Hook today."
          : "Spent per request, at the model's published price."}
      </p>

      <div className="credits-actions">
        <button
          className="btn btn-primary"
          aria-disabled="true"
          title="Buying credits is coming soon."
          onClick={() => setNote(true)}
        >
          Add credits
        </button>
        <button className="btn btn-ghost" onClick={() => void loadModels()}>
          <RefreshCw strokeWidth={1.9} />
          Refresh balance
        </button>
      </div>

      {note ? (
        <p className="sheet-help" role="status">
          Buying credits is coming soon. For now, add your own model provider
          and use Hook with your own key.
        </p>
      ) : null}
    </section>
  );
}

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
      description={<>
        Any OpenAI-compatible endpoint, with tool calling. The key is saved in{" "}
        <code>settings.json</code> on this computer and sent only to the endpoint
        it belongs to; the model list comes from the endpoint itself.
        {shared
          ? " The first one is also kept encrypted on your account, so your phone can use it without the key being typed again."
          : " Cloud sync is off, so keys stay on this computer."}
      </>}
    />
  );
}
/**
 * Cloud sync: the account's switch and its live state.
 *
 * The switch is stored on the account, not in this product, so turning it off
 * here turns it off in Hook Workspace and on the phone too. Every account has
 * the switch; it is a choice about the account's own data, not a thing that is
 * sold.
 */
function SyncControl() {
  const settings = useChatStore((s) => s.settings);
  const sync = useChatStore((s) => s.sync);
  const setCloudSync = useChatStore((s) => s.setCloudSync);
  const refreshSync = useChatStore((s) => s.refreshSync);
  const local = useChatStore((s) => s.auth?.local);

  useEffect(() => {
    if (local) return;
    void refreshSync();
    const timer = window.setInterval(() => void refreshSync(), 5000);
    return () => window.clearInterval(timer);
  }, [local, refreshSync]);

  if (local) {
    return (
      <p className="sheet-help">
        This computer runs without an account, so there is nothing to sync. Sign
        in to put your conversations, projects, memories and pictures on your
        other devices.
      </p>
    );
  }

  if (sync && !sync.available) {
    return (
      <p className="sheet-help">
        This build has no account service, so nothing is synced anywhere.
      </p>
    );
  }

  const enabled = settings?.cloudSync ?? true;
  const title =
    !enabled
      ? "Sync is off"
      : sync?.state === "syncing"
        ? "Saving your latest changes…"
        : sync?.state === "error"
          ? "Sync is paused"
          : "Saved to your account";

  return (
    <>
      <label className="settings-toggle-row">
        <span className="settings-toggle-copy">Sync my chats to the cloud</span>
        <Switch
          label="Sync my chats to the cloud"
          checked={enabled}
          onChange={(checked) => void setCloudSync(checked)}
        />
      </label>
      <p className="sheet-help">
        On: your chats, projects, memories and pictures are available on every
        computer signed in to this account. Off: new changes stay on this
        computer, and every chat that is not in the cloud is marked in the
        sidebar. This switch belongs to the account, so it applies to every Hook
        product.
      </p>
      {enabled && (
        <div className="account-row">
          <span className="account-badge" aria-hidden="true">
            <Cloud strokeWidth={1.8} />
          </span>
          <div className="account-identity">
            <strong>{title}</strong>
            <span>
              {sync?.message ??
                (sync?.pending
                  ? `${sync.pending} change${sync.pending === 1 ? "" : "s"} waiting`
                  : "Nothing is waiting to be uploaded.")}
            </span>
          </div>
          <button
            className="btn btn-ghost"
            onClick={() => void api.syncNow()}
            disabled={sync?.state === "syncing"}
            title="Sync now"
          >
            <RefreshCw strokeWidth={1.9} />
            Sync now
          </button>
        </div>
      )}
    </>
  );
}

/**
 * How a long conversation is kept small: the automatic fold, the share of the
 * window that triggers it, and whether the agent may fold itself.
 *
 * The three are one account preference, so the phone and this window agree. The
 * threshold only means something while the automatic fold is on, which is why
 * the slider is disabled with it off rather than hidden: the number is still
 * what the conversation obeys the moment the switch comes back.
 */
function CompactionSection({
  auto,
  atPercent,
  self,
  onChange,
}: {
  auto: boolean;
  atPercent: number;
  self: boolean;
  onChange: (auto: boolean, atPercent: number, self: boolean) => void;
}) {
  // The slider paints at once and the backend is what persists it; a slow round
  // trip must not make the handle lag behind the finger.
  const [percent, setPercent] = useState(atPercent);
  useEffect(() => setPercent(atPercent), [atPercent]);

  return (
    <>
      <section className="sheet-section">
        <div className="sheet-label">
          <span>Automatic compaction</span>
          <span className="status" data-on={auto}>
            {auto ? `At ${percent}%` : "Off"}
          </span>
        </div>
        <label className="settings-toggle-row">
          <span className="settings-toggle-copy">
            Fold a long conversation automatically
          </span>
          <Switch
            label="Automatic compaction"
            checked={auto}
            onChange={(checked) => onChange(checked, percent, self)}
          />
        </label>
        <div className="compact-slider" data-off={!auto || undefined}>
          <input
            type="range"
            min={40}
            max={95}
            step={5}
            value={percent}
            disabled={!auto}
            aria-label="Fold at this share of the context window"
            onChange={(event) => setPercent(Number(event.target.value))}
            onPointerUp={() => onChange(auto, percent, self)}
            onKeyUp={() => onChange(auto, percent, self)}
          />
          <span className="compact-slider-value">{percent}%</span>
        </div>
        <p className="sheet-help">
          Every reply is sent with the whole conversation, so Hook folds the
          older turns into one summary once a request would fill {percent}% of
          the model&apos;s context window, and keeps the last few turns word for
          word. Nothing is deleted: the summary is a hidden message you can open
          in advanced mode, and the turns it replaced are still in the chat.
          Higher means fewer, larger folds; lower means more, smaller ones.
        </p>
      </section>

      <section className="sheet-section">
        <div className="sheet-label">
          <span>The agent folds itself</span>
          <span className="status" data-on={self}>
            {self ? "On" : "Off"}
          </span>
        </div>
        <label className="settings-toggle-row">
          <span className="settings-toggle-copy">
            Let the agent compact its own context
          </span>
          <Switch
            label="The agent folds itself"
            checked={self}
            onChange={(checked) => onChange(auto, percent, checked)}
          />
        </label>
        <p className="sheet-help">
          A single long task can fill the window between turns, where the
          automatic fold never runs. With this on, the agent is told how full the
          conversation is as it works, and can fold it with a summary of its own
          writing when it reaches a natural stopping point. What it folds stays
          stored, and it can read it back. Off means only the automatic fold and
          <code>/compact</code>.
        </p>
      </section>
    </>
  );
}

export function SettingsSheet() {
  const open = useChatStore((s) => s.settingsOpen);
  const close = useChatStore((s) => s.closeSettings);
  const settings = useChatStore((s) => s.settings);
  const chooseProjectsDir = useChatStore((s) => s.chooseProjectsDir);
  const setAdvancedMode = useChatStore((s) => s.setAdvancedMode);
  const setCompaction = useChatStore((s) => s.setCompaction);
  const setTheme = useChatStore((s) => s.setTheme);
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
  const [projectsOpen, setProjectsOpen] = useState(false);

  const theme: Theme = settings?.theme ?? "light";

  const pages: SettingsPage[] = [
    {
      id: "general",
      label: "General",
      description: "Appearance, and how much detail a conversation shows.",
      group: "Personal",
      icon: <SlidersHorizontal strokeWidth={1.8} />,
      content: (
        <>
          <section className="sheet-section">
            <div className="sheet-label">
              <span>Appearance</span>
              <span className="status" data-on={theme === "dark"}>
                {theme === "dark" ? "Dark" : "Light"}
              </span>
            </div>
            <ThemeChoice
              value={theme}
              onChange={(next) => void setTheme(next)}
            />
            <p className="sheet-help">
              Dark mode paints this window and the Workspace view inside it.
              Hook Workspace has the same choice in its own Settings. It does
              not change what a document exports or prints: paper stays white.
            </p>
          </section>

          <section className="sheet-section">
            <div className="sheet-label">
              <span>Advanced mode</span>
              <span className="status" data-on={Boolean(settings?.advancedMode)}>
                {settings?.advancedMode ? "On" : "Off"}
              </span>
            </div>
            <label className="settings-toggle-row">
              <span className="settings-toggle-copy">
                Show thinking and tool calls
              </span>
              <Switch
                label="Advanced mode"
                checked={Boolean(settings?.advancedMode)}
                onChange={(checked) => void setAdvancedMode(checked)}
              />
            </label>
            <p className="sheet-help">
              Every turn shows each message the model wrote, with the thinking
              and tool calls between the messages folded into blocks you can
              open again. It also adds the sub-agent tree and the controls
              for watching the work it starts. With it off, only the last
              message of each turn is shown. The switch belongs to your account,
              so your phone follows it.
            </p>
          </section>
        </>
      ),
    },
    {
      id: "conversations",
      label: "Conversations",
      description: "How a long conversation is kept small enough to keep going.",
      group: "Personal",
      icon: <Layers strokeWidth={1.8} />,
      content: (
        <CompactionSection
          auto={settings?.compactAuto ?? true}
          atPercent={settings?.compactAtPercent ?? 70}
          self={settings?.compactSelf ?? true}
          onChange={(auto, atPercent, self) =>
            void setCompaction(auto, atPercent, self)
          }
        />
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
          <section className="sheet-section">
            <div className="sheet-label">
              <span>Account</span>
            </div>
            {auth?.signedIn ? (
              <>
                <div className="account-row">
                  <span className="account-badge" aria-hidden="true">
                    <UserRound strokeWidth={1.8} />
                  </span>
                  <div className="account-identity">
                    <strong>{auth?.name || "Signed in"}</strong>
                    <span>{auth?.email}</span>
                  </div>
                  <button
                    className="btn btn-ghost"
                    onClick={() => void signOut()}
                    disabled={authBusy}
                    title="Sign out"
                  >
                    <LogOut strokeWidth={1.9} />
                    {authBusy ? "Signing out..." : "Sign out"}
                  </button>
                </div>
                <p className="sheet-help">
                  Chat and sub-agents use this account.{" "}
                  <button
                    className="inline-link"
                    onClick={() => void openExternal("https://hookcode.io/")}
                  >
                    Manage access on hookcode.io
                  </button>
                  .
                </p>
              </>
            ) : (
              <>
                <div className="account-row">
                  <span className="account-badge" aria-hidden="true">
                    <CloudOff strokeWidth={1.8} />
                  </span>
                  <div className="account-identity">
                    <strong>This computer only</strong>
                    <span>No account. Nothing is synced or sent to hookcode.io.</span>
                  </div>
                  <button
                    className="btn"
                    onClick={() => void useLocally(false)}
                    disabled={authBusy}
                    title="Sign in to sync"
                  >
                    <LogIn strokeWidth={1.9} />
                    Sign in
                  </button>
                </div>
                <p className="sheet-help">
                  Signing in puts your chats, settings and model providers on your
                  other devices, and unlocks Hook&apos;s own models and your credits.
                  Everything in this window works without it, and the chats you have
                  here are kept when you sign in later.
                </p>
              </>
            )}
          </section>

          {auth?.signedIn && <CreditsSection />}
        </>
      ),
    },
    {
      id: "models",
      label: "Models",
      description: "Hook's model service and any endpoint you bring yourself.",
      group: "Personal",
      icon: <Cpu strokeWidth={1.8} />,
      content: <ModelSection />,
    },
    {
      id: "memory",
      label: "Memory",
      description: "What Hook remembers between conversations.",
      group: "Your data",
      icon: <Brain strokeWidth={1.8} />,
      content: <MemorySection />,
    },
    {
      id: "data",
      label: "Data & Sync",
      description: "Cloud sync and history from another assistant.",
      group: "Your data",
      icon: <Cloud strokeWidth={1.8} />,
      content: (
        <>
          <section className="sheet-section">
            <div className="sheet-label">
              <span>Cloud sync</span>
              <span
                className="status"
                data-on={settings?.cloudSync !== false && Boolean(auth?.signedIn)}
              >
                {!auth?.signedIn
                  ? "Needs an account"
                  : settings?.cloudSync === false
                    ? "Off"
                    : "On"}
              </span>
            </div>
            {auth?.signedIn ? (
              <SyncControl />
            ) : (
              <p className="sheet-help">
                Cloud sync needs an account. Chats, projects, memories and
                pictures stay on this computer until you sign in.
              </p>
            )}
          </section>

          <ImportSection />
        </>
      ),
    },
    {
      id: "devices",
      label: "Devices & Projects",
      description: "Computers that can run work, and where this one keeps projects.",
      group: "Your machines",
      icon: <Laptop strokeWidth={1.8} />,
      content: (
        <>
          <section className="sheet-section">
            <div className="sheet-label">
              <span>Your machines</span>
              <span className="status" data-on={devices?.state === "online"}>
                {devices?.state === "online" ? "Connected" : "..."}
              </span>
            </div>
            <p className="sheet-help">
              Run work on a computer without being at it. Hook on
              another computer appears here while it is running; a phone or
              Hook Workspace can start work on any of them.
            </p>
            {auth?.signedIn ? (
              <MachinesSection
                machines={devices?.devices ?? []}
                selfId={devices?.selfId ?? ""}
                state={devices?.state ?? "connecting"}
                message={devices?.message}
                onRename={(id, name) => renameDevice(id, name)}
                onSetRemote={(id, allowed) => setDeviceRemote(id, allowed)}
                onRemove={(id) => removeDevice(id)}
              />
            ) : (
              <p className="sheet-help muted">
                Sign in to see the account&apos;s computers and allow work on them.
              </p>
            )}
          </section>

          <section className="sheet-section">
            <div className="sheet-label">
              <span>Projects folder</span>
            </div>
            <p className="sheet-help">
              Every project lives in one folder. Chats can create projects here and
              hand work to its agent inside them.
            </p>
            <div className="path-row">
              <code className="path-box">{settings?.projectsDir ?? "..."}</code>
              <button className="btn" onClick={() => void chooseProjectsDir()}>
                Choose...
              </button>
              <button
                className="btn btn-ghost"
                title="Open in Explorer"
                onClick={() =>
                  settings && void api.openPath(settings.projectsDir)
                }
              >
                <FolderOpen strokeWidth={1.9} />
              </button>
            </div>

            {settings?.projects.length || settings?.trashed.length ? (
              projectsOpen ? (
                <ProjectList
                  projects={settings.projects}
                  trashed={settings.trashed}
                />
              ) : (
                <div className="path-row">
                  <p className="sheet-help" style={{ flex: 1 }}>
                    {settings.projects.length} project
                    {settings.projects.length === 1 ? "" : "s"}
                    {settings.trashed.length
                      ? `, ${settings.trashed.length} in the trash`
                      : ""}
                    .
                  </p>
                  <button className="btn" onClick={() => setProjectsOpen(true)}>
                    Manage projects
                  </button>
                </div>
              )
            ) : (
              <p className="sheet-help muted">
                No projects yet. Ask for something and the chat agent will create one.
              </p>
            )}
          </section>
        </>
      ),
    },
    {
      id: "extensions",
      label: "Extensions",
      description: "Install tools, commands and hooks from extensions you trust.",
      group: "Hook",
      icon: <Puzzle strokeWidth={1.8} />,
      content: <ExtensionsSection />,
    },
    {
      id: "about",
      label: "About",
      description: "Version, updates and the license Hook is offered under.",
      group: "Hook",
      icon: <Info strokeWidth={1.8} />,
      content: (
        <>
          <section className="sheet-section">
            <div className="sheet-label">
              <span>Updates</span>
            </div>
            <div className="update-settings-row">
              <div className="update-settings-copy">
                <strong>Hook {update?.current ?? version ?? "..."}</strong>
                <span>
                  {update
                    ? update.available
                      ? `Version ${update.latest} is available.`
                      : "You're on the latest version."
                    : "Check whether a newer version is available."}
                </span>
              </div>
              {update?.available ? (
                <button
                  className="btn btn-primary"
                  onClick={() => void installUpdate()}
                  disabled={installing || closing}
                >
                  <ArrowUpCircle strokeWidth={1.9} />
                  {closing
                    ? "Closing Hook..."
                    : installing
                      ? "Updating..."
                      : update?.channel === "store"
                        ? "Close Hook and update"
                        : "Update now"}
                </button>
              ) : (
                <button
                  className="btn"
                  onClick={() => void checkUpdate()}
                  disabled={checking}
                >
                  <RefreshCw strokeWidth={1.9} className={checking ? "spin" : undefined} />
                  {checking ? "Checking..." : "Check for updates"}
                </button>
              )}
            </div>
            <p className="sheet-help">
              {update?.channel === "store"
                ? "Updates come from the Microsoft Store. Hook closes so the Store can replace it - reopen it when the Store finishes. Your chats and projects stay where they are."
                : "Updates install from inside Hook and restart it. Your chats and projects stay where they are."}
              {update && update.minimum !== "0.0.0" ? (
                <> Hook {update.minimum} is the oldest supported version.</>
              ) : null}
            </p>
          </section>

          <AboutSection version={update?.current ?? version} />
        </>
      ),
    },
  ];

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
      />
    </Dialog>
  );
}
