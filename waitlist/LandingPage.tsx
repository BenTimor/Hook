import { ArrowUpRight } from "lucide-react";
import githubMark from "./github-mark.svg?no-inline";
import { ModelRail } from "./ModelRail";
import { SyncScene } from "./SyncScene";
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
      <section className="landing-hero" aria-labelledby="landing-title">
        <div className="landing-intro">
          <h1 id="landing-title">
            Start it here.
            <em>Finish it anywhere.</em>
          </h1>
          <div className="landing-actions">
            <button
              className="account-start"
              onClick={onSignup}
              disabled={checking || busy}
              aria-busy={checking || busy}
            >
              <span>{busy ? "Opening Google…" : "Hook Me In"}</span>
              <ArrowUpRight size={17} aria-hidden="true" />
            </button>
            <a
              className="local-start"
              href="https://github.com/BenTimor/Hook#quick-start"
            >
              <img src={githubMark} width="17" height="17" alt="" />
              Build from source
            </a>
          </div>
          <p className="landing-sync">
            <span className="sync-trail" aria-hidden="true">
              <span className="sync-trail-rail">
                <span className="sync-trail-dot" />
              </span>
            </span>
            <span>Synced the moment you sign in — or keep it all on this machine.</span>
          </p>
          {error ? (
            <p className="signup-error" role="alert">{error}</p>
          ) : (
            <p className="landing-note">
              {developmentPreview
                ? "Local preview · Google sign-in skipped"
                : "Open source · free on desktop · no account needed to start"}
            </p>
          )}
        </div>
        <SyncScene />
      </section>
      <ModelRail visible={visible} />
    </>
  );
}
