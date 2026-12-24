// Hook Browser: the live tab list.

#include "hook/browser/tabs/hook_tabs.h"

#include <map>
#include <string>
#include <utility>

#include "base/no_destructor.h"
#include "base/strings/stringprintf.h"
#include "base/strings/utf_string_conversions.h"
#include "chrome/browser/ui/browser_window/public/browser_collection.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/global_browser_collection.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/web_contents.h"
#include "hook/browser/tabs/hook_page.h"
#include "url/gurl.h"

namespace hook {

namespace {

// Every window, in the order the user opened them.
std::vector<BrowserWindowInterface*> Windows() {
  std::vector<BrowserWindowInterface*> windows;
  GlobalBrowserCollection* browsers = GlobalBrowserCollection::GetInstance();
  if (!browsers) {
    return windows;
  }
  // ForEach, not GetBrowsers: the collection exposes iteration publicly and
  // keeps the ordering to itself.
  browsers->ForEach(
      [&windows](BrowserWindowInterface* browser) {
        if (browser) {
          windows.push_back(browser);
        }
        return true;
      },
      BrowserCollection::Order::kCreation);
  return windows;
}

// The window whose tabstrip `web_contents` belongs to, or null.
BrowserWindowInterface* FindWindow(const content::WebContents* web_contents) {
  GlobalBrowserCollection* browsers = GlobalBrowserCollection::GetInstance();
  return browsers ? browsers->FindBrowserWithTab(web_contents) : nullptr;
}

// One short id per tab, from one monotonic counter. Visible tabs are mapped
// by their TabInterface handle (which survives a discarded WebContents swap);
// hidden WebContents are mapped by pointer until they enter a strip. The
// counter never goes back, so a closed tab's id is never handed out again.
struct TabIdRegistry {
  int next_id = 0;
  std::map<int32_t, std::string> visible_ids;
  std::map<const content::WebContents*, std::string> hidden_ids;
};

TabIdRegistry& Ids() {
  static base::NoDestructor<TabIdRegistry> ids;
  return *ids;
}

std::string NextId() {
  TabIdRegistry& ids = Ids();
  return base::StringPrintf("t%d", ++ids.next_id);
}

std::string VisibleTabId(const tabs::TabInterface* tab,
                         const content::WebContents* contents) {
  TabIdRegistry& ids = Ids();
  if (!tab) {
    auto hidden = ids.hidden_ids.find(contents);
    return hidden != ids.hidden_ids.end() ? hidden->second : std::string();
  }
  const int32_t handle = tab->GetHandle().raw_value();
  auto known = ids.visible_ids.find(handle);
  if (known != ids.visible_ids.end()) {
    return known->second;
  }
  std::string id;
  auto hidden = ids.hidden_ids.find(contents);
  if (hidden != ids.hidden_ids.end()) {
    id = hidden->second;
    ids.hidden_ids.erase(hidden);
  } else {
    id = NextId();
  }
  ids.visible_ids.emplace(handle, id);
  return id;
}

}  // namespace

std::vector<HookTab> ReadAllTabs() {
  std::vector<HookTab> rows;
  int position = 0;
  const std::vector<BrowserWindowInterface*> windows = Windows();
  for (size_t w = 0; w < windows.size(); ++w) {
    const TabStripModel* model = windows[w]->GetTabStripModel();
    if (!model) {
      continue;
    }
    const int active_index = model->active_index();
    for (int i = 0; i < model->count(); ++i) {
      content::WebContents* contents = model->GetWebContentsAt(i);
      tabs::TabInterface* tab = model->GetTabAtIndex(i);
      if (!contents || !tab) {
        continue;
      }
      const GURL& url = contents->GetLastCommittedURL();
      HookTab row;
      row.index = position++;
      row.id = VisibleTabId(tab, contents);
      row.window = static_cast<int>(w) + 1;
      row.active = (i == active_index);
      row.title = base::UTF16ToUTF8(contents->GetTitle());
      row.url = PageUrl(url);
      row.domain = std::string(url.host());
      rows.push_back(std::move(row));
    }
  }
  return rows;
}

content::WebContents* FindTabById(const std::string& id) {
  if (id.empty()) {
    return nullptr;
  }
  for (BrowserWindowInterface* browser : Windows()) {
    const TabStripModel* model = browser->GetTabStripModel();
    if (!model) {
      continue;
    }
    for (int i = 0; i < model->count(); ++i) {
      tabs::TabInterface* tab = model->GetTabAtIndex(i);
      content::WebContents* contents = model->GetWebContentsAt(i);
      if (tab && contents && VisibleTabId(tab, contents) == id) {
        return contents;
      }
    }
  }
  return nullptr;
}

std::string TabIdFor(const content::WebContents* contents) {
  if (!contents) {
    return std::string();
  }
  const tabs::TabInterface* tab = tabs::TabInterface::MaybeGetFromContents(contents);
  return VisibleTabId(tab, contents);
}

std::string RegisterHiddenContents(const content::WebContents* contents) {
  if (!contents) {
    return std::string();
  }
  TabIdRegistry& ids = Ids();
  auto known = ids.hidden_ids.find(contents);
  if (known != ids.hidden_ids.end()) {
    return known->second;
  }
  std::string id = NextId();
  ids.hidden_ids.emplace(contents, id);
  return id;
}

void ForgetHiddenContents(const content::WebContents* contents) {
  Ids().hidden_ids.erase(contents);
}

content::WebContents* ActiveTabIn(const content::WebContents* anchor) {
  BrowserWindowInterface* browser = anchor ? FindWindow(anchor) : nullptr;
  if (!browser) {
    return nullptr;
  }
  const TabStripModel* model = browser->GetTabStripModel();
  return model ? model->GetActiveWebContents() : nullptr;
}

content::WebContents* ActiveTab() {
  if (GlobalBrowserCollection* browsers =
          GlobalBrowserCollection::GetInstance()) {
    if (BrowserWindowInterface* browser = browsers->GetActiveBrowser()) {
      if (const TabStripModel* model = browser->GetTabStripModel()) {
        if (content::WebContents* tab = model->GetActiveWebContents()) {
          return tab;
        }
      }
    }
  }
  // No window is focused: the last one drawn still has a selected tab, and a
  // background read should use it rather than report nothing.
  const std::vector<BrowserWindowInterface*> windows = Windows();
  if (windows.empty()) {
    return nullptr;
  }
  const TabStripModel* model = windows.back()->GetTabStripModel();
  return model ? model->GetActiveWebContents() : nullptr;
}

}  // namespace hook
