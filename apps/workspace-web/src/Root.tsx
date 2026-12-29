import { useEffect, useRef, useState } from "react";
import { AnimatedChatSetup, ModelProviders, WebProviderOnboarding } from "@hook/chat";
import {
  chatAvailable,
  connectedProvider,
  onboardingSkipKey,
  providerSetupSkipped,
  rememberProviderSkip,
  type ProviderCatalogue,
} from "@hook/chat/onboarding";
import { reloadOnAccountChange, request, startWebSignIn, takeSignupError } from "@hook/account";
import { applyTheme, InstallCta } from "@hook/ui";

import { Workspace } from "../../workspace/src/App";
import { api, openExternal, type AuthView, type SettingsView } from "../../workspace/src/lib/bridge";
import { stopPolling } from "../../workspace/src/store/useWorkspaceStore";

const CHAT_HREF = "https://chat.hookcode.io/";
const NEW_CHAT_HREF = `${CHAT_HREF}?new=1`;

export function WorkspaceRoot() {
  const [auth, setAuth] = useState<AuthView | null>(null);
  const [callbackError, setCallbackError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const error = takeSignupError();
    if (error) setCallbackError(error);
    void api.authStatus().then((view) => {
      if (alive) setAuth(view);
    });
    const stop = reloadOnAccountChange();
    return () => {
      alive = false;
      stop();
    };
  }, []);

  const signedIn = Boolean(auth?.signedIn);
  useEffect(() => {
    if (!signedIn) stopPolling();
  }, [signedIn]);

  if (!auth?.signedIn) {
    return (
      <WebProviderOnboarding
        auth={auth}
        stage={auth ? "account" : "loading"}
        productName="Hook Workspace"
        error={callbackError ?? auth?.message}
        accountNote="Sign in to access your Workspace projects. You can use Hook Chat without an account."
        localLabel="Open Hook Chat without an account"
        signIn={startWebSignIn}
        onContinueLocally={() => location.assign(NEW_CHAT_HREF)}
        onBack={() => {}}
        onRetry={() => {}}
        onConnectInstead={() => {}}
        onSkip={() => {}}
        providerForm={null}
        accountExtra={<InstallCta product="workspace" label="Get Hook Workspace for desktop" shape="pill" />}
      />
    );
  }

  return <WorkspaceSession key={auth.email ?? "account"} auth={auth} setAuth={setAuth} />;
}

function WorkspaceSession({ auth, setAuth }: { auth: AuthView; setAuth: (view: AuthView) => void }) {
  const skipKey = onboardingSkipKey("workspace", auth);
  const [showSetup, setShowSetup] = useState(() => providerSetupSkipped(skipKey));
  const [screen, setScreen] = useState<"loading" | "error" | "provider" | "app">("loading");
  const [settings, setSettings] = useState<SettingsView | null>(null);
  const [catalogue, setCatalogue] = useState<ProviderCatalogue | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [enablingSync, setEnablingSync] = useState(false);
  const navigateToChat = useRef(false);
  const canChat = chatAvailable(settings, catalogue);
  const hasProvider = Boolean(connectedProvider(settings));
  const cloudSync = settings?.cloudSync ?? auth.cloudSync;
  const providers = (settings?.providers ?? []).map((provider) => ({
    ...provider,
    id: provider.id ?? provider.baseUrl,
    name: provider.name ?? "Your provider",
    models: provider.models ?? [provider.model],
  }));

  useEffect(() => {
    let alive = true;
    void Promise.allSettled([
      api.onboardingSettings(),
      request("GET", "/api/providers"),
    ]).then(([saved, models]) => {
      if (!alive) return;
      const next = saved.status === "fulfilled" ? saved.value : null;
      const available = models.status === "fulfilled" ? models.value.body as ProviderCatalogue : null;
      setSettings(next);
      setCatalogue(available);
      if (next) applyTheme(next.theme);
      setScreen((current) => {
        if (current === "app" || current === "provider") return current;
        if (chatAvailable(next, available) || providerSetupSkipped(skipKey)) return "app";
        return saved.status === "rejected" ? "error" : "provider";
      });
    });
    return () => { alive = false; };
  }, [refresh, skipKey]);

  async function signOut() {
    try {
      setAuth(await api.authLogout());
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not sign out. Try again.");
    }
  }

  async function enableSync() {
    setEnablingSync(true);
    setError(null);
    try {
      setSettings(await api.setCloudSync(true));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not turn on cloud sync. Try again.");
    } finally {
      setEnablingSync(false);
    }
  }

  function openProvider() {
    setError(null);
    setScreen("provider");
  }

  if (screen !== "app") {
    return (
      <WebProviderOnboarding
        auth={auth}
        stage={screen}
        productName="Hook Workspace"
        signIn={startWebSignIn}
        onContinueLocally={() => location.assign(NEW_CHAT_HREF)}
        onBack={() => void signOut()}
        onRetry={() => {
          setScreen("loading");
          setRefresh((count) => count + 1);
        }}
        onConnectInstead={openProvider}
        onSkip={() => {
          rememberProviderSkip(skipKey, true);
          setShowSetup(true);
          setScreen("app");
        }}
        providerForm={
          <>
            {error && <p className="onboarding-error" role="alert">{error}</p>}
            {cloudSync === false ? (
              <div className="onboarding-status">
                <p className="onboarding-note">Turn on cloud sync to save your provider to your account and use it in Hook Chat. This also enables conversation sync.</p>
                <button type="button" className="btn btn-primary onboarding-primary" onClick={() => void enableSync()} disabled={enablingSync}>
                  {enablingSync ? "Turning on cloud sync…" : "Turn on cloud sync"}
                </button>
                <button type="button" className="onboarding-back" onClick={() => void signOut()}>Sign out</button>
              </div>
            ) : (
              <ModelProviders
                providers={providers}
                description={null}
                variant="onboarding"
                showStepNumbers={false}
                discoverModels={api.customModels}
                saveProvider={async (input) => setSettings(await api.saveProvider(input))}
                deleteProvider={async (id) => setSettings(await api.deleteProvider(id))}
                onSetupEvent={api.trackProviderSetup}
                openRouter={api.openRouter}
                onContinue={canChat ? () => setScreen("app") : undefined}
                onBack={() => void signOut()}
                backLabel="Sign out"
              />
            )}
          </>
        }
      />
    );
  }

  return (
    <Workspace
      auth={auth}
      setAuth={setAuth}
      maximized
      windowControls={false}
      chat={false}
      onChat={() => void openExternal(CHAT_HREF)}
      onSettingsChanged={() => setRefresh((count) => count + 1)}
      homeSetup={
        <div className="ws-web-setup">
          <AnimatedChatSetup
            show={showSetup}
            canChat={canChat}
            hasProvider={hasProvider}
            local={false}
            onConnect={openProvider}
            onContinue={() => {
              navigateToChat.current = true;
              rememberProviderSkip(skipKey, false);
              setShowSetup(false);
            }}
            onExitComplete={() => {
              if (navigateToChat.current) location.assign(NEW_CHAT_HREF);
            }}
          />
        </div>
      }
    />
  );
}
