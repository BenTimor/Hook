import { Apple, Play } from "lucide-react";
import { PublicSitePage } from "./PublicSitePage";
import { SyncScene } from "./SyncScene";
import { mobile } from "./publicContent";

export function MobilePage() {
  return (
    <PublicSitePage current="mobile">
      {({ error }) => (
        <section className="landing-hero mobile-hero" aria-labelledby="mobile-title">
          <div className="landing-intro">
            <h1 id="mobile-title">Start it here. <em>Finish it anywhere.</em></h1>
            <p className="landing-description">{mobile.description}</p>
            <div className="landing-actions mobile-stores">
              <button className="local-start" type="button" disabled>
                <Apple size={18} aria-hidden="true" /> App Store <span>Soon</span>
              </button>
              <button className="local-start" type="button" disabled>
                <Play size={17} aria-hidden="true" /> Google Play <span>Soon</span>
              </button>
            </div>
            {error && <p className="signup-error" role="alert">{error}</p>}
          </div>
          <SyncScene />
        </section>
      )}
    </PublicSitePage>
  );
}
