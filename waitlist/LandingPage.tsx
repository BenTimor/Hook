import { ArrowUp, ArrowUpRight, Plus, Search } from "lucide-react";
import { HookMark } from "@hook/ui";
import githubMark from "./github-mark.svg?no-inline";
import deepseek from "./model-icons/deepseek-color.svg?no-inline";
import { ModelRail } from "./ModelRail";
import { developmentPreview } from "./devMode";

function DeepSeekChip({ compact = false }: { compact?: boolean }) {
  return (
    <span className={compact ? "ui-model ui-model-compact" : "ui-model"}>
      <img src={deepseek} alt="" />
    </span>
  );
}

function Conversation({ compact = false }: { compact?: boolean }) {
  return (
    <div className={compact ? "ui-thread ui-thread-compact" : "ui-thread"}>
      <p className="ui-user">What is left on the Q1 board?</p>
      <div className="ui-answer">
        <p className="ui-answer-title">Two cards are still open.</p>
        <p><span aria-hidden="true">·</span> <em>Ship the pricing page</em> — in progress</p>
        <p><span aria-hidden="true">·</span> <em>Write the release notes</em> — not started</p>
        <p><em>Fix the invoice totals</em> is done.</p>
      </div>
      <div className="ui-exchange">
        <p className="ui-user ui-user-quiet">Anything blocking the release?</p>
        <p className="ui-reply">Just the pricing copy. I’ll draft it now.</p>
      </div>
    </div>
  );
}

function DesktopDevice() {
  return (
    <div className="device-pc">
      <div className="pc-frame">
        <div className="pc-screen">
          <div className="pc-bar">
            <span className="pc-dots"><i /><i /><i /></span>
            <span className="pc-title">What is left on the Q1 board?</span>
            <span className="pc-win">— □ ×</span>
          </div>
          <div className="pc-body">
            <aside className="pc-side">
              <div className="pc-brand"><HookMark /> Hook</div>
              <div className="pc-nav"><Plus /> New chat</div>
              <div className="pc-nav"><Search /> Search chats</div>
              <div className="pc-label">TODAY</div>
              <div className="pc-row pc-row-active">What is left on the Q1 board?</div>
              <div className="pc-row">Designing a glassmorphic side…</div>
              <div className="pc-row">Why does my CSS grid overflow?</div>
            </aside>
            <div className="pc-main">
              <Conversation />
              <div className="pc-composer">
                <DeepSeekChip />
                <span className="ui-hint">Ask anything…</span>
                <span className="ui-send"><ArrowUp /></span>
              </div>
            </div>
          </div>
        </div>
      </div>
      <span className="pc-neck" />
      <span className="pc-base" />
    </div>
  );
}

function PhoneDevice() {
  return (
    <div className="device-phone">
      <div className="phone-body">
        <div className="phone-screen">
          <span className="phone-notch" />
          <div className="phone-top">
            <HookMark />
            <span>Hook</span>
            <span className="phone-menu">···</span>
          </div>
          <Conversation compact />
          <div className="phone-composer">
            <DeepSeekChip compact />
            <span className="ui-hint">Ask anything…</span>
            <span className="ui-send"><ArrowUp /></span>
          </div>
        </div>
        <span className="phone-glare" />
      </div>
    </div>
  );
}

function SyncScene() {
  return (
    <figure className="sync-scene">
      <figcaption className="sync-title">In your home and in your pocket.</figcaption>
      <div className="sync-stage">
        <span className="sync-halo" aria-hidden="true" />
        <span className="sync-ring" aria-hidden="true" />
        <div className="sync-devices" aria-hidden="true">
          <DesktopDevice />
          <PhoneDevice />
        </div>
      </div>
    </figure>
  );
}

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
