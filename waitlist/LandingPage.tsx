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
              <img
                className="local-start-mark"
                src={githubMark}
                width="30"
                height="30"
                alt=""
              />
              <span className="local-start-text">
                <span className="local-start-lead">We are</span>
                <span className="local-start-main">Open Source</span>
              </span>
            </a>
          </div>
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
