// Hook Browser: the one place our chrome:// host is named.
//
// Upstream's chrome/common/webui_url_constants.h is deliberately not patched:
// a host constant is not a registration list, and an overlay file costs
// nothing to rebase.

#ifndef HOOK_COMMON_HOOK_URL_CONSTANTS_H_
#define HOOK_COMMON_HOOK_URL_CONSTANTS_H_

#include "url/gurl.h"

namespace hook {

// chrome://hook
inline constexpr char kHookHost[] = "hook";

// The page itself, which is also where a signed-out navigation lands
// (hook_sign_in_throttle.cc) and where the browser opens at first run.
inline constexpr char kHookURL[] = "chrome://hook/";

// The new tab page. `chrome/browser/ui/browser_tabstrip.cc` opens this instead of
// Chrome's own new tab (browser/patches/, "new tab page"), so Ctrl+T, the plus
// button and a first window all land here.
inline constexpr char kHookNewTabHost[] = "hook-newtab";
inline constexpr char kHookNewTabURL[] = "chrome://hook-newtab/";

// True for this fork's new tab page. Upstream's `search::IsNewTabOrigin` only
// knows chrome://newtab, so a place that asks whether a URL is "the NTP" (the
// omnibox taking the focus on a new tab, the omnibox not showing the URL of
// the page it is on) has to add this host itself.
inline bool IsHookNewTabURL(const GURL& url) {
  return url.is_valid() && url.SchemeIs("chrome") &&
         url.host() == kHookNewTabHost;
}

// The dock as a side panel. A separate host from chrome://hook because the side
// panel hosts a *top chrome* WebUI, and the same page should not be both.
inline constexpr char kHookPanelHost[] = "hook-panel";
inline constexpr char kHookPanelURL[] = "chrome://hook-panel/";

// Hook's Settings page, linked from the Hook entry in chrome://settings. It
// draws the shared Settings surfaces and reads the channel the dock reads.
inline constexpr char kHookSettingsHost[] = "hook-settings";
inline constexpr char kHookSettingsURL[] = "chrome://hook-settings/";

}  // namespace hook

#endif  // HOOK_COMMON_HOOK_URL_CONSTANTS_H_
