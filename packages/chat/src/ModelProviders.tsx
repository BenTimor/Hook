import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, Check, ChevronDown, Cpu, ExternalLink, Eye, EyeOff, KeyRound, LoaderCircle, Pencil, Plus, Search } from "lucide-react";
import { ModelFallbackDialog } from "@hook/ui";

import {
  OPENROUTER_BASE_URL,
  PROVIDER_PRESETS,
  presetForBase,
  presetForId,
  type ProviderPreset,
} from "./providerCatalog";
import "./providers.css";

const providerLogos = import.meta.glob<string>("./provider-icons/*.svg", {
  eager: true, import: "default", query: "?no-inline",
});

const featuredPresets = ["openai", "anthropic", "google", "deepseek", "groq", "openrouter"]
  .map(presetForId)
  .filter((entry): entry is ProviderPreset => entry !== undefined);

function ProviderMark({ preset, fallback }: { preset?: ProviderPreset; fallback?: string }) {
  const logo = preset && providerLogos[`./provider-icons/${preset.id}.svg`];
  return (
    <span className="provider-mark" data-logo={logo ? "true" : undefined} aria-hidden="true">
      {logo ? <img src={logo} alt="" /> : preset?.mark ?? fallback}
    </span>
  );
}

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

/**
 * One "Connect with OpenRouter" sign-in.
 *
 * A desktop window runs a loopback flow: the browser comes back to a local
 * address and `wait` resolves with the API key. A phone or a browser tab runs
 * the headless flow: OpenRouter shows a code, and `submit` exchanges it.
 */
export interface OpenRouterFlow {
  /** The OpenRouter authorization page to open. */
  url: string;
  /** Loopback: resolves with the API key once the browser callback arrives. */
  wait?: () => Promise<string>;
  /** Headless: exchange the code OpenRouter showed for the API key. */
  submit?: (code: string) => Promise<string>;
  /** Abandon a loopback flow. */
  cancel?: () => void;
}

/** A provider another tool on this computer already has saved. Never rendered with its key. */
export interface ProviderImportCandidate {
  source: string;
  sourceLabel: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  models?: string[];
  model?: string;
  detail?: string;
}

export function providerHttpFailure(status: number): ProviderFailureReason {
  return status === 401 || status === 403 ? "auth" : "http";
}

function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return "Something went wrong.";
}

function baseKey(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "").toLowerCase();
}

function initials(name: string): string {
  const letters = name.replace(/[^a-z0-9]/gi, "").toUpperCase();
  return letters.slice(0, 2) || "AI";
}

interface Draft {
  editing: string | null;
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  models: string[];
  manualModel: boolean;
}

type OauthState =
  | { phase: "starting" }
  | { phase: "waiting"; flow: OpenRouterFlow }
  | { phase: "code"; flow: OpenRouterFlow; busy: boolean }
  | { phase: "connecting" }
  | null;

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
  openUrl,
  openRouter,
  scanImports,
  onContinue,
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
  /** Open a link outside the app (a provider's key page). Defaults to a new tab. */
  openUrl?: (url: string) => void;
  /** Start the OpenRouter sign-in; absent where the platform cannot offer it. */
  openRouter?: () => Promise<OpenRouterFlow>;
  /** Providers found on this computer to import with a click; absent on web/phone. */
  scanImports?: () => Promise<ProviderImportCandidate[]>;
  /** Onboarding: finish after a successful import or a manual Continue. */
  onContinue?: (source: "import" | "manual") => Promise<void> | void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [presetId, setPresetId] = useState<string | null>(null);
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
  const [oauth, setOauth] = useState<OauthState>(null);
  const [oauthCode, setOauthCode] = useState("");
  const [oauthError, setOauthError] = useState<string | null>(null);
  const [imports, setImports] = useState<ProviderImportCandidate[] | null>(null);
  const [scanning, setScanning] = useState(false);
  const [importBusy, setImportBusy] = useState<"selected" | "all" | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [continuing, setContinuing] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [step, setStep] = useState<"import" | "setup">(scanImports ? "import" : "setup");
  const [providerSearch, setProviderSearch] = useState("");
  const [showAllPresets, setShowAllPresets] = useState(false);
  const presetGridId = useId();
  const request = useRef(0);
  const oauthTicket = useRef(0);
  const reportedForm = useRef(false);
  const scanRef = useRef(scanImports);
  scanRef.current = scanImports;

  const current = providers.find((provider) => provider.id === editing) ?? null;
  const preset: ProviderPreset | undefined = presetId ? PROVIDER_PRESETS.find((entry) => entry.id === presetId) : undefined;
  const hasProviders = providers.length > 0;
  const isImportStep = variant === "onboarding" && Boolean(scanImports) && step === "import";
  const finishingImport = isImportStep && (importBusy !== null || continuing);
  const showProviderForm = formOpen && !finishingImport;

  // A cancelled lookup must not save a provider later, or repaint another form.
  useEffect(() => () => { request.current += 1; oauthTicket.current += 1; }, []);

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

  // Look for providers other tools already have, once per mount. Read through a
  // ref so an inline callback prop is not a new reason to scan on every render.
  useEffect(() => {
    const scan = scanRef.current;
    if (!scan) return;
    let alive = true;
    setScanning(true);
    scan()
      .then((found) => { if (alive) setImports(Array.isArray(found) ? found : []); })
      .catch(() => { if (alive) setImports([]); })
      .finally(() => { if (alive) setScanning(false); });
    return () => { alive = false; };
  }, []);

  const importRows = useMemo(() => {
    if (!imports) return [];
    const known = new Set(providers.map((provider) => baseKey(provider.baseUrl)));
    return imports
      .filter((candidate) => candidate.apiKey && candidate.baseUrl && !known.has(baseKey(candidate.baseUrl)))
      .map((candidate) => ({
        candidate,
        // No index in the key: importing one row drops it from this list, and a
        // selected key must not land on a different provider after that.
        key: `${candidate.source}:${candidate.baseUrl}:${candidate.name}`,
      }));
  }, [imports, providers]);

  const importRowsSelected = useMemo(
    () => importRows.filter((row) => selected.has(row.key)),
    [importRows, selected],
  );

  // An empty scan goes straight to manual setup. Keep the import surface after
  // a save so a failed completion can be retried there.
  useEffect(() => {
    if (isImportStep && !hasProviders && !finishingImport && !scanning && imports !== null && importRows.length === 0) {
      setStep("setup");
    }
  }, [isImportStep, hasProviders, finishingImport, scanning, imports, importRows.length]);

  const open = useCallback((url: string) => {
    if (openUrl) openUrl(url);
    else window.open(url, "_blank", "noopener,noreferrer");
  }, [openUrl]);

  const reset = () => {
    request.current += 1;
    setBusy(null);
    setEditing(null);
    setFormOpen(false);
    setPresetId(null);
    setManualModel(false);
    setFallbackOpen(false);
    setName("");
    setBaseUrl("");
    setApiKey("");
    setModel("");
    setModels([]);
    setError(null);
    setShowKey(false);
  };

  const choosePreset = (next: ProviderPreset) => {
    reset();
    setNotice(null);
    setPresetId(next.id);
    setFormOpen(true);
    setName(next.name);
    setBaseUrl(next.baseUrl);
    setApiKey(next.localKey ?? "");
  };

  const chooseCustom = () => {
    reset();
    setNotice(null);
    setPresetId(null);
    setFormOpen(true);
  };

  const startEdit = (provider: (typeof providers)[number]) => {
    reset();
    setEditing(provider.id);
    setPresetId(presetForBase(provider.baseUrl)?.id ?? null);
    setName(provider.name);
    setBaseUrl(provider.baseUrl);
    setModel(provider.model);
    setModels(provider.models ?? []);
    setManualModel(!provider.models?.length);
    // Saved keys stay on the backend. Blank means keep the existing key.
    setFormOpen(true);
    setNotice(null);
  };

  const backToStart = () => {
    reset();
  };

  const showDraft = (draft: Draft) => {
    setEditing(draft.editing);
    setName(draft.name);
    setBaseUrl(draft.baseUrl);
    setApiKey(draft.apiKey);
    setModel(draft.model);
    setModels(draft.models);
    setManualModel(draft.manualModel);
  };

  const draftFromForm = (): Draft => ({ editing, name, baseUrl, apiKey, model, models, manualModel });

  const persist = async (draft: Draft, nextModel: string, nextModels: string[], ticket: number): Promise<boolean> => {
    if (request.current !== ticket) return false;
    setBusy("save");
    try {
      await saveProvider({
        id: draft.editing,
        name: draft.name,
        baseUrl: draft.baseUrl,
        apiKey: draft.apiKey,
        model: nextModel,
        models: nextModels,
      });
      if (request.current !== ticket) return false;
      reset();
      setNotice(draft.editing
        ? "Provider updated. Your changes are ready to use."
        : `Provider added. ${nextModels.length || 1} model${nextModels.length === 1 || !nextModels.length ? "" : "s"} available in the chat's model picker.`);
      return true;
    } catch (caught) {
      if (!draft.editing) void reportSetup("byok_connect_failed", "save_failed");
      if (request.current === ticket) setError(errorText(caught));
      return false;
    } finally {
      if (request.current === ticket) setBusy(null);
    }
  };

  /**
   * Connect one draft: check its models with the endpoint, pick the default
   * (the typed one if it is offered), and save it. `fallback` lets a settings
   * add fall back to the manual-model dialog; onboarding and one-click
   * imports report the error in place instead.
   */
  const connect = async (draft: Draft, options: { fallback?: boolean } = {}): Promise<boolean> => {
    const ticket = ++request.current;
    const fallback = options.fallback !== false;
    if (!draft.editing) void reportSetup("byok_connect_started");
    setError(null);
    setNotice(null);
    setFormOpen(true);
    showDraft(draft);
    if (draft.editing) setPresetId(presetForBase(draft.baseUrl)?.id ?? null);
    // A name/default-model edit needs no network round trip. Connection edits
    // are checked against the draft values, never the old saved endpoint.
    const saved = draft.editing ? providers.find((provider) => provider.id === draft.editing) ?? null : null;
    if ((saved && draft.baseUrl.trim() === saved.baseUrl && !draft.apiKey.trim()) ||
        (!saved && draft.manualModel && draft.model.trim())) {
      return persist(draft, draft.model, draft.models, ticket);
    }
    setBusy("load");
    let list: string[];
    try {
      list = await discoverModels(draft.baseUrl.trim(), draft.apiKey.trim(), draft.editing);
    } catch (caught) {
      if (request.current !== ticket) return false;
      if (variant === "onboarding" || !fallback) {
        setError(errorText(caught));
        setBusy(null);
        return false;
      }
      setBusy(null);
      setManualModel(true);
      setModels([]);
      setFallbackOpen(true);
      return false;
    }
    if (request.current !== ticket) return false;
    if (!list.length) {
      setBusy(null);
      setManualModel(true);
      setModels([]);
      if (variant !== "onboarding" && fallback) setFallbackOpen(true);
      return false;
    }
    const nextModel = draft.model && list.includes(draft.model)
      ? draft.model
      : list.find((entry) => entry === "openrouter/auto") ?? list[0];
    setModel(nextModel);
    setModels(list);
    return persist(draft, nextModel, list, ticket);
  };

  const save = async () => {
    if (busy !== null) return;
    await connect(draftFromForm());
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

  // ── Connect with OpenRouter ──────────────────────────────────────────

  const cancelOauth = () => {
    oauthTicket.current += 1;
    if (oauth && (oauth.phase === "waiting" || oauth.phase === "code")) oauth.flow.cancel?.();
    setOauth(null);
    setOauthCode("");
    setOauthError(null);
  };

  const finishOauth = async (key: string, ticket: number) => {
    if (oauthTicket.current !== ticket) return;
    setOauth({ phase: "connecting" });
    setPresetId("openrouter");
    await connect(
      { editing: null, name: "OpenRouter", baseUrl: OPENROUTER_BASE_URL, apiKey: key, model: "", models: [], manualModel: false },
      { fallback: false },
    );
    if (oauthTicket.current === ticket) setOauth(null);
  };

  const startOAuth = async () => {
    if (!openRouter || oauth !== null) return;
    const ticket = ++oauthTicket.current;
    setError(null);
    setNotice(null);
    setOauthCode("");
    setOauthError(null);
    void reportSetup("byok_setup_opened");
    void reportSetup("byok_connect_started");
    setOauth({ phase: "starting" });
    let flow: OpenRouterFlow;
    try {
      flow = await openRouter();
    } catch (caught) {
      if (oauthTicket.current === ticket) {
        setOauth(null);
        setOauthError(errorText(caught));
      }
      return;
    }
    if (oauthTicket.current !== ticket) {
      flow.cancel?.();
      return;
    }
    open(flow.url);
    if (flow.wait) {
      setOauth({ phase: "waiting", flow });
      let key: string;
      try {
        key = await flow.wait();
      } catch (caught) {
        if (oauthTicket.current === ticket) {
          setOauth(null);
          setOauthError(errorText(caught));
        }
        return;
      }
      await finishOauth(key, ticket);
    } else if (flow.submit) {
      setOauth({ phase: "code", flow, busy: false });
    } else {
      setOauth(null);
      setOauthError("This sign-in is not available on this device. Add OpenRouter with an API key instead.");
    }
  };

  const submitOauthCode = async () => {
    if (!oauth || oauth.phase !== "code" || !oauth.flow.submit || oauth.busy) return;
    const ticket = oauthTicket.current;
    const flow = oauth.flow;
    const submit = oauth.flow.submit;
    const code = oauthCode.trim();
    if (!code) {
      setOauthError("Paste the code OpenRouter showed you.");
      return;
    }
    setOauthError(null);
    setOauth({ phase: "code", flow, busy: true });
    let key: string;
    try {
      key = await submit(code);
    } catch (caught) {
      if (oauthTicket.current === ticket) {
        setOauth({ phase: "code", flow, busy: false });
        setOauthError(errorText(caught));
      }
      return;
    }
    if (oauthTicket.current !== ticket) return;
    setOauthCode("");
    await finishOauth(key, ticket);
  };

  // ── Import from another tool ─────────────────────────────────────────

  const toggleRow = (key: string) => {
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const importCandidate = async (candidate: ProviderImportCandidate): Promise<boolean> => {
    const matched = presetForBase(candidate.baseUrl);
    setPresetId(matched?.id ?? null);
    const draft: Draft = {
      editing: null,
      name: candidate.name,
      baseUrl: candidate.baseUrl,
      apiKey: candidate.apiKey,
      model: candidate.model ?? candidate.models?.[0] ?? "",
      models: candidate.models ?? [],
      manualModel: false,
    };
    const ok = await connect(draft, { fallback: false });
    if (!ok) setImportError(`Could not import ${candidate.name}. Check its details below, or try it again later.`);
    return ok;
  };

  const continueSetup = async (source: "import" | "manual") => {
    if (!onContinue || busy !== null || continuing) return;
    setError(null);
    setContinuing(true);
    try {
      await onContinue(source);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setContinuing(false);
    }
  };

  /** Save the requested providers in order before completing onboarding. */
  const importRowsBy = async (rows: typeof importRows, which: "selected" | "all") => {
    if (busy !== null || importBusy !== null || continuing || rows.length === 0) return;
    let saved = 0;
    setImportError(null);
    setImportBusy(which);
    try {
      for (const row of rows) {
        const ok = await importCandidate(row.candidate);
        if (!ok) {
          if (isImportStep && saved > 0) {
            reset();
            setImportError(`Imported ${saved} of ${rows.length}. Try ${row.candidate.name} again, or continue with the providers already imported.`);
          } else {
            setImportError(`Imported ${saved} of ${rows.length}. Fix ${row.candidate.name} below, or import the rest later.`);
          }
          return;
        }
        saved += 1;
      }
      setNotice("Imported " + saved + " provider" + (saved === 1 ? "" : "s") + ".");
      setSelected(new Set());
      if (isImportStep) await continueSetup("import");
    } finally {
      setImportBusy(null);
    }
  };

  const importAll = () => importRowsBy(importRows, "all");
  const importSelected = () => importRowsBy(importRowsSelected, "selected");

  const modelOptions = model && !models.includes(model) ? [model, ...models] : models;

  const keyInput = (
    <input
      className="text-input"
      type={showKey ? "text" : "password"}
      aria-label={variant === "onboarding" ? "API key" : undefined}
      spellCheck={false}
      autoComplete="off"
      autoCapitalize="none"
      autoCorrect="off"
      placeholder={current?.hasKey ? "Saved — leave blank to keep it" : preset?.keyHint ?? "sk-…"}
      autoFocus={variant === "onboarding" && Boolean(preset) && layout !== "phone" && !current?.hasKey}
      value={apiKey}
      required={!current?.hasKey}
      onChange={(event) => {
        setApiKey(event.target.value);
        if (!editing) { setManualModel(false); setModel(""); }
      }}
    />
  );

  const importRowsView = scanning || imports === null ? (
    <p className="provider-help provider-oauth-status" role="status">
      <LoaderCircle className="spin" size={14} /> Looking for providers other tools on this computer already have…
    </p>
  ) : finishingImport ? (
    <p className="provider-help provider-oauth-status" role="status">
      <LoaderCircle className="spin" size={14} /> {continuing ? "Finishing setup…" : "Importing providers…"}
    </p>
  ) : importRows.length > 0 ? (
    <>
      <p className="provider-help">
        We found these in other tools on this computer. Pick the ones you want and import them, or import all of them. Their keys are added to Hook as if you typed them yourself.
      </p>
      <ul className="provider-import-list">
        {importRows.map(({ candidate, key }) => {
          const picked = selected.has(key);
          return (
            <li key={key} className="provider-import-row" data-selected={picked ? "true" : undefined}>
              <ProviderMark preset={presetForBase(candidate.baseUrl)} fallback={initials(candidate.name)} />
              <span className="provider-import-copy">
                <strong>{candidate.name}</strong>
                <span>{candidate.sourceLabel}{candidate.detail ? " · " + candidate.detail : ""}</span>
              </span>
              <button
                type="button"
                className="btn provider-import-btn"
                aria-pressed={picked}
                data-selected={picked ? "true" : undefined}
                disabled={busy !== null || importBusy !== null}
                onClick={() => toggleRow(key)}
              >
                {picked ? <><Check size={15} strokeWidth={2.4} aria-hidden="true" /> Selected</> : "Select"}
              </button>
            </li>
          );
        })}
      </ul>
      {importError ? <p className="provider-help bad" role="alert">{importError}</p> : null}
      <div className="provider-import-actions">
        <button
          type="button"
          className="btn btn-primary provider-import-selected"
          disabled={busy !== null || importBusy !== null || importRowsSelected.length === 0}
          onClick={() => void importSelected()}
        >
          {importBusy === "selected" ? "Importing…" : "Import selected (" + importRowsSelected.length + ")"}
        </button>
        <button
          type="button"
          className="btn provider-import-all"
          disabled={busy !== null || importBusy !== null || importRows.length === 0}
          onClick={() => void importAll()}
        >
          {importBusy === "all" ? "Importing…" : "Import all (" + importRows.length + ")"}
        </button>
      </div>
    </>
  ) : null;

  const importStep = (
    <div className="provider-import provider-import-step">
      <div className="provider-import-head">
        <strong>Import from this computer</strong>
      </div>
      {importRowsView}
      {!finishingImport && importRows.length > 0 ? (
        <button type="button" className="provider-setup-back" disabled={busy !== null}
          onClick={() => { setImportError(null); setError(null); setStep("setup"); }}>
          Add my own provider
        </button>
      ) : null}
    </div>
  );

  const searchTerm = providerSearch.trim().toLowerCase();
  const visiblePresets = variant === "settings" ? PROVIDER_PRESETS
    : searchTerm ? PROVIDER_PRESETS.filter((entry) => `${entry.name} ${entry.id}`.toLowerCase().includes(searchTerm))
    : showAllPresets ? PROVIDER_PRESETS : featuredPresets;

  const openRouterMark = <ProviderMark preset={presetForId("openrouter")} />;
  const setupGrid = (
    <div className="provider-setup-steps" data-single={!openRouter ? "true" : undefined}>
      {openRouter ? (
        <div className="provider-quick" data-active={oauth ? "true" : undefined}>
          {variant === "settings" || oauth !== null ? (
            <div className="provider-quick-copy">
              {openRouterMark}
              <div>
                <strong>Connect with OpenRouter</strong>
                {variant === "settings" ? <span>Sign in to OpenRouter and we&apos;ll add it for you — one account for hundreds of models.</span> : null}
              </div>
            </div>
          ) : null}
          {oauth === null ? (
            <button
              type="button"
              className="btn btn-primary provider-quick-btn"
              onClick={() => void startOAuth()}
              disabled={busy !== null}
            >
              {variant === "onboarding" ? <>
                {openRouterMark}
                <span className="provider-quick-button-copy">
                  <strong>Connect with OpenRouter</strong>
                  <span>Sign in with your OpenRouter account</span>
                </span>
                <ArrowRight size={17} aria-hidden="true" />
              </> : "Connect with OpenRouter"}
            </button>
          ) : null}
          {oauth?.phase === "starting" ? (
            <p className="provider-oauth-status" role="status"><LoaderCircle className="spin" size={14} /> Opening OpenRouter…</p>
          ) : null}
          {oauth?.phase === "waiting" ? (
            <div className="provider-oauth" role="status">
              <p className="provider-oauth-status"><LoaderCircle className="spin" size={14} /> Finish signing in with OpenRouter in your browser.</p>
              <p className="provider-help">Approve Hook in the window that opened. This finishes by itself when you&apos;re done.</p>
              <button type="button" className="inline-link" onClick={cancelOauth}>Cancel</button>
            </div>
          ) : null}
          {oauth?.phase === "code" ? (
            <div className="provider-oauth">
              <p className="provider-oauth-status">Authorize Hook in the OpenRouter window, then paste the code it shows.</p>
              <div className="provider-oauth-code">
                <input
                  className="text-input"
                  value={oauthCode}
                  spellCheck={false}
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  placeholder="Paste the code"
                  aria-label="OpenRouter code"
                  disabled={oauth.busy}
                  onChange={(event) => setOauthCode(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void submitOauthCode();
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void submitOauthCode()}
                  disabled={oauth.busy || !oauthCode.trim() || busy !== null}
                >
                  {oauth.busy ? "Connecting…" : "Connect"}
                </button>
              </div>
              <button type="button" className="inline-link" onClick={cancelOauth} disabled={oauth.busy}>Cancel</button>
            </div>
          ) : null}
          {oauth?.phase === "connecting" ? (
            <p className="provider-oauth-status" role="status"><LoaderCircle className="spin" size={14} /> Connecting your OpenRouter account…</p>
          ) : null}
          {oauthError ? <p className="provider-help bad" role="alert">{oauthError}</p> : null}
        </div>
      ) : null}

      {variant === "onboarding" && openRouter ? <div className="provider-choice-divider">or</div> : null}
      <div className="provider-pick">
        <div className="provider-pick-head">
          <span>Choose a provider</span>
          {variant === "settings" ? (
            <button type="button" className="inline-link" onClick={chooseCustom} disabled={busy !== null}>
              Custom endpoint
            </button>
          ) : null}
        </div>
        {variant === "onboarding" ? (
          <label className="provider-search">
            <Search size={15} aria-hidden="true" />
            <input type="search" aria-label="Search providers" placeholder="Search providers" value={providerSearch}
              onChange={(event) => setProviderSearch(event.target.value)} />
          </label>
        ) : null}
        <div id={presetGridId} className="provider-grid" role="group" aria-label="Provider presets">
          {visiblePresets.map((entry) => (
            <button
              key={entry.id}
              type="button"
              className="provider-pick-btn"
              onClick={() => choosePreset(entry)}
              disabled={busy !== null}
            >
              <ProviderMark preset={entry} />
              <span className="provider-pick-name">{entry.name}</span>
            </button>
          ))}
        </div>
        {visiblePresets.length === 0 ? <p className="provider-search-empty" role="status">No providers found.</p> : null}
        {variant === "onboarding" ? (
          <div className="provider-pick-actions">
            {!searchTerm ? (
              <button type="button" className="inline-link" aria-expanded={showAllPresets} aria-controls={presetGridId}
                onClick={() => setShowAllPresets(!showAllPresets)}>
                {showAllPresets ? "Show fewer providers" : "Show all providers"}
                <ChevronDown size={14} aria-hidden="true" />
              </button>
            ) : null}
            <button type="button" className="inline-link provider-custom" onClick={chooseCustom} disabled={busy !== null}>
              <Plus size={14} aria-hidden="true" /> Custom endpoint
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );

  const setupStep = variant === "onboarding" ? (
    <>
      {setupGrid}
      {importRows.length > 0 ? (
        <button type="button" className="provider-setup-back" disabled={busy !== null || continuing || oauth !== null}
          onClick={() => { setError(null); setStep("import"); }}>
          Import from this computer
        </button>
      ) : null}
    </>
  ) : (
    <div className="provider-section">
      <div className="provider-section-title">Connect a provider</div>
      {setupGrid}
    </div>
  );

  const importSection = variant === "settings" && scanImports && (scanning || imports === null || importRows.length > 0) ? (
    <div className="provider-section">
      <div className="provider-section-title">Import from this computer</div>
      <div className="provider-import">{importRowsView}</div>
    </div>
  ) : null;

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
      ) : isImportStep ? (
        <p className="provider-setup-copy">Bring your existing setup with you, or start fresh.</p>
      ) : hasProviders || layout !== "phone" ? (
        <div className="provider-setup-intro">
          <strong className="provider-setup-title">
            {hasProviders ? "Want to add another provider?" : "Connect a provider"}
          </strong>
          <p className="provider-setup-copy">
            {hasProviders
              ? "You already have a provider connected — add another one below, or continue to Hook."
              : "Choose how Hook will access your models."}
          </p>
        </div>
      ) : null}

      {hasProviders && !finishingImport ? (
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

      {/* Onboarding with a provider already added: Continue sits right under
          the list, before the "add another" choices, so it is in reach without
          scrolling past every preset. */}
      {variant === "onboarding" && hasProviders && onContinue && !formOpen && !finishingImport ? (
        <div className="provider-setup-actions">
          <button
            type="button"
            className="btn btn-primary provider-continue"
            disabled={busy !== null || continuing}
            onClick={() => void continueSetup(isImportStep ? "import" : "manual")}
          >
            {isImportStep ? "Continue with imported providers" : "Continue"} <ArrowRight size={15} />
          </button>
        </div>
      ) : null}

      {showProviderForm ? (
        <form className="provider-form" onInvalidCapture={() => {
          if (!editing) void reportSetup("byok_connect_failed", "invalid_configuration");
        }} onSubmit={(event) => {
          event.preventDefault();
          if (layout === "phone" && document.activeElement instanceof HTMLElement) {
            document.activeElement.blur();
          }
          void save();
        }} aria-busy={busy === "load" || busy === "save"} data-discovering={busy === "load"}>
          {editing ? (
            variant === "settings" ? <div className="provider-form-heading">Edit provider</div> : null
          ) : (
            <div className="provider-form-head">
              {variant === "onboarding" && preset ? <ProviderMark preset={preset} /> : null}
              <div className="provider-form-heading">
                {preset ? `Connect ${preset.name}` : "Connect a custom provider"}
              </div>
              <button type="button" className="inline-link provider-form-back" onClick={backToStart} disabled={busy !== null}>
                <ArrowLeft size={13} strokeWidth={2} /> {variant === "onboarding" ? "Change provider" : "All providers"}
              </button>
            </div>
          )}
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
                autoFocus={variant === "onboarding" && !preset && layout !== "phone"}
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
          {preset?.keyUrl || preset?.note ? (
            <div className="provider-preset-help">
              {preset.keyUrl ? (
                <button
                  type="button"
                  className="inline-link provider-key-link"
                  onClick={() => open(preset.keyUrl!)}
                  disabled={busy !== null}
                >
                  Get an API key <ExternalLink size={12} strokeWidth={2} />
                </button>
              ) : null}
              {preset.note ? <p className="provider-help">{preset.note}</p> : null}
            </div>
          ) : null}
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
              {busy === "load" ? "Finding models…" : busy === "save" ? "Saving…" : editing ? "Save changes" : "Add provider"}
            </button>
            {variant === "settings" ? <button type="button" className="btn btn-ghost" onClick={backToStart} disabled={busy === "save"}>Cancel</button> : null}
          </div>
          {variant === "onboarding" ? <>
            <p className="provider-setup-note">You can change providers anytime in Settings.</p>
            {onBack ? <button type="button" className="provider-setup-back" disabled={busy !== null} onClick={onBack}>{backLabel}</button> : null}
          </> : null}
        </form>
      ) : (
        variant === "settings" ? (
          <div className="provider-sections">
            {importSection}
            {setupStep}
          </div>
        ) : isImportStep ? (
          importStep
        ) : (
          setupStep
        )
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
          const draft: Draft = { editing, name, baseUrl, apiKey, model: nextModel, models: nextModels, manualModel: true };
          void persist(draft, nextModel, nextModels, ++request.current);
        }}
      />

      {variant === "settings" && error && <p className="provider-help bad" role="alert">{error}</p>}
      {variant === "onboarding" && !showProviderForm && !finishingImport && error ? <p className="provider-help bad" role="alert">{error}</p> : null}
      {notice && !finishingImport && <p className="provider-help" role="status">{notice}</p>}
    </section>
  );
}
