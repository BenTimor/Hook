import { Laptop, LogIn, Smartphone } from "lucide-react";
import githubMark from "./github-mark.svg?no-inline";
import { HookMark } from "@hook/ui";
import { HeroHeadline } from "./HeroHeadline";
import { developmentPreview } from "./devMode";

export function LandingPage({ visible, busy, checking, error, onSignup }: {
  visible: boolean;
  busy: boolean;
  checking: boolean;
  error: string;
  onSignup: () => void;
}) {
  return (
    <>
      <section className="landing-intro">
        <HeroHeadline visible={visible} />
        <p className="landing-lead">
          Bring your favorite model to the project you can’t stop thinking about.
          Chat and code in one open-source app on your computer.
        </p>
        <div className="landing-actions">
          <a className="local-start" href="https://github.com/BenTimor/Hook#quick-start">
            <img src={githubMark} width="17" height="17" alt="" /> Build from source
          </a>
          <button className="account-start" onClick={onSignup} disabled={checking || busy} aria-busy={checking || busy}>
            <LogIn size={17} aria-hidden="true" /> {busy ? "Opening Google…" : "Hook Me In"}
          </button>
        </div>
        {error ? (
          <p className="signup-error" role="alert">{error}</p>
        ) : (
          <>
            <p className="landing-note">No account needed on desktop. Bring your own model provider.</p>
            {developmentPreview && <p className="landing-note">Local preview · Google sign-in skipped</p>}
          </>
        )}
      </section>
      <section className="landing-sync" id="sync" aria-labelledby="sync-title">
        <div className="device-thread" aria-hidden="true">
          <Laptop /><span /><HookMark /><span /><Smartphone />
        </div>
        <div>
          <h2 id="sync-title">Pick up where you left off.</h2>
          <p>Start a chat at your desk. With sync enabled, your conversations and model settings follow you to your phone.</p>
        </div>
      </section>

    </>
  );
}
