import { useEffect, useState } from "react";
import {
  ArrowUpCircle,
  Cloud,
  CloudOff,
  Cpu,
  FolderOpen,
  GitBranch,
  KeyRound,
  LogIn,
  LogOut,
  RefreshCw,
  Trash2,
  UserRound,
  X,
} from "lucide-react";

import { api, openExternal } from "../lib/bridge";
import type { Project, TrashedProject } from "../lib/types";
import { useChatStore } from "../store/useChatStore";
import { useUpdateStore } from "../store/useUpdateStore";
import { ImportSection } from "./ImportSection";
import { MemorySection } from "./MemorySection";
import { AboutSection } from "./AboutSection";
import { ThemeChoice, type Theme } from "@hook/ui";
import { MachinesSection } from "@hook/chat";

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
 * there for seven days — the project's code is in its git history on the account
 * either way — so a mistake is a Restore rather than a lost afternoon.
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
                  <div className="project-name">
                    {project.name}
                    {project.isGit && (
                      <span className="badge">
                        <GitBranch strokeWidth={2} />
                        git
                      </span>
                    )}
                  </div>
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
            you can restore it here — or ask the agent to. After that its copy is
            gone; the code you saved to your account stays in the project's git
            history.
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
 * person is spending; the ledger behind it is micro-USD (`server/credits.mjs`)
 * and the unusual case — a short balance — is the sentence under it.
 */
function CreditsSection() {
  const credits = useChatStore((s) => s.credits);
  const auth = useChatStore((s) => s.auth);
  const catalogue = useChatStore((s) => s.catalogue);
  const loadModels = useChatStore((s) => s.loadModels);

  if (!auth?.signedIn) return null;

  return (
    <section className="sheet-section">
      <div className="sheet-label">
        <span>Credits</span>
        <span className="status" data-on={(credits?.balance ?? 0) > 0}>
          {credits ? `$${credits.balance.toFixed(2)}` : "—"}
        </span>
      </div>

      <p className="sheet-help">
        Hook's own models are paid from a prepaid balance, in dollars. There are
        no plans or subscriptions: a request is served only while the balance
        covers it, and the model providers you add yourself are free — they bill
        you directly.
        {catalogue?.providers?.length
          ? ` This server offers ${catalogue.providers.length} provider${catalogue.providers.length === 1 ? "" : "s"}.`
          : ""}
      </p>

      {credits && !credits.enforced ? (
        <p className="sheet-help">
          Metering is not switched on for this server yet, so requests are not
          being charged.
        </p>
      ) : null}

      {credits && credits.enforced && credits.balance <= 0 ? (
        <p className="sheet-help bad">
          The balance is empty, so Hook's models refuse requests. Add credits, or
          add a model provider below and use that instead.
        </p>
      ) : null}

      <div className="path-row">
        <button className="btn" onClick={() => void loadModels()}>
          Refresh balance
        </button>
        <button
          className="btn btn-ghost"
          onClick={() => void openExternal("https://hookcode.io/")}
          title="Where credits are bought"
        >
          Add credits
        </button>
      </div>
    </section>
  );
}

/**
 * The user's own model endpoints — as many as they like.
 *
 * Each key is written to this product's settings file on this computer. The
 * first endpoint is also kept (encrypted) on the account, which is what lets a
 * phone chat without a key being typed there; the rest are this computer's.
 * Hook never sees a request that goes to one of these, so it costs nothing.
 */
function ModelSection() {
  const settings = useChatStore((s) => s.settings);
  const saveProvider = useChatStore((s) => s.saveProvider);
  const deleteProvider = useChatStore((s) => s.deleteProvider);
  const providers = settings?.providers ?? [];
  const shared =
    Boolean(settings?.plan) && settings?.plan !== "free" && settings?.cloudSync;

  const [editing, setEditing] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [model, setModel] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [busy, setBusy] = useState<"load" | "save" | "remove" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const current = providers.find((provider) => provider.id === editing) ?? null;

  useEffect(() => {
    setName(current?.name ?? "");
    setBaseUrl(current?.baseUrl ?? "");
    setModel(current?.model ?? "");
    setModels(current?.models ?? []);
    // Never read a stored key back into the window: an empty field means
    // "keep the key already saved".
    setApiKey("");
  }, [current?.id, current?.baseUrl, current?.model]);

  const reset = () => {
    setEditing(null);
    setName("");
    setBaseUrl("");
    setApiKey("");
    setModel("");
    setModels([]);
    setError(null);
  };

  const loadModelList = async () => {
    setBusy("load");
    setError(null);
    setNotice(null);
    try {
      // A saved endpoint asks itself; a new one is asked the same question
      // before it is saved, so the form can fill in the model.
      const list = editing
        ? await api.providerModels(editing)
        : await api.customModels(baseUrl, apiKey);
      setModels(list);
      setNotice(
        list.length
          ? `${list.length} model${list.length === 1 ? "" : "s"} found. Pick one or type another.`
          : "The endpoint returned no models. Type the model name instead.",
      );
    } catch (caught) {
      setError(textOf(caught));
    } finally {
      setBusy(null);
    }
  };

  const save = async () => {
    setBusy("save");
    setError(null);
    setNotice(null);
    try {
      await saveProvider({
        id: editing,
        name,
        baseUrl,
        apiKey,
        model,
        models,
      });
      setApiKey("");
      setNotice("Saved. It is in the model list under the composer.");
      reset();
    } catch (caught) {
      setError(textOf(caught));
    } finally {
      setBusy(null);
    }
  };

  const remove = async (id: string) => {
    setBusy("remove");
    setError(null);
    setNotice(null);
    try {
      await deleteProvider(id);
      if (editing === id) reset();
      setNotice("Removed.");
    } catch (caught) {
      setError(textOf(caught));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="sheet-section">
      <div className="sheet-label">
        <span>Your model providers</span>
        <span className="status" data-on={providers.length > 0}>
          {providers.length === 0
            ? "None"
            : `${providers.length} endpoint${providers.length === 1 ? "" : "s"}`}
        </span>
      </div>

      <p className="sheet-help">
        Any OpenAI-compatible endpoint, with tool calling. The key is saved in{" "}
        <code>settings.json</code> on this computer and sent only to the endpoint
        it belongs to; the model list comes from the endpoint itself.
        {shared
          ? " The first one is also kept encrypted on your account, so your phone can use it without the key being typed again."
          : " Cloud sync is off, so keys stay on this computer."}
      </p>

      {providers.length > 0 ? (
        <ul className="provider-list">
          {providers.map((provider) => (
            <li key={provider.id} className="provider-row">
              <button
                className="provider-row-main"
                onClick={() => {
                  setEditing(provider.id);
                  setError(null);
                  setNotice(null);
                }}
                title="Edit this endpoint"
              >
                <span className="provider-row-name">{provider.name}</span>
                <span className="provider-row-meta">
                  {provider.model} · {provider.baseUrl}
                </span>
              </button>
              <button
                className="btn btn-ghost"
                onClick={() => void remove(provider.id)}
                disabled={busy !== null}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      <div className="provider-form">
        <label className="provider-field">
          <span>Name</span>
          <input
            className="text-input"
            spellCheck={false}
            autoComplete="off"
            placeholder="Groq"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <label className="provider-field">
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
        <label className="provider-field">
          <span>API key</span>
          <input
            className="text-input"
            type="password"
            spellCheck={false}
            autoComplete="off"
            placeholder={current?.hasKey ? "Saved — leave blank to keep it" : "sk-…"}
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
          />
        </label>
        <label className="provider-field">
          <span>Model</span>
          <input
            className="text-input"
            spellCheck={false}
            autoComplete="off"
            list="hook-custom-models"
            placeholder="gpt-4o-mini"
            value={model}
            onChange={(event) => setModel(event.target.value)}
          />
          <datalist id="hook-custom-models">
            {models.map((id) => (
              <option key={id} value={id} />
            ))}
          </datalist>
        </label>
        <div className="path-row">
          <button
            className="btn"
            onClick={() => void loadModelList()}
            disabled={busy !== null || (!editing && !baseUrl.trim())}
            title="Ask the endpoint for its model list"
          >
            <Cpu strokeWidth={1.9} />
            {busy === "load" ? "Loading…" : "Load models"}
          </button>
          <button
            className="btn btn-primary"
            onClick={() => void save()}
            disabled={busy !== null || !baseUrl.trim() || !model.trim()}
          >
            <KeyRound strokeWidth={1.9} />
            {busy === "save" ? "Saving…" : editing ? "Save changes" : "Add provider"}
          </button>
          {editing ? (
            <button className="btn btn-ghost" onClick={reset} disabled={busy !== null}>
              Cancel
            </button>
          ) : null}
        </div>
      </div>

      {error && <p className="sheet-help bad">{error}</p>}
      {notice && <p className="sheet-help">{notice}</p>}
    </section>
  );
}
/**
 * Cloud sync: the account's switch and its live state.
 *
 * The switch is stored on the account, not in this product, so turning it off
 * here turns it off in Hook Workspace and on the phone too. A free account has
 * no switch at all — there is nothing to turn on.
 */
function SyncControl() {
  const settings = useChatStore((s) => s.settings);
  const sync = useChatStore((s) => s.sync);
  const setCloudSync = useChatStore((s) => s.setCloudSync);
  const refreshSync = useChatStore((s) => s.refreshSync);
  const free = settings?.plan === "free";

  useEffect(() => {
    if (free) return;
    void refreshSync();
    const timer = window.setInterval(() => void refreshSync(), 5000);
    return () => window.clearInterval(timer);
  }, [free, refreshSync]);

  if (free) {
    return (
      <p className="sheet-help">
        Cloud sync is part of a paid plan. Your conversations, projects,
        memories and pictures stay on this computer, and the sidebar marks every
        chat that is not in the cloud.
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
      <label className="memory-note advanced-toggle">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => void setCloudSync(event.target.checked)}
        />
        Sync my chats to the cloud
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

export function SettingsSheet() {
  const open = useChatStore((s) => s.settingsOpen);
  const close = useChatStore((s) => s.closeSettings);
  const settings = useChatStore((s) => s.settings);
  const chooseProjectsDir = useChatStore((s) => s.chooseProjectsDir);
  const setAdvancedMode = useChatStore((s) => s.setAdvancedMode);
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

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, close]);

  if (!open) return null;

  const theme: Theme = settings?.theme ?? "light";

  return (
    <div className="sheet-backdrop" onMouseDown={close}>
      <div
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="sheet-head">
          <h2>Settings</h2>
          <button className="icon-btn" onClick={close} title="Close">
            <X strokeWidth={2} />
          </button>
        </div>

        <div className="sheet-body">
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
                    {authBusy ? "Signing out…" : "Sign out"}
                  </button>
                </div>
                <p className="sheet-help">
                  Chat and coding agents use this account.{" "}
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

          <ModelSection />

          <ImportSection />

          <section className="sheet-section">
            <div className="sheet-label">
              <span>Advanced</span>
            </div>
            <label className="memory-note advanced-toggle">
              <input
                type="checkbox"
                checked={Boolean(settings?.advancedMode)}
                onChange={(event) => void setAdvancedMode(event.target.checked)}
              />
              Show thinking and tool calls
            </label>
            <p className="sheet-help">
              Every turn shows each message the model wrote, with the thinking
              and tool calls between the messages folded into blocks you can
              open again, and the sidebar lists the coding agents with a
              read-only view of what each one did. With it off, only the last
              message of each turn is shown. Off by default, because it is a
              lot of detail. The switch belongs to your account, so your phone
              follows it.
            </p>

            <div className="sheet-subhead">
              <span>
                <CloudOff strokeWidth={1.8} />
                Cloud sync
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

          {auth?.signedIn && (
            <section className="sheet-section">
              <div className="sheet-label">
                <span>Your machines</span>
                <span className="status" data-on={devices?.state === "online"}>
                  {devices?.state === "online" ? "Connected" : "…"}
                </span>
              </div>
              <p className="sheet-help">
                Run coding agents on a computer without being at it. Hook on
                another computer appears here while it is running; a phone or
                Hook Workspace can start work on any of them.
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
            </section>
          )}

          <MemorySection />

          <section className="sheet-section">
            <div className="sheet-label">
              <span>Projects folder</span>
            </div>
            <p className="sheet-help">
              Every project lives in one folder. Chats can create projects here and
              hand work to coding agents inside them.
            </p>
            <div className="path-row">
              <code className="path-box">{settings?.projectsDir ?? "…"}</code>
              <button className="btn" onClick={() => void chooseProjectsDir()}>
                Choose…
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
              <ProjectList
                projects={settings.projects}
                trashed={settings.trashed}
              />
            ) : (
              <p className="sheet-help muted">
                No projects yet. Ask for something and the chat agent will create one.
              </p>
            )}
          </section>

          <section className="sheet-section">
            <div className="sheet-label">
              <span>Updates</span>
            </div>
            <div className="update-settings-row">
              <div className="update-settings-copy">
                <strong>Hook {update?.current ?? version ?? "…"}</strong>
                <span>
                  {update
                    ? update.available
                      ? `Version ${update.latest} is available.`
                      : "You’re on the latest version."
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
                    ? "Closing Hook…"
                    : installing
                      ? "Updating…"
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
                  {checking ? "Checking…" : "Check for updates"}
                </button>
              )}
            </div>
            <p className="sheet-help">
              {update?.channel === "store"
                ? "Updates come from the Microsoft Store. Hook closes so the Store can replace it — reopen it when the Store finishes. Your chats and projects stay where they are."
                : "Updates install from inside Hook and restart it. Your chats and projects stay where they are."}
              {update && update.minimum !== "0.0.0" ? (
                <> Hook {update.minimum} is the oldest supported version.</>
              ) : null}
            </p>
          </section>

          <AboutSection version={update?.current ?? version} />

          <p className="sheet-foot">
            {auth?.signedIn
              ? "Hook talks to its own account service. A model provider you enter is used from this computer only."
              : "This computer has no account, so nothing here is sent to hookcode.io."}
          </p>
        </div>
      </div>
    </div>
  );
}
