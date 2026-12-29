// Hook Browser: the browser-process side of ad/tracker blocking.

#include "hook/browser/adblock/hook_adblock.h"

#include <atomic>
#include <memory>
#include <optional>
#include <string>
#include <utility>

#include "base/command_line.h"
#include "base/memory/self_deleting.h"
#include "chrome/browser/profiles/profile.h"
#include "components/prefs/pref_service.h"
#include "content/public/browser/browser_context.h"
#include "hook/browser/adblock/adblock_engine.h"
#include "hook/browser/adblock/adblock_throttle.h"
#include "hook/browser/adblock/adblock_url_loader_factory.h"
#include "net/base/registry_controlled_domains/registry_controlled_domain.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/url_loader_factory_builder.h"
#include "services/network/public/mojom/fetch_api.mojom.h"
#include "third_party/blink/public/mojom/loader/resource_load_info.mojom.h"
#include "url/gurl.h"

namespace hook {

namespace {

std::atomic<uint64_t> g_blocked_requests{0};

using blink::mojom::ResourceType;

}  // namespace

bool IsAdblockEnabled(Profile* profile) {
  if (base::CommandLine::ForCurrentProcess()->HasSwitch(kNoAdblockSwitch)) {
    return false;
  }
  // Top-chrome WebUIs (the toolbar, tab search) and the system profile have no
  // ordinary profile prefs and are not web pages; never touch them.
  if (!profile || profile->IsSystemProfile() ||
      profile->IsTopChromeWebUIProfile()) {
    return false;
  }
  PrefService* prefs = profile->GetPrefs();
  if (!prefs || !prefs->FindPreference(kAdblockEnabledPref)) {
    return false;
  }
  return prefs->GetBoolean(kAdblockEnabledPref);
}

uint16_t TypeBitForRequest(const network::ResourceRequest& request) {
  if (request.resource_type == static_cast<int>(ResourceType::kMainFrame)) {
    return 0;
  }
  switch (static_cast<ResourceType>(request.resource_type)) {
    case ResourceType::kSubFrame:
      return adblock::kTypeSubdocument;
    case ResourceType::kStylesheet:
      return adblock::kTypeStylesheet;
    case ResourceType::kScript:
    case ResourceType::kWorker:
    case ResourceType::kSharedWorker:
      return adblock::kTypeScript;
    case ResourceType::kImage:
    case ResourceType::kFavicon:
      return adblock::kTypeImage;
    case ResourceType::kFontResource:
      return adblock::kTypeFont;
    case ResourceType::kObject:
      return adblock::kTypeObject;
    case ResourceType::kMedia:
      return adblock::kTypeMedia;
    case ResourceType::kXhr:
      return adblock::kTypeXhr;
    case ResourceType::kPing:
      return adblock::kTypePing;
    case ResourceType::kSubResource:
    case ResourceType::kPrefetch:
    case ResourceType::kJson:
      return adblock::kTypeOther;
    default:
      break;
  }
  switch (request.destination) {
    case network::mojom::RequestDestination::kAudio:
    case network::mojom::RequestDestination::kVideo:
    case network::mojom::RequestDestination::kTrack:
      return adblock::kTypeMedia;
    case network::mojom::RequestDestination::kFont:
      return adblock::kTypeFont;
    case network::mojom::RequestDestination::kFrame:
    case network::mojom::RequestDestination::kIframe:
    case network::mojom::RequestDestination::kFencedframe:
      return adblock::kTypeSubdocument;
    case network::mojom::RequestDestination::kImage:
      return adblock::kTypeImage;
    case network::mojom::RequestDestination::kObject:
    case network::mojom::RequestDestination::kEmbed:
      return adblock::kTypeObject;
    case network::mojom::RequestDestination::kReport:
      return adblock::kTypePing;
    case network::mojom::RequestDestination::kScript:
    case network::mojom::RequestDestination::kWorker:
    case network::mojom::RequestDestination::kSharedWorker:
    case network::mojom::RequestDestination::kServiceWorker:
      return adblock::kTypeScript;
    case network::mojom::RequestDestination::kStyle:
      return adblock::kTypeStylesheet;
    case network::mojom::RequestDestination::kDocument:
      return 0;
    default:
      return adblock::kTypeOther;
  }
}

bool ShouldBlockUrl(const GURL& url,
                    uint16_t type_bit,
                    const std::optional<url::Origin>& initiator) {
  if (type_bit == 0 || !url.is_valid() || url.host().empty()) {
    return false;
  }
  if (!(url.SchemeIsHTTPOrHTTPS() || url.SchemeIsWSOrWSS())) {
    return false;
  }
  // Hook's own pages — chrome://hook, chrome://hook-newtab, the side panel —
  // are the browser's UI, not web content: what they load (the dock's error
  // reports to Sentry, the account calls) is ours and is never an ad. Without
  // this, EasyPrivacy blocks the dock's own Sentry envelope and the report is
  // lost to a console error.
  if (initiator.has_value() && initiator->scheme() == "chrome") {
    return false;
  }
  const adblock::AdblockEngine& engine = adblock::AdblockEngine::Get();
  if (!engine.loaded()) {
    return false;
  }
  bool third_party = false;
  std::string source_host;
  if (initiator.has_value() && !initiator->opaque() &&
      !initiator->host().empty()) {
    source_host = initiator->host();
    third_party = !net::registry_controlled_domains::SameDomainOrHost(
        url, *initiator,
        net::registry_controlled_domains::INCLUDE_PRIVATE_REGISTRIES);
  }
  return engine.ShouldBlock(url.spec(), url.host(), source_host, third_party,
                            type_bit);
}

std::unique_ptr<blink::URLLoaderThrottle> MaybeCreateAdblockThrottle(
    Profile* profile,
    const network::ResourceRequest& request) {
  if (!IsAdblockEnabled(profile)) {
    return nullptr;
  }
  const uint16_t type_bit = TypeBitForRequest(request);
  if (type_bit == 0) {
    return nullptr;
  }
  if (!adblock::AdblockEngine::Get().loaded()) {
    return nullptr;
  }
  return std::make_unique<adblock::AdblockThrottle>(request.request_initiator,
                                                    type_bit);
}

void MaybeInstallAdblockURLLoaderFactory(
    content::BrowserContext* browser_context,
    const url::Origin& request_initiator,
    network::URLLoaderFactoryBuilder& factory_builder) {
  Profile* profile =
      browser_context ? Profile::FromBrowserContext(browser_context) : nullptr;
  if (!IsAdblockEnabled(profile) ||
      !adblock::AdblockEngine::Get().loaded()) {
    return;
  }
  auto [receiver, remote] = factory_builder.Append();
  base::MakeSelfDeleting<adblock::AdblockURLLoaderFactory>(
      std::move(receiver), std::move(remote),
      std::optional<url::Origin>(request_initiator));
}

void NoteBlockedRequest() {
  g_blocked_requests.fetch_add(1, std::memory_order_relaxed);
}

uint64_t BlockedRequestCount() {
  return g_blocked_requests.load(std::memory_order_relaxed);
}

}  // namespace hook
