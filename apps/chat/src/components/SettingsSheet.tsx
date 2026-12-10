import { useEffect, useRef, useState } from "react";
import {
  ArrowUpCircle,
  Brain,
  Cloud,
  CloudOff,
  Cpu,
  FolderOpen,
  GitBranch,
  Info,
  KeyRound,
  Laptop,
  LogIn,
  LogOut,
  Pencil,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
  UserRound,
} from "lucide-react";

import { api, openExternal } from "../lib/bridge";
import type { Project, TrashedProject } from "../lib/types";
import { useChatStore } from "../store/useChatStore";
import { useUpdateStore } from "../store/useUpdateStore";
import { ImportSection } from "./ImportSection";
import { MemorySection } from "./MemorySection";
import { AboutSection } from "./AboutSection";
import {
  Dialog,
  ModelFallbackDialog,
  SettingsLayout,
  Switch,
  ThemeChoice,
  type SettingsPage,
  type Theme,
} from "@hook/ui";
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
  const loadModels = useChatStore((s) => s.loadModels);

  if (!auth?.signedIn) return null;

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

      {credits && credits.enforced && credits.balance <= 0 ? (
        <p className="sheet-help bad">
          The balance is empty, so Hook's models refuse requests.
        </p>
      ) : null}

      <div className="credits-actions">
        <button
          className="btn btn-primary"
          onClick={() => void openExternal("https://hookcode.io/")}
          title="Where credits are bought"
        >
          Add credits
        </button>
        <button className="btn btn-ghost" onClick={() => void loadModels()}>
          <RefreshCw strokeWidth={1.9} />
          Refresh balance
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
  const [formOpen, setFormOpen] = useState(false);
  const [manualModel, setManualModel] = useState(false);
  const [fallbackOpen, setFallbackOpen] = useState(false);
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [model, setModel] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [busy, setBusy] = useState<"load" | "save" | "remove" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const request = useRef(0);

  const current = providers.find((provider) => provider.id === editing) ?? null;

  // A cancelled lookup must not save a provider later, or repaint another form.
  useEffect(() => () => { request.current += 1; }, []);

  const reset = () => {
    request.current += 1;
    setBusy(null);
    setEditing(null);
    setFormOpen(false);
    setManualModel(false);
    setFallbackOpen(false);
    setName("");
    setBaseUrl("");
    setApiKey("");
    setModel("");
    setModels([]);
    setError(null);
  };

  const startNew = () => {
    reset();
    setFormOpen(true);
    setNotice(null);
  };

  const startEdit = (provider: (typeof providers)[number]) => {
    reset();
    setEditing(provider.id);
    setName(provider.name);
    setBaseUrl(provider.baseUrl);
    setModel(provider.model);
    setModels(provider.models ?? []);
    setManualModel(!provider.models?.length);
    // Saved keys stay on the backend. Blank means keep the existing key.
    setFormOpen(true);
    setNotice(null);
  };

  const persist = async (nextModel: string, nextModels: string[], ticket: number) => {
    if (request.current !== ticket) return;
    setBusy("save");
    try {
      await saveProvider({
        id: editing,
        name,
        baseUrl,
        apiKey,
        model: nextModel,
        models: nextModels,
      });
      if (request.current !== ticket) return;
      reset();
      setNotice(editing
        ? "Provider updated. Your changes are ready to use."
        : `Provider added. ${nextModels.length || 1} model${nextModels.length === 1 || !nextModels.length ? "" : "s"} available in the chat's model picker.`);
    } catch (caught) {
      if (request.current === ticket) setError(textOf(caught));
    } finally {
      if (request.current === ticket) setBusy(null);
    }
  };

  const save = async () => {
    if (busy !== null) return;
    const ticket = ++request.current;
    setError(null);
    setNotice(null);
    // A name/default-model edit needs no network round trip. Connection edits
    // are checked against the draft values, never the old saved endpoint.
    if ((current && baseUrl.trim() === current.baseUrl && !apiKey.trim()) ||
        (!current && manualModel && model.trim())) {
      await persist(model, models, ticket);
      return;
    }
    setBusy("load");
    let list: string[];
    try {
      list = await api.customModels(baseUrl.trim(), apiKey.trim(), editing);
    } catch {
      list = [];
    }
    if (request.current !== ticket) return;
    if (!list.length) {
      setBusy(null);
      setManualModel(true);
      setModels([]);
      setFallbackOpen(true);
      return;
    }
    const nextModel = list.includes(model) ? model : list[0];
    setModel(nextModel);
    setModels(list);
    await persist(nextModel, list, ticket);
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

  const modelOptions =
    model && !models.includes(model) ? [model, ...models] : models;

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
                type="button"
                className="provider-row-main"
                onClick={() => startEdit(provider)}
                disabled={busy !== null}
                title="Edit this endpoint"
              >
                <span className="provider-row-name">{provider.name}</span>
                <span className="provider-row-meta">
                  {provider.model} · {provider.baseUrl}
                </span>
              </button>
              <button
                className="btn btn-ghost"
                onClick={() => startEdit(provider)}
                disabled={busy !== null}
                aria-label={`Edit ${provider.name}`}
              >
                <Pencil size={14} strokeWidth={1.9} />
                Edit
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

      {formOpen ? (
        <form className="provider-form" onSubmit={(event) => {
          event.preventDefault();
          void save();
        }} aria-busy={busy === "load" || busy === "save"}>
          <div className="provider-form-heading">{editing ? "Edit provider" : "Connect a provider"}</div>
          <fieldset disabled={busy !== null} className="provider-fields">
            <label className="provider-field">
              <span>Name</span>
              <input
                className="text-input"
                spellCheck={false}
                autoComplete="off"
                placeholder="Groq"
                value={name}
                required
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
                type="url"
                required
                onChange={(event) => {
                  setBaseUrl(event.target.value);
                  if (!editing) { setManualModel(false); setModel(""); }
                }}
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
                required={!current?.hasKey}
                onChange={(event) => {
                  setApiKey(event.target.value);
                  if (!editing) { setManualModel(false); setModel(""); }
                }}
              />
            </label>
            {editing && modelOptions.length > 0 && !manualModel ? (
              <label className="provider-field">
                <span>Model</span>
                <select
                  className="text-input provider-select"
                  value={model}
                  onChange={(event) => setModel(event.target.value)}
                >
                  <option value="">Choose a model</option>
                  {modelOptions.map((id) => (
                    <option key={id} value={id}>
                      {id}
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
            ) : manualModel || (editing && model) ? (
              <label className="provider-field">
                <span>Model name</span>
                <input
                  className="text-input"
                  spellCheck={false}
                  autoComplete="off"
                  placeholder="gpt-4o-mini"
                  value={model}
                  required
                  onChange={(event) => setModel(event.target.value)}
                />
                {models.length > 0 ? (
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
              <p className="sheet-help">
                We&apos;ll find the available models when you add this provider.
              </p>
            )}
          </fieldset>
          {busy === "load" ? (
            <div className="provider-discovery" role="status" aria-live="polite">
              <div className="provider-discovery-mark" aria-hidden="true">
                <span /><Cpu size={22} strokeWidth={1.5} />
              </div>
              <div><strong>Finding your models</strong><p>Connecting to your provider. This may take a few seconds.</p></div>
            </div>
          ) : null}
          <div className="path-row">
            <button
              type="submit"
              className="btn btn-primary"
              disabled={busy !== null || !name.trim() || !baseUrl.trim() || (!apiKey.trim() && !current?.hasKey) || (Boolean(editing) && !model.trim())}
            >
              <KeyRound strokeWidth={1.9} />
              {busy === "load" ? "Finding models…" : busy === "save" ? "Saving…" : editing ? "Save changes" : "Add provider"}
            </button>
            <button type="button" className="btn btn-ghost" onClick={reset} disabled={busy === "save"}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <div className="path-row">
          <button className="btn" onClick={startNew}>
            <KeyRound strokeWidth={1.9} />
            Add provider
          </button>
        </div>
      )}

      <ModelFallbackDialog
        open={fallbackOpen}
        multiple
        provider={name.trim() || baseUrl.trim()}
        onClose={() => setFallbackOpen(false)}
        confirmLabel={editing ? "Save changes" : "Add provider"}
        onConfirm={(nextModel, nextModels) => {
          setError(null);
          setModel(nextModel);
          setModels(nextModels);
          setManualModel(true);
          setFallbackOpen(false);
          void persist(nextModel, nextModels, ++request.current);
        }}
      />

      {error && <p className="sheet-help bad" role="alert">{error}</p>}
      {notice && <p className="sheet-help" role="status">{notice}</p>}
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
              open again. It also adds the coding-agent tree and the controls
              for starting a coding agent directly. With it off, only the last
              message of each turn is shown. The switch belongs to your account,
              so your phone follows it.
            </p>
          </section>
        </>
      ),
    },
    {
      id: "account",
      label: "Account & Plan",
      description: "Your account, plan and prepaid balance.",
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
              Run coding agents on a computer without being at it. Hook on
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
              hand work to coding agents inside them.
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
