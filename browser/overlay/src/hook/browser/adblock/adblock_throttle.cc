// Hook Browser: the URLLoaderThrottle that cancels ad/tracker navigations and
// worker script loads.

#include "hook/browser/adblock/adblock_throttle.h"

#include <optional>
#include <utility>

#include "net/base/net_errors.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/mojom/url_response_head.mojom.h"
#include "url/gurl.h"
#include "hook/browser/adblock/hook_adblock.h"

namespace hook::adblock {

AdblockThrottle::AdblockThrottle(std::optional<url::Origin> initiator,
                                 uint16_t type_bit)
    : initiator_(std::move(initiator)), type_bit_(type_bit) {}

AdblockThrottle::~AdblockThrottle() = default;

void AdblockThrottle::WillStartRequest(network::ResourceRequest* request,
                                       bool* defer) {
  if (hook::ShouldBlockUrl(request->url, type_bit_, initiator_)) {
    hook::NoteBlockedRequest();
    delegate_->CancelWithError(net::ERR_BLOCKED_BY_CLIENT, "Hook adblock");
  }
}

void AdblockThrottle::WillRedirectRequest(
    net::RedirectInfo* redirect_info,
    const network::mojom::URLResponseHead& response_head,
    bool* defer,
    network::HttpRequestHeadersUpdateParams* headers_update_params) {
  if (hook::ShouldBlockUrl(redirect_info->new_url, type_bit_, initiator_)) {
    hook::NoteBlockedRequest();
    delegate_->CancelWithError(net::ERR_BLOCKED_BY_CLIENT, "Hook adblock");
  }
}

}  // namespace hook::adblock
