import { ArrowUpRight, MonitorDown } from "lucide-react";
import githubMark from "./github-mark.svg?no-inline";
import { ModelRail } from "./ModelRail";
import { LandingChat } from "./LandingChat";
import { WindowsDownload } from "./WindowsDownload";
import { MobileShowcase } from "./MobilePage";
import { WorkspaceShowcase } from "./WorkspacePage";
import { BrowserTeaser } from "./BrowserTeaser";
import { chatWeb, installCommand, product, repository } from "./publicContent";

export function LandingPage({ visible, error }: {
  visible: boolean;
  error: string;
}) {
  return (
    <>
      <section id="chat" className="home-hero" aria-labelledby="landing-title">
        <div className="home-hero-copy">
          <h1 id="landing-title">
            AI chat and coding{" "}
            <span>with your own models.</span>
          </h1>
          <p className="home-hero-description">{product.intro}</p>
          <div className="home-hero-actions">
            <a className="home-open-chat" href={chatWeb}>
              Open Chat <ArrowUpRight size={17} aria-hidden="true" />
            </a>
            <a className="home-source" href={repository}>
              <img src={githubMark} width="17" height="17" alt="" />
              View on GitHub
            </a>
          </div>
          {error && <p className="signup-error" role="alert">{error}</p>}
        </div>
        <div className="home-chat-stage">
          <LandingChat />
          <div className="home-install">
            <div className="home-install-heading">
              <p className="home-install-title"><MonitorDown size={15} aria-hidden="true" /> Get Hook for Windows</p>
              <p>{product.desktopAccess}</p>
            </div>
            <WindowsDownload product="chat" command={installCommand} />
          </div>
        </div>
        <ModelRail visible={visible} />
      </section>
      <MobileShowcase />
      <WorkspaceShowcase />
      <BrowserTeaser visible={visible} />
    </>
  );
}
