# Installs Hook on Windows.
#
#   irm https://hookcode.io/install.ps1 | iex
#
# Downloads the published installer, checks it against the SHA-256 in the
# release index, clears the mark of the web so Windows does not hold it back,
# and runs it for the current user: no administrator prompt and nothing written
# outside your own profile. Running the command again is how a Hook installed
# this way updates.
#
# install-workspace.ps1 sets $HookProduct and runs this same script for
# Hook Workspace.

& {
  $ErrorActionPreference = "Stop"
  $product = if ($HookProduct) { $HookProduct } else { "chat" }
  $origin = "https://hookcode.io"
  $name = if ($product -eq "workspace") { "Hook Workspace" } else { "Hook" }

  # Windows PowerShell 5.1 negotiates TLS 1.0 on older builds and this site
  # only speaks TLS 1.2 and up.
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  } catch { }

  $indexUrl = if ($product -eq "chat") { "$origin/api/releases" } else { "$origin/api/releases/$product" }
  Write-Host ""
  Write-Host "  $name for Windows"
  try {
    $index = Invoke-RestMethod -Uri $indexUrl -UseBasicParsing -Headers @{ "User-Agent" = "Hook-Installer" }
  } catch {
    throw "Could not read the release index at $indexUrl. $($_.Exception.Message)"
  }

  $release = $null
  if ($index.latest) {
    $release = @($index.releases) | Where-Object { $_.version -eq $index.latest } | Select-Object -First 1
  }
  if (-not $release) { $release = @($index.releases) | Select-Object -First 1 }
  if (-not $release -or -not $release.version) {
    throw "No Windows build of $name has been published yet."
  }

  $version = [string]$release.version
  $file = Join-Path $env:TEMP ("hook-" + $product + "-" + $version + "-setup.exe")
  $url = "$origin/api/download/windows?version=" + [Uri]::EscapeDataString($version)
  if ($product -ne "chat") { $url = $url + "&product=" + [Uri]::EscapeDataString($product) }

  $size = if ($release.size) { " ({0:N0} MB)" -f ($release.size / 1MB) } else { "" }
  Write-Host "  Downloading $name $version$size"
  $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
  if ($curl) {
    & $curl.Source --fail --location --silent --show-error --retry 3 --output $file $url
    if ($LASTEXITCODE -ne 0) { throw "The download failed (curl exit code $LASTEXITCODE)." }
  } else {
    $ProgressPreference = "SilentlyContinue"
    Invoke-WebRequest -Uri $url -OutFile $file -UseBasicParsing -Headers @{ "User-Agent" = "Hook-Installer" }
  }

  if ($release.sha256) {
    Write-Host "  Checking the SHA-256"
    $expected = ([string]$release.sha256).ToLowerInvariant()
    $actual = (Get-FileHash -Path $file -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -ne $expected) {
      Remove-Item -Path $file -Force -ErrorAction SilentlyContinue
      throw "The downloaded installer does not match the published SHA-256. Nothing was installed."
    }
  } else {
    Write-Host "  The release index carries no checksum for this build; the check is skipped."
  }

  # No browser touched this file, so Windows has not tagged it, but clearing the
  # mark of the web keeps the installer from being held back on a machine that
  # tags downloads by policy.
  Unblock-File -Path $file -ErrorAction SilentlyContinue

  Write-Host "  Installing for $env:USERNAME"
  $installer = Start-Process -FilePath $file -ArgumentList "/S" -PassThru -Wait
  Remove-Item -Path $file -Force -ErrorAction SilentlyContinue
  if ($installer.ExitCode -ne 0) {
    throw "The installer stopped with exit code $($installer.ExitCode)."
  }

  $app = Join-Path $env:LOCALAPPDATA (Join-Path $name "$name.exe")
  if (Test-Path $app) {
    Write-Host "  Installed. Opening $name now."
    Start-Process -FilePath $app
  } else {
    Write-Host "  Installed. Open $name from the Start menu."
  }
  Write-Host ""
}
