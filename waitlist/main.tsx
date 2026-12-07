import { StrictMode } from "react";
import { createRoot, hydrateRoot } from "react-dom/client";
import "@fontsource-variable/inter/wght.css";
import { AuthorizePage } from "./Authorize";
import { initMetaPixel, trackSignupLead } from "./metaPixel";
import { Waitlist } from "./Waitlist";
import "./styles.css";
import "./onboarding.css";
import "./landing.css";

initMetaPixel();
trackSignupLead();

const root = document.getElementById("root")!;
const authorize = /^\/authorize(?:\.html)?\/?$/.test(location.pathname);
const app = (
  <StrictMode>
    {authorize ? <AuthorizePage /> : <Waitlist />}
  </StrictMode>
);
if (root.hasChildNodes()) hydrateRoot(root, app);
else createRoot(root).render(app);
