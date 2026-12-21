import { ArrowUpRight } from "lucide-react";
import { InstallCommand } from "./InstallCommand";
import { PublicSitePage } from "./PublicSitePage";
import { WorkspaceGallery } from "./WorkspaceGallery";
import { workspace, workspaceInstallCommand, workspaceWeb } from "./publicContent";

export function WorkspacePage() {
  return (
    <PublicSitePage current="workspace">
      {({ error }) => (
        <section className="landing-hero workspace-hero" aria-labelledby="workspace-title">
          <div className="landing-intro">
            <h1 id="workspace-title">Your projects.{" "}<em>One workspace.</em></h1>
            <p className="landing-description">{workspace.description}</p>
            <div className="landing-actions">
              <InstallCommand command={workspaceInstallCommand} />
              <a className="local-start" href={workspaceWeb}>
                Open in browser <ArrowUpRight size={17} aria-hidden="true" />
              </a>
            </div>
            {error && <p className="signup-error" role="alert">{error}</p>}
          </div>
          <WorkspaceGallery />
        </section>
      )}
    </PublicSitePage>
  );
}
