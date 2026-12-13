import { StrictMode } from "react";
import { createRoot, hydrateRoot } from "react-dom/client";
import { AuthorizePage } from "./Authorize";
import { initMetaPixel, trackSignupLead } from "./metaPixel";
import { Waitlist } from "./Waitlist";
import { WorkspacePage } from "./WorkspacePage";

initMetaPixel();
trackSignupLead();

const root = document.getElementById("root")!;
const authorize = /^\/authorize(?:\.html)?\/?$/.test(location.pathname);
const workspace = /^\/workspace(?:\.html)?\/?$/.test(location.pathname);
const app = (
  <StrictMode>
    {authorize ? <AuthorizePage /> : workspace ? <WorkspacePage /> : <Waitlist />}
  </StrictMode>
);
if (root.hasChildNodes()) hydrateRoot(root, app);
else createRoot(root).render(app);
