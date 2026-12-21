# Installs Hook Workspace on Windows.
#
#   irm https://hookcode.io/install-workspace.ps1 | iex
#
# The same installer as Hook's, for the Workspace product: install.ps1 reads the
# workspace release index and downloads the Hook Workspace installer when
# $HookProduct says so.

$HookProduct = "workspace"
try {
  irm https://hookcode.io/install.ps1 | iex
} finally {
  Remove-Variable HookProduct -ErrorAction SilentlyContinue
}
