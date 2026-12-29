// Hook Browser: the browser's side of the page-read queue.
//
// A chat anywhere on the account can ask this machine for a tab: the dock's own
// conversation, Hook in another window, a phone. The request arrives on the
// loopback channel (`crates/hook-core/src/channel.rs`, the `browser/tasks`
// routes) and waits there; this class is what picks it up, reads the page in the
// browser process, and answers.
//
// It lives on the profile rather than on a page, because a read has to work when
// the side panel is closed — the browser merely has to be running. That is also
// why it starts at browser startup (hook/browser/startup/hook_extra_parts.h)
// instead of on the first `chrome://hook-panel` load.
//
// One channel per profile, shared with the page handler: the dock and the queue
// read the same descriptor and use the same token, and a host that restarts is
// picked up once for both.

#ifndef HOOK_BROWSER_SERVICE_HOOK_SERVICE_H_
#define HOOK_BROWSER_SERVICE_HOOK_SERVICE_H_

#include <map>
#include <memory>
#include <optional>
#include <string>

#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/supports_user_data.h"
#include "base/timer/timer.h"
#include "base/values.h"
#include "hook/browser/cdp/hook_cdp.h"
#include "hook/browser/dialog/hook_dialog.h"
#include "hook/common/hook.mojom.h"
#include "mojo/public/cpp/bindings/pending_remote.h"
#include "mojo/public/cpp/bindings/remote.h"

class Profile;

namespace content {
class WebContents;
}  // namespace content

namespace hook {

class HookChannel;

// The page that runs scripts for this browser, if one is open.
//
// A script's sandbox is a Worker, so it lives on a page and not here; this is
// what finds that page. It is one object per profile for the same reason the
// queue is: a run arrives with the side panel closed as often as open, and the
// answer is "no page" rather than a crash.
class CodeRunnerDesk {
 public:
  CodeRunnerDesk();
  ~CodeRunnerDesk();
  CodeRunnerDesk(const CodeRunnerDesk&) = delete;
  CodeRunnerDesk& operator=(const CodeRunnerDesk&) = delete;

  // Takes over from whatever page ran the last script.
  void Register(mojo::PendingRemote<mojom::CodeRunner> runner);
  // A Remote that was never bound answers `is_connected()` from an unbound
  // state (a DCHECK-only rule), so the bound check comes first.
  bool available() const { return runner_.is_bound() && runner_.is_connected(); }
  // Hands one run to the page. False when no page is open to take it, in which
  // case nothing has been sent.
  bool Run(const std::string& task_id, const std::string& request);

 private:
  mojo::Remote<mojom::CodeRunner> runner_;
};

class BrowserService : public base::SupportsUserData::Data {
 public:
  // The service for `profile`, made on first use and owned by the profile.
  static BrowserService* For(Profile* profile);
  BrowserService(const BrowserService&) = delete;
  BrowserService& operator=(const BrowserService&) = delete;
  ~BrowserService() override;

  // The channel the page handler also uses.
  HookChannel* channel();

  // Where a script the host queued is run.
  CodeRunnerDesk* code();

  // Begins polling for page work. Idempotent; called at browser startup and by
  // `channel()`, so a browser that missed the startup call still serves reads.
  void Start();

 private:
  explicit BrowserService(Profile* profile);

  void Poll();
  // The poll never came back: free the slot and try again.
  void Unstick();
  void OnPoll(std::optional<base::DictValue> body, const std::string& error);
  void RunTask(const base::DictValue& task);
  void Answer(const std::string& id, base::DictValue reply);
  void Schedule(base::TimeDelta delay);

  // A protocol command waiting for its answer, so a JavaScript dialog opening
  // on its tab can be answered at once instead of freezing the tool call.
  struct PendingCdp {
    std::string tab;
    std::string method;
    CdpCancel cancel;
  };
  // Watches the tabs of commands in flight while one is waiting; see
  // CheckPendingDialogs.
  void CheckPendingDialogs();
  void StopDialogWatchIfIdle();

  // A visible tab id or a hidden tab owned by this profile.
  content::WebContents* FindTab(const std::string& id);
  content::WebContents* FindTaskTab(const base::DictValue& task,
                                    std::string* error);
  base::DictValue OpenHiddenTab(const std::string& url, std::string* error);
  base::DictValue ShowHiddenTab(const std::string& id, std::string* error);
  bool CloseHiddenTab(const std::string& id);

  raw_ptr<Profile> profile_;
  // Tabs the agent opened out of the visible strip, by their stable id.
  std::map<std::string, std::unique_ptr<content::WebContents>> hidden_tabs_;
  std::unique_ptr<HookChannel> channel_;
  std::unique_ptr<CodeRunnerDesk> code_;
  base::OneShotTimer timer_;
  base::OneShotTimer watchdog_;
  // Commands waiting on a page, by task id, and the watch that notices a
  // dialog opening on one of their tabs.
  std::map<std::string, PendingCdp> pending_cdp_;
  base::RepeatingTimer dialog_timer_;
  bool polling_ = false;
  bool started_ = false;
  // Consecutive polls with no host answering: a browser with no Hook running
  // should not knock every 200ms forever.
  int failures_ = 0;

  base::WeakPtrFactory<BrowserService> weak_factory_{this};
};

}  // namespace hook

#endif  // HOOK_BROWSER_SERVICE_HOOK_SERVICE_H_
