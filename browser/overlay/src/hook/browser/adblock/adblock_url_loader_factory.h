// Hook Browser: the per-document URLLoaderFactory that cancels ad/tracker
// subresource requests.
//
// CreateURLLoaderThrottles() is only consulted for navigations, workers and
// prefetches; a document's own fetch()/image/script requests reach the network
// through the frame's URLLoaderFactory. This class is inserted into that
// factory's chain from ChromeContentBrowserClient::WillCreateURLLoaderFactory.

#ifndef HOOK_BROWSER_ADBLOCK_ADBLOCK_URL_LOADER_FACTORY_H_
#define HOOK_BROWSER_ADBLOCK_ADBLOCK_URL_LOADER_FACTORY_H_

#include <cstdint>
#include <optional>

#include "base/memory/self_deleting.h"
#include "mojo/public/cpp/bindings/pending_receiver.h"
#include "mojo/public/cpp/bindings/pending_remote.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "services/network/public/cpp/self_deleting_url_loader_factory.h"
#include "url/origin.h"

namespace hook::adblock {

class AdblockURLLoaderFactory : public network::SelfDeletingURLLoaderFactory {
 public:
  AdblockURLLoaderFactory(
      mojo::PendingReceiver<network::mojom::URLLoaderFactory> receiver,
      mojo::PendingRemote<network::mojom::URLLoaderFactory> target_factory,
      std::optional<url::Origin> initiator,
      base::SelfDeletingPassKey key);
  AdblockURLLoaderFactory(const AdblockURLLoaderFactory&) = delete;
  AdblockURLLoaderFactory& operator=(const AdblockURLLoaderFactory&) = delete;

  // network::mojom::URLLoaderFactory:
  void CreateLoaderAndStart(
      mojo::PendingReceiver<network::mojom::URLLoader> loader,
      int32_t request_id,
      uint32_t options,
      const network::ResourceRequest& request,
      mojo::PendingRemote<network::mojom::URLLoaderClient> client,
      const net::MutableNetworkTrafficAnnotationTag& traffic_annotation)
      override;

 private:
  // Private: base::MakeSelfDeleting owns and deletes the factory.
  ~AdblockURLLoaderFactory() override;

  mojo::Remote<network::mojom::URLLoaderFactory> target_factory_;
  // The frame's origin, used when a request does not carry its own initiator.
  std::optional<url::Origin> initiator_;
};

}  // namespace hook::adblock

#endif  // HOOK_BROWSER_ADBLOCK_ADBLOCK_URL_LOADER_FACTORY_H_
