import { ArrowUpRight } from "lucide-react";
import { PublicSitePage } from "./PublicSitePage";
import { WorkspaceGallery } from "./WorkspaceGallery";
import { workspace, workspaceWeb } from "./publicContent";

export function WorkspacePage() {
  return (
    <PublicSitePage current="workspace">
      {({ error }) => (
        <section className="landing-hero workspace-hero" aria-labelledby="workspace-title">
          <div className="landing-intro">
            <h1 id="workspace-title">Your projects.{" "}<em>One workspace.</em></h1>
            <p className="landing-description">{workspace.description}</p>
            <div className="landing-actions">
              <a className="account-start" href={workspace.storeApp}>
                Download Workspace <ArrowUpRight size={17} aria-hidden="true" />
              </a>
              <a className="local-start" href={workspaceWeb}>Open in browser</a>
            </div>
            <p className="workspace-store-note">For Windows · <a href={workspace.storeWeb}>View in Microsoft Store</a></p>
            {error && <p className="signup-error" role="alert">{error}</p>}
          </div>
          <WorkspaceGallery />
        </section>
      )}
    </PublicSitePage>
  );
}
