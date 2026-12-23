// Hook Browser: the browser-process side of ad/tracker blocking.

#ifndef HOOK_BROWSER_ADBLOCK_HOOK_ADBLOCK_H_
#define HOOK_BROWSER_ADBLOCK_HOOK_ADBLOCK_H_

#include <cstdint>
#include <memory>
#include <optional>

#include "hook/browser/adblock/hook_adblock_prefs.h"
#include "url/origin.h"

class GURL;
class Profile;

namespace blink {
class URLLoaderThrottle;
}
namespace content {
class BrowserContext;
}
namespace network {
struct ResourceRequest;
class URLLoaderFactoryBuilder;
}  // namespace network

namespace hook {

// Whether the blocker is on for `profile`: the profile's pref, unless the
// command line turns it off for this run.
bool IsAdblockEnabled(Profile* profile);

// The request's type bit for filter options like `$script` / `$image`.
// Returns 0 for requests the blocker leaves alone (main-frame documents and
// the like).
uint16_t TypeBitForRequest(const network::ResourceRequest& request);

// True when a blocking rule matches `url` for this type and initiator origin.
// Shared by the navigation throttle and the subresource factory proxy.
bool ShouldBlockUrl(const GURL& url,
                    uint16_t type_bit,
                    const std::optional<url::Origin>& initiator);

// One throttle for this navigation/worker request, or null when the blocker
// does not apply.
std::unique_ptr<blink::URLLoaderThrottle> MaybeCreateAdblockThrottle(
    Profile* profile,
    const network::ResourceRequest& request);

// Appends the adblock URLLoaderFactory to `factory_builder` when the browser's
// profile has the blocker on. Called from
// ChromeContentBrowserClient::WillCreateURLLoaderFactory.
void MaybeInstallAdblockURLLoaderFactory(
    content::BrowserContext* browser_context,
    const url::Origin& request_initiator,
    network::URLLoaderFactoryBuilder& factory_builder);

// Requests cancelled by the blocker since browser start (all profiles).
void NoteBlockedRequest();
uint64_t BlockedRequestCount();

}  // namespace hook

#endif  // HOOK_BROWSER_ADBLOCK_HOOK_ADBLOCK_H_
