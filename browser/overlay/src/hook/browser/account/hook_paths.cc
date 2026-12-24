// Hook Browser: where Hook's shared files are.

#include "hook/browser/account/hook_paths.h"

#include <cstdlib>

#include "base/path_service.h"
#include "build/build_config.h"

namespace hook::paths {
namespace {

// The folder every Hook product on this machine shares. Windows puts it directly
// under `%USERPROFILE%`, outside `AppData`: an MSIX package's AppData writes are
// redirected into a private per-package folder, so a Store build of one product
// would not see the account another product wrote. `hook-core`'s
// `lib::shared_dir` is the same rule; the two must agree, or the gate says "signed
// in" while the channel serves nothing.
#if BUILDFLAG(IS_WIN)
constexpr char kSharedDirName[] = ".hook";
#else
constexpr char kSharedDirName[] = "app.hook";
#endif

// `%APPDATA%`, `~/Library/Application Support`, or the XDG data home — the base a
// product's own folder hangs off, and `hook-core`'s `lib::appdata_dir`.
base::FilePath DataDirImpl() {
  base::FilePath dir;
#if BUILDFLAG(IS_WIN)
  if (!base::PathService::Get(base::DIR_ROAMING_APP_DATA, &dir)) {
    return base::FilePath();
  }
#elif BUILDFLAG(IS_MAC)
  if (!base::PathService::Get(base::DIR_APP_DATA, &dir)) {
    return base::FilePath();
  }
#else
  const char* data_home = std::getenv("XDG_DATA_HOME");
  if (data_home && *data_home) {
    dir = base::FilePath(data_home);
  } else if (!base::PathService::Get(base::DIR_HOME, &dir)) {
    return base::FilePath();
  } else {
    dir = dir.AppendASCII(".local").AppendASCII("share");
  }
#endif
  return dir;
}

}  // namespace

base::FilePath DataDir() {
  return DataDirImpl();
}

base::FilePath SharedDir() {
  // The same override hook-core's shared_dir honors, so a test or a portable
  // launch can give the browser its own descriptor without touching ~/.hook.
  const char* override_dir = std::getenv("HOOK_SHARED_DIR");
  if (override_dir && *override_dir) {
    return base::FilePath::FromUTF8Unsafe(override_dir);
  }
#if BUILDFLAG(IS_WIN)
  // Not `DataDir()`: `%APPDATA%` is the folder MSIX virtualizes.
  base::FilePath home;
  if (!base::PathService::Get(base::DIR_HOME, &home) || home.empty()) {
    return base::FilePath();
  }
  return home.AppendASCII(kSharedDirName);
#else
  const base::FilePath dir = DataDirImpl();
  return dir.empty() ? base::FilePath() : dir.AppendASCII(kSharedDirName);
#endif
}

base::FilePath AccountFile() {
  const base::FilePath dir = SharedDir();
  return dir.empty() ? base::FilePath() : dir.AppendASCII("account.json");
}

std::vector<base::FilePath> ChannelDescriptorFiles() {
  std::vector<base::FilePath> files;
  const base::FilePath dir = SharedDir();
  if (dir.empty()) {
    return files;
  }
  // The browser's own host first: it is the one this browser launches, in its
  // own folder, it owns the tabs, and it is the only descriptor whose pid can
  // match the child the launcher started. The other products are the fallback
  // for when it cannot be started (the chat app hosted this channel before the
  // browser had a host, Workspace is the other desktop product, and a phone has
  // no folder on this machine). The bare name is what every build before the
  // per-product split wrote, so a host that has not been rebuilt is still found.
  for (const char* name :
       {"browser-channel.browser.json", "browser-channel.chat.json",
        "browser-channel.workspace.json", "browser-channel.json"}) {
    files.push_back(dir.AppendASCII(name));
  }
  return files;
}

}  // namespace hook::paths
