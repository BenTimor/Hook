import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowRight, Cpu, Eye, EyeOff, KeyRound, Pencil } from "lucide-react";
import { ModelFallbackDialog } from "@hook/ui";

import "./providers.css";

export interface ModelProvider {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  models: string[];
  hasKey: boolean;
}

export interface ModelProviderInput {
  id?: string | null;
  name: string;
  baseUrl: string;
  apiKey?: string;
  model: string;
  models?: string[];
}

export type ProviderFailureReason =
  | "unreachable" | "auth" | "http" | "bad_response" | "invalid_configuration" | "save_failed";

export type ProviderSetupEvent =
  | [kind: "byok_setup_opened" | "byok_connect_started"]
  | [kind: "byok_connect_failed", detail: ProviderFailureReason];

export function providerHttpFailure(status: number): ProviderFailureReason {
  return status === 401 || status === 403 ? "auth" : "http";
}

function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return "Something went wrong.";
}

/** The same provider workflow on desktop and phone; credentials stay in IPC. */
export function ModelProviders({
  providers,
  description,
  saveProvider,
  deleteProvider,
  discoverModels,
  onSetupEvent,
  layout = "desktop",
  FallbackDialog = ModelFallbackDialog,
  variant = "settings",
  onBack,
  backLabel = "Back",
}: {
  providers: ModelProvider[];
  description: ReactNode;
  saveProvider: (input: ModelProviderInput) => Promise<void>;
  deleteProvider: (id: string) => Promise<void>;
  discoverModels: (baseUrl: string, apiKey: string, providerId?: string | null) => Promise<string[]>;
  onSetupEvent?: (...event: ProviderSetupEvent) => void | Promise<void>;
  layout?: "desktop" | "phone";
  /** A phone supplies its native Back handler around the shared dialog. */
  FallbackDialog?: typeof ModelFallbackDialog;
  variant?: "settings" | "onboarding";
  onBack?: () => void;
  backLabel?: string;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(variant === "onboarding");
  const [showKey, setShowKey] = useState(false);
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
  const reportedForm = useRef(false);

  const current = providers.find((provider) => provider.id === editing) ?? null;

  // A cancelled lookup must not save a provider later, or repaint another form.
  useEffect(() => () => { request.current += 1; }, []);

  const reportSetup = useCallback(async (...event: ProviderSetupEvent) => {
    try { await onSetupEvent?.(...event); } catch { /* The provider form works without analytics. */ }
  }, [onSetupEvent]);

  useEffect(() => {
    if (!formOpen || editing) {
      reportedForm.current = false;
    } else if (!reportedForm.current) {
      reportedForm.current = true;
      void reportSetup("byok_setup_opened");
    }
  }, [editing, formOpen, reportSetup]);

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
      if (!editing) void reportSetup("byok_connect_failed", "save_failed");
      if (request.current === ticket) setError(errorText(caught));
    } finally {
      if (request.current === ticket) setBusy(null);
    }
  };

  const save = async () => {
    if (busy !== null) return;
    if (!editing) void reportSetup("byok_connect_started");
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
      list = await discoverModels(baseUrl.trim(), apiKey.trim(), editing);
    } catch (caught) {
      if (request.current !== ticket) return;
      if (variant === "onboarding") {
        setError(errorText(caught));
        setBusy(null);
        return;
      }
      list = [];
    }
    if (request.current !== ticket) return;
    if (!list.length) {
      setBusy(null);
      setManualModel(true);
      setModels([]);
      if (variant !== "onboarding") setFallbackOpen(true);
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
      setError(errorText(caught));
    } finally {
      setBusy(null);
    }
  };

  const modelOptions =
    model && !models.includes(model) ? [model, ...models] : models;

  const keyInput = (
    <input
      className="text-input"
      type={showKey ? "text" : "password"}
      aria-label={variant === "onboarding" ? "API key" : undefined}
      spellCheck={false}
      autoComplete="off"
      autoCapitalize="none"
      autoCorrect="off"
      placeholder={current?.hasKey ? "Saved — leave blank to keep it" : "sk-…"}
      value={apiKey}
      required={!current?.hasKey}
      onChange={(event) => {
        setApiKey(event.target.value);
        if (!editing) { setManualModel(false); setModel(""); }
      }}
    />
  );

  return (
    <section className="provider-settings" data-layout={layout} data-variant={variant}>
      {variant === "settings" ? (
        <>
          <div className="provider-label">
            <span>Your model providers</span>
            <span className="provider-count" data-on={providers.length > 0}>
              {providers.length === 0
                ? "None"
                : `${providers.length} endpoint${providers.length === 1 ? "" : "s"}`}
            </span>
          </div>
          <p className="provider-help">{description}</p>
        </>
      ) : <p className="provider-setup-copy">Choose your provider and connect with your API key.</p>}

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
        <form className="provider-form" onInvalidCapture={() => {
          if (!editing) void reportSetup("byok_connect_failed", "invalid_configuration");
        }} onSubmit={(event) => {
          event.preventDefault();
          if (layout === "phone" && document.activeElement instanceof HTMLElement) {
            document.activeElement.blur();
          }
          void save();
        }} aria-busy={busy === "load" || busy === "save"} data-discovering={busy === "load"}>
          {variant === "settings" ? <div className="provider-form-heading">{editing ? "Edit provider" : "Connect a provider"}</div> : null}
          <fieldset disabled={busy !== null} className="provider-fields">
            <label className="provider-field">
              <span>{variant === "onboarding" ? "Provider name" : "Name"}</span>
              <input
                className="text-input"
                spellCheck={false}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                placeholder={variant === "onboarding" ? "My provider" : "Groq"}
                autoFocus={variant === "onboarding" && layout !== "phone"}
                value={name}
                required
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <label className="provider-field">
              <span>{variant === "onboarding" ? "Endpoint URL" : "Endpoint"}</span>
              <input
                className="text-input"
                spellCheck={false}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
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
              {variant === "onboarding" ? (
                <span className="provider-key-input">
                  {keyInput}
                  <button
                    type="button"
                    className="provider-key-reveal"
                    aria-label={showKey ? "Hide API key" : "Show API key"}
                    aria-pressed={showKey}
                    onClick={() => setShowKey(!showKey)}
                  >
                    {showKey ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                </span>
              ) : keyInput}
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
                autoCapitalize="none"
                autoCorrect="off"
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
            ) : variant === "settings" ? (
              <p className="provider-help">
                We&apos;ll find the available models when you add this provider.
              </p>
            ) : null}
          </fieldset>
          {variant === "onboarding" ? <p className="provider-help">We&apos;ll find your available models automatically.</p> : null}
          {variant === "onboarding" && (error || manualModel) ? (
            <p className="provider-help">
              {manualModel ? "Use the exact model ID from your provider." : (
                <button type="button" className="inline-link" onClick={() => { setManualModel(true); setError(null); }}>
                  Enter a model name instead
                </button>
              )}
            </p>
          ) : null}
          {variant === "onboarding" && error ? <p className="provider-help bad" role="alert">{error}</p> : null}
          {busy === "load" ? (
            <div className="provider-discovery" role="status" aria-live="polite">
              <div className="provider-discovery-mark" aria-hidden="true">
                <span /><Cpu size={22} strokeWidth={1.5} />
              </div>
              <div><strong>Finding your models</strong><p>Connecting to your provider. This may take a few seconds.</p></div>
            </div>
          ) : null}
          <div className="provider-actions">
            <button
              type="submit"
              className="btn btn-primary"
              disabled={busy !== null || !name.trim() || !baseUrl.trim() || (!apiKey.trim() && !current?.hasKey) || (Boolean(editing) && !model.trim())}
            >
              {variant === "settings" ? <KeyRound strokeWidth={1.9} /> : null}
              {busy === "load" ? "Finding models…" : busy === "save" ? "Saving…" : editing ? "Save changes" : variant === "onboarding" ? "Connect & continue" : "Add provider"}
              {variant === "onboarding" && busy === null ? <ArrowRight size={15} /> : null}
            </button>
            {variant === "settings" ? <button type="button" className="btn btn-ghost" onClick={reset} disabled={busy === "save"}>Cancel</button> : null}
          </div>
          {variant === "onboarding" ? <>
            <p className="provider-setup-note">You can change providers anytime in Settings.</p>
            {onBack ? <button type="button" className="provider-setup-back" disabled={busy !== null} onClick={onBack}>{backLabel}</button> : null}
          </> : null}
        </form>
      ) : (
        <div className="provider-actions">
          <button className="btn" onClick={startNew} disabled={busy !== null}>
            <KeyRound strokeWidth={1.9} />
            Add provider
          </button>
        </div>
      )}

      <FallbackDialog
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

      {variant === "settings" && error && <p className="provider-help bad" role="alert">{error}</p>}
      {notice && <p className="provider-help" role="status">{notice}</p>}
    </section>
  );
}
