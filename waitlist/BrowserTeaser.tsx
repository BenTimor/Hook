import { useEffect, useRef, useState } from "react";
import { HookMark } from "@hook/ui";
import { ArrowLeft, ArrowRight, Check, Globe, PanelRight, TextCursor } from "lucide-react";
import { useInView } from "motion/react";
import { browser } from "./publicContent";

export function BrowserTeaser({ visible }: { visible: boolean }) {
  const preview = useRef<HTMLElement>(null);
  const inView = useInView(preview, { amount: 0.55 });
  const [ready, setReady] = useState(false);

  useEffect(() => setReady(true), []);

  return (
    <section id="browser" className="home-product home-browser" aria-labelledby="browser-title">
      <div className="home-browser-inner">
        <div className="landing-intro">
          <p className="home-product-name">{browser.name} <span className="home-soon">Soon</span></p>
          <h2 id="browser-title" className="home-product-title">An AI browser that works alongside you.</h2>
          <p className="landing-description">{browser.description}</p>
        </div>
        <figure ref={preview} className="browser-teaser" data-motion={ready || undefined}
          data-playing={visible && inView}
          aria-label="Example: select a bag’s dimensions and ask Hook to compare them with the carry-on limit in a second tab.">
          <div aria-hidden="true">
            <div className="browser-teaser-tabs">
              <span data-active><Globe size={13} /> Bag details</span>
              <span className="browser-teaser-source-tab"><Globe size={13} /> Carry-on rules</span>
            </div>
            <div className="browser-teaser-toolbar">
              <ArrowLeft size={15} />
              <ArrowRight size={15} />
              <span>Travel gear / Cabin bags</span>
              <PanelRight size={17} className="browser-teaser-toggle" />
            </div>
            <div className="browser-teaser-content">
              <div className="browser-teaser-article">
                <strong>The Weekender</strong>
                <p>Dimensions</p>
                <span className="browser-teaser-selection">
                  <mark>54 × 35 × 21 cm</mark>
                  <TextCursor size={15} className="browser-teaser-cursor" />
                  <span className="browser-teaser-action"><HookMark size={15} /> Ask Hook</span>
                </span>
              </div>
              <div className="browser-teaser-panel">
                <span className="browser-teaser-assistant"><HookMark size={22} /> Ask Hook</span>
                <p className="browser-teaser-question">Does this fit the carry-on limit?</p>
                <div className="browser-teaser-answer">
                  <p><Check size={14} /> <strong>Yes, it fits.</strong></p>
                  <dl>
                    <div><dt>Bag</dt><dd>54 × 35 × 21 cm</dd></div>
                    <div><dt>Limit</dt><dd>55 × 40 × 23 cm</dd></div>
                  </dl>
                </div>
              </div>
            </div>
          </div>
        </figure>
      </div>
    </section>
  );
}
