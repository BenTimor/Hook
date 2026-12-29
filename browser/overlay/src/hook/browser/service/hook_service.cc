// Hook Browser: the browser's side of the page-read queue.

#include "hook/browser/service/hook_service.h"

#include <map>
#include <memory>
#include <string>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/json/json_writer.h"
#include "base/strings/stringprintf.h"
#include "base/strings/utf_string_conversions.h"
#include "base/time/time.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_collection.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/global_browser_collection.h"
#include "chrome/browser/ui/tabs/tab_enums.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/web_contents.h"
#include "hook/browser/cdp/hook_cdp.h"
#include "hook/browser/channel/hook_channel.h"
#include "hook/browser/tabs/hook_page.h"
#include "hook/browser/tabs/hook_tabs.h"
#include "ui/base/base_window.h"
#include "ui/base/page_transition_types.h"

namespace hook {

namespace {

// Keyed on nothing but its address: one service per profile.
constexpr char kBrowserServiceKey[] = "hook.browser.service";

// How often to ask when Hook is not running at all, and how often after a
// failed poll. A browser is not a reason to spin.
constexpr base::TimeDelta kIdleRetry = base::Seconds(10);
constexpr base::TimeDelta kFirstRetry = base::Seconds(2);

// A tab whose page is frozen by a JavaScript dialog says which dialog blocks
// it, so the model sees it in browser.tabs instead of only timing out.
void AddDialogField(base::DictValue* row, content::WebContents* contents) {
  if (!contents) {
    return;
  }
  DialogInfo dialog = DescribeDialog(contents);
  if (!dialog.showing) {
    return;
  }
  base::DictValue field;
  field.Set("kind", dialog.kind);
  field.Set("message", dialog.message);
  row->Set("dialog", std::move(field));
}

// The sentence a tool gets when a tab's page is frozen by a JavaScript dialog.
// One tab's dialog must not silence the rest of the queue: the call is refused
// at once, naming the dialog and how to answer it.
std::string DialogSentence(const std::string& tab,
                           const std::string& kind,
                           const std::string& message) {
  const std::string said =
      message.empty() ? std::string() : " \"" + message + "\"";
  return "Tab " + tab + " has a JavaScript dialog open (" +
         (kind.empty() ? "dialog" : kind) + ")" + said +
         ". The page is frozen until it is answered: call browser.cdp with "
         "method Page.handleJavaScriptDialog and params {\"accept\": true} to "
         "accept it or {\"accept\": false} to dismiss it, or close the tab with "
         "browser.close.";
}

base::DictValue TabsAnswer(
    const std::map<std::string, std::unique_ptr<content::WebContents>>&
        hidden_tabs) {
  base::ListValue rows;
  for (const HookTab& tab : ReadAllTabs()) {
    base::DictValue row;
    // The stable short id the model passes back. The strip position is not
    // part of the agent's identity for a tab: it changes as tabs open and close.
    row.Set("id", tab.id);
    row.Set("window", tab.window);
    row.Set("title", tab.title);
    row.Set("url", tab.url);
    row.Set("active", tab.active);
    row.Set("hidden", false);
    AddDialogField(&row, FindTabById(tab.id));
    rows.Append(std::move(row));
  }
  for (const auto& entry : hidden_tabs) {
    content::WebContents* contents = entry.second.get();
    base::DictValue row;
    row.Set("id", entry.first);
    row.Set("window", 0);
    row.Set("title", base::UTF16ToUTF8(contents->GetTitle()));
    row.Set("url", PageUrl(contents->GetLastCommittedURL()));
    row.Set("domain", std::string(contents->GetLastCommittedURL().host()));
    row.Set("active", false);
    row.Set("hidden", true);
    AddDialogField(&row, contents);
    rows.Append(std::move(row));
  }

  base::DictValue answer;
  answer.Set("ok", true);
  answer.Set("tabs", std::move(rows));
  return answer;
}

BrowserWindowInterface* WindowForProfile(Profile* profile) {
  GlobalBrowserCollection* browsers = GlobalBrowserCollection::GetInstance();
  if (!browsers) {
    return nullptr;
  }
  BrowserWindowInterface* active = browsers->GetActiveBrowser();
  if (active && active->GetProfile() == profile) {
    return active;
  }
  BrowserWindowInterface* any = nullptr;
  browsers->ForEach(
      [&](BrowserWindowInterface* browser) {
        if (browser && browser->GetProfile() == profile && !any) {
          any = browser;
        }
        return true;
      },
      BrowserCollection::Order::kCreation);
  return any;
}

// The answer a host gets when the browser is running but no Hook page is open:
// the sandbox is a Worker, a Worker needs a document, and this is a browser with
// none of ours in it. It is a `no_page` answer rather than an error, because the
// host can fall back to its own sandbox and the model should not be told a
// script failed when it merely had nowhere to run.
base::DictValue NoPageAnswer() {
  base::DictValue answer;
  answer.Set("ok", false);
  answer.Set("no_page", true);
  answer.Set("error",
             "Hook has no page open in this browser to run a script. Open the "
             "Hook panel or a Hook tab and try again.");
  return answer;
}

}  // namespace

CodeRunnerDesk::CodeRunnerDesk() = default;
CodeRunnerDesk::~CodeRunnerDesk() = default;

void CodeRunnerDesk::Register(mojo::PendingRemote<mojom::CodeRunner> runner) {
  // The newest page wins, and a page that goes away leaves nothing bound: the
  // next run is answered "no page" instead of vanishing into a dead pipe.
  runner_.reset();
  runner_.Bind(std::move(runner));
}

bool CodeRunnerDesk::Run(const std::string& task_id,
                         const std::string& request) {
  // Bound first: `is_connected()` is documented for a bound Remote only, and on
  // one nobody ever registered it is not false in a release build — `runner_-`
  // dereferences a null proxy and the browser crashes instead of answering
  // "no page". This is a browser opened with no Hook page in it (a tab, the
  // panel closed) being handed a script to run.
  if (!runner_.is_bound()) {
    return false;
  }
  // Connected, not merely bound: a page that was navigated away leaves a bound
  // remote on a dead pipe, and a run sent there is one the host waits out.
  if (!runner_.is_connected()) {
    return false;
  }
  runner_->Run(task_id, request);
  return true;
}

// static
BrowserService* BrowserService::For(Profile* profile) {
  if (!profile) {
    return nullptr;
  }
  auto* existing = static_cast<BrowserService*>(
      profile->GetUserData(kBrowserServiceKey));
  if (existing) {
    return existing;
  }
  // Not make_unique: the constructor is private, and a factory template is not
  // a member.
  std::unique_ptr<BrowserService> owned(new BrowserService(profile));
  BrowserService* service = owned.get();
  profile->SetUserData(kBrowserServiceKey, std::move(owned));
  return service;
}

BrowserService::BrowserService(Profile* profile) : profile_(profile) {}

BrowserService::~BrowserService() {
  for (const auto& entry : hidden_tabs_) {
    ForgetHiddenContents(entry.second.get());
  }
  hidden_tabs_.clear();
}

content::WebContents* BrowserService::FindTab(const std::string& id) {
  auto hidden = hidden_tabs_.find(id);
  if (hidden != hidden_tabs_.end()) {
    return hidden->second.get();
  }
  return hook::FindTabById(id);
}

content::WebContents* BrowserService::FindTaskTab(const base::DictValue& task,
                                                  std::string* error) {
  const std::string* id = task.FindString("tab");
  if (!id || id->empty()) {
    *error = "No tab id was named. Call browser.tabs for the current ids.";
    return nullptr;
  }
  content::WebContents* contents = FindTab(*id);
  if (!contents) {
    *error = base::StringPrintf(
        "Tab %s is no longer open; it may have been closed. Call browser.tabs "
        "for a current tab id.",
        id->c_str());
  }
  return contents;
}

base::DictValue BrowserService::OpenHiddenTab(const std::string& url,
                                               std::string* error) {
  content::WebContents::CreateParams create(profile_);
  // Same profile, cookies and sessions; just outside every tab strip and never
  // selected, so it cannot take focus from what the person is doing.
  create.initially_hidden = true;
  std::unique_ptr<content::WebContents> contents =
      content::WebContents::Create(create);
  if (!contents) {
    *error = "The browser could not create a hidden tab.";
    return base::DictValue();
  }
  if (!url.empty()) {
    const GURL target(url);
    if (!target.is_valid()) {
      *error = "That is not a valid address: " + url;
      return base::DictValue();
    }
    contents->GetController().LoadURL(target, content::Referrer(),
                                      ui::PAGE_TRANSITION_TYPED, std::string());
  }
  const std::string id = RegisterHiddenContents(contents.get());
  base::DictValue row;
  row.Set("id", id);
  row.Set("title", base::UTF16ToUTF8(contents->GetTitle()));
  row.Set("url", PageUrl(contents->GetLastCommittedURL()));
  row.Set("hidden", true);
  row.Set("active", false);
  hidden_tabs_.emplace(id, std::move(contents));
  return row;
}

base::DictValue BrowserService::ShowHiddenTab(const std::string& id,
                                               std::string* error) {
  auto hidden = hidden_tabs_.find(id);
  if (hidden == hidden_tabs_.end()) {
    *error = base::StringPrintf(
        "Tab %s is not a hidden tab. browser.tabs lists the current tabs.",
        id.c_str());
    return base::DictValue();
  }
  BrowserWindowInterface* browser = WindowForProfile(profile_);
  TabStripModel* strip = browser ? browser->GetTabStripModel() : nullptr;
  if (!browser || !strip) {
    *error = "No visible browser window is open to show a hidden tab in.";
    return base::DictValue();
  }
  content::WebContents* raw = hidden->second.get();
  std::unique_ptr<content::WebContents> contents = std::move(hidden->second);
  hidden_tabs_.erase(hidden);
  strip->AddWebContents(std::move(contents), -1, ui::PAGE_TRANSITION_TYPED,
                        ADD_ACTIVE);
  // The same WebContents carries its id from the hidden registry into the
  // strip; this maps its new TabInterface handle to that id.
  TabIdFor(raw);
  if (ui::BaseWindow* window = browser->GetWindow()) {
    window->Show();
    window->Activate();
  }
  base::DictValue row;
  row.Set("id", id);
  row.Set("title", base::UTF16ToUTF8(raw->GetTitle()));
  row.Set("url", PageUrl(raw->GetLastCommittedURL()));
  row.Set("hidden", false);
  row.Set("active", true);
  return row;
}

bool BrowserService::CloseHiddenTab(const std::string& id) {
  auto hidden = hidden_tabs_.find(id);
  if (hidden == hidden_tabs_.end()) {
    return false;
  }
  ForgetHiddenContents(hidden->second.get());
  hidden_tabs_.erase(hidden);
  return true;
}

CodeRunnerDesk* BrowserService::code() {
  if (!code_) {
    code_ = std::make_unique<CodeRunnerDesk>();
  }
  return code_.get();
}

HookChannel* BrowserService::channel() {
  if (!channel_) {
    channel_ = std::make_unique<HookChannel>(profile_);
  }
  // A page that can reach a channel means a browser is in use; the queue should
  // be served from now on even if startup missed it (a profile created later).
  Start();
  return channel_.get();
}

void BrowserService::Start() {
  if (started_) {
    return;
  }
  started_ = true;
  // Not immediately: the browser is still finishing startup, and the host it
  // may want to start itself takes a moment to publish.
  Schedule(base::Seconds(1));
}

void BrowserService::Schedule(base::TimeDelta delay) {
  timer_.Start(FROM_HERE, delay,
               base::BindOnce(&BrowserService::Poll, weak_factory_.GetWeakPtr()));
}

void BrowserService::Poll() {
  if (polling_) {
    return;
  }
  polling_ = true;
  // A URLRequest that never calls back (a host that stopped answering mid
  // request, a socket that hangs) would otherwise leave `polling_` true for the
  // rest of the session, and the queue would silently stop being served. The
  // budget covers a poll that first waits for the browser's own host to start
  // (up to 20 s) and then the request's own timeout (30 s).
  watchdog_.Start(FROM_HERE, base::Seconds(60),
                  base::BindOnce(&BrowserService::Unstick,
                                 weak_factory_.GetWeakPtr()));
  // The route holds the request open for a few seconds when there is no work,
  // so an idle browser is one request per hold rather than a busy loop.
  channel()->Get(
      "/browser/tasks",
      base::BindOnce(&BrowserService::OnPoll, weak_factory_.GetWeakPtr()));
}

void BrowserService::Unstick() {
  polling_ = false;
  Schedule(base::Seconds(1));
}

void BrowserService::OnPoll(std::optional<base::DictValue> body,
                            const std::string& error) {
  polling_ = false;
  watchdog_.Stop();
  if (!body) {
    ++failures_;
    Schedule(failures_ < 3 ? kFirstRetry : kIdleRetry);
    return;
  }
  // A host that does not understand the route answers 404 (which the channel
  // still parses as JSON). That is an older Hook, and this browser must not
  // spin 5 times a second against it: back off and try again later, when the
  // app has been updated.
  if (body->FindBool("ok") != true) {
    ++failures_;
    Schedule(kIdleRetry);
    return;
  }
  failures_ = 0;
  const base::DictValue* task = body->FindDict("task");
  if (!task) {
    // Nothing to do: the hold already waited. Ask again at once, because the
    // next one also waits.
    Schedule(base::Milliseconds(200));
    return;
  }
  RunTask(*task);
  // Work found: there may be more behind it.
  Schedule(base::Milliseconds(50));
}

void BrowserService::RunTask(const base::DictValue& task) {
  const std::string* id = task.FindString("id");
  const std::string* op = task.FindString("op");
  if (!id || !op) {
    return;
  }

  if (*op == "tabs") {
    base::DictValue answer = TabsAnswer(hidden_tabs_);
    // The highlight is part of "what is on screen", and a tool asking about the
    // active tab should see it.
    content::WebContents* active = ActiveTab();
    if (!active) {
      Answer(*id, std::move(answer));
      return;
    }
    // A page frozen by a dialog cannot report a selection; the tab list is
    // still the answer, and its row says which dialog blocks the tab.
    if (DescribeDialog(active).showing) {
      Answer(*id, std::move(answer));
      return;
    }
    const std::string task_id = *id;
    base::WeakPtr<BrowserService> self = weak_factory_.GetWeakPtr();
    ReadSelection(active, base::BindOnce(
                              [](base::WeakPtr<BrowserService> service,
                                 std::string task_id, base::DictValue answer,
                                 const std::string& selection) {
                                answer.Set("selection", selection);
                                if (service) {
                                  service->Answer(task_id, std::move(answer));
                                }
                              },
                              self, task_id, std::move(answer)));
    return;
  }

  if (*op == "open_hidden") {
    const std::string* url = task.FindString("url");
    std::string error;
    base::DictValue row = OpenHiddenTab(url ? *url : std::string(), &error);
    base::DictValue answer;
    answer.Set("ok", error.empty());
    if (!error.empty()) {
      answer.Set("error", error);
    } else {
      answer.Set("result", std::move(row));
    }
    Answer(*id, std::move(answer));
    return;
  }

  if (*op == "show") {
    const std::string* tab = task.FindString("tab");
    std::string error;
    base::DictValue row =
        ShowHiddenTab(tab ? *tab : std::string(), &error);
    base::DictValue answer;
    answer.Set("ok", error.empty());
    if (!error.empty()) {
      answer.Set("error", error);
    } else {
      answer.Set("result", std::move(row));
    }
    Answer(*id, std::move(answer));
    return;
  }

  if (*op == "close_hidden") {
    const std::string* tab = task.FindString("tab");
    base::DictValue answer;
    if (tab && CloseHiddenTab(*tab)) {
      answer.Set("ok", true);
      base::DictValue result;
      result.Set("closed", *tab);
      answer.Set("result", std::move(result));
    } else {
      answer.Set("ok", false);
      answer.Set("not_hidden", true);
    }
    Answer(*id, std::move(answer));
    return;
  }

  if (*op == "read") {
    std::string error;
    content::WebContents* contents = FindTaskTab(task, &error);
    if (!contents) {
      base::DictValue answer;
      answer.Set("ok", false);
      answer.Set("error", error);
      Answer(*id, std::move(answer));
      return;
    }
    const std::string* tab_name = task.FindString("tab");
    if (const DialogInfo dialog = DescribeDialog(contents); dialog.showing) {
      base::DictValue answer;
      answer.Set("ok", false);
      answer.Set("error", DialogSentence(tab_name ? *tab_name : std::string(),
                                         dialog.kind, dialog.message));
      Answer(*id, std::move(answer));
      return;
    }
    const std::string task_id = *id;
    base::WeakPtr<BrowserService> self = weak_factory_.GetWeakPtr();
    ReadPage(contents,
             base::BindOnce(
                 [](base::WeakPtr<BrowserService> service,
                    std::string task_id, PageRead page) {
                   base::DictValue answer;
                   answer.Set("ok", page.ok);
                   if (!page.ok) {
                     answer.Set("error", page.error);
                   } else {
                     answer.Set("title", page.title);
                     answer.Set("url", page.url);
                     answer.Set("text", page.text);
                     answer.Set("headings", std::move(page.headings));
                     answer.Set("truncated", page.truncated);
                   }
                   if (service) {
                     service->Answer(task_id, std::move(answer));
                   }
                 },
                 self, task_id));
    return;
  }

  if (*op == "cdp") {
    std::string error;
    content::WebContents* contents = FindTaskTab(task, &error);
    if (!contents) {
      base::DictValue answer;
      answer.Set("ok", false);
      answer.Set("error", error);
      Answer(*id, std::move(answer));
      return;
    }
    const std::string* method = task.FindString("method");
    if (!method || method->empty()) {
      base::DictValue answer;
      answer.Set("ok", false);
      answer.Set("error", "The request did not name a protocol method.");
      Answer(*id, std::move(answer));
      return;
    }
    const std::string* tab_name = task.FindString("tab");
    const std::string tab = tab_name ? *tab_name : std::string();
    const base::DictValue* given = task.FindDict("params");

    if (*method == "Page.handleJavaScriptDialog") {
      // Answer the dialog through the manager that showed it. A per-command
      // DevTools session is not attached when the dialog opens, so the Page
      // domain never learned about it and the protocol's own handler answered
      // "No dialog is showing" for the dialog on screen (patch 0032 makes the
      // tab-modal manager remember its message; the app-modal queue already
      // knows beforeunload). Everything else about the protocol stays the
      // same: accept is required, promptText overrides a prompt.
      base::DictValue answer;
      std::optional<bool> accept = given ? given->FindBool("accept")
                                         : std::optional<bool>();
      if (!accept) {
        answer.Set("ok", false);
        answer.Set("error",
                   "Page.handleJavaScriptDialog needs accept: true or false "
                   "in params.");
        Answer(*id, std::move(answer));
        return;
      }
      std::u16string prompt;
      const std::u16string* prompt_override = nullptr;
      if (given) {
        if (const std::string* text = given->FindString("promptText")) {
          prompt = base::UTF8ToUTF16(*text);
          prompt_override = &prompt;
        }
      }
      std::string why;
      if (AnswerDialog(contents, *accept, prompt_override, &why)) {
        base::DictValue result;
        answer.Set("ok", true);
        answer.Set("result", std::move(result));
      } else {
        const DialogInfo dialog = DescribeDialog(contents);
        answer.Set("ok", false);
        answer.Set(
            "error",
            dialog.showing ? DialogSentence(tab, dialog.kind, dialog.message)
                           : why);
      }
      Answer(*id, std::move(answer));
      return;
    }

    if (const DialogInfo dialog = DescribeDialog(contents); dialog.showing) {
      // Only commands the browser process answers without the frozen renderer
      // go through: Page.close is how a wedged tab is closed, and the strip's
      // Target/Browser calls keep working. Anything else would wait on a page
      // that cannot answer, so it is refused at once with the dialog named.
      const bool browser_side =
          *method == "Page.close" || *method == "Page.bringToFront" ||
          method->rfind("Target.", 0) == 0 ||
          method->rfind("Browser.", 0) == 0;
      if (!browser_side) {
        base::DictValue answer;
        answer.Set("ok", false);
        answer.Set("error",
                   DialogSentence(tab, dialog.kind, dialog.message));
        Answer(*id, std::move(answer));
        return;
      }
    }

    base::DictValue params;
    if (given) {
      params = given->Clone();
    }
    const std::string task_id = *id;
    base::WeakPtr<BrowserService> self = weak_factory_.GetWeakPtr();
    // Registered before the command starts: a dialog that opens while it is
    // waiting for the page cancels it with the dialog's name, instead of
    // holding the call until CDP_WAIT runs out.
    pending_cdp_[task_id] = PendingCdp{tab, *method, CdpCancel()};
    CdpCancel cancel = SendCdpCommand(
        contents, *method, std::move(params),
        base::BindOnce(
            [](base::WeakPtr<BrowserService> service, std::string task_id,
               CdpReply reply) {
              if (service) {
                service->pending_cdp_.erase(task_id);
                service->StopDialogWatchIfIdle();
              }
              base::DictValue answer;
              answer.Set("ok", reply.ok);
              if (reply.ok) {
                answer.Set("result", std::move(reply.result));
              } else {
                answer.Set("error", reply.error);
              }
              if (service) {
                service->Answer(task_id, std::move(answer));
              }
            },
            self, task_id));
    auto pending = pending_cdp_.find(task_id);
    if (pending != pending_cdp_.end()) {
      pending->second.cancel = std::move(cancel);
      if (!dialog_timer_.IsRunning()) {
        // Watch the tab while the command waits: one timer for every command
        // in flight, stopped as soon as the last one is answered.
        dialog_timer_.Start(
            FROM_HERE, base::Milliseconds(250),
            base::BindRepeating(&BrowserService::CheckPendingDialogs,
                                base::Unretained(this)));
      }
    }
    return;
  }

  if (*op == "upload") {
    std::string error;
    content::WebContents* contents = FindTaskTab(task, &error);
    if (!contents) {
      base::DictValue answer;
      answer.Set("ok", false);
      answer.Set("error", error);
      Answer(*id, std::move(answer));
      return;
    }
    if (const DialogInfo dialog = DescribeDialog(contents); dialog.showing) {
      const std::string* tab_name = task.FindString("tab");
      base::DictValue answer;
      answer.Set("ok", false);
      answer.Set("error", DialogSentence(tab_name ? *tab_name : std::string(),
                                         dialog.kind, dialog.message));
      Answer(*id, std::move(answer));
      return;
    }
    const std::string* ref = task.FindString("ref");
    const std::string* selector = task.FindString("selector");
    if ((!ref && !selector) || (ref && selector)) {
      base::DictValue answer;
      answer.Set("ok", false);
      answer.Set("error", "Name the file input by one ref or one selector.");
      Answer(*id, std::move(answer));
      return;
    }
    const base::ListValue* raw_files = task.FindList("files");
    std::vector<std::string> files;
    if (raw_files) {
      for (const base::Value& item : *raw_files) {
        if (const std::string* path = item.GetIfString()) {
          files.push_back(*path);
        }
      }
    }
    if (files.empty()) {
      base::DictValue answer;
      answer.Set("ok", false);
      answer.Set("error", "Pass at least one file path to upload.");
      Answer(*id, std::move(answer));
      return;
    }
    const std::string task_id = *id;
    base::WeakPtr<BrowserService> self = weak_factory_.GetWeakPtr();
    SendUploadCommand(
        contents, selector != nullptr, ref ? *ref : *selector,
        std::move(files),
        base::BindOnce(
            [](base::WeakPtr<BrowserService> service, std::string task_id,
               CdpReply reply) {
              base::DictValue answer;
              answer.Set("ok", reply.ok);
              if (reply.ok) {
                answer.Set("result", std::move(reply.result));
              } else {
                answer.Set("error", reply.error);
              }
              if (service) {
                service->Answer(task_id, std::move(answer));
              }
            },
            self, task_id));
    return;
  }

  if (*op == "run") {
    // A script the host queued for this browser. The page runs it, because the
    // sandbox is a Worker and a Worker needs a document; the answer arrives
    // later, through `PageHandler::FinishRun`, on the same task id.
    const base::DictValue* request = task.FindDict("request");
    std::string text;
    if (!request || !base::JSONWriter::Write(*request, &text)) {
      base::DictValue answer;
      answer.Set("ok", false);
      answer.Set("error", "The run carried no request.");
      Answer(*id, std::move(answer));
      return;
    }
    if (!code()->Run(*id, text)) {
      Answer(*id, NoPageAnswer());
    }
    return;
  }

  base::DictValue answer;
  answer.Set("ok", false);
  answer.Set("error", "The browser does not know that request.");
  Answer(*id, std::move(answer));
}

void BrowserService::CheckPendingDialogs() {
  if (pending_cdp_.empty()) {
    dialog_timer_.Stop();
    return;
  }
  for (auto it = pending_cdp_.begin(); it != pending_cdp_.end();) {
    if (!it->second.cancel) {
      ++it;
      continue;
    }
    content::WebContents* contents = FindTab(it->second.tab);
    const DialogInfo dialog = DescribeDialog(contents);
    if (!dialog.showing) {
      ++it;
      continue;
    }
    // A dialog opened while this command was waiting for the page: answer the
    // command now with the dialog named (and cancel the DevTools session), so
    // the tool call returns at once instead of waiting out CDP_WAIT, and the
    // dialog stays there to be accepted or dismissed.
    const std::string tab = it->second.tab;
    const std::string method = it->second.method;
    CdpCancel cancel = std::move(it->second.cancel);
    it = pending_cdp_.erase(it);
    CdpReply reply;
    reply.ok = false;
    reply.error = "Tab " + tab + " opened a JavaScript dialog while " + method +
                  " was waiting (" +
                  (dialog.kind.empty() ? "dialog" : dialog.kind) + "): \"" +
                  dialog.message +
                  "\". The page is frozen until it is answered: call "
                  "browser.cdp with method Page.handleJavaScriptDialog and "
                  "params {\"accept\": true} to accept it or "
                  "{\"accept\": false} to dismiss it, then run the command "
                  "again.";
    std::move(cancel).Run(std::move(reply));
  }
  if (pending_cdp_.empty()) {
    dialog_timer_.Stop();
  }
}

void BrowserService::StopDialogWatchIfIdle() {
  if (pending_cdp_.empty()) {
    dialog_timer_.Stop();
  }
}

void BrowserService::Answer(const std::string& id, base::DictValue reply) {
  channel()->Post(
      base::StringPrintf("/browser/tasks/%s", id.c_str()), reply,
      base::BindOnce([](std::optional<base::DictValue>, const std::string&) {}));
}

}  // namespace hook
