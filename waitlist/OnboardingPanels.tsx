import {
  ArrowLeft,
  ArrowRight,
  Check,
  LogOut,
  Store,
} from "lucide-react";
import { motion } from "motion/react";
import { HookMark } from "@hook/ui";
import { FloatingVisualStage } from "./FloatingVisualStage";
import { interests } from "./interests";
import type { Profile, StoreLink } from "./onboarding";

export function InterestsScreen({
  selected,
  busy,
  error,
  onToggle,
  onBack,
  onSkip,
  onNext,
}: {
  selected: string[];
  busy: boolean;
  error: string;
  onToggle: (id: string) => void;
  onBack: () => void;
  onSkip: () => void;
  onNext: () => void;
}) {
  return (
    <>
      <div className="interest-heading">
        <p className="step-label">A little about you</p>
        <h1 tabIndex={-1}>What would you love to create with Hook?</h1>
        <p className="screen-description">
          Pick anything that interests you. This just helps us get to know you —
          it won’t limit what you can do.
        </p>
      </div>
      <div
        className="interest-options"
        role="group"
        aria-label="Your interests"
      >
        {interests.map(({ id, label, Icon }) => (
          <motion.button
            key={id}
            type="button"
            className="interest-chip"
            aria-pressed={selected.includes(id)}
            disabled={busy}
            onClick={() => onToggle(id)}
            whileTap={{ scale: 0.975 }}
          >
            <Icon size={18} strokeWidth={1.6} aria-hidden="true" />
            <span>{label}</span>
            <span className="interest-check" aria-hidden="true">
              {selected.includes(id) && <Check size={12} strokeWidth={2.4} />}
            </span>
          </motion.button>
        ))}
      </div>
      <FloatingVisualStage selected={selected} />
      <div className="screen-actions interest-actions">
        {error && <p className="signup-error" role="alert">{error}</p>}
        <button className="text-button" onClick={onBack} disabled={busy}>
          <ArrowLeft size={16} aria-hidden="true" />
          Back
        </button>
        <span className="action-spacer" />
        <button className="text-button" onClick={onSkip} disabled={busy}>
          Skip
        </button>
        <button
          className="primary-button"
          disabled={busy || selected.length === 0}
          onClick={onNext}
        >
          {busy ? "Saving…" : "Finish"}
          <ArrowRight size={16} aria-hidden="true" />
        </button>
      </div>
    </>
  );
}

export function ConfirmationScreen({ onHome }: { onHome: () => void }) {
  return (
    <div className="confirmation-panel">
      <motion.div
        className="confirmation-mark"
        initial={{ scale: 0.85, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        transition={{ type: "spring", stiffness: 160, damping: 19 }}
      >
        <HookMark />
        <span>
          <Check size={14} aria-hidden="true" />
        </span>
      </motion.div>
      <p className="step-label">You’re on the list</p>
      <h1 tabIndex={-1}>Thanks for joining Hook.</h1>
      <p className="screen-description">
        We’ll email you when your account is ready. In the meantime, you can run Hook locally with your own model provider.
      </p>
      <button className="text-button" onClick={onHome}>
        <ArrowLeft size={16} aria-hidden="true" />
        Back to Hook
      </button>
    </div>
  );
}

/**
 * The screen an approved member sees instead of the waiting-list flow. Hook is
 * installed from the Microsoft Store here: the website never hands out an
 * installer, and the Store listing opens only for whitelisted accounts.
 */
export function ApprovedScreen({
  profile,
  store,
  signingOut,
  onSignOut,
}: {
  profile: Profile;
  store: StoreLink | null;
  signingOut: boolean;
  onSignOut: () => void;
}) {
  const name = profile.name?.trim().split(/\s+/)[0] || "you";
  return (
    <div className="confirmation-panel approved-panel">
      <motion.div
        className="confirmation-mark"
        initial={{ scale: 0.85, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        transition={{ type: "spring", stiffness: 160, damping: 19 }}
      >
        <HookMark />
        <span>
          <Check size={14} aria-hidden="true" />
        </span>
      </motion.div>
      <p className="step-label">You’re approved</p>
      <h1 tabIndex={-1}>Welcome in, {name}.</h1>
      <p className="screen-description">
        Get Hook from the Microsoft Store, then sign in with{" "}
        <strong>{profile.email}</strong>. The app will ask Google to confirm
        it’s you, and the same account unlocks both chat and coding agents.
      </p>

      {store ? (
        <>
          <a className="primary-button store-button" href={store.url}>
            <Store size={17} strokeWidth={1.9} aria-hidden="true" />
            Get Hook from Microsoft Store
          </a>
          <p className="store-meta">Opens the Microsoft Store app on this PC.</p>
        </>
      ) : (
        <button className="primary-button" disabled>
          The Store listing is being prepared
        </button>
      )}
      <p className="store-note">
        Hook installs and updates through the Store — no installer to download,
        nothing to keep up to date by hand.
      </p>

      <div className="approved-account">
        <span>
          Signed in as <strong>{profile.email}</strong>
        </span>
        <button
          className="text-button"
          onClick={onSignOut}
          disabled={signingOut}
        >
          {signingOut ? (
            "Signing out…"
          ) : (
            <>
              <LogOut size={15} strokeWidth={1.9} aria-hidden="true" />
              Sign out
            </>
          )}
        </button>
      </div>
    </div>
  );
}
