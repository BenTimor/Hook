// Hook Browser: ad/tracker blocking preferences and switches.
//
// Kept in a header of its own so chrome/browser/prefs/browser_prefs.cc can
// register the default without pulling the network stack into that file.

#ifndef HOOK_BROWSER_ADBLOCK_HOOK_ADBLOCK_PREFS_H_
#define HOOK_BROWSER_ADBLOCK_HOOK_ADBLOCK_PREFS_H_

namespace hook {

// Profile pref: block ad and tracker requests with the compiled ruleset.
inline constexpr char kAdblockEnabledPref[] = "hook.adblock.enabled";

// Command-line switch for diagnostics and the smoke check: `--hook-no-adblock`
// leaves the blocker off for this run without touching the profile's setting.
inline constexpr char kNoAdblockSwitch[] = "hook-no-adblock";

}  // namespace hook

#endif  // HOOK_BROWSER_ADBLOCK_HOOK_ADBLOCK_PREFS_H_
