import { useEffect } from "react";

import { mobile } from "./api";
import { mobileAppearance } from "./mobileAppearance";

/** Keep web colors, iOS chrome and keyboard traits on the same palette. */
export function useMobileAppearance(signIn: boolean) {
  useEffect(() => {
    const root = document.documentElement;
    const update = () => {
      const theme = root.dataset.theme === "dark" ? "dark" : "light";
      const appearance = mobileAppearance(
        theme,
        signIn,
        getComputedStyle(root).getPropertyValue("--canvas"),
      );
      document
        .querySelector('meta[name="color-scheme"]')
        ?.setAttribute("content", appearance.colorScheme);
      if (appearance.themeColor)
        document
          .querySelector('meta[name="theme-color"]')
          ?.setAttribute("content", appearance.themeColor);
      void mobile
        .setStatusBarStyle(appearance.style, appearance.background)
        .catch((error) => {
          console.warn("Could not update the phone appearance", error);
        });
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(root, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    const onVisible = () => {
      if (document.visibilityState === "visible") update();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pageshow", update);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pageshow", update);
    };
  }, [signIn]);
}
