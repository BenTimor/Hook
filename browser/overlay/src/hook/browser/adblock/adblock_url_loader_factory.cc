// Hook Browser: the per-document URLLoaderFactory that cancels ad/tracker
// subresource requests.

#include "hook/browser/adblock/adblock_url_loader_factory.h"

#include <cstdint>
#include <optional>
#include <utility>

#include "base/functional/bind.h"
#include "base/memory/self_deleting.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "net/base/net_errors.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/url_loader_completion_status.h"
#include "services/network/public/mojom/url_loader.mojom.h"
#include "hook/browser/adblock/hook_adblock.h"

namespace hook::adblock {

AdblockURLLoaderFactory::AdblockURLLoaderFactory(
    mojo::PendingReceiver<network::mojom::URLLoaderFactory> receiver,
    mojo::PendingRemote<network::mojom::URLLoaderFactory> target_factory,
    std::optional<url::Origin> initiator,
    base::SelfDeletingPassKey key)
    : network::SelfDeletingURLLoaderFactory(std::move(receiver), key),
      target_factory_(std::move(target_factory)),
      initiator_(std::move(initiator)) {
  target_factory_.set_disconnect_handler(
      base::BindOnce(&AdblockURLLoaderFactory::DisconnectReceiversAndDestroy,
                     base::Unretained(this)));
}

AdblockURLLoaderFactory::~AdblockURLLoaderFactory() = default;

void AdblockURLLoaderFactory::CreateLoaderAndStart(
    mojo::PendingReceiver<network::mojom::URLLoader> loader,
    int32_t request_id,
    uint32_t options,
    const network::ResourceRequest& request,
    mojo::PendingRemote<network::mojom::URLLoaderClient> client,
    const net::MutableNetworkTrafficAnnotationTag& traffic_annotation) {
  const uint16_t type_bit = hook::TypeBitForRequest(request);
  if (type_bit != 0) {
    std::optional<url::Origin> initiator = request.request_initiator;
    if ((!initiator.has_value() || initiator->opaque()) &&
        initiator_.has_value()) {
      initiator = initiator_;
    }
    if (hook::ShouldBlockUrl(request.url, type_bit, initiator)) {
      hook::NoteBlockedRequest();
      mojo::Remote<network::mojom::URLLoaderClient>(std::move(client))
          ->OnComplete(network::URLLoaderCompletionStatus(
              net::ERR_BLOCKED_BY_CLIENT));
      return;
    }
  }
  target_factory_->CreateLoaderAndStart(std::move(loader), request_id, options,
                                        request, std::move(client),
                                        traffic_annotation);
}

}  // namespace hook::adblock
