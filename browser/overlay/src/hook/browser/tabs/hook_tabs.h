// Hook Browser: the live tab list.
//
// Step 1 of docs/browser-poc-plan.md. It reads what the browser has open, using
// BrowserWindowInterface (the interface //chrome/browser is meant to depend on)
// rather than any concrete Browser, so the overlay stays a leaf of the
// dependency graph instead of a cycle in it.
//
// Every tab has a short stable id (`t1`, `t2`, …) from one process-wide
// counter. It stays with the tab for the tab's whole life, including a hidden
// tab moved into a visible strip, and is never reused: opening, closing or
// reordering other tabs cannot change it. The strip position (`index`) is kept
// only for people reading the window; the agent names the id everywhere.
//
// Read-only on purpose. The chat agent reads a tab's text (`hook_page.h`), never
// its pixels or its form state, and nothing here mutates a tab.

#ifndef HOOK_BROWSER_TABS_HOOK_TABS_H_
#define HOOK_BROWSER_TABS_HOOK_TABS_H_

#include <string>
#include <vector>

namespace content {
class WebContents;
}  // namespace content

namespace hook {

// One row of the live tab list, in tabstrip order.
struct HookTab {
  /// Position in the strip, zero based, counted across every window. For
  /// display only; never used to name a tab to an agent.
  int index = 0;
  /// Short stable id (`t1`, `t2`, …), for the life of the tab.
  std::string id;
  /// Which window, from one.
  int window = 0;
  bool active = false;
  std::string title;
  std::string url;
  std::string domain;
};

// Every tab of every browser window, in window creation order.
std::vector<HookTab> ReadAllTabs();

// The visible tab with this stable id, or null when it is not in a strip.
content::WebContents* FindTabById(const std::string& id);

// The stable id of the tab holding `contents`, or empty when it is not a tab.
// A hidden tab registered below keeps the id when it is later shown.
std::string TabIdFor(const content::WebContents* contents);

// Gives a hidden WebContents its id before it enters any visible tab strip.
// The browser service owns the WebContents and calls Forget when it closes it.
std::string RegisterHiddenContents(const content::WebContents* contents);
void ForgetHiddenContents(const content::WebContents* contents);

// The selected tab of the window that hosts `anchor` — what "this page" means
// to a message sent from that window's dock. Null when the window is gone.
content::WebContents* ActiveTabIn(const content::WebContents* anchor);

// The selected tab of the most recently active window, for work that has no
// anchor (a page read asked for by another machine).
content::WebContents* ActiveTab();

}  // namespace hook

#endif  // HOOK_BROWSER_TABS_HOOK_TABS_H_
