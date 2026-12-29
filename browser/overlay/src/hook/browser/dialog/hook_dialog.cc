// Hook Browser: describing and answering a tab's JavaScript dialog.

#include "hook/browser/dialog/hook_dialog.h"

#include "base/strings/utf_string_conversions.h"
#include "components/javascript_dialogs/app_modal_dialog_controller.h"
#include "components/javascript_dialogs/app_modal_dialog_queue.h"
#include "components/javascript_dialogs/tab_modal_dialog_manager.h"
#include "content/browser/web_contents/web_contents_impl.h"
#include "content/public/browser/javascript_dialog_manager.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_delegate.h"
#include "content/public/common/javascript_dialog_type.h"

namespace hook {
namespace {

std::string TypeName(content::JavaScriptDialogType type) {
  switch (type) {
    case content::JAVASCRIPT_DIALOG_TYPE_ALERT:
      return "alert";
    case content::JAVASCRIPT_DIALOG_TYPE_CONFIRM:
      return "confirm";
    case content::JAVASCRIPT_DIALOG_TYPE_PROMPT:
      return "prompt";
  }
  return "dialog";
}

}  // namespace

DialogInfo DescribeDialog(content::WebContents* contents) {
  DialogInfo info;
  if (!contents) {
    return info;
  }
  // An app-modal dialog (a beforeunload prompt, or an alert the page raised
  // while it was in the background) is shown for one WebContents at a time.
  if (javascript_dialogs::AppModalDialogQueue* queue =
          javascript_dialogs::AppModalDialogQueue::GetInstance()) {
    if (javascript_dialogs::AppModalDialogController* active =
            queue->active_dialog()) {
      if (active->web_contents() == contents) {
        info.showing = true;
        info.kind = active->is_before_unload_dialog()
                        ? "beforeunload"
                        : TypeName(active->javascript_dialog_type());
        info.message = base::UTF16ToUTF8(active->message_text());
        return info;
      }
    }
    // A dialog queued behind another one still blocks its own tab.
    for (const auto& owned : *queue) {
      if (!owned) {
        continue;
      }
      javascript_dialogs::AppModalDialogController& queued = *owned;
      if (queued.web_contents() == contents) {
        info.showing = true;
        info.kind = queued.is_before_unload_dialog()
                        ? "beforeunload"
                        : TypeName(queued.javascript_dialog_type());
        info.message = base::UTF16ToUTF8(queued.message_text());
        return info;
      }
    }
  }
  if (!static_cast<content::WebContentsImpl*>(contents)
           ->IsJavaScriptDialogShowing()) {
    return info;
  }
  info.showing = true;
  info.kind = "dialog";
  // A tab-modal alert/confirm/prompt; its manager remembers what it says
  // (patch 0032).
  if (javascript_dialogs::TabModalDialogManager* manager =
          javascript_dialogs::TabModalDialogManager::FromWebContents(
              contents)) {
    info.kind = TypeName(manager->GetDialogType());
    info.message = base::UTF16ToUTF8(manager->GetDialogMessage());
  }
  return info;
}

bool AnswerDialog(content::WebContents* contents,
                  bool accept,
                  const std::u16string* prompt_override,
                  std::string* error) {
  if (!contents) {
    if (error) {
      *error = "That tab is no longer open.";
    }
    return false;
  }
  content::WebContentsDelegate* delegate = contents->GetDelegate();
  content::JavaScriptDialogManager* manager =
      delegate ? delegate->GetJavaScriptDialogManager(contents) : nullptr;
  if (!manager) {
    if (error) {
      *error = "That tab has no dialog manager to answer a dialog with.";
    }
    return false;
  }
  const std::u16string empty;
  const std::u16string* override = prompt_override;
  if (!override) {
    const DialogInfo info = DescribeDialog(contents);
    // A pending tab-modal alert (a tab in the background when it called
    // alert()) has no dialog view yet, and the manager dereferences it when no
    // prompt override is given. Alert and confirm ignore the override; a
    // prompt dialog always has its view, so its own input is kept.
    if (info.showing && info.kind != "prompt") {
      override = &empty;
    }
  }
  if (manager->HandleJavaScriptDialog(contents, accept, override)) {
    return true;
  }
  if (error) {
    const DialogInfo info = DescribeDialog(contents);
    *error =
        info.showing
            ? "That tab's dialog is queued behind another dialog; answer the "
              "one in front first."
            : "No JavaScript dialog is showing in that tab.";
  }
  return false;
}

}  // namespace hook
