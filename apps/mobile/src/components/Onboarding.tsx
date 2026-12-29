import { LoaderCircle } from "lucide-react";
import { ModelProviders, ProviderSetupProgress } from "@hook/chat";
import { HookMark } from "@hook/ui";

import "@hook/chat/onboarding.css";

import { mobile } from "../lib/api";
import { useMobileChat } from "../store/useMobileChat";
import { SignIn } from "./SignIn";

/**
 * The phone's first-run gate, on the shared readiness policy.
 *
 * Account choice stays the phone's own SignIn screen (the native Google sheet
 * or "Use this phone on its own"). Once either is chosen, the provider stages
 * mirror the desktop welcome flow through the same helpers in
 * `@hook/chat/onboarding`: a complete provider opens the app, an empty account
 * waits for provider sync when enabled, provider setup stays on one surface,
 * and Skip opens the new-chat checklist. The composer stays disabled until
 * a provider or a Hook model is available.
 */
export function Onboarding() {
  const auth = useMobileChat((s) => s.auth);
  const onboarding = useMobileChat((s) => s.onboarding);
  const onboardingError = useMobileChat((s) => s.onboardingError);
  const prepareOnboarding = useMobileChat((s) => s.prepareOnboarding);
  const skipOnboarding = useMobileChat((s) => s.skipOnboarding);
  const openProviderOnboarding = useMobileChat((s) => s.openProviderOnboarding);
  const finishOnboarding = useMobileChat((s) => s.finishOnboarding);
  const saveProvider = useMobileChat((s) => s.saveProvider);
  const deleteProvider = useMobileChat((s) => s.deleteProvider);
  const providers = useMobileChat((s) => s.settings?.providers);
  const signOut = useMobileChat((s) => s.signOut);
  const useLocally = useMobileChat((s) => s.useLocally);

  if (!auth || (!auth.signedIn && !auth.local)) {
    // Idle, checking and the device-code wait are the phone's own sign-in
    // screen; it already draws every one of those states.
    return <SignIn />;
  }

  if (onboarding === "complete" || onboarding === "skipped") return null;

  const back = () => {
    if (auth.local) void useLocally(false);
    else void signOut();
  };

  if (onboarding === "loading") {
    return (
      <section className="screen phone-onboarding" aria-label="Getting things ready">
        <div className="phone-onboarding-scroll">
          <div className="phone-onboarding-content phone-onboarding-centered">
            <div className="phone-onboarding-mark" aria-hidden="true">
              <HookMark />
            </div>
            <p className="phone-onboarding-kicker">One moment</p>
            <h1 className="phone-onboarding-title">Getting things ready…</h1>
            <p className="phone-onboarding-status" role="status">
              <LoaderCircle className="phone-onboarding-spinner" size={18} />
              Checking your model providers
            </p>
          </div>
        </div>
      </section>
    );
  }

  if (onboarding === "error") {
    return (
      <section className="screen phone-onboarding" aria-label="Could not load your providers">
        <div className="phone-onboarding-scroll">
          <div className="phone-onboarding-content">
            <div className="phone-onboarding-mark" aria-hidden="true">
              <HookMark />
            </div>
            <p className="phone-onboarding-kicker">Welcome to Hook</p>
            <h1 className="phone-onboarding-title">Connect a provider</h1>
            <p className="phone-onboarding-error" role="alert">
              {onboardingError ?? "Could not load your providers. Please try again."}
            </p>
            <div className="phone-onboarding-actions">
              <button
                type="button"
                className="phone-onboarding-primary"
                onClick={() => void prepareOnboarding()}
              >
                Try again
              </button>
              <button
                type="button"
                className="phone-onboarding-secondary"
                onClick={openProviderOnboarding}
              >
                Connect a provider instead
              </button>
              <button
                type="button"
                className="phone-onboarding-link"
                onClick={skipOnboarding}
              >
                Skip for now
              </button>
              <button
                type="button"
                className="phone-onboarding-link"
                onClick={back}
              >
                {auth.signedIn ? "Sign out" : "Back"}
              </button>
            </div>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="screen phone-onboarding" aria-label="Connect a provider">
      <div className="phone-onboarding-scroll">
        <div className="phone-onboarding-content">
          <div className="phone-onboarding-mark" aria-hidden="true">
            <HookMark />
          </div>
          <p className="phone-onboarding-kicker">Welcome to Hook</p>
          <h1 className="phone-onboarding-title">Connect a provider</h1>
          <p className="phone-onboarding-copy">
            Hook supports Bring Your Own Key (BYOK).
          </p>
          <div className="phone-onboarding-provider">
            <ProviderSetupProgress />
            <ModelProviders
              providers={providers ?? []}
              description={null}
              variant="onboarding"
              layout="phone"
              showStepNumbers={false}
              discoverModels={mobile.customModels}
              onSetupEvent={mobile.trackEvent}
              openUrl={(url) => { void mobile.openUrl(url); }}
              openRouter={() => mobile.openRouter()}
              saveProvider={saveProvider}
              deleteProvider={deleteProvider}
              onContinue={finishOnboarding}
              onBack={back}
              backLabel={auth.signedIn ? "Sign out" : "Back"}
            />
          </div>
          <button
            type="button"
            className="phone-onboarding-skip"
            onClick={skipOnboarding}
          >
            Skip for now
          </button>
        </div>
      </div>
    </section>
  );
}
