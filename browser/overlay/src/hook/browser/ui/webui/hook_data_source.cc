// Hook Browser: one data source setup for both of our pages.

#include "hook/browser/ui/webui/hook_data_source.h"

#include "base/strings/strcat.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/grit/hook_resources.h"
#include "chrome/grit/hook_resources_map.h"
#include "content/public/browser/web_ui.h"
#include "content/public/browser/web_ui_data_source.h"
#include "services/network/public/mojom/content_security_policy.mojom.h"
#include "ui/webui/webui_util.h"

namespace hook {

content::WebUIDataSource* AddHookDataSource(content::WebUI* web_ui,
                                            const char* host,
                                            int default_resource) {
  content::WebUIDataSource* source =
      content::WebUIDataSource::CreateAndAdd(Profile::FromWebUI(web_ui), host);
  webui::SetupWebUIDataSource(source, kHookResources, default_resource);

  // The dock's transport is the running Hook app's loopback channel. Loopback
  // is a potentially trustworthy origin, so a chrome:// page may reach it, but
  // only if the policy says which port range; everything the default policy
  // allows is kept.
  source->OverrideContentSecurityPolicy(
      network::mojom::CSPDirectiveName::ConnectSrc,
      "connect-src http://127.0.0.1:* chrome://resources chrome://theme 'self';");

  // The sandbox. A script the host asked for runs in a Worker this page builds,
  // so three things have to be granted — and each one is here rather than in the
  // default policy on purpose:
  //
  // * `worker-src blob:` because the pak carries one script, so the Worker's code
  //   arrives as a blob the page makes from a string in that bundle.
  // * `'unsafe-eval'` because a Worker inherits its creator's policy, and
  //   `new Function` inside the sandbox is what runs the model's code. It is
  //   granted to this page's own bundle and to nothing else: a chrome:// page is
  //   not reachable from the web.
  // * one TrustedScriptURL policy of our own, named here, because
  //   `require-trusted-types-for 'script'` (below, from `SetupWebUIDataSource`)
  //   refuses `new Worker(blobUrl)`. A policy name is not a capability: the page
  //   checks the URL is its own blob before handing it over
  //   (`browser/ui/code.ts`).
  source->OverrideContentSecurityPolicy(
      network::mojom::CSPDirectiveName::ScriptSrc,
      base::StrCat({"script-src chrome://resources chrome://webui-test 'self' "
                    "'unsafe-eval';"}));
  source->OverrideContentSecurityPolicy(
      network::mojom::CSPDirectiveName::WorkerSrc,
      "worker-src 'self' blob:;");
  // * `hook-code` because the chat draws Shiki's highlighted HTML with
  //   `dangerouslySetInnerHTML` (`packages/chat/src/CodeBlock.tsx`): React hands
  //   the string to innerHTML, which a WebUI refuses unless it is TrustedHTML.
  //   The policy in the bundle only accepts a `<pre>` block, which is the one
  //   shape `highlight()` produces.
  source->OverrideContentSecurityPolicy(
      network::mojom::CSPDirectiveName::TrustedTypes,
      base::StrCat({webui::kDefaultTrustedTypesPolicies,
                    " hook-sandbox hook-code;"}));
  return source;
}

}  // namespace hook
