import { useEffect, useState, type ComponentProps } from "react";
import { ProviderSetupProgress } from "./ChatSetup";
import { ProviderOnboarding } from "./ProviderOnboarding";

type WelcomeProps = ComponentProps<typeof ProviderOnboarding>;

export function WebProviderOnboarding({
  signIn, error, providerForm, ...props
}: Pick<WelcomeProps,
  "auth" | "stage" | "error" | "onboardingError" | "productName" | "accountNote" | "localLabel" | "accountExtra" |
  "providerForm" | "onContinueLocally" | "onBack" | "onSkip" | "onRetry" | "onConnectInstead"
> & { signIn: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [signInError, setSignInError] = useState<string | null>(null);

  useEffect(() => {
    function restore(event: PageTransitionEvent) {
      if (event.persisted) setBusy(false);
    }
    window.addEventListener("pageshow", restore);
    return () => window.removeEventListener("pageshow", restore);
  }, []);

  async function openSignIn() {
    setSignInError(null);
    setBusy(true);
    try {
      await signIn();
    } catch (failure) {
      setSignInError(failure instanceof Error ? failure.message : "Google sign-in couldn’t start. Try again.");
      setBusy(false);
    }
  }

  return (
    <ProviderOnboarding
      {...props}
      error={signInError ?? error}
      busy={busy}
      maximized
      windowControls={false}
      signingInLabel="Opening Google sign-in…"
      signIn={() => void openSignIn()}
      cancel={() => setBusy(false)}
      openExternal={(url) => window.open(url, "_blank", "noopener,noreferrer")}
      providerForm={<><ProviderSetupProgress />{providerForm}</>}
    />
  );
}
