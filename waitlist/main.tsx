import { StrictMode } from "react";
import { createRoot, hydrateRoot } from "react-dom/client";
import { AuthorizePage } from "./Authorize";
import { initMetaPixel, trackSignupLead } from "./metaPixel";
import { PublicLanding, Waitlist } from "./Waitlist";
import { WorkspacePage } from "./WorkspacePage";
import { MobilePage } from "./MobilePage";
import { onboardingEnabled } from "./devMode";

initMetaPixel();
trackSignupLead();

const root = document.getElementById("root")!;
const authorize = /^\/authorize(?:\.html)?\/?$/.test(location.pathname);
const workspace = /^\/workspace(?:\.html)?\/?$/.test(location.pathname);
const mobile = /^\/mobile(?:\.html)?\/?$/.test(location.pathname);
const resumeChat = onboardingEnabled && location.pathname === "/" && new URLSearchParams(location.search).get("chat") === "continue";
const app = (
  <StrictMode>
    {authorize ? <AuthorizePage /> : workspace ? <WorkspacePage /> : mobile ? <MobilePage /> : resumeChat ? <PublicLanding /> : <Waitlist />}
  </StrictMode>
);
if (root.hasChildNodes() && !resumeChat) hydrateRoot(root, app);
else createRoot(root).render(app);
