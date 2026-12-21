import { Apple, Play } from "lucide-react";
import { PublicSitePage } from "./PublicSitePage";
import { SyncScene } from "./SyncScene";
import { mobile } from "./publicContent";

export function MobilePage() {
  return (
    <PublicSitePage current="mobile">
      {({ error }) => <MobileShowcase standalone error={error} />}
    </PublicSitePage>
  );
}

export function MobileShowcase({ standalone = false, error }: { standalone?: boolean; error?: string }) {
  const Heading = standalone ? "h1" : "h2";
  return (
    <section id="mobile" className={standalone ? "landing-hero mobile-hero" : "home-product home-mobile"} aria-labelledby="mobile-title">
      <div className="landing-intro">
        {!standalone && <p className="home-product-name">{mobile.title}</p>}
        <Heading id="mobile-title" className={standalone ? undefined : "home-product-title"}>
          Start it here. <em>Finish it anywhere.</em>
        </Heading>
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
      <SyncScene compact={!standalone} />
    </section>
  );
}
