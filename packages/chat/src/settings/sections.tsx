import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  ArrowUpCircle,
  Check,
  Cloud,
  CloudOff,
  FileArchive,
  FolderOpen,
  LogIn,
  LogOut,
  MessageSquare,
  PackagePlus,
  Pin,
  RefreshCw,
  ScrollText,
  Trash2,
  UserRound,
  X,
} from "lucide-react";
import { Dialog, Switch, ThemeChoice, type Theme } from "@hook/ui";

import { MachinesSection } from "../MachinesSection";
import "./settings.css";
import type {
  CreditBalanceInfo,
  DevicesViewInfo,
  ExtensionsApi,
  ImportApi,
  ImportPreviewInfo,
  ImportProgressInfo,
  ImportSummaryInfo,
  InstalledExtensionInfo,
  MemoryApi,
  MemoryEntryInfo,
  MemoryViewInfo,
  SettingsAccountInfo,
  SettingsProjectInfo,
  SettingsTrashedProjectInfo,
  UpdateInfoLike,
} from "./types";

function textOf(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return "Something went wrong.";
}

function defaultOpen(url: string) {
  window.open(url, "_blank", "noopener,noreferrer");
}

/** "goes for good in 6 days", rounded up so it never says a day it has already left. */
function daysLeft(expiresAt: number): string {
  const days = Math.ceil((expiresAt - Date.now()) / (24 * 60 * 60 * 1000));
  if (days <= 0) return "Goes for good today";
  if (days === 1) return "Goes for good tomorrow";
  return `Goes for good in ${days} days`;
}

// ---- General -------------------------------------------------------------

// One window, one Settings: in Hook the choice paints both the chat and the
// Workspace space beside it, so there is no second place to set it.
const APPEARANCE_HELP =
  "Dark mode paints this window and the Workspace view inside it. It does not change what a document exports or prints: paper stays white.";

const ADVANCED_HELP =
  "Every turn shows each message the model wrote, with the thinking and tool calls between the messages folded into blocks you can open again. It also adds the sub-agent tree and the controls for watching the work it starts. With it off, only the last message of each turn is shown. The switch belongs to your account, so your phone follows it.";

export function GeneralSettings({
  theme,
  onTheme,
  themeBusy = false,
  themeError,
  appearanceHelp = APPEARANCE_HELP,
  advancedMode,
  onAdvanced,
  advancedHelp = ADVANCED_HELP,
}: {
  theme: Theme;
  onTheme: (theme: Theme) => void;
  themeBusy?: boolean;
  themeError?: string | null;
  appearanceHelp?: string;
  advancedMode: boolean;
  onAdvanced: (enabled: boolean) => void;
  advancedHelp?: string;
}) {
  return (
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
          onChange={onTheme}
          disabled={themeBusy}
        />
        {themeError ? (
          <p className="sheet-help bad" role="alert">
            {themeError}
          </p>
        ) : null}
        <p className="sheet-help">{appearanceHelp}</p>
      </section>

      <section className="sheet-section">
        <div className="sheet-label">
          <span>Advanced mode</span>
          <span className="status" data-on={advancedMode}>
            {advancedMode ? "On" : "Off"}
          </span>
        </div>
        <label className="settings-toggle-row">
          <span className="settings-toggle-copy">
            Show thinking and tool calls
          </span>
          <Switch
            label="Advanced mode"
            checked={advancedMode}
            onChange={onAdvanced}
          />
        </label>
        <p className="sheet-help">{advancedHelp}</p>
      </section>
    </>
  );
}

// ---- Conversations -------------------------------------------------------

/**
 * How a long conversation is kept small: the automatic fold, the share of the
 * window that triggers it, and whether the agent may fold itself.
 *
 * The three are one account preference, so the phone and this window agree. The
 * threshold only means something while the automatic fold is on, which is why
 * the slider is disabled with it off rather than hidden: the number is still
 * what the conversation obeys the moment the switch comes back.
 */
export function CompactionSection({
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

// ---- Account and Credits -------------------------------------------------

export function AccountSection({
  account,
  busy,
  error,
  onSignIn,
  onSignOut,
  onOpenUrl = defaultOpen,
}: {
  account: SettingsAccountInfo;
  busy?: boolean;
  error?: string | null;
  onSignIn: () => void;
  onSignOut: () => void;
  onOpenUrl?: (url: string) => void;
}) {
  return (
    <section className="sheet-section">
      <div className="sheet-label">
        <span>Account</span>
      </div>
      {account.signedIn ? (
        <>
          <div className="account-row">
            <span className="account-badge" aria-hidden="true">
              <UserRound strokeWidth={1.8} />
            </span>
            <div className="account-identity">
              <strong>{account.name || "Signed in"}</strong>
              <span>{account.email ?? ""}</span>
            </div>
            <button
              className="btn btn-ghost"
              onClick={onSignOut}
              disabled={busy}
              title="Sign out"
            >
              <LogOut strokeWidth={1.9} />
              {busy ? "Signing out..." : "Sign out"}
            </button>
          </div>
          <p className="sheet-help">
            Chat and sub-agents use this account.{" "}
            <button
              className="inline-link"
              onClick={() => onOpenUrl("https://hookcode.io/")}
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
              onClick={onSignIn}
              disabled={busy}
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
      {error ? (
        <p className="sheet-help bad" role="alert">
          {error}
        </p>
      ) : null}
    </section>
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
export function CreditsSection({
  credits,
  loading = false,
  error,
  onRefresh,
  refreshDisabled = false,
}: {
  credits: CreditBalanceInfo | null;
  loading?: boolean;
  error?: string | null;
  onRefresh: () => void;
  refreshDisabled?: boolean;
}) {
  const [note, setNote] = useState(false);
  const empty = (credits?.balance ?? 0) <= 0;

  return (
    <section className="credits-card" aria-label="Credits" aria-busy={loading}>
      <div className="credits-card-head">
        <span>Credits</span>
        <span className="status" data-on={(credits?.balance ?? 0) > 0}>
          {credits
            ? credits.enforced
              ? "Prepaid balance"
              : "Metering off"
            : loading
              ? "Loading…"
              : "…"}
        </span>
      </div>

      <strong className="credits-amount">
        {credits ? `$${credits.balance.toFixed(2)}` : loading ? "…" : "—"}
      </strong>
      <span className="credits-caption">For Hook's own models</span>

      <p className="sheet-help">
        {empty
          ? "Hook's models are paid for from this balance, so they stay hidden while it is empty. Add your own provider in Settings → Models to use Hook today."
          : "Spent per request, at the model's published price."}
      </p>

      {error ? (
        <p className="sheet-help bad" role="alert">
          {error}
        </p>
      ) : null}

      <div className="credits-actions">
        <button
          className="btn btn-primary"
          aria-disabled="true"
          title="Buying credits is coming soon."
          onClick={() => setNote(true)}
        >
          Add credits
        </button>
        <button
          className="btn btn-ghost"
          onClick={onRefresh}
          disabled={loading || refreshDisabled}
        >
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

// ---- Models --------------------------------------------------------------

/** The shared provider form's explanation, so every product says the same thing. */
export function providerDescription(shared: boolean, storage = "settings.json"): ReactNode {
  return (
    <>
      Any OpenAI-compatible endpoint, with tool calling. The key is saved in{" "}
      <code>{storage}</code> on this computer and sent only to the endpoint it
      belongs to; the model list comes from the endpoint itself.
      {shared
        ? " The first one is also kept encrypted on your account, so your phone can use it without the key being typed again."
        : " Cloud sync is off, so keys stay on this computer."}
    </>
  );
}

// ---- Memory --------------------------------------------------------------

/**
 * What the chat remembers between conversations.
 *
 * Two shapes on one screen, because they are the same list seen two ways: a
 * pinned memory is in every prompt, an unpinned one is found with
 * `memory_search` when it matters. Everything here is editable and deletable —
 * a memory the user cannot see is a memory they cannot trust.
 */
export function MemorySettingsSection({
  api,
  onOpenChat,
  onChanged,
  subscribe,
}: {
  api: MemoryApi;
  onOpenChat?: (chatId: string) => void;
  onChanged?: () => void;
  subscribe?: (listener: () => void) => () => void;
}) {
  const [view, setView] = useState<MemoryViewInfo | null>(null);
  const [draft, setDraft] = useState("");
  const [draftPinned, setDraftPinned] = useState(true);
  const [editing, setEditing] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);

  const load = useCallback(() => {
    void api
      .list()
      .then(setView)
      .catch(() => {});
  }, [api]);

  useEffect(() => {
    load();
    // Another computer added something: show it without reopening the sheet.
    return subscribe?.(load);
  }, [load, subscribe]);

  const run = useCallback(
    (action: Promise<MemoryViewInfo>) => {
      setBusy(true);
      setError(null);
      action
        .then((next) => {
          setView(next);
          setConfirmClear(false);
          onChanged?.();
        })
        .catch((failure: unknown) => {
          setError(textOf(failure));
        })
        .finally(() => setBusy(false));
    },
    [onChanged],
  );

  const add = () => {
    if (!draft.trim()) return;
    run(api.save(draft, draftPinned));
    setDraft("");
  };

  const startEdit = (entry: MemoryEntryInfo) => {
    setEditing(entry.id);
    setEditText(entry.text);
  };

  const commitEdit = (entry: MemoryEntryInfo) => {
    const text = editText.trim();
    setEditing(null);
    if (!text || text === entry.text) return;
    run(api.update(entry.id, text, null));
  };

  if (!view) return null;
  const pinnedLabel =
    view.pinned >= view.maxPinned
      ? `${view.pinned} of ${view.maxPinned} pinned — full`
      : `${view.pinned} of ${view.maxPinned} pinned`;

  return (
    <section className="sheet-section">
      <div className="sheet-label">
        <span>Memory</span>
        {view.available && (
          <span className={`status ${view.pinned >= view.maxPinned ? "bad" : "ok"}`}>
            {pinnedLabel}
          </span>
        )}
      </div>
      <p className="sheet-help">
        What the chat keeps between conversations. Pinned memories are in every
        chat; the rest are looked up when they matter. Only what you say is
        remembered — never a web page or a sub-agent&apos;s report.
      </p>

      {!view.available ? (
        <p className="sheet-help muted">This build has memory turned off.</p>
      ) : (
        <>
          <div className="memory-compose">
            <input
              className="memory-input"
              value={draft}
              placeholder="Something to remember…"
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") add();
              }}
            />
            <button
              className="btn btn-primary"
              onClick={add}
              disabled={busy || !draft.trim()}
            >
              Add
            </button>
          </div>
          <label className="memory-note">
            <input
              type="checkbox"
              checked={draftPinned}
              onChange={(event) => setDraftPinned(event.target.checked)}
            />
            Always know this, in every chat
          </label>

          {error && <p className="sheet-help bad">{error}</p>}

          {view.entries.length === 0 ? (
            <p className="sheet-help muted">
              Nothing remembered yet. Ask for something and it will start
              remembering what matters.
            </p>
          ) : (
            <ul className="memory-list">
              {view.entries.map((entry) => (
                <li key={entry.id} className={entry.pinned ? "is-pinned" : undefined}>
                  <button
                    className={`memory-pin ${entry.pinned ? "on" : ""}`}
                    title={
                      entry.pinned
                        ? "Pinned: in every chat. Click to stop."
                        : "Pin: always in the prompt. Click to add."
                    }
                    onClick={() =>
                      run(api.update(entry.id, null, !entry.pinned))
                    }
                    disabled={busy}
                  >
                    <Pin strokeWidth={2} />
                  </button>
                  {editing === entry.id ? (
                    <input
                      className="memory-input"
                      autoFocus
                      value={editText}
                      onChange={(event) => setEditText(event.target.value)}
                      onBlur={() => commitEdit(entry)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") commitEdit(entry);
                        if (event.key === "Escape") setEditing(null);
                      }}
                    />
                  ) : (
                    <button
                      className="memory-text"
                      onClick={() => startEdit(entry)}
                      title="Click to edit"
                    >
                      <span>{entry.text}</span>
                      <span className="memory-meta">
                        {entry.age}
                        {entry.pinned ? " · always" : ""}
                        {` · ${entry.kind}`}
                      </span>
                    </button>
                  )}
                  {entry.chatId && onOpenChat && (
                    <button
                      className="memory-forget"
                      title="Open the chat this came from"
                      onClick={() => onOpenChat(entry.chatId!)}
                    >
                      <MessageSquare strokeWidth={1.9} />
                    </button>
                  )}
                  <button
                    className="memory-forget"
                    title="Forget this"
                    onClick={() => run(api.delete(entry.id))}
                    disabled={busy}
                  >
                    <Trash2 strokeWidth={1.9} />
                  </button>
                </li>
              ))}
            </ul>
          )}

          <div className="memory-foot">
            <label className="memory-note">
              <input
                type="checkbox"
                checked={view.enabled}
                onChange={(event) =>
                  run(api.setEnabled(event.target.checked))
                }
                disabled={busy}
              />
              Use memory in chats
            </label>
            {view.entries.length > 0 && (
              <button
                className="inline-link"
                onClick={() => {
                  if (!confirmClear) {
                    setConfirmClear(true);
                    return;
                  }
                  run(api.clear());
                }}
                disabled={busy}
              >
                {confirmClear ? "Click again to forget everything" : "Forget everything"}
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}

// ---- Cloud sync ----------------------------------------------------------

export function CloudSyncSettings({
  signedIn,
  enabled,
  local = false,
  available = true,
  state = "idle",
  pending = 0,
  message,
  onToggle,
  onSyncNow,
  busy = false,
}: {
  signedIn: boolean;
  /** The account-wide cloud-sync switch. */
  enabled: boolean;
  local?: boolean;
  available?: boolean;
  state?: string;
  pending?: number;
  message?: string | null;
  onToggle: (enabled: boolean) => void;
  onSyncNow?: () => void;
  busy?: boolean;
}) {
  return (
    <section className="sheet-section">
      <div className="sheet-label">
        <span>Cloud sync</span>
        <span className="status" data-on={signedIn && enabled}>
          {!signedIn ? "Needs an account" : !enabled ? "Off" : "On"}
        </span>
      </div>
      {signedIn ? (
        local ? (
          <p className="sheet-help">
            This computer runs without an account, so there is nothing to sync. Sign
            in to put your conversations, projects, memories and pictures on your
            other devices.
          </p>
        ) : !available ? (
          <p className="sheet-help">
            This build has no account service, so nothing is synced anywhere.
          </p>
        ) : (
          <>
            <label className="settings-toggle-row">
              <span className="settings-toggle-copy">Sync my chats to the cloud</span>
              <Switch
                label="Sync my chats to the cloud"
                checked={enabled}
                onChange={onToggle}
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
                  <strong>
                    {!enabled
                      ? "Sync is off"
                      : state === "syncing"
                        ? "Saving your latest changes…"
                        : state === "error"
                          ? "Sync is paused"
                          : "Saved to your account"}
                  </strong>
                  <span>
                    {message ??
                      (pending
                        ? `${pending} change${pending === 1 ? "" : "s"} waiting`
                        : "Nothing is waiting to be uploaded.")}
                  </span>
                </div>
                {onSyncNow ? (
                  <button
                    className="btn btn-ghost"
                    onClick={onSyncNow}
                    disabled={busy || state === "syncing"}
                    title="Sync now"
                  >
                    <RefreshCw strokeWidth={1.9} />
                    Sync now
                  </button>
                ) : null}
              </div>
            )}
          </>
        )
      ) : (
        <p className="sheet-help">
          Cloud sync needs an account. Chats, projects, memories and pictures stay
          on this computer until you sign in.
        </p>
      )}
    </section>
  );
}

// ---- Import history ------------------------------------------------------

type VendorKey = "chatgpt" | "claude";

const VENDORS: {
  key: VendorKey;
  name: string;
  steps: string;
  help: string;
  helpLabel: string;
}[] = [
  {
    key: "chatgpt",
    name: "ChatGPT",
    steps: "Settings → Data controls → Export data. ChatGPT emails you a ZIP.",
    help: "https://help.openai.com/en/articles/7260999-exporting-your-chatgpt-history-and-data",
    helpLabel: "How to export",
  },
  {
    key: "claude",
    name: "Claude",
    steps: "Settings → Privacy → Export data. Claude emails you a download link.",
    help: "https://support.claude.com/en/articles/9450526-how-can-i-export-my-claude-data",
    helpLabel: "How to export",
  },
];

function plural(count: number, one: string, many = `${one}s`): string {
  return count === 1 ? one : many;
}

/** The counts line under the confirmation: what this file would change. */
function Counts({ preview }: { preview: ImportPreviewInfo }) {
  const parts: { value: number; label: string }[] = [
    { value: preview.new, label: preview.new === 1 ? "new chat" : "new chats" },
    { value: preview.updated, label: "updated" },
    { value: preview.unchanged, label: "already here" },
    { value: preview.keptLocal, label: "kept as yours" },
  ].filter((part) => part.value > 0);
  return (
    <div className="import-counts">
      {parts.map((part) => (
        <span key={part.label}>
          <b>{part.value.toLocaleString()}</b> {part.label}
        </span>
      ))}
    </div>
  );
}

/**
 * Bringing history over from another assistant.
 *
 * The file is the one the vendor's own export produces: nothing here signs in
 * to ChatGPT or Claude, and nothing is uploaded anywhere but the user's own
 * account. An import that has already happened is updated in place on the next
 * run, which is why the same button doubles as "re-import".
 */
export function ImportHistorySection({
  api,
  onImported,
  onOpenChat,
  onOpenUrl = defaultOpen,
  unavailable,
}: {
  api?: ImportApi;
  onImported?: (summary: ImportSummaryInfo) => void;
  onOpenChat?: (chatId: string) => void;
  onOpenUrl?: (url: string) => void;
  /** A product that cannot run an import says why in one sentence here. */
  unavailable?: string;
}) {
  const [path, setPath] = useState<string | null>(null);
  const [busy, setBusy] = useState<{
    kind: "scan" | "apply";
    vendor?: VendorKey;
  } | null>(null);
  const [preview, setPreview] = useState<ImportPreviewInfo | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(
    null,
  );
  const [summary, setSummary] = useState<ImportSummaryInfo | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!api?.subscribe) return;
    return api.subscribe((event: ImportProgressInfo) => {
      if (event.phase === "importing") {
        setProgress({ done: event.done, total: event.total });
      }
    });
  }, [api]);

  if (unavailable || !api) {
    return (
      <section className="sheet-section">
        <div className="sheet-label">
          <span>Import history</span>
        </div>
        <p className="sheet-help">
          {unavailable ??
            "Importing a ChatGPT or Claude export runs in Hook on a computer."}
        </p>
      </section>
    );
  }

  const reset = () => {
    setPath(null);
    setPreview(null);
    setSummary(null);
    setProgress(null);
    setError(null);
  };

  const pick = async (vendor: VendorKey) => {
    reset();
    let picked: string | null = null;
    try {
      picked = await api.pick(vendor);
    } catch (cause) {
      setError(textOf(cause));
      return;
    }
    if (!picked) return;
    setBusy({ kind: "scan", vendor });
    try {
      const found = await api.scan(picked);
      setPath(picked);
      setPreview(found);
    } catch (cause) {
      setError(textOf(cause));
    } finally {
      setBusy(null);
    }
  };

  const run = async () => {
    if (!path || !preview) return;
    setBusy({ kind: "apply" });
    setError(null);
    setProgress({ done: 0, total: preview.conversations });
    try {
      const result = await api.apply(path);
      setSummary(result);
      setPreview(null);
      setPath(null);
      onImported?.(result);
    } catch (cause) {
      setError(textOf(cause));
    } finally {
      setBusy(null);
      setProgress(null);
    }
  };

  const openFirst = () => {
    const id = summary?.chatIds[0];
    if (!id || !onOpenChat) return;
    onOpenChat(id);
  };

  return (
    <section className="sheet-section">
      <div className="sheet-label">
        <span>Import history</span>
      </div>
      <p className="sheet-help">
        Bring your conversations over from another assistant. Download your
        export there, then choose the file here — it is read on this computer
        and joins your history like any other chat.
      </p>

      <div className="import-list">
        {VENDORS.map((vendor) => (
          <div className="import-card" key={vendor.key}>
            <div className="import-card-head">
              <FileArchive className="import-mark" strokeWidth={1.8} />
              <strong>From {vendor.name}</strong>
              <div className="import-actions">
                <button
                  className="btn btn-ghost"
                  onClick={() => onOpenUrl(vendor.help)}
                >
                  {vendor.helpLabel}
                </button>
                <button
                  className="btn"
                  onClick={() => void pick(vendor.key)}
                  disabled={busy !== null}
                >
                  {busy?.kind === "scan" && busy.vendor === vendor.key
                    ? "Reading..."
                    : "Choose file..."}
                </button>
              </div>
            </div>
            <p className="import-help">{vendor.steps}</p>
          </div>
        ))}
      </div>

      {preview && (
        <div className="import-confirm">
          <div className="import-confirm-head">
            <strong>
              {preview.vendor} export ·{" "}
              {preview.conversations.toLocaleString()}{" "}
              {plural(preview.conversations, "conversation")}
            </strong>
            <span className="muted">{preview.file}</span>
          </div>
          <Counts preview={preview} />
          <p className="import-note">
            Conversations you have already imported are updated in place. Anything
            you have written in Hook since stays as you left it.
          </p>
          {progress && (
            <div className="update-progress">
              <div className="update-progress-track">
                <span
                  style={{
                    width: `${
                      progress.total
                        ? Math.round((progress.done / progress.total) * 100)
                        : 0
                    }%`,
                  }}
                />
              </div>
              <span className="update-progress-label">
                Importing {progress.done.toLocaleString()} of{" "}
                {progress.total.toLocaleString()}
              </span>
            </div>
          )}
          {preview.warnings.map((warning) => (
            <p className="import-warning" key={warning}>
              <AlertTriangle strokeWidth={2} />
              {warning}
            </p>
          ))}
          <div className="import-row">
            <button className="btn btn-ghost" onClick={reset} disabled={busy !== null}>
              <X strokeWidth={2} />
              Cancel
            </button>
            <button
              className="btn btn-primary"
              onClick={() => void run()}
              disabled={busy !== null || preview.new + preview.updated === 0}
            >
              {busy?.kind === "apply"
                ? "Importing…"
                : preview.new + preview.updated === 0
                  ? "Nothing new to import"
                  : `Import ${(
                      preview.new + preview.updated
                    ).toLocaleString()} ${plural(
                      preview.new + preview.updated,
                      "conversation",
                    )}`}
            </button>
          </div>
        </div>
      )}

      {summary && (
        <div className="import-done">
          <Check strokeWidth={2.2} />
          <span>
            {summary.imported.toLocaleString()} imported
            {summary.updated > 0 && `, ${summary.updated.toLocaleString()} updated`}
            {summary.keptLocal > 0 &&
              `. ${summary.keptLocal.toLocaleString()} left as you had ${
                summary.keptLocal === 1 ? "it" : "them"
              } because you have written there since`}
            {summary.unchanged > 0 &&
              `. ${summary.unchanged.toLocaleString()} ${
                summary.unchanged === 1 ? "was" : "were"
              } already here`}
            . They sync to your account when cloud sync is on.
          </span>
          {summary.chatIds.length > 0 && onOpenChat && (
            <button className="inline-link" onClick={openFirst}>
              Open the newest
            </button>
          )}
        </div>
      )}

      {error && (
        <p className="update-error">
          {error}
        </p>
      )}
    </section>
  );
}

// ---- Usage analytics -----------------------------------------------------

const ANALYTICS_HELP =
  "Sends a small, anonymous record of how Hook is used — which product and version you open, and actions such as adding a provider, loading its models or starting a turn — so we can improve it. It never includes your messages, files, folder paths, provider address, model name or API key.";

/**
 * Whether this product may send anonymous usage analytics.
 *
 * On by default, for a signed-in account and for local-only/guest use alike,
 * and device-local. Turning it off is a two-step choice: the switch opens a
 * dialog that says what is sent and why, and only its second, deliberate press
 * stops the events. Cancelling leaves the switch on.
 */
export function AnalyticsSettingsSection({
  enabled,
  onChange,
}: {
  enabled: boolean;
  onChange: (enabled: boolean) => Promise<void> | void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const apply = async (next: boolean): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      await onChange(next);
      return true;
    } catch (cause) {
      setError(textOf(cause));
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="sheet-section">
      <div className="sheet-label">
        <span>Usage analytics</span>
        <span className="status" data-on={enabled}>
          {enabled ? "On" : "Off"}
        </span>
      </div>
      <label className="settings-toggle-row">
        <span className="settings-toggle-copy">Share anonymous usage data</span>
        <Switch
          label="Share anonymous usage data"
          checked={enabled}
          disabled={busy}
          onChange={(checked) => {
            if (checked) void apply(true);
            else setConfirming(true);
          }}
        />
      </label>
      <p className="sheet-help">{ANALYTICS_HELP}</p>
      {error ? (
        <p className="sheet-help bad" role="alert">
          {error}
        </p>
      ) : null}

      <Dialog
        open={confirming}
        title="Turn off usage analytics?"
        onClose={() => {
          if (!busy) setConfirming(false);
        }}
        footer={
          <>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={busy}
              onClick={() => setConfirming(false)}
            >
              Keep analytics on
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy}
              onClick={() => {
                void apply(false).then((ok) => {
                  if (ok) setConfirming(false);
                });
              }}
            >
              {busy ? "Turning off…" : "Turn off analytics"}
            </button>
          </>
        }
      >
        <p>
          Hook uses this data internally, only to improve the product. It is
          anonymous usage counts — it never includes your messages, files,
          folder paths, provider address, model name or API key.
        </p>
        <p>
          If you turn it off, this device stops sending analytics until you turn
          it back on.
        </p>
        {error ? (
          <p className="sheet-help bad" role="alert">
            {error}
          </p>
        ) : null}
      </Dialog>
    </section>
  );
}

// ---- Devices and projects ------------------------------------------------

export function MachinesSettingsSection({
  signedIn,
  devices,
  onRename,
  onSetRemote,
  onRemove,
}: {
  signedIn: boolean;
  devices: DevicesViewInfo | null;
  onRename?: (id: string, name: string) => Promise<void> | void;
  onSetRemote?: (id: string, allowed: boolean) => Promise<void> | void;
  onRemove?: (id: string) => Promise<void> | void;
}) {
  return (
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
      {signedIn ? (
        <MachinesSection
          machines={devices?.devices ?? []}
          selfId={devices?.selfId ?? ""}
          state={devices?.state ?? "connecting"}
          message={devices?.message}
          onRename={onRename}
          onSetRemote={onSetRemote}
          onRemove={onRemove}
        />
      ) : (
        <p className="sheet-help muted">
          Sign in to see the account&apos;s computers and allow work on them.
        </p>
      )}
    </section>
  );
}

function ProjectList({
  projects,
  trashed,
  onDeleteProject,
  onRestoreProject,
}: {
  projects: SettingsProjectInfo[];
  trashed: SettingsTrashedProjectInfo[];
  onDeleteProject: (id: string) => Promise<void>;
  onRestoreProject: (id: string) => Promise<void>;
}) {
  const [removing, setRemoving] = useState<SettingsProjectInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  if (!projects.length && !trashed.length) {
    return (
      <p className="sheet-help muted">
        No projects yet. Ask for something and the chat agent will create one.
      </p>
    );
  }

  const remove = async (project: SettingsProjectInfo) => {
    setBusy(true);
    setError("");
    try {
      await onDeleteProject(project.id);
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
            Deleted in the last week. A project&apos;s folder goes back exactly as it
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
                    void Promise.resolve(onRestoreProject(project.id)).finally(() =>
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

export function ProjectsFolderSection({
  projectsDir,
  projects,
  trashed,
  onChooseDir,
  onOpenDir,
  onDeleteProject,
  onRestoreProject,
}: {
  projectsDir: string;
  projects: SettingsProjectInfo[];
  trashed: SettingsTrashedProjectInfo[];
  onChooseDir?: () => void;
  onOpenDir?: () => void;
  onDeleteProject: (id: string) => Promise<void>;
  onRestoreProject: (id: string) => Promise<void>;
}) {
  const [projectsOpen, setProjectsOpen] = useState(false);

  return (
    <section className="sheet-section">
      <div className="sheet-label">
        <span>Projects folder</span>
      </div>
      <p className="sheet-help">
        Every project lives in one folder. Chats can create projects here and
        hand work to its agent inside them.
      </p>
      <div className="path-row">
        <code className="path-box">{projectsDir || "..."}</code>
        {onChooseDir ? (
          <button className="btn" onClick={onChooseDir}>
            Choose...
          </button>
        ) : null}
        {onOpenDir ? (
          <button
            className="btn btn-ghost"
            title="Open in Explorer"
            onClick={onOpenDir}
          >
            <FolderOpen strokeWidth={1.9} />
          </button>
        ) : null}
      </div>

      {projects.length || trashed.length ? (
        projectsOpen ? (
          <ProjectList
            projects={projects}
            trashed={trashed}
            onDeleteProject={onDeleteProject}
            onRestoreProject={onRestoreProject}
          />
        ) : (
          <div className="path-row">
            <p className="sheet-help" style={{ flex: 1 }}>
              {projects.length} project
              {projects.length === 1 ? "" : "s"}
              {trashed.length
                ? `, ${trashed.length} in the trash`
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
  );
}

// ---- Extensions ----------------------------------------------------------

function messageOf(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return "Something went wrong.";
}

function schemaProperties(
  extension: InstalledExtensionInfo,
): Array<[string, Record<string, unknown>]> {
  const schema = extension.settingsSchema;
  if (!schema || typeof schema !== "object") return [];
  const properties = (schema as { properties?: unknown }).properties;
  if (!properties || typeof properties !== "object") return [];
  return Object.entries(properties as Record<string, unknown>).filter(
    (entry): entry is [string, Record<string, unknown>] =>
      Boolean(entry[1]) && typeof entry[1] === "object",
  );
}

/**
 * Installed extensions, their declared permissions and the switch that starts
 * them. Installing copies to this computer disabled; enabling is the consent
 * step. The backend still enforces every permission at the host boundary.
 */
export function ExtensionsSettingsSection({
  extensions,
  api,
  unavailable,
}: {
  extensions: InstalledExtensionInfo[];
  api?: ExtensionsApi;
  /** A product that cannot install extensions says why here. */
  unavailable?: string;
}) {
  const [list, setList] = useState(extensions);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => setList(extensions), [extensions]);

  if (unavailable || !api) {
    return (
      <section className="sheet-section">
        <div className="sheet-label">
          <span>Extensions</span>
          <span className="status">0</span>
        </div>
        <p className="sheet-help">
          {unavailable ??
            "Extensions are installed in Hook on a computer. A browser tab cannot run them."}
        </p>
      </section>
    );
  }

  const run = async (id: string, work: () => Promise<InstalledExtensionInfo[]>) => {
    setBusy(id);
    setError(null);
    try {
      setList(await work());
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(null);
    }
  };

  const install = (kind: "folder" | "archive") =>
    run("install", async () => {
      const path = await api.pickSource(kind);
      if (!path) return list;
      return api.install(path);
    });

  const setEnabled = (extension: InstalledExtensionInfo, enabled: boolean) =>
    run(extension.id, async () => {
      if (enabled) {
        const declared = extension.permissions.length
          ? extension.permissions.join(", ")
          : "no special permissions beyond API discovery";
        const warning =
          "Installed extensions are code and a security risk. Only enable extensions you trust.\n\n" +
          extension.name +
          " declares: " +
          declared +
          ".\n\nEnable it?";
        if (!window.confirm(warning)) return list;
      }
      return api.setEnabled(extension.id, enabled);
    });

  const remove = (extension: InstalledExtensionInfo) =>
    run(extension.id, async () => {
      if (
        !window.confirm(
          "Remove " +
            extension.name +
            "? This deletes its installed files and saved settings from this computer.",
        )
      ) {
        return list;
      }
      return api.remove(extension.id);
    });

  return (
    <>
      <section className="sheet-section">
        <div className="sheet-label">
          <span>Extensions</span>
          <span className="status">{list.length}</span>
        </div>
        <p className="sheet-help">
          Extensions add tools, slash commands, settings and lifecycle hooks to
          Hook. Installed code is a security risk: only install from sources you
          trust. Extensions run in a sandbox and every host call is checked
          against the permissions in their manifest. A <code>full</code>{" "}
          permission means shell access and every Hook function with your
          permissions. Extensions are installed for this computer only.
        </p>
        <div className="update-settings-row">
          <div className="update-settings-copy">
            <strong>Install an extension</strong>
            <span>From a folder or a packaged .zip. It starts disabled until you enable it.</span>
          </div>
          <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
            <button
              className="btn"
              disabled={busy !== null}
              onClick={() => void install("folder")}
            >
              <FolderOpen size={16} strokeWidth={1.8} />
              Install folder...
            </button>
            <button
              className="btn"
              disabled={busy !== null}
              onClick={() => void install("archive")}
            >
              <PackagePlus size={16} strokeWidth={1.8} />
              Install .zip...
            </button>
          </div>
        </div>
        {error ? <p className="sheet-help bad">{error}</p> : null}
      </section>

      {list.length === 0 ? (
        <section className="sheet-section">
          <p className="sheet-help muted">
            No extensions installed. The extension manifest is{" "}
            <code>hook-extension.json</code>; the entry is bundled JavaScript
            exporting a function that receives the Hook extension API.
          </p>
        </section>
      ) : (
        list.map((extension) => (
          <section className="sheet-section" key={extension.id}>
            <div className="sheet-label">
              <span>
                {extension.name}
                {extension.version ? " · " + extension.version : ""}
              </span>
              <span className="status" data-on={extension.enabled}>
                {extension.enabled ? "Enabled" : "Disabled"}
              </span>
            </div>
            <p className="sheet-help">
              <code>{extension.id}</code>
              {extension.description ? " — " + extension.description : ""}
            </p>
            {extension.warnings.map((warning) => (
              <p className="sheet-help bad" key={warning}>
                {warning}
              </p>
            ))}
            {extension.error ? (
              <p className="sheet-help bad">Error: {extension.error}</p>
            ) : null}
            {extension.status ? <p className="sheet-help">Status: {extension.status}</p> : null}
            <p className="sheet-help">
              <strong>Permissions:</strong>{" "}
              {extension.permissions.length ? extension.permissions.join(", ") : "none declared"}
            </p>
            {extension.tools.length ? (
              <p className="sheet-help">
                <strong>Tools:</strong>{" "}
                {extension.tools.map((tool) => tool.name).join(", ")}
              </p>
            ) : null}
            {extension.commands.length ? (
              <p className="sheet-help">
                <strong>Commands:</strong>{" "}
                {extension.commands.map((command) => "/" + command.name).join(", ")}
              </p>
            ) : null}
            {extension.hooks.length ? (
              <p className="sheet-help">
                <strong>Hooks:</strong> {extension.hooks.join(", ")}
              </p>
            ) : null}

            {schemaProperties(extension).map(([key, property]) => {
              const label = String(property.title ?? key);
              const value = extension.settings[key] ?? property.default;
              if (property.type === "boolean") {
                return (
                  <label className="settings-toggle-row" key={key}>
                    <span className="settings-toggle-copy">{label}</span>
                    <Switch
                      label={label}
                      checked={Boolean(value)}
                      onChange={(checked) =>
                        void run(extension.id, async () =>
                          api.setSetting(extension.id, key, checked),
                        )
                      }
                    />
                  </label>
                );
              }
              return (
                <label className="sheet-help" key={key} style={{ display: "block" }}>
                  {label}
                  <input
                    className="input"
                    type={property.type === "number" || property.type === "integer" ? "number" : "text"}
                    defaultValue={value === undefined || value === null ? "" : String(value)}
                    onBlur={(event) => {
                      const raw = event.target.value;
                      const next =
                        property.type === "number" || property.type === "integer"
                          ? Number(raw)
                          : raw;
                      if (next === value) return;
                      void run(extension.id, async () =>
                        api.setSetting(extension.id, key, next),
                      );
                    }}
                  />
                </label>
              );
            })}

            <label className="settings-toggle-row">
              <span className="settings-toggle-copy">
                Enable {extension.name}
              </span>
              <Switch
                label={"Enable " + extension.name}
                checked={extension.enabled}
                onChange={(checked) => void setEnabled(extension, checked)}
              />
            </label>
            <button
              className="btn"
              disabled={busy === extension.id}
              onClick={() => void remove(extension)}
            >
              <Trash2 size={16} strokeWidth={1.8} />
              Remove
            </button>
          </section>
        ))
      )}
    </>
  );
}

// ---- About and updates ---------------------------------------------------

const SOURCE_URL = "https://github.com/BenTimor/Hook";
const LICENSE_URL = `${SOURCE_URL}/blob/main/LICENSE`;
const NOTICES_URL = `${SOURCE_URL}/blob/main/THIRD_PARTY_NOTICES.md`;
const TRADEMARK_URL = `${SOURCE_URL}/blob/main/TRADEMARK.md`;

const BUNDLED = [
  { name: "Git for Windows (MinGit) 2.56.1", license: "GPL-2.0-only" },
];

export function AboutSection({
  version,
  onOpenUrl = defaultOpen,
}: {
  version?: string;
  onOpenUrl?: (url: string) => void;
}) {
  return (
    <section className="sheet-section">
      <div className="sheet-label">
        <ScrollText strokeWidth={1.9} style={{ width: 13, height: 13 }} />
        <span>About</span>
      </div>

      <div className="update-settings-copy">
        <strong>Hook {version ?? "…"}</strong>
        <span>
          Free software under the GNU Affero General Public License v3.0.
          Copyright © 2026 Ben Timor.
        </span>
      </div>

      <div className="about-links">
        <button className="btn" onClick={() => onOpenUrl(SOURCE_URL)}>
          Source code
        </button>
        <button className="btn" onClick={() => onOpenUrl(LICENSE_URL)}>
          License
        </button>
        <button className="btn" onClick={() => onOpenUrl(NOTICES_URL)}>
          Third-party notices
        </button>
      </div>

      <p className="sheet-help">
        Hook is offered under the AGPL, which means you may use, study, change
        and share it, and that a modified version offered to others over a
        network must publish its source. It is also available commercially for
        use the AGPL does not permit — see the license.
      </p>

      <p className="sheet-help">
        Bundled programs keep their own licenses:{" "}
        {BUNDLED.map((item, index) => (
          <span key={item.name}>
            {index > 0 ? " · " : null}
            {item.name} ({item.license})
          </span>
        ))}
        . Everything else Hook compiles in is listed in the third-party notices.
      </p>

      <p className="sheet-help">
        The names Hook, Hook Chat and Hook Workspace, the Hook mark and
        hookcode.io are trademarks and are not covered by the license —{" "}
        <button className="about-inline-link" onClick={() => onOpenUrl(TRADEMARK_URL)}>
          a fork must rebrand
        </button>
        .
      </p>
    </section>
  );
}

export function UpdatesSection({
  version,
  update,
  checking = false,
  installing = false,
  closing = false,
  onCheck,
  onInstall,
  note,
}: {
  version?: string;
  update?: UpdateInfoLike | null;
  checking?: boolean;
  installing?: boolean;
  closing?: boolean;
  onCheck?: () => void;
  onInstall?: () => void;
  note?: ReactNode;
}) {
  return (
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
        {update?.available && onInstall ? (
          <button
            className="btn btn-primary"
            onClick={onInstall}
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
        ) : onCheck ? (
          <button className="btn" onClick={onCheck} disabled={checking}>
            <RefreshCw strokeWidth={1.9} className={checking ? "spin" : undefined} />
            {checking ? "Checking..." : "Check for updates"}
          </button>
        ) : null}
      </div>
      <p className="sheet-help">
        {note ??
          (update?.channel === "store"
            ? "Updates come from the Microsoft Store. Hook closes so the Store can replace it - reopen it when the Store finishes. Your chats and projects stay where they are."
            : "Updates install from inside Hook and restart it. Your chats and projects stay where they are.")}
        {update && update.minimum !== "0.0.0" ? (
          <> Hook {update.minimum} is the oldest supported version.</>
        ) : null}
      </p>
    </section>
  );
}
