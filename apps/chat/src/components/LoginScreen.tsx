import { ModelProviders, ProviderOnboarding } from "@hook/chat";
import { api, openExternal } from "../lib/bridge";
import { isMac } from "../lib/utils";
import { useChatStore } from "../store/useChatStore";
import { ProviderSetupProgress } from "./ChatSetup";

export function LoginScreen({ maximized }: { maximized: boolean }) {
  const state = useChatStore();
  const { auth, onboarding } = state;
  const active = Boolean(auth?.signedIn || auth?.local);
  const stage = !auth ? "loading" : active ? onboarding : auth.state === "pending" ? "pending" : "account";
  const back = () => { if (auth?.local) void state.useLocally(false); else void state.signOut(); };
  return <ProviderOnboarding
    auth={auth} stage={stage} maximized={maximized} windowControls={!isMac}
    busy={state.authBusy} error={state.authError} onboardingError={state.onboardingError}
    signIn={() => void state.signIn()} cancel={() => void state.cancelSignIn()}
    onContinueLocally={() => void state.useLocally(true)} openExternal={openExternal}
    onRetry={() => void state.prepareOnboarding()}
    onConnectInstead={state.openProviderOnboarding} onBack={back} onSkip={state.skipOnboarding}
    providerForm={
      <>
        <ProviderSetupProgress />
        <ModelProviders
          providers={state.settings?.providers ?? []} description={null} variant="onboarding" discoverModels={api.customModels}
          onSetupEvent={api.trackEvent}
          openUrl={(url) => { void openExternal(url); }}
          openRouter={() => api.openRouter()}
          scanImports={() => api.providerImports()}
          showStepNumbers={false}
          saveProvider={state.saveProvider}
          deleteProvider={state.deleteProvider}
          onContinue={() => state.finishOnboarding()}
          backLabel={auth?.signedIn ? "Sign out" : "Back"} onBack={back}
        />
      </>
    }
  />;
}
