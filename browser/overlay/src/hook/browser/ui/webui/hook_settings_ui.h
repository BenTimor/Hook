// Hook Browser: chrome://hook-settings.
//
// The browser's own Settings page for Hook, reached from the "Hook" entry in
// chrome://settings. It draws the same surfaces every Hook product's Settings
// uses (the shared pages in packages/chat/src/settings) from the bundle the
// dock already loads, and reads and writes through the same channel
// (crates/hook-core/src/channel.rs) the dock talks to.

#ifndef HOOK_BROWSER_UI_WEBUI_HOOK_SETTINGS_UI_H_
#define HOOK_BROWSER_UI_WEBUI_HOOK_SETTINGS_UI_H_

#include <memory>

#include "content/public/browser/webui_config.h"
#include "hook/common/hook.mojom.h"
#include "mojo/public/cpp/bindings/pending_receiver.h"
#include "ui/webui/mojo_web_ui_controller.h"

namespace hook {

class HookPageHandler;
class HookSettingsUI;

// Registered in chrome/browser/ui/webui/chrome_web_ui_configs.cc and bound in
// chrome/browser/chrome_browser_interface_binders_webui.cc (browser/patches/).
class HookSettingsUIConfig : public content::DefaultWebUIConfig<HookSettingsUI> {
 public:
  HookSettingsUIConfig();
};

class HookSettingsUI : public ui::MojoWebUIController {
 public:
  explicit HookSettingsUI(content::WebUI* web_ui);
  HookSettingsUI(const HookSettingsUI&) = delete;
  HookSettingsUI& operator=(const HookSettingsUI&) = delete;
  ~HookSettingsUI() override;

  void BindInterface(mojo::PendingReceiver<mojom::PageHandler> receiver);

 private:
  std::unique_ptr<HookPageHandler> page_handler_;

  WEB_UI_CONTROLLER_TYPE_DECL();
};

}  // namespace hook

#endif  // HOOK_BROWSER_UI_WEBUI_HOOK_SETTINGS_UI_H_
