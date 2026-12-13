import { useEffect, useState, type ReactNode } from "react";
import { LogOut } from "lucide-react";
import { HookMark } from "@hook/ui";
import { GoogleSignInButton, googleCallbackError, startGoogleOnboarding } from "./GoogleSignIn";
import { ProductLinks, SiteLinksDropdown } from "./SiteLinks";
import { developmentPreview, onboardingEnabled } from "./devMode";
import { workspacePath } from "./publicContent";

export function PublicSitePage({ workspaceCurrent = false, children }: {
  workspaceCurrent?: boolean;
  children: (state: { visible: boolean; error: string }) => ReactNode;
}) {
  const [signedIn, setSignedIn] = useState(false);
  const [checking, setChecking] = useState(true);
  const [busy, setBusy] = useState(false);
  const [visible, setVisible] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    const url = new URL(location.href);
    if (url.searchParams.has("signup")) {
      const callbackError = googleCallbackError(url.searchParams.get("signup"));
      if (callbackError) setError(callbackError);
      url.searchParams.delete("signup");
      history.replaceState(history.state, "", url);
    }

    async function checkStatus() {
      try {
        if (developmentPreview) return;
        const response = await fetch("/api/waitlist/status", { signal: AbortSignal.timeout(8000) });
        if (response.ok) {
          const status = await response.json();
          if (active) setSignedIn(Boolean(status.profile));
        }
      } catch {
        // The public page can still be used while the account service is offline.
      } finally {
        if (active) {
          setChecking(false);
          setBusy(false);
        }
      }
    }

    function restore(event: PageTransitionEvent) {
      if (event.persisted) void checkStatus();
    }
    function visibility() { setVisible(!document.hidden); }
    void checkStatus();
    visibility();
    window.addEventListener("pageshow", restore);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      active = false;
      window.removeEventListener("pageshow", restore);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);

  async function signIn() {
    if (busy || checking) return;
    setError("");
    if (developmentPreview) {
      if (onboardingEnabled) location.assign("/?signup=preview");
      else setSignedIn(true);
      return;
    }

    setBusy(true);
    const next = workspaceCurrent ? workspacePath : "/";
    const result = await startGoogleOnboarding(onboardingEnabled ? undefined : next);
    if ("url" in result) {
      location.assign(result.url);
      return;
    }
    if ("profile" in result) {
      if (onboardingEnabled) {
        location.assign("/");
        return;
      }
      setSignedIn(true);
    } else {
      setError(result.error);
    }
    setBusy(false);
  }

  async function signOut() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (!developmentPreview) {
        const response = await fetch("/api/waitlist/logout", {
          method: "POST",
          signal: AbortSignal.timeout(8000),
        });
        if (!response.ok) throw new Error("Sign-out unavailable");
      }
      setSignedIn(false);
    } catch {
      setError("We couldn’t sign you out. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="site" data-screen="landing">
      <header className="site-header">
        <div className="site-header-left">
          <a className="wordmark" href="/" aria-label="Hook home"><HookMark size={29} /><span>Hook</span></a>
          <ProductLinks workspaceCurrent={workspaceCurrent} />
        </div>
        <div className="landing-header-actions">
          <SiteLinksDropdown />
          {signedIn && !onboardingEnabled ? (
            <button type="button" className="google-signin" onClick={() => void signOut()}
              disabled={busy} aria-label={busy ? "Signing out…" : "Sign out"} aria-busy={busy}>
              <LogOut size={18} aria-hidden="true" />
              <span className="google-signin-label">{busy ? "Signing out…" : "Sign out"}</span>
              <span className="google-signin-compact">{busy ? "Signing out…" : "Sign out"}</span>
            </button>
          ) : <GoogleSignInButton onSignIn={() => void signIn()} busy={busy} checking={checking} />}
        </div>
      </header>
      <main className="landing-page">{children({ visible, error })}</main>
    </div>
  );
}
