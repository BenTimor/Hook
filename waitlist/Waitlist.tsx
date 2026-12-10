import { useEffect, useRef, useState } from "react";
import {
  AnimatePresence,
  MotionConfig,
  motion,
  useReducedMotion,
} from "motion/react";
import "@fontsource-variable/inter/wght.css";
import { HookMark } from "@hook/ui";
import { LandingPage } from "./LandingPage";
import { SiteLinks, SiteLinksDropdown } from "./SiteLinks";
import { OnboardingTransition } from "./OnboardingTransition";
import {
  ConfirmationScreen,
  InterestsScreen,
  ApprovedScreen,
} from "./OnboardingPanels";
import {
  rememberOnboarding,
  restoreOnboarding,
} from "./onboarding";
import type { Profile, StoreLink, Screen } from "./onboarding";
import { resumeOnboarding, useProgressSaver } from "./progress";
import { developmentPreview } from "./devMode";
const ORDER = {
  landing: 0,
  interests: 1,
  confirmation: 2,
};
const CALLBACK_ERRORS = new Map([
  [
    "cancelled",
    "Google sign-in was canceled. Try again whenever you’re ready.",
  ],
  ["expired", "Your sign-in session expired. Please try again."],
  ["unverified", "Please use a Google account with a verified email address."],
  ["failed", "We couldn’t complete Google sign-in. Please try again."],
]);

export function Waitlist() {
  const [onboarding, setOnboarding] = useState(restoreOnboarding);
  const [direction, setDirection] = useState(1);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [store, setStore] = useState<StoreLink | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const progress = useProgressSaver(profile?.id);
  const [checking, setChecking] = useState(!developmentPreview);
  const [busy, setBusy] = useState(false);
  const [visible, setVisible] = useState(true);
  const [error, setError] = useState("");
  const signupCallbackError = useRef<string>(undefined);
  const reduced = useReducedMotion();

  function go(screen: Screen) {
    setDirection(ORDER[screen] >= ORDER[onboarding.screen] ? 1 : -1);
    setOnboarding((current) => ({ ...current, screen }));
  }

  useEffect(() => rememberOnboarding(onboarding), [onboarding]);

  useEffect(() => {
    const completed = progress.completedProfile;
    if (completed && completed.id === profile?.id) {
      setError("");
      setProfile(completed);
      setOnboarding(resumeOnboarding(completed));
    }
  }, [progress.completedProfile]);

  useEffect(() => {
    let active = true;
    const url = new URL(location.href);
    const callbackError = signupCallbackError.current ??= developmentPreview
      ? ""
      : CALLBACK_ERRORS.get(url.searchParams.get("signup") ?? "") ?? "";
    if (callbackError) setError(callbackError);
    if (url.searchParams.has("signup")) {
      url.searchParams.delete("signup");
      history.replaceState(history.state, "", url);
    }

    async function checkStatus() {
      if (developmentPreview) return;
      try {
        const response = await fetch("/api/waitlist/status", {
          signal: AbortSignal.timeout(8000),
        });
        if (!response.ok) throw new Error("Status unavailable");
        const status = await response.json();
        if (!active) return;
        setProfile(status.profile ?? null);
        setStore(status.store ?? null);
        if (status.profile && !callbackError)
          setOnboarding(resumeOnboarding(status.profile));
        else
          setOnboarding((current) => ({
            ...current,
            screen:
              status.joined && !callbackError ? "confirmation" : "landing",
          }));
      } catch {
        // Browsing the introduction works while the signup service is offline.
        if (active)
          setOnboarding((current) => ({ ...current, screen: "landing" }));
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
    function visibility() {
      setVisible(document.visibilityState === "visible");
    }
    visibility();
    void checkStatus();
    window.addEventListener("pageshow", restore);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      active = false;
      window.removeEventListener("pageshow", restore);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);

  async function signUp(force = false) {
    if (busy || checking) return;
    setError("");
    if (developmentPreview) {
      go("interests");
      return;
    }
    if (profile && !force) {
      go("interests");
      void progress.record([{ type: "step_changed", step: "interests" }]);
      return;
    }
    setBusy(true);
    try {
      rememberOnboarding(onboarding);
      const response = await fetch("/api/waitlist/google", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "onboarding" }),
        signal: AbortSignal.timeout(12000),
      });
      if (response.status === 503) {
        setError(
          "Google sign-in is unavailable right now. Please try again later.",
        );
        setBusy(false);
        return;
      }
      if (!response.ok) throw new Error("Could not open Google sign-in");
      const result = await response.json();
      if (result.authenticated && result.profile) {
        setProfile(result.profile);
        setDirection(1);
        setOnboarding(resumeOnboarding(result.profile));
        setBusy(false);
      } else {
        location.assign(result.url);
      }
    } catch {
      setError("We couldn’t open Google sign-in. Please try again.");
      setBusy(false);
    }
  }

  async function finishSignup(skip: boolean) {
    if (busy || (!profile && !developmentPreview)) return;
    setBusy(true);
    setError("");
    const deselections = skip ? onboarding.interests.map((interestId) => ({
      type: "interest_changed" as const, interestId, selected: false,
    })) : [];
    if (skip) setOnboarding((current) => ({ ...current, interests: [] }));
    const completed = await progress.record([...deselections, { type: "completed" }]);
    setBusy(false);
    if (completed) go("confirmation");
    else
      setError(
        "Your choices are kept on this device. We couldn’t finish saving them. Please retry.",
      );
  }

  async function signOut() {
    if (signingOut) return;
    setSigningOut(true);
    try {
      await fetch("/api/waitlist/logout", {
        method: "POST",
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      // The local screen still signs out even if the network is down.
    }
    setProfile(null);
    setStore(null);
    setError("");
    setOnboarding({ screen: "landing", interests: [], planPreference: null });
    setSigningOut(false);
    history.replaceState(null, "", "/");
  }

  const screen = checking ? "landing" : onboarding.screen;
  const step = ORDER[screen];
  const approved = Boolean(profile?.approved);
  const publicLanding = !approved && screen === "landing";
  return (
    <MotionConfig reducedMotion="user">
      <div
        className="site"
        data-screen={approved ? "approved" : screen}
        data-visible={visible}
      >
        <motion.div
          className="site-atmosphere"
          aria-hidden="true"
          animate={{ x: reduced ? 0 : step * -18 }}
          transition={{ type: "spring", stiffness: 80, damping: 25 }}
        />
        <header className="site-header">
          <button
            className="wordmark"
            onClick={() => go("landing")}
            disabled={busy || approved}
            aria-label="Hook home"
          >
            <HookMark />
            Hook
          </button>
          {approved ? (
            <span className="availability" data-approved="true">
              <span aria-hidden="true" />
              Approved
            </span>
          ) : publicLanding ? (
            <div className="landing-header-actions">
              <SiteLinksDropdown />
              <button
                className="google-signin"
                onClick={() => void signUp()}
                disabled={checking || busy}
                aria-busy={checking || busy}
                aria-label={busy ? "Opening Google…" : "Sign in or sign up with Google"}
              >
                <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
                  <path fill="#4285F4" d="M21.6 12.23c0-.71-.06-1.39-.18-2.05H12v3.88h5.38a4.6 4.6 0 0 1-2 3.02v2.51h3.24c1.9-1.75 2.98-4.33 2.98-7.36Z" />
                  <path fill="#34A853" d="M12 22c2.7 0 4.96-.9 6.62-2.41l-3.24-2.51c-.9.6-2.05.96-3.38.96-2.6 0-4.8-1.76-5.59-4.12H3.07v2.59A10 10 0 0 0 12 22Z" />
                  <path fill="#FBBC05" d="M6.41 13.92A6 6 0 0 1 6.1 12c0-.67.11-1.32.31-1.92V7.49H3.07A10 10 0 0 0 2 12c0 1.61.39 3.14 1.07 4.51l3.34-2.59Z" />
                  <path fill="#EA4335" d="M12 5.96c1.47 0 2.79.5 3.82 1.5l2.87-2.87A9.6 9.6 0 0 0 12 2a10 10 0 0 0-8.93 5.49l3.34 2.59A5.99 5.99 0 0 1 12 5.96Z" />
                </svg>
                <span className="google-signin-label">{busy ? "Opening Google…" : "Sign in / Sign up"}</span>
                <span className="google-signin-compact">{busy ? "Opening…" : "Sign in"}</span>
              </button>
            </div>
          ) : (
            <nav
              className="onboarding-progress"
              aria-label="Onboarding progress"
            >
              {["Your interests", "Your spot"].map(
                (label, index) => (
                  <span
                    key={label}
                    aria-current={step === index + 1 ? "step" : undefined}
                  >
                    <i>{index + 1}</i>
                    <span>{label}</span>
                  </span>
                ),
              )}
            </nav>
          )}
        </header>

        <main className={publicLanding ? "landing-page" : "screen-stack"}>
          {publicLanding ? (
            <LandingPage
              visible={visible}
              error={error}
            />
          ) : approved ? (
            <section className="screen approved-screen">
              <ApprovedScreen
                profile={profile!}
                store={store}
                signingOut={signingOut}
                onSignOut={() => void signOut()}
              />
            </section>
          ) : (
            <AnimatePresence initial={false} custom={direction}>
            <OnboardingTransition
              key={screen}
              screen={screen}
              direction={direction}
            >
              {screen === "interests" && (
                <InterestsScreen
                  selected={onboarding.interests}
                  onToggle={(id) => {
                    const selected = !onboarding.interests.includes(id);
                    setOnboarding((current) => ({
                      ...current,
                      interests: current.interests.includes(id)
                        ? current.interests.filter((item) => item !== id)
                        : [...current.interests, id],
                    }));
                    void progress.record([
                      { type: "interest_changed", interestId: id, selected },
                    ]);
                  }}
                  onBack={() => go("landing")}
                  busy={busy}
                  error={error}
                  onSkip={() => void finishSignup(true)}
                  onNext={() => void finishSignup(false)}
                />
              )}
              {screen === "confirmation" && (
                <ConfirmationScreen onHome={() => go("landing")} />
              )}
            </OnboardingTransition>
          </AnimatePresence>
          )}
        </main>

        {!publicLanding && <footer
          className="site-footer"
          data-syncing={
            !approved && screen === "interests"
          }
        >
          <p>© {new Date().getFullYear()} Hook</p>
          {!approved &&
            screen === "interests" && (
            <div className="progress-save" role="status" aria-live="polite">
              {developmentPreview ? (
                "Preview · not saved"
              ) : progress.state === "error" ? (
                <button
                  onClick={() =>
                    progress.authRequired
                      ? void signUp(true)
                      : void progress.retry()
                  }
                >
                  {progress.authRequired ? "Sign in to save" : "Retry save"}
                </button>
              ) : progress.state === "saving" ? (
                "Saving…"
              ) : (
                "Saved"
              )}
            </div>
          )}
          <nav aria-label="Legal and contact">
            <SiteLinks />
          </nav>
        </footer>}
      </div>
    </MotionConfig>
  );
}
