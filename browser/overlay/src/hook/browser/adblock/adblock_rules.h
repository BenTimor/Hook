// Hook Browser: symbols defined by the generated, embedded ruleset.
//
// adblock_rules.generated.cc is written by browser/tools/adblock.mjs before the
// Chromium build from browser/adblock/lists/. It is gzip-compressed, base64
// encoded, and read once by AdblockEngine.

#ifndef HOOK_BROWSER_ADBLOCK_ADBLOCK_RULES_H_
#define HOOK_BROWSER_ADBLOCK_ADBLOCK_RULES_H_

#include <cstddef>

namespace hook::adblock {

extern const char kRulesGzipBase64[];
extern const size_t kRulesGzipBase64Length;

// For diagnostics: the EasyList / EasyPrivacy versions the rules came from.
extern const char kRulesVersion[];

}  // namespace hook::adblock

#endif  // HOOK_BROWSER_ADBLOCK_ADBLOCK_RULES_H_
