/**
 * Hook in a tab: its Settings.
 *
 * Drawn with the same `SettingsLayout` the chat window, Hook Workspace and the
 * phone use, and the same controls (`ThemeChoice`, `.settings-toggle-row`,
 * `.provider-field`, `.btn`) — settings is the surface where a product looks
 * most obviously "not ours" when it invents its own, so this one invents nothing.
 * What differs is only what a tab *has*: one endpoint instead of a list of
 * providers and the shared browser account.
 *
 * Rust decides: the settings document, the model, the endpoint, whether this tab
 * is signed in. This file draws them and passes the person's answer back.
 */

import { useCallback, useEffect, useState } from "react";
import {
  ArrowUpRight,
  Check,
  HardDrive,
  KeyRound,
  LogOut,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  UserRound,
} from "lucide-react";
import { SettingsLayout, Switch, ThemeChoice } from "@hook/ui";
import { modelPrice } from "@hook/chat";
import type { SettingsPage as Page, Theme } from "@hook/ui";

import type { Catalogue, CatalogueModel, Endpoint, Settings } from "../lib/engine";
import { byokRoot } from "../lib/api";
import { SignInCard } from "./SignInCard";

/** What the page needs from the app, and nothing more. */
export interface SettingsHandlers {
  settings: Settings | null;
  /** Signed in, with the account's name when the service answered one. */
  account: { signedIn: boolean; name?: string | null };
  /** Hook's catalogue, or `null` when signed out (Hook serves no model then). */
  catalogue: Catalogue | null;
  catalogueLoading: boolean;
  onRefreshCatalogue: () => void;
  onSave: (settings: Settings) => Promise<void>;
  onEndpoint: (endpoint: Endpoint | null) => Promise<void>;
  onSignOut: () => Promise<void>;
  authError?: string | null;
  footprint: { chats: number; messages: number; memories: number } | null;
  onWipe: () => void;
  /** The sync line, so "it is not syncing" is visible here too. */
  sync: { phase: "off" | "idle" | "syncing" | "synced" | "failed"; note: string };
  onSync: () => void;
}

export function SettingsPage(handlers: SettingsHandlers) {
  const pages: Page[] = [
    {
      id: "general",
      label: "General",
      group: "Hook",
      icon: <Sparkles strokeWidth={1.8} />,
      description:
        "How this tab draws a conversation. The account's own preferences — advanced mode, models — follow you to the desktop and the phone.",
      content: <GeneralPage {...handlers} />,
    },
    {
      id: "models",
      label: "Models",
      group: "Hook",
      icon: <KeyRound strokeWidth={1.8} />,
      description:
        "Signed in, Hook's own models run against your credits. Signed out — or instead — this tab can ask an endpoint you name.",
      content: <ModelsPage {...handlers} />,
    },
    {
      id: "account",
      label: "Account",
      group: "Hook",
      icon: <UserRound strokeWidth={1.8} />,
      content: <AccountPage {...handlers} />,
    },
    {
      id: "data",
      label: "Data",
      group: "Hook",
      icon: <HardDrive strokeWidth={1.8} />,
      description:
        "Conversations, drafts and memories live in this browser's storage. Signing in copies conversations and memories to the account; signing out never deletes them.",
      content: <DataPage {...handlers} />,
    },
  ];
  return <SettingsLayout pages={pages} storageKey="hook.web.settings.page" />;
}

// ---- General -------------------------------------------------------------

function GeneralPage({ settings, onSave, sync, onSync }: SettingsHandlers) {
  const theme: Theme = settings?.theme === "dark" ? "dark" : "light";
  return (
    <>
      <section className="settings-block">
        <div className="provider-field">
          <span>Appearance</span>
          <ThemeChoice
            value={theme}
            onChange={(next) => void onSave({ ...(settings ?? {}), theme: next })}
          />
        </div>
      </section>

      <section className="settings-block">
        <label className="settings-toggle-row">
          <span className="settings-toggle-copy">Show thinking and tool calls</span>
          <Switch
            label="Show thinking and tool calls"
            checked={settings?.advanced ?? false}
            onChange={(checked) => void onSave({ ...(settings ?? {}), advanced: checked })}
          />
        </label>
        <p className="sheet-help">
          The rest of the turn: what the model reasoned, every script it ran and
          what came back. This is the account's answer, so a phone and a desktop
          agree with it.
        </p>
      </section>

      <section className="settings-block">
        <div className="provider-label">
          <RefreshCw strokeWidth={1.9} />
          <span>Sync</span>
        </div>
        <p className="provider-help">{sync.note}</p>
        <button type="button" className="btn btn-ghost" onClick={onSync}>
          <RefreshCw strokeWidth={1.9} />
          Sync now
        </button>
      </section>
    </>
  );
}

// ---- Models --------------------------------------------------------------

function ModelsPage({
  settings,
  onSave,
  onEndpoint,
  account,
  catalogue,
  catalogueLoading,
  onRefreshCatalogue,
  authError,
}: SettingsHandlers) {
  const chosen = settings?.model ?? null;
  const endpoint = settings?.endpoint ?? null;

  return (
    <>
      {account.signedIn ? (
        <section className="settings-block">
          <div className="provider-label">
            <span>Hook&apos;s models</span>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={onRefreshCatalogue}
              disabled={catalogueLoading}
            >
              <RefreshCw strokeWidth={1.9} />
              Refresh
            </button>
          </div>
          <p className="provider-help">
            Billed against your credits, at the rate shown beside each model.
          </p>
          {catalogueLoading && !catalogue ? (
            <p className="provider-help">Reading the catalogue…</p>
          ) : catalogue && catalogue.providers.length > 0 ? (
            <label className="provider-field">
              <span>Model for new conversations</span>
              <select
                className="text-input"
                value={chosen ?? ""}
                onChange={(event) =>
                  void onSave({ ...(settings ?? {}), model: event.target.value || null })
                }
              >
                <option value="">Hook&apos;s default</option>
                {catalogue.providers.map((provider) => (
                  <optgroup key={provider.id} label={provider.name}>
                    {provider.models.map((model) => (
                      <option key={model.ref} value={model.ref}>
                        {model.name}
                        {priceLabel(model)}
                        {model.vision ? " · sees images" : ""}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </label>
          ) : catalogue?.creditsRequired ? (
            <p className="provider-help">
              Hook&apos;s models need credits. Add some at hookcode.io, or use your
              own endpoint below.
            </p>
          ) : (
            <p className="provider-help">
              No model is on offer for this account right now. Your own endpoint
              below always works.
            </p>
          )}
        </section>
      ) : (
        <section className="settings-block">
          <div className="provider-label">
            <span>Hook&apos;s models</span>
          </div>
          <p className="provider-help">
            Without an account, Hook serves no model: this tab asks only an endpoint
            you name here.
          </p>
          <SignInCard error={authError} />
        </section>
      )}

      <EndpointForm endpoint={endpoint} onEndpoint={onEndpoint} />
    </>
  );
}

/** ` — $0.30 in · $1.20 out / 1M`, the same money format the picker uses. */
function priceLabel(model: CatalogueModel): string {
  const rate = model.pricing?.peak ?? model.pricing?.offPeak;
  return rate ? ` — ${modelPrice(rate)}` : "";
}

/** The host of Hook's BYOK relay, as a sentence a person reads. */
const relayHost = (() => {
  try {
    return new URL(byokRoot(), window.location.origin).host;
  } catch {
    return byokRoot();
  }
})();

function EndpointForm({
  endpoint,
  onEndpoint,
}: {
  endpoint: Endpoint | null;
  onEndpoint: (endpoint: Endpoint | null) => Promise<void>;
}) {
  const [base, setBase] = useState(endpoint?.base_url ?? "");
  const [models, setModels] = useState((endpoint?.models ?? []).join(", "));
  const [key, setKey] = useState(endpoint?.key ?? "");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);

  // A sync cycle can adopt the account's endpoint after this form mounted.
  const storedModels = (endpoint?.models ?? []).join(",");
  useEffect(() => {
    setBase(endpoint?.base_url ?? "");
    setModels((endpoint?.models ?? []).join(", "));
    setKey(endpoint?.key ?? "");
  }, [endpoint?.base_url, storedModels, endpoint?.key]);

  const named = models
    .split(",")
    .map((model) => model.trim())
    .filter(Boolean);
  const complete = base.trim().length > 0 && named.length > 0;

  const save = useCallback(async () => {
    if (!complete) return;
    setBusy(true);
    try {
      await onEndpoint({ base_url: base.trim(), models: named, key: key.trim() });
      setSaved(true);
    } finally {
      setBusy(false);
    }
  }, [base, key, named, complete, onEndpoint]);

  return (
    <section className="provider-settings">
      <div className="provider-label">
        <span>Your own endpoint</span>
      </div>
      <p className="provider-help">
        Any OpenAI-compatible endpoint with tool calling. A browser cannot read most
        providers&apos; answers directly — their CORS policy refuses this page — so a
        request to an https endpoint goes through Hook&apos;s relay
        ({relayHost}), which forwards your key to that endpoint and stores nothing.
        The key is kept in this browser and leaves it only for that endpoint; signed
        in, your account also keeps an encrypted copy so your phone can use it
        without the key being typed again.
      </p>

      <form
        className="provider-form"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <fieldset disabled={busy} className="provider-fields">
          <label className="provider-field">
            <span>Base URL</span>
            <input
              className="text-input"
              value={base}
              placeholder="https://api.example.com/v1"
              spellCheck={false}
              onChange={(event) => {
                setBase(event.target.value);
                setSaved(false);
              }}
            />
          </label>
          <label className="provider-field">
            <span>Models</span>
            <input
              className="text-input"
              value={models}
              placeholder="model-a, model-b"
              spellCheck={false}
              onChange={(event) => {
                setModels(event.target.value);
                setSaved(false);
              }}
            />
          </label>
          <label className="provider-field">
            <span>API key</span>
            <input
              className="text-input"
              type="password"
              value={key}
              placeholder="sk-…"
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                setKey(event.target.value);
                setSaved(false);
              }}
            />
          </label>
        </fieldset>

        <div className="provider-actions">
          <button type="submit" className="btn btn-primary" disabled={!complete || busy}>
            {saved ? <Check strokeWidth={2} /> : <ArrowUpRight strokeWidth={1.9} />}
            {saved ? "Saved" : "Save endpoint"}
          </button>
          {endpoint ? (
            <button
              type="button"
              className="btn btn-ghost"
              disabled={busy}
              onClick={() => {
                void onEndpoint(null);
                setBase("");
                setModels("");
                setKey("");
              }}
            >
              Remove
            </button>
          ) : null}
        </div>
      </form>

      {!complete && (base.trim().length > 0 || named.length > 0) ? (
        <p className="provider-help bad">An endpoint needs a URL and at least one model.</p>
      ) : null}
    </section>
  );
}

// ---- Account -------------------------------------------------------------

function AccountPage({ account, authError, onSignOut }: SettingsHandlers) {
  const [signingOut, setSigningOut] = useState(false);
  const [error, setError] = useState("");

  async function signOut() {
    setSigningOut(true);
    setError("");
    try {
      await onSignOut();
    } catch {
      setError("We couldn’t sign you out. Please try again.");
      setSigningOut(false);
    }
  }
  return (
    <section className="settings-block">
      <div className="provider-label">
        <ShieldCheck strokeWidth={1.9} />
        <span>{account.signedIn ? "Signed in" : "Not signed in"}</span>
      </div>
      <p className="provider-help">
        {account.signedIn
          ? `Conversations and memories are copied to your account${account.name ? ` (${account.name})` : ""}, and Hook's models run against your credits.`
          : "Signed out, this tab keeps everything in this browser and sends nothing to hookcode.io. Signing in adds Hook's models, your other machines and the conversations already on your account."}
      </p>
      {account.signedIn ? (
          <button type="button" className="btn btn-ghost" onClick={() => void signOut()} disabled={signingOut}>
          <LogOut strokeWidth={1.9} />
            {signingOut ? "Signing out…" : "Sign out"}
        </button>
      ) : (
          <SignInCard error={authError} />
      )}
        {error && <p className="provider-help bad" role="alert">{error}</p>}
    </section>
  );
}

// ---- Data ----------------------------------------------------------------

function DataPage({ footprint, onWipe, account, sync, onSync }: SettingsHandlers) {
  return (
    <>
      <section className="settings-block">
        <div className="provider-label">
          <HardDrive strokeWidth={1.9} />
          <span>In this browser</span>
        </div>
        {footprint ? (
          <p className="provider-help">
            {footprint.chats} conversation{footprint.chats === 1 ? "" : "s"},{" "}
            {footprint.messages} message{footprint.messages === 1 ? "" : "s"},{" "}
            {footprint.memories} memor{footprint.memories === 1 ? "y" : "ies"}.
          </p>
        ) : (
          <p className="provider-help">Counting…</p>
        )}
        <p className="provider-help">
          {account.signedIn
            ? "Conversations and memories are also on your account, so deleting them here deletes them for good."
            : "Nothing here has ever left this browser."}
        </p>
        <button type="button" className="btn btn-danger" onClick={onWipe}>
          <Trash2 strokeWidth={1.9} />
          Delete everything in this browser
        </button>
      </section>

      <section className="settings-block">
        <div className="provider-label">
          <RefreshCw strokeWidth={1.9} />
          <span>Sync</span>
        </div>
        <p className="provider-help">{sync.note}</p>
        <button type="button" className="btn btn-ghost" onClick={onSync}>
          <RefreshCw strokeWidth={1.9} />
          Sync now
        </button>
      </section>
    </>
  );
}
