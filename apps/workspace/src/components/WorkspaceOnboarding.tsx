import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ModelProviders, ProviderOnboarding, type ModelProvider } from "@hook/chat";
import { applyTheme, isTauri } from "@hook/ui";
import { connectedProvider, hookModelsAvailable, onboardingEntry, onboardingSettings, onboardingSkipKey, providerSetupSkipped, rememberProviderSkip, type OnboardingState, type ProviderCatalogue } from "@hook/chat/onboarding";
import { api, openExternal, type AuthView } from "../lib/bridge";

type WorkspaceSettings = Awaited<ReturnType<typeof api.getSettings>>;

/** The Settings view's providers in the shape the shared provider form reads. */
function providerList(settings: WorkspaceSettings): ModelProvider[] {
  return (settings.providers ?? []).map((provider) => ({
    id: provider.id ?? provider.baseUrl,
    name: provider.name ?? "Your provider",
    baseUrl: provider.baseUrl,
    model: provider.model,
    models: provider.models ?? [provider.model],
    hasKey: provider.hasKey,
  }));
}

/** Standalone only: embedding hosts already own the account/provider gate. */
export function useWorkspaceOnboarding(auth: AuthView | null) {
  const identity = `${auth?.state}:${auth?.email ?? ""}:${auth?.cloudSync}`;
  const [preparedIdentity, setPreparedIdentity] = useState<string | null>(null);
  const [stage, setStage] = useState<OnboardingState>("loading");
  const [error, setError] = useState<string | null>(null);
  const [hasProvider, setHasProvider] = useState(false);
  const [providers, setProviders] = useState<ModelProvider[]>([]);
  const generation = useRef(0);
  const currentAuth = useRef(auth);
  currentAuth.current = auth;
  const prepare = useCallback(async () => {
    const current = auth;
    const attempt = ++generation.current;
    setPreparedIdentity(identity);
    setStage("loading");
    setError(null);
    setHasProvider(false);
    setProviders([]);
    if (!current?.signedIn && !current?.local) return;
    try {
      const settings = await onboardingSettings(current, await api.getSettings(), api.onboardingSettings);
      if (attempt !== generation.current) return;
      setProviders(providerList(settings));
      applyTheme(settings.theme);
      const provider = connectedProvider(settings);
      if (provider && !settings.model) await api.setModel(`${provider.id}/${provider.model}`);
      // Hook's own models can carry setup without a personal provider.
      const catalogue: ProviderCatalogue | null =
        provider || !isTauri()
          ? null
          : await invoke<ProviderCatalogue>("model_catalogue").catch(() => null);
      if (attempt !== generation.current) return;
      setHasProvider(Boolean(provider));
      setStage(onboardingEntry(settings, providerSetupSkipped(onboardingSkipKey("workspace", current)), hookModelsAvailable(catalogue)));
    } catch (caught) {
      if (attempt === generation.current) { setError(String(caught)); setStage("error"); }
    }
  }, [identity]);
  useEffect(() => { void prepare(); return () => { generation.current += 1; }; }, [prepare]);

  const skip = () => {
    if (!auth?.signedIn && !auth?.local) return;
    generation.current += 1;
    rememberProviderSkip(onboardingSkipKey("workspace", auth), true);
    setStage("skipped");
    setError(null);
  };
  // Adding a provider is one step: setup stays open so more can be added
  // (OpenRouter, a preset, a custom endpoint) until Continue finishes it.
  const save = async (input: Parameters<typeof api.saveProvider>[0]) => {
    const attempt = generation.current;
    const owner = currentAuth.current;
    const settings = await api.saveProvider(input);
    if (attempt !== generation.current || owner !== currentAuth.current) return;
    setProviders(providerList(settings));
    setHasProvider(Boolean(connectedProvider(settings)));
  };
  const remove = async (id: string) => {
    const attempt = generation.current;
    const owner = currentAuth.current;
    const settings = await api.deleteProvider(id);
    if (attempt !== generation.current || owner !== currentAuth.current) return;
    setProviders(providerList(settings));
    setHasProvider(Boolean(connectedProvider(settings)));
  };
  const finish = async () => {
    const attempt = generation.current;
    const owner = currentAuth.current;
    const settings = await api.getSettings();
    if (attempt !== generation.current || owner !== currentAuth.current) return;
    const provider = connectedProvider(settings);
    if (!provider) throw new Error("Connect a provider to continue.");
    await api.setModel(`${provider.id}/${provider.model}`);
    if (attempt !== generation.current || owner !== currentAuth.current) return;
    if (auth) rememberProviderSkip(onboardingSkipKey("workspace", auth), false);
    setHasProvider(true);
    setProviders(providerList(settings));
    setStage("complete");
  };
  return { stage: preparedIdentity === identity ? stage : "loading" as OnboardingState, error, hasProvider: preparedIdentity === identity && hasProvider, providers, prepare, skip, finish, save, remove, connect: () => { setError(null); setStage("provider"); } };
}

export function WorkspaceOnboarding({ auth, setAuth, maximized, setup }: {
  auth: AuthView | null;
  setAuth: (auth: AuthView) => void;
  maximized: boolean;
  setup: ReturnType<typeof useWorkspaceOnboarding>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const action = async (run: () => Promise<AuthView>) => {
    setBusy(true); setError(null);
    try { setAuth(await run()); } catch (caught) { setError(String(caught)); } finally { setBusy(false); }
  };
  const back = () => void action(auth?.local ? () => api.authUseLocally(false) : api.authLogout);
  const stage = !auth ? "loading" : auth.signedIn || auth.local ? setup.stage : auth.state === "pending" ? "pending" : "account";
  return <ProviderOnboarding
    auth={auth} stage={stage} busy={busy} error={error ?? auth?.message} onboardingError={setup.error}
    maximized={maximized} windowControls={document.documentElement.dataset.platform !== "mac"}
    productName="Hook Workspace" openExternal={openExternal}
    signIn={() => void action(api.authLogin)} cancel={() => void action(api.authCancelLogin)}
    onContinueLocally={() => void action(() => api.authUseLocally(true))}
    onRetry={() => void setup.prepare()} onConnectInstead={setup.connect} onBack={back} onSkip={setup.skip}
    providerForm={<ModelProviders providers={setup.providers} description={null} variant="onboarding"
      discoverModels={api.customModels} saveProvider={setup.save} deleteProvider={setup.remove}
      onContinue={setup.finish}
      onSetupEvent={api.trackProviderSetup}
      openUrl={(url) => { void openExternal(url); }}
      openRouter={() => api.openRouter()}
      scanImports={() => api.providerImports()}
      backLabel={auth?.signedIn ? "Sign out" : "Back"} onBack={back}
    />}
  />;
}
