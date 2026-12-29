import { useEffect, useRef, type ReactNode } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { ArrowRight, ExternalLink, LoaderCircle, LogIn } from "lucide-react";
import { HookMark, WindowControls } from "@hook/ui";
import type { OnboardingState } from "./onboarding";
import "./onboarding.css";

/** Account choice and provider setup animate inside one shared welcome surface. */
export function ProviderOnboarding({
  auth, stage, busy, error, onboardingError, maximized, windowControls,
  productName = "Hook", providerForm, signIn, cancel, onContinueLocally,
  onRetry, onConnectInstead, onBack, onSkip, openExternal,
  accountNote = "Sign in to sync across devices, or keep conversations on this computer. Anonymous usage analytics can be turned off in Settings.",
  localLabel = "Continue without an account", signingInLabel = "Opening your browser…", accountExtra,
}: {
  auth: { signedIn: boolean; local?: boolean; userCode?: string | null; verificationUrl?: string | null } | null;
  stage: OnboardingState | "account" | "pending";
  busy: boolean;
  error?: string | null;
  onboardingError?: string | null;
  maximized: boolean;
  windowControls: boolean;
  productName?: string;
  accountNote?: string;
  localLabel?: string;
  signingInLabel?: string;
  accountExtra?: ReactNode;
  providerForm: ReactNode;
  signIn: () => void;
  cancel: () => void;
  onContinueLocally: () => void;
  onRetry: () => void;
  onConnectInstead: () => void;
  onBack: () => void;
  onSkip: () => void;
  openExternal: (url: string) => void;
}) {
  const reduced = useReducedMotion();
  const statusRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (stage === "pending" || stage === "error") statusRef.current?.querySelector("button")?.focus({ preventScroll: true });
  }, [stage]);

  return (
    <div className="login-screen onboarding-screen" data-maximized={maximized} data-stage={stage}>
      <header className="login-head" data-tauri-drag-region>
        <span className="onboarding-drag-space" data-tauri-drag-region />
        {windowControls && <WindowControls />}
      </header>

      <main className="onboarding-main">
        <div className="onboarding-content">
          <div className="onboarding-mark"><HookMark size={76} /></div>
          <h1 className="onboarding-title">Welcome to {productName}</h1>
          <p className="onboarding-subtitle">You&apos;re one step away.</p>
          <p className="onboarding-byok">Hook supports Bring Your Own Key (BYOK).</p>

          <div className="onboarding-body">
            <AnimatePresence initial={false} mode="wait">
              <motion.div
                key={stage}
                initial={{ opacity: 0, y: reduced ? 0 : 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: reduced ? 0 : -4 }}
                transition={{ duration: reduced ? 0 : 0.2, ease: [0.22, 1, 0.36, 1] }}
                onAnimationComplete={() => {
                  if (stage === "pending" || stage === "error") statusRef.current?.querySelector("button")?.focus({ preventScroll: true });
                }}
              >
                {stage === "account" ? (
                  <div className="onboarding-account">
                    <button type="button" className="btn btn-primary onboarding-primary" disabled={busy} onClick={() => void signIn()}>
                      {busy ? <LoaderCircle className="spin" size={17} /> : <LogIn size={17} />}
                      {busy ? signingInLabel : "Sign in with Google"}
                    </button>
                    <button type="button" className="btn onboarding-secondary" disabled={busy} onClick={() => void onContinueLocally()}>
                      {localLabel} <ArrowRight size={15} />
                    </button>
                    <p className="onboarding-note">{accountNote}</p>
                    {error ? <p className="onboarding-error" role="alert">{error}</p> : null}
                    {accountExtra}
                  </div>
                ) : stage === "pending" ? (
                  <div className="onboarding-status" ref={statusRef}>
                    <p className="onboarding-status-title">Finish signing in with Google in your browser.</p>
                    <p className="onboarding-note">Check that this code matches, then approve Hook.</p>
                    <code className="onboarding-code">{auth?.userCode ?? "—"}</code>
                    <p className="onboarding-waiting" role="status"><LoaderCircle className="spin" size={16} /> Waiting for approval</p>
                    {auth?.verificationUrl ? <button type="button" className="btn onboarding-secondary" onClick={() => void openExternal(auth.verificationUrl!)}><ExternalLink size={15} /> Open the page again</button> : null}
                    <button type="button" className="onboarding-back" onClick={() => void cancel()}>Cancel</button>
                    {error ? <p className="onboarding-error" role="alert">{error}</p> : null}
                  </div>
                ) : stage === "provider" ? (
                  <>
                    {providerForm}
                    <button type="button" className="onboarding-back onboarding-skip" onClick={onSkip}>Skip for now</button>
                  </>
                ) : stage === "error" ? (
                  <div className="onboarding-status" ref={statusRef}>
                    <p className="onboarding-error" role="alert">{onboardingError ?? "Could not load your providers. Please try again."}</p>
                    <button type="button" className="btn btn-primary onboarding-primary" onClick={() => void onRetry()}>Try again</button>
                    <button type="button" className="btn onboarding-secondary" onClick={onConnectInstead}>Connect a provider instead</button>
                    <button type="button" className="onboarding-back" onClick={onSkip}>Skip for now</button>
                    <button type="button" className="onboarding-back" onClick={onBack}>{auth?.signedIn ? "Sign out" : "Back"}</button>
                  </div>
                ) : (
                  <div className="onboarding-loading" role="status"><LoaderCircle className="spin" size={22} /><span>Getting things ready…</span></div>
                )}
              </motion.div>
            </AnimatePresence>
          </div>
        </div>
      </main>
    </div>
  );
}
