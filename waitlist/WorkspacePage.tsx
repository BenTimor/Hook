import { ArrowUpRight } from "lucide-react";
import { WindowsDownload } from "./WindowsDownload";
import { PublicSitePage } from "./PublicSitePage";
import { WorkspaceGallery } from "./WorkspaceGallery";
import { workspace, workspaceInstallCommand, workspaceWeb } from "./publicContent";

export function WorkspacePage() {
  return (
    <PublicSitePage current="workspace">
      {({ error }) => <WorkspaceShowcase standalone error={error} />}
    </PublicSitePage>
  );
}

export function WorkspaceShowcase({ standalone = false, error }: { standalone?: boolean; error?: string }) {
  const Heading = standalone ? "h1" : "h2";
  return (
    <section id="workspace" className={standalone ? "landing-hero workspace-hero" : "home-product home-workspace"} aria-labelledby="workspace-title">
      <div className="landing-intro">
        {!standalone && <p className="home-product-name">{workspace.name}</p>}
        <Heading id="workspace-title" className={standalone ? undefined : "home-product-title"}>
          {standalone ? <>Your projects. <em>One workspace.</em></> : "Boards, docs, and roadmaps."}
        </Heading>
        <p className="landing-description">{workspace.description}</p>
        <div className="landing-actions">
          <a className="local-start" href={workspaceWeb}>
            Open Workspace <ArrowUpRight size={17} aria-hidden="true" />
          </a>
        </div>
        <WindowsDownload product="workspace" command={workspaceInstallCommand} />
        {error && <p className="signup-error" role="alert">{error}</p>}
      </div>
      <WorkspaceGallery lazy={!standalone} />
    </section>
  );
}
