// Hook Browser: the URLLoaderThrottle that cancels ad/tracker requests.
//
// One is made per request by `MaybeCreateAdblockThrottle` on the UI thread,
// then used on the network thread. It holds only an initiator origin and a type
// bit; the ruleset itself is the shared immutable AdblockEngine.

#ifndef HOOK_BROWSER_ADBLOCK_ADBLOCK_THROTTLE_H_
#define HOOK_BROWSER_ADBLOCK_ADBLOCK_THROTTLE_H_

#include <cstdint>
#include <optional>

#include "third_party/blink/public/common/loader/url_loader_throttle.h"
#include "url/origin.h"

namespace hook::adblock {

class AdblockThrottle : public blink::URLLoaderThrottle {
 public:
  AdblockThrottle(std::optional<url::Origin> initiator, uint16_t type_bit);
  AdblockThrottle(const AdblockThrottle&) = delete;
  AdblockThrottle& operator=(const AdblockThrottle&) = delete;
  ~AdblockThrottle() override;

  // blink::URLLoaderThrottle:
  void WillStartRequest(network::ResourceRequest* request, bool* defer) override;
  void WillRedirectRequest(
      net::RedirectInfo* redirect_info,
      const network::mojom::URLResponseHead& response_head,
      bool* defer,
      network::HttpRequestHeadersUpdateParams* headers_update_params) override;

 private:
  std::optional<url::Origin> initiator_;
  uint16_t type_bit_;
};

}  // namespace hook::adblock

#endif  // HOOK_BROWSER_ADBLOCK_ADBLOCK_THROTTLE_H_
