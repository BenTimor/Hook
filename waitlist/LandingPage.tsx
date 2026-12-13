import { ArrowUpRight } from "lucide-react";
import githubMark from "./github-mark.svg?no-inline";
import { ModelRail } from "./ModelRail";
import { SyncScene } from "./SyncScene";
import { microsoftStore, product, repository } from "./publicContent";

export function LandingPage({ visible, error }: {
  visible: boolean;
  error: string;
}) {
  return (
    <>
      <section className="landing-hero" aria-labelledby="landing-title">
        <div className="landing-intro">
          <h1 id="landing-title">
            Start it here.
            <em>Finish it anywhere.</em>
          </h1>
          <p className="landing-description">
            <strong>{product.byokLead}</strong>{" "}
            {product.intro}
          </p>
          <div className="landing-actions">
            <a
              className="account-start"
              href={microsoftStore}
              aria-label="Download Hook from Microsoft Store"
            >
              <span>Download</span>
              <ArrowUpRight size={17} aria-hidden="true" />
            </a>
            <a
              className="local-start"
              href={`${repository}#quick-start`}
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
              {product.desktopAccess}
            </p>
          )}
        </div>
        <SyncScene />
      </section>
      <ModelRail visible={visible} />
    </>
  );
}
