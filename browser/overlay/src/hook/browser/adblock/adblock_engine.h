// Hook Browser: the in-process ad/tracker filter engine.
//
// Rules are compiled by browser/tools/adblock.mjs from the vendored EasyList and
// EasyPrivacy snapshots into a flat binary blob embedded in the browser. The
// engine keeps no per-rule heap objects: host lookups are binary searches over a
// sorted table of domain suffixes, and generic rules are indexed by their
// longest alphanumeric token. It is immutable after first construction, so the
// UI-thread factory and the IO-thread throttle can share it.
//
// Matching is deliberately network-only: no cosmetic filtering, no popups, no
// main-frame document blocking. That is the part that matters for memory and
// privacy: ad and tracker iframes, scripts, images and requests never load.

#ifndef HOOK_BROWSER_ADBLOCK_ADBLOCK_ENGINE_H_
#define HOOK_BROWSER_ADBLOCK_ADBLOCK_ENGINE_H_

#include <cstddef>
#include <cstdint>
#include <string>
#include <string_view>

namespace hook::adblock {

// Resource type bits — keep in step with TYPE_BITS in browser/tools/adblock.mjs.
inline constexpr uint16_t kTypeScript = 1 << 0;
inline constexpr uint16_t kTypeImage = 1 << 1;
inline constexpr uint16_t kTypeStylesheet = 1 << 2;
inline constexpr uint16_t kTypeFont = 1 << 3;
inline constexpr uint16_t kTypeMedia = 1 << 4;
inline constexpr uint16_t kTypeObject = 1 << 5;
inline constexpr uint16_t kTypeXhr = 1 << 6;
inline constexpr uint16_t kTypeSubdocument = 1 << 7;
inline constexpr uint16_t kTypePing = 1 << 8;
inline constexpr uint16_t kTypeWebsocket = 1 << 9;
inline constexpr uint16_t kTypeOther = 1 << 10;
inline constexpr uint16_t kTypeAll = (1 << 11) - 1;

class AdblockEngine {
 public:
  // Constructs the engine from the embedded ruleset. `Get()` owns the one
  // instance; it is public only so base::NoDestructor can create it.
  AdblockEngine();
  ~AdblockEngine();

  static const AdblockEngine& Get();

  AdblockEngine(const AdblockEngine&) = delete;
  AdblockEngine& operator=(const AdblockEngine&) = delete;

  // True when a blocking rule matches `url` and no exception rule does.
  // `host` is the request URL's lowercase host; `source_host` is the
  // initiator's lowercase host (empty when unknown); `is_third_party` says
  // whether the initiator's registrable domain differs from the request's;
  // `type_bit` is one of kType*. Main-frame document requests are never
  // passed here.
  bool ShouldBlock(std::string_view url,
                   std::string_view host,
                   std::string_view source_host,
                   bool is_third_party,
                   uint16_t type_bit) const;

  bool loaded() const { return loaded_; }
  const std::string& version() const { return version_; }
  size_t rule_count() const { return rule_count_; }
  size_t host_count() const { return host_count_; }
  size_t keyword_count() const { return keyword_count_; }

 private:
  uint16_t ReadU16(size_t offset) const;
  uint32_t ReadU32(size_t offset) const;
  std::string_view PoolString(uint32_t offset, uint32_t length) const;
  size_t FindHost(std::string_view name) const;
  size_t FindKeyword(std::string_view name) const;
  bool MatchRule(size_t rule_index,
                 bool host_rule,
                 std::string_view url,
                 std::string_view url_lower,
                 std::string_view host_remainder,
                 std::string_view host_remainder_lower,
                 std::string_view source_host,
                 bool is_third_party,
                 uint16_t type_bit,
                 bool* is_exception) const;

  std::string buffer_;
  std::string version_;
  bool loaded_ = false;
  uint32_t host_count_ = 0;
  uint32_t keyword_count_ = 0;
  uint32_t rule_count_ = 0;
  uint32_t pool_size_ = 0;
  uint32_t host_table_ = 0;
  uint32_t keyword_table_ = 0;
  uint32_t rule_table_ = 0;
  uint32_t pool_offset_ = 0;
};

}  // namespace hook::adblock

#endif  // HOOK_BROWSER_ADBLOCK_ADBLOCK_ENGINE_H_
