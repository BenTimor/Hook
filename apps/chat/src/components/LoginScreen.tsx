import { useEffect, useRef } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { ArrowRight, ExternalLink, LoaderCircle, LogIn } from "lucide-react";
import { ModelProviders } from "@hook/chat";
import { HookMark, WindowControls } from "@hook/ui";

import { api, openExternal } from "../lib/bridge";
import { isMac } from "../lib/utils";
import { useChatStore } from "../store/useChatStore";
import "./onboarding.css";

/** One welcome surface: account choice, device approval and provider setup share its body.
 * Local conversations stay on this computer; anonymous analytics has its own opt-out. */
export function LoginScreen({ maximized }: { maximized: boolean }) {
  const auth = useChatStore((s) => s.auth);
  const busy = useChatStore((s) => s.authBusy);
  const error = useChatStore((s) => s.authError);
  const onboarding = useChatStore((s) => s.onboarding);
  const onboardingError = useChatStore((s) => s.onboardingError);
  const signIn = useChatStore((s) => s.signIn);
  const cancel = useChatStore((s) => s.cancelSignIn);
  const signOut = useChatStore((s) => s.signOut);
  const useLocally = useChatStore((s) => s.useLocally);
  const prepare = useChatStore((s) => s.prepareOnboarding);
  const saveProvider = useChatStore((s) => s.saveProvider);
  const finish = useChatStore((s) => s.finishOnboarding);
  const reduced = useReducedMotion();
  const statusRef = useRef<HTMLDivElement>(null);
  const active = Boolean(auth?.signedIn || auth?.local);
  const stage = !auth ? "loading" : active ? onboarding : auth.state === "pending" ? "pending" : "account";

  useEffect(() => {
    if (stage === "pending" || stage === "error") statusRef.current?.querySelector("button")?.focus({ preventScroll: true });
  }, [stage]);

  return (
    <div className="login-screen onboarding-screen" data-maximized={maximized}>
      <header className="login-head" data-tauri-drag-region>
        <span className="onboarding-drag-space" data-tauri-drag-region />
        {!isMac && <WindowControls />}
      </header>

      <main className="onboarding-main">
        <div className="onboarding-content">
          <div className="onboarding-mark"><HookMark size={76} /></div>
          <h1 className="onboarding-title">Welcome to Hook</h1>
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
                      {busy ? "Opening your browser…" : "Sign in with Google"}
                    </button>
                    <button type="button" className="btn onboarding-secondary" disabled={busy} onClick={() => void useLocally(true)}>
                      Continue without an account <ArrowRight size={15} />
                    </button>
                    <p className="onboarding-note">Sign in to sync across devices, or keep conversations on this computer. Anonymous usage analytics can be turned off in Settings.</p>
                    {error ? <p className="onboarding-error" role="alert">{error}</p> : null}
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
                  <ModelProviders
                    providers={[]}
                    description={null}
                    variant="onboarding"
                    discoverModels={api.customModels}
                    saveProvider={async (input) => {
                      await saveProvider(input);
                      await finish();
                    }}
                    deleteProvider={async () => {}}
                    backLabel={auth?.signedIn ? "Sign out" : "Back"}
                    onBack={() => { if (auth?.local) void useLocally(false); else void signOut(); }}
                  />
                ) : stage === "error" ? (
                  <div className="onboarding-status" ref={statusRef}>
                    <p className="onboarding-error" role="alert">{onboardingError ?? "Could not load your providers. Please try again."}</p>
                    <button type="button" className="btn btn-primary onboarding-primary" onClick={() => void prepare()}>Try again</button>
                    <button type="button" className="btn onboarding-secondary" onClick={() => useChatStore.setState({ onboarding: "provider", onboardingError: null })}>Connect a provider instead</button>
                    <button type="button" className="onboarding-back" onClick={() => { if (auth?.local) void useLocally(false); else void signOut(); }}>{auth?.signedIn ? "Sign out" : "Back"}</button>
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
