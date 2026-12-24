import { Apple } from "lucide-react";
import { PublicSitePage } from "./PublicSitePage";
import { SyncScene } from "./SyncScene";
import { StoreLink } from "./StoreLink";
import { mobile, storeLinks } from "./publicContent";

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
          <StoreLink store="google" href={storeLinks.android} product="Hook for Android" />
          <button className="mobile-store-soon" type="button" disabled aria-label="Hook for iOS on the App Store is coming soon">
            <Apple size={28} strokeWidth={1.6} aria-hidden="true" />
            <span><small>Coming soon</small><strong>App Store</strong></span>
          </button>
        </div>
        {error && <p className="signup-error" role="alert">{error}</p>}
      </div>
      <SyncScene compact={!standalone} />
    </section>
  );
}
