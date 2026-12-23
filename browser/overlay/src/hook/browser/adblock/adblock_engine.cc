// Hook Browser: the in-process ad/tracker filter engine.

#include "hook/browser/adblock/adblock_engine.h"

#include <string>
#include <string_view>
#include <utility>

#include "base/base64.h"
#include "base/no_destructor.h"
#include "hook/browser/adblock/adblock_rules.h"
#include "third_party/zlib/google/compression_utils.h"

namespace hook::adblock {

namespace {

constexpr uint32_t kHeaderSize = 40;
constexpr uint32_t kTableEntrySize = 16;
constexpr uint32_t kRuleSize = 16;
constexpr uint16_t kFormatVersion = 1;
constexpr char kMagic[] = "HKAB";

// Rule flags — keep in step with RULE_* in browser/tools/adblock.mjs.
constexpr uint8_t kRuleException = 1 << 0;
constexpr uint8_t kRuleThirdParty = 1 << 1;
constexpr uint8_t kRuleFirstParty = 1 << 2;
constexpr uint8_t kRuleMatchCase = 1 << 3;
constexpr uint8_t kRulePrefixAnchor = 1 << 4;
constexpr uint8_t kRuleSuffixAnchor = 1 << 5;

bool IsAsciiAlnum(char c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
         (c >= '0' && c <= '9');
}

char AsciiLower(char c) {
  return (c >= 'A' && c <= 'Z') ? static_cast<char>(c + ('a' - 'A')) : c;
}

// ABP's `^`: one character that is not a letter, digit, underscore, hyphen,
// dot or percent — or the end of the address.
bool IsSeparator(char c) {
  return !(IsAsciiAlnum(c) || c == '_' || c == '-' || c == '.' || c == '%');
}

// Matches `pattern` from its beginning against `text` starting at `ti`.
// `*` matches any run, `^` one separator. When `suffix_anchor` is set the
// match must end at the end of `text`.
bool MatchAt(std::string_view pattern,
             size_t pi,
             std::string_view text,
             size_t ti,
             bool suffix_anchor) {
  while (pi < pattern.size()) {
    const char pc = pattern[pi];
    if (pc == '*') {
      while (pi < pattern.size() && pattern[pi] == '*') {
        ++pi;
      }
      if (pi == pattern.size()) {
        // A trailing star can absorb whatever is left (including nothing); it
        // also satisfies a suffix anchor, since the rest ends at the end.
        return true;
      }
      for (size_t next = ti; next <= text.size(); ++next) {
        if (MatchAt(pattern, pi, text, next, suffix_anchor)) {
          return true;
        }
      }
      return false;
    }
    if (pc == '^') {
      if (ti == text.size()) {
        ++pi;
        continue;
      }
      if (!IsSeparator(text[ti])) {
        return false;
      }
      ++pi;
      ++ti;
      continue;
    }
    if (ti == text.size() || text[ti] != pc) {
      return false;
    }
    ++pi;
    ++ti;
  }
  return !suffix_anchor || ti == text.size();
}

// Substring (or prefix) match with `*` and `^`. A leading literal run is
// searched with string_view::find, so an unanchored rule does not try every
// byte of a long URL.
bool MatchPattern(std::string_view pattern,
                  std::string_view text,
                  bool prefix_anchor,
                  bool suffix_anchor) {
  if (pattern.empty()) {
    return true;
  }
  if (prefix_anchor) {
    return MatchAt(pattern, 0, text, 0, suffix_anchor);
  }
  size_t literal_len = 0;
  while (literal_len < pattern.size() && pattern[literal_len] != '*' &&
         pattern[literal_len] != '^') {
    ++literal_len;
  }
  if (literal_len == 0) {
    for (size_t start = 0; start <= text.size(); ++start) {
      if (MatchAt(pattern, 0, text, start, suffix_anchor)) {
        return true;
      }
    }
    return false;
  }
  const std::string_view literal = pattern.substr(0, literal_len);
  size_t from = 0;
  while (from <= text.size()) {
    const size_t found = text.find(literal, from);
    if (found == std::string_view::npos) {
      return false;
    }
    if (MatchAt(pattern, 0, text, found, suffix_anchor)) {
      return true;
    }
    from = found + 1;
  }
  return false;
}

bool HostMatchesDomain(std::string_view host, std::string_view domain) {
  if (host.empty() || domain.empty()) {
    return false;
  }
  if (host == domain) {
    return true;
  }
  return host.size() > domain.size() && host.ends_with(domain) &&
         host[host.size() - domain.size() - 1] == '.';
}

// `domain=a.com|~b.com`: a positive list (all, when none) minus exclusions.
bool DomainListMatches(std::string_view list, std::string_view source_host) {
  if (list.empty()) {
    return true;
  }
  bool has_positive = false;
  bool positive_match = false;
  size_t from = 0;
  while (from <= list.size()) {
    const size_t bar = list.find('|', from);
    const std::string_view token =
        bar == std::string_view::npos ? list.substr(from)
                                      : list.substr(from, bar - from);
    if (!token.empty()) {
      if (token.front() == '~') {
        if (HostMatchesDomain(source_host, token.substr(1))) {
          return false;
        }
      } else {
        has_positive = true;
        if (HostMatchesDomain(source_host, token)) {
          positive_match = true;
        }
      }
    }
    if (bar == std::string_view::npos) {
      break;
    }
    from = bar + 1;
  }
  return !has_positive || positive_match;
}

// The URL from just after the request host to the end: `/path?query`,
// `:port/path`, or empty. Host-anchored rule tails are matched against this.
std::string_view HostRemainder(std::string_view url, std::string_view host) {
  if (host.empty()) {
    return {};
  }
  size_t authority_start = 0;
  const size_t scheme = url.find("://");
  if (scheme != std::string_view::npos) {
    authority_start = scheme + 3;
  }
  const size_t slash = url.find('/', authority_start);
  const size_t question = url.find('?', authority_start);
  size_t authority_end = std::string_view::npos;
  if (slash != std::string_view::npos) {
    authority_end = slash;
  }
  if (question != std::string_view::npos &&
      (authority_end == std::string_view::npos || question < authority_end)) {
    authority_end = question;
  }
  const size_t at = url.find('@', authority_start);
  if (at != std::string_view::npos &&
      (authority_end == std::string_view::npos || at < authority_end)) {
    authority_start = at + 1;
  }
  const size_t host_pos = url.find(host, authority_start);
  if (host_pos == std::string_view::npos ||
      (authority_end != std::string_view::npos && host_pos >= authority_end)) {
    return {};
  }
  return url.substr(host_pos + host.size());
}

}  // namespace

AdblockEngine::AdblockEngine() : version_(kRulesVersion) {
  if (kRulesGzipBase64Length == 0) {
    return;
  }
  std::string compressed;
  if (!base::Base64Decode(
          std::string_view(kRulesGzipBase64, kRulesGzipBase64Length),
          &compressed)) {
    return;
  }
  std::string raw;
  if (!compression::GzipUncompress(compressed, &raw)) {
    return;
  }
  if (raw.size() < kHeaderSize || std::string_view(raw).substr(0, 4) != kMagic) {
    return;
  }

  buffer_ = std::move(raw);
  if (ReadU16(4) != kFormatVersion) {
    buffer_.clear();
    return;
  }

  host_count_ = ReadU32(8);
  keyword_count_ = ReadU32(12);
  rule_count_ = ReadU32(16);
  pool_size_ = ReadU32(20);
  host_table_ = ReadU32(24);
  keyword_table_ = ReadU32(28);
  rule_table_ = ReadU32(32);
  pool_offset_ = ReadU32(36);

  const uint64_t size = buffer_.size();
  const auto fits = [size](uint64_t offset, uint64_t length) {
    return offset <= size && length <= size - offset;
  };
  if (!fits(host_table_, uint64_t(host_count_) * kTableEntrySize) ||
      !fits(keyword_table_, uint64_t(keyword_count_) * kTableEntrySize) ||
      !fits(rule_table_, uint64_t(rule_count_) * kRuleSize) ||
      !fits(pool_offset_, pool_size_)) {
    buffer_.clear();
    return;
  }
  loaded_ = true;
}

AdblockEngine::~AdblockEngine() = default;

const AdblockEngine& AdblockEngine::Get() {
  static const base::NoDestructor<AdblockEngine> engine;
  return *engine;
}

uint16_t AdblockEngine::ReadU16(size_t offset) const {
  const std::string_view bytes(buffer_);
  uint16_t value = 0;
  for (size_t i = 0; i < 2; ++i) {
    value |= static_cast<uint16_t>(
                 static_cast<uint8_t>(bytes[offset + i]))
             << (8 * i);
  }
  return value;
}

uint32_t AdblockEngine::ReadU32(size_t offset) const {
  const std::string_view bytes(buffer_);
  uint32_t value = 0;
  for (size_t i = 0; i < 4; ++i) {
    value |= static_cast<uint32_t>(
                 static_cast<uint8_t>(bytes[offset + i]))
             << (8 * i);
  }
  return value;
}

std::string_view AdblockEngine::PoolString(uint32_t offset,
                                           uint32_t length) const {
  if (length == 0) {
    return {};
  }
  return std::string_view(buffer_).substr(pool_offset_ + offset, length);
}

size_t AdblockEngine::FindHost(std::string_view name) const {
  size_t lo = 0;
  size_t hi = host_count_;
  while (lo < hi) {
    const size_t mid = lo + (hi - lo) / 2;
    const size_t at = host_table_ + mid * kTableEntrySize;
    const std::string_view candidate =
        PoolString(ReadU32(at), ReadU32(at + 4));
    const int order = candidate.compare(name);
    if (order < 0) {
      lo = mid + 1;
    } else if (order > 0) {
      hi = mid;
    } else {
      return mid;
    }
  }
  return host_count_;
}

size_t AdblockEngine::FindKeyword(std::string_view name) const {
  size_t lo = 0;
  size_t hi = keyword_count_;
  while (lo < hi) {
    const size_t mid = lo + (hi - lo) / 2;
    const size_t at = keyword_table_ + mid * kTableEntrySize;
    const std::string_view candidate =
        PoolString(ReadU32(at), ReadU32(at + 4));
    const int order = candidate.compare(name);
    if (order < 0) {
      lo = mid + 1;
    } else if (order > 0) {
      hi = mid;
    } else {
      return mid;
    }
  }
  return keyword_count_;
}

bool AdblockEngine::MatchRule(size_t rule_index,
                              bool host_rule,
                              std::string_view url,
                              std::string_view url_lower,
                              std::string_view host_remainder,
                              std::string_view host_remainder_lower,
                              std::string_view source_host,
                              bool is_third_party,
                              uint16_t type_bit,
                              bool* is_exception) const {
  const size_t at = rule_table_ + rule_index * kRuleSize;
  const uint32_t pattern_off = ReadU32(at);
  const uint32_t domain_off = ReadU32(at + 4);
  const uint16_t pattern_len = ReadU16(at + 8);
  const uint16_t domain_len = ReadU16(at + 10);
  const uint16_t type_mask = ReadU16(at + 12);
  const uint8_t flags = static_cast<uint8_t>(std::string_view(buffer_)[at + 14]);

  if (type_mask != 0 && (type_mask & type_bit) == 0) {
    return false;
  }
  if ((flags & kRuleThirdParty) != 0 && !is_third_party) {
    return false;
  }
  if ((flags & kRuleFirstParty) != 0 && is_third_party) {
    return false;
  }
  if (domain_len != 0 &&
      !DomainListMatches(PoolString(domain_off, domain_len), source_host)) {
    return false;
  }

  const std::string_view pattern = PoolString(pattern_off, pattern_len);
  const bool match_case = (flags & kRuleMatchCase) != 0;
  const bool suffix_anchor = (flags & kRuleSuffixAnchor) != 0;
  bool matched = false;
  if (host_rule) {
    if (pattern.empty()) {
      matched = true;
    } else {
      std::string_view target =
          match_case ? host_remainder : host_remainder_lower;
      // A rule that does not mention the port matches the path, whether or
      // not the URL spelled one out (http://host:8080/ads/ -> /ads/).
      if (!target.empty() && target.front() == ':' && pattern.front() != ':') {
        size_t skip = 1;
        while (skip < target.size() && target[skip] >= '0' &&
               target[skip] <= '9') {
          ++skip;
        }
        target = target.substr(skip);
      }
      matched = MatchAt(pattern, 0, target, 0, suffix_anchor);
    }
  } else {
    const bool prefix_anchor = (flags & kRulePrefixAnchor) != 0;
    matched = MatchPattern(pattern, match_case ? url : url_lower, prefix_anchor,
                           suffix_anchor);
  }
  if (!matched) {
    return false;
  }
  *is_exception = (flags & kRuleException) != 0;
  return true;
}

bool AdblockEngine::ShouldBlock(std::string_view url,
                                std::string_view host,
                                std::string_view source_host,
                                bool is_third_party,
                                uint16_t type_bit) const {
  if (!loaded_ || url.empty() || host.empty()) {
    return false;
  }

  std::string url_lower(url);
  for (char& c : url_lower) {
    c = AsciiLower(c);
  }
  std::string host_lower(host);
  for (char& c : host_lower) {
    c = AsciiLower(c);
  }
  std::string source_lower(source_host);
  for (char& c : source_lower) {
    c = AsciiLower(c);
  }

  const std::string_view url_view(url);
  const std::string_view lower_view(url_lower);
  const std::string_view host_remainder = HostRemainder(url_view, host);
  const std::string_view host_remainder_lower =
      HostRemainder(lower_view, host_lower);

  bool blocked = false;

  // Every label-aligned suffix of the host is a possible entry: for
  // sub.example.com that is sub.example.com, example.com and com.
  size_t pos = 0;
  while (pos < host_lower.size()) {
    const std::string_view suffix = std::string_view(host_lower).substr(pos);
    const size_t entry = FindHost(suffix);
    if (entry < host_count_) {
      const size_t at = host_table_ + entry * kTableEntrySize;
      const uint32_t start = ReadU32(at + 8);
      const uint32_t count = ReadU32(at + 12);
      for (uint32_t i = 0; i < count; ++i) {
        bool is_exception = false;
        if (MatchRule(start + i, /*host_rule=*/true, url_view, lower_view,
                      host_remainder, host_remainder_lower, source_lower,
                      is_third_party, type_bit, &is_exception)) {
          if (is_exception) {
            return false;
          }
          blocked = true;
        }
      }
    }
    const size_t dot = host_lower.find('.', pos);
    if (dot == std::string::npos) {
      break;
    }
    pos = dot + 1;
  }

  // Generic rules are looked up by each alphanumeric token in the URL.
  for (size_t i = 0; i < url_lower.size();) {
    if (!IsAsciiAlnum(url_lower[i])) {
      ++i;
      continue;
    }
    size_t end = i + 1;
    while (end < url_lower.size() && IsAsciiAlnum(url_lower[end])) {
      ++end;
    }
    if (end - i >= 2) {
      const std::string_view token =
          std::string_view(url_lower).substr(i, end - i);
      const size_t entry = FindKeyword(token);
      if (entry < keyword_count_) {
        const size_t at = keyword_table_ + entry * kTableEntrySize;
        const uint32_t start = ReadU32(at + 8);
        const uint32_t count = ReadU32(at + 12);
        for (uint32_t j = 0; j < count; ++j) {
          bool is_exception = false;
          if (MatchRule(start + j, /*host_rule=*/false, url_view, lower_view,
                        host_remainder, host_remainder_lower, source_lower,
                        is_third_party, type_bit, &is_exception)) {
            if (is_exception) {
              return false;
            }
            blocked = true;
          }
        }
      }
    }
    i = end;
  }

  return blocked;
}

}  // namespace hook::adblock
