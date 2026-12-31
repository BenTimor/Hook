import { useEffect, useRef, useState, type ReactNode } from "react";
import { LogOut } from "lucide-react";
import { HookMark } from "@hook/ui";
import { GoogleSignInButton, googleCallbackError, startGoogleOnboarding } from "./GoogleSignIn";
import { DiscordLink, GitHubLink, LandingFooter, ProductLinks, SiteLinksDropdown } from "./SiteLinks";
import { developmentPreview } from "./devMode";
import type { Profile } from "./onboarding";
import { mobilePath, workspacePath } from "./publicContent";

export function PublicSitePage({ current, children }: {
  current?: "workspace" | "mobile";
  children: (state: { visible: boolean; error: string }) => ReactNode;
}) {
  const [profile, setProfile] = useState<Pick<Profile, "approved"> | null>(null);
  const [checking, setChecking] = useState(true);
  const [busy, setBusy] = useState(false);
  const [visible, setVisible] = useState(true);
  const [error, setError] = useState("");
  const signing = useRef(false);
  const requestId = useRef(0);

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
      if (signing.current) return;
      const id = ++requestId.current;
      try {
        if (developmentPreview) return;
        const response = await fetch("/api/waitlist/status", { signal: AbortSignal.timeout(8000) });
        if (response.ok) {
          const status = await response.json();
          if (active && id === requestId.current) setProfile(status.profile ?? null);
        }
      } catch {
        // The public page can still be used while the account service is offline.
      } finally {
        if (active && id === requestId.current) setChecking(false);
      }
    }

    function restore(event: PageTransitionEvent) {
      if (!event.persisted) return;
      signing.current = false;
      setBusy(false);
      void checkStatus();
    }
    function visibility() {
      setVisible(!document.hidden);
      if (!document.hidden && !developmentPreview) void checkStatus();
    }
    void checkStatus();
    setVisible(!document.hidden);
    const timer = window.setInterval(() => {
      if (!document.hidden && !developmentPreview) void checkStatus();
    }, 60_000);
    window.addEventListener("pageshow", restore);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener("pageshow", restore);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);

  async function signIn() {
    if (signing.current || checking) return;
    setError("");
    if (developmentPreview) {
      setProfile({ approved: true });
      return;
    }

    signing.current = true;
    requestId.current++;
    setBusy(true);
    const next = current === "workspace" ? workspacePath : current === "mobile" ? mobilePath : "/";
    const result = await startGoogleOnboarding(next);
    if ("url" in result) {
      location.assign(result.url);
      return;
    }
    if ("profile" in result) {
      setProfile(result.profile);
    } else {
      setError(result.error);
    }
    signing.current = false;
    setBusy(false);
  }

  async function signOut() {
    if (signing.current) return;
    signing.current = true;
    requestId.current++;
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
      setProfile(null);
    } catch {
      setError("We couldn’t sign you out. Please try again.");
    } finally {
      signing.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="site" data-screen="landing" data-home={current === undefined || undefined}>
      <header className="site-header">
        <div className="site-header-left">
          <a className="wordmark" href="/" aria-label="Hook home"><HookMark size={29} /><span>Hook</span></a>
          <ProductLinks />
        </div>
        <div className="landing-header-actions">
          <SiteLinksDropdown />
          <GitHubLink compact />
          <DiscordLink compact />
          {profile ? (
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
      <LandingFooter />
    </div>
  );
}
