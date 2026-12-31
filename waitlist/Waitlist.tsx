import { useEffect, useRef, useState } from "react";
import {
  AnimatePresence,
  MotionConfig,
  motion,
  useReducedMotion,
} from "motion/react";
import { HookMark } from "@hook/ui";
import { GoogleSignInButton, googleCallbackError, startGoogleOnboarding } from "./GoogleSignIn";
import { LandingPage } from "./LandingPage";
import { PublicSitePage } from "./PublicSitePage";
import { DiscordLink, GitHubLink, LandingFooter, ProductLinks, SiteLinks, SiteLinksDropdown } from "./SiteLinks";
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
import type { Profile, Screen } from "./onboarding";
import { resumeOnboarding, useProgressSaver } from "./progress";
import { developmentPreview, onboardingEnabled } from "./devMode";
const ORDER = {
  landing: 0,
  interests: 1,
  confirmation: 2,
};
export function Waitlist() {
  if (onboardingEnabled) return <OnboardingWaitlist />;
  return <PublicLanding />;
}

export function PublicLanding() {
  return <PublicSitePage>{({ visible, error }) => <LandingPage visible={visible} error={error} />}</PublicSitePage>;
}

function OnboardingWaitlist() {
  const [onboarding, setOnboarding] = useState(restoreOnboarding);
  const [direction, setDirection] = useState(1);
  const [profile, setProfile] = useState<Profile | null>(null);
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
    const signup = url.searchParams.get("signup");
    if (developmentPreview && signup === "preview")
      setOnboarding(current => ({ ...current, screen: "interests" }));
    const callbackError = signupCallbackError.current ??= developmentPreview
      ? ""
      : googleCallbackError(signup);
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
    rememberOnboarding(onboarding);
    const result = await startGoogleOnboarding();
    if ("url" in result) {
      location.assign(result.url);
      return;
    }
    if ("profile" in result) {
      setProfile(result.profile);
      setDirection(1);
      setOnboarding(resumeOnboarding(result.profile));
    } else {
      setError(result.error);
    }
    setBusy(false);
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
        data-home={publicLanding || undefined}
        data-visible={visible}
      >
        <motion.div
          className="site-atmosphere"
          aria-hidden="true"
          animate={{ x: reduced ? 0 : step * -18 }}
          transition={{ type: "spring", stiffness: 80, damping: 25 }}
        />
        <header className="site-header">
          <div className="site-header-left">
            <button
              className="wordmark"
              onClick={() => go("landing")}
              disabled={busy || approved}
              aria-label="Hook home"
            >
              <HookMark size={29} />
              <span>Hook</span>
            </button>
            {publicLanding && <ProductLinks />}
          </div>
          {approved ? (
            <span className="availability" data-approved="true">
              <span aria-hidden="true" />
              Signed in
            </span>
          ) : publicLanding ? (
            <div className="landing-header-actions">
              <SiteLinksDropdown />
              <GitHubLink compact />
              <DiscordLink compact />
              <GoogleSignInButton onSignIn={() => void signUp()} busy={busy} checking={checking} />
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

        {publicLanding ? <LandingFooter /> : <footer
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
            <GitHubLink />
            <span aria-hidden="true">·</span>
            <SiteLinks />
          </nav>
        </footer>}
      </div>
    </MotionConfig>
  );
}
