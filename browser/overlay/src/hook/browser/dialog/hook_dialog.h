// Hook Browser: the JavaScript dialog a tab is showing, for the agent.
//
// A page's alert(), confirm(), prompt() or beforeunload dialog freezes that
// tab's renderer: every read, evaluate and screenshot of it waits until the
// dialog is answered, while the rest of the browser works as usual. This module
// says what blocks a tab and answers it: DescribeDialog names the dialog
// blocking it, and AnswerDialog accepts or dismisses it through the same dialog
// manager that showed it — the tab-modal one for alert/confirm/prompt, the
// app-modal one for beforeunload.
//
// The DevTools protocol's Page.handleJavaScriptDialog only sees a dialog when
// an enabled Page domain was attached at the moment it opened. Hook attaches
// one session per command, so it answered "No dialog is showing" for the very
// dialog on screen; going to the manager is what makes the dialog answerable
// from the tool surface again (browser.cdp Page.handleJavaScriptDialog).

#ifndef HOOK_BROWSER_DIALOG_HOOK_DIALOG_H_
#define HOOK_BROWSER_DIALOG_HOOK_DIALOG_H_

#include <string>

namespace content {
class WebContents;
}

namespace hook {

struct DialogInfo {
  bool showing = false;
  // "beforeunload", "alert", "confirm", "prompt" or "dialog".
  std::string kind;
  std::string message;
};

// The dialog blocking `contents`, if any.
DialogInfo DescribeDialog(content::WebContents* contents);

// Accepts or dismisses the dialog blocking `contents`. `prompt_override`, when
// not null, replaces a prompt dialog's text on accept. False with a sentence in
// `error` when no dialog could be answered.
bool AnswerDialog(content::WebContents* contents,
                  bool accept,
                  const std::u16string* prompt_override,
                  std::string* error);

}  // namespace hook

#endif  // HOOK_BROWSER_DIALOG_HOOK_DIALOG_H_
