; Hook Browser's Windows installer (NSIS, per-user — no administrator prompt).
;
; Compiled by scripts/build-browser-installer.mjs, which fills these defines:
;   VERSION        0.1.0                          browser/package.json
;   VERSION4       0.1.0.0                        the four-part file version
;   STAGE          <repo>\release\browser         the packaged folder (chrome.exe +
;                                                hook-host.exe + paks/resources)
;   OUTFILE        <repo>\release\Hook-Browser-<version>-setup.exe
;   ICON           browser/overlay/src/hook/app/theme/hook.ico
;   ESTIMATED_KB   installed size in KB (Add/Remove Programs)
;
; Installs to %LOCALAPPDATA%\Hook Browser (the same per-user shape as Hook's NSIS
; installer). The app's data — %APPDATA%\app.hook.browser and
; %USERPROFILE%\.hook — is outside $INSTDIR and untouched by install/uninstall.

Unicode true
!include "MUI2.nsh"

!ifndef VERSION
  !error "VERSION is not defined"
!endif
!ifndef VERSION4
  !error "VERSION4 is not defined"
!endif
!ifndef STAGE
  !error "STAGE is not defined"
!endif
!ifndef OUTFILE
  !error "OUTFILE is not defined"
!endif
!ifndef ICON
  !error "ICON is not defined"
!endif
!ifndef ESTIMATED_KB
  !define ESTIMATED_KB 0
!endif

!define APP_NAME     "Hook Browser"
!define APP_ID       "HookBrowser"
!define APP_PUBLISHER "Hook"

Name "${APP_NAME}"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Hook Browser"
InstallDirRegKey HKCU "Software\${APP_ID}" "InstallDir"
RequestExecutionLevel user
SetCompressor /SOLID lzma
BrandingText "${APP_NAME} ${VERSION}"

VIProductVersion "${VERSION4}"
VIAddVersionKey "ProductName"     "${APP_NAME}"
VIAddVersionKey "ProductVersion"  "${VERSION}"
VIAddVersionKey "FileVersion"     "${VERSION}"
VIAddVersionKey "FileDescription" "${APP_NAME} installer"
VIAddVersionKey "CompanyName"     "${APP_PUBLISHER}"
VIAddVersionKey "LegalCopyright"  "${APP_PUBLISHER}"

!define MUI_ICON   "${ICON}"
!define MUI_UNICON "${ICON}"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\chrome.exe"
!define MUI_FINISHPAGE_RUN_TEXT "Run ${APP_NAME}"
!define MUI_UNCONFIRMPAGE_TEXT_TOP "Uninstalling ${APP_NAME} keeps your chats and account (in %APPDATA%\app.hook.browser and %USERPROFILE%\.hook)."

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Section "Install ${APP_NAME}"
  SetShellVarContext current
  ; Replace a previous install whole: a stale file from an older version beside
  ; a new chrome.dll is a crash that would look like ours.
  RMDir /r "$INSTDIR"
  CreateDirectory "$INSTDIR"
  SetOutPath "$INSTDIR"
  File /r "${STAGE}\*.*"
  WriteUninstaller "$INSTDIR\uninstall.exe"

  CreateDirectory "$SMPROGRAMS\${APP_NAME}"
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk" "$INSTDIR\chrome.exe" "" "$INSTDIR\chrome.exe" 0
  CreateShortCut "$DESKTOP\${APP_NAME}.lnk" "$INSTDIR\chrome.exe" "" "$INSTDIR\chrome.exe" 0

  ; ---- Register with Windows as a web browser -----------------------------
  ;
  ; The same set Chromium's own per-user install writes through
  ; ShellUtil::RegisterChromeBrowser (chrome/installer/util/shell_util.cc:
  ; GetChromeProgIdEntries, GetShellIntegrationEntries,
  ; GetChromeAppRegistrationEntries, GetDirectLaunchEntries), all under HKCU:
  ; this is a per-user install, it needs no administrator, and Windows reads
  ; HKCU before HKLM.
  ;
  ; Every name carries the user's suffix — md5 of the SID, base32, 26
  ; characters — the one the browser itself computes (UserSpecificRegistrySuffix).
  ; A per-user ProgID without one would collide with another Chromium-derived
  ; browser, and ShellUtil::IsChromeRegistered checks the suffixed names before
  ; it trusts the registration. The ProgID prefixes, the base app id and the
  ; scheme are the install mode's (0031-windows-identity) and the strings are
  ; the ones chrome.dll holds (chromium_strings.grd), so the browser recognises
  ; what is written here. The names are written out because an installer cannot
  ; call into the browser; the check is the real one — install, then
  ; chrome://settings/defaultBrowser and Windows' Default apps page.
  ;
  ; The suffix comes from a PowerShell one-liner passed as -EncodedCommand
  ; (UTF-16LE base64) so no quoting survives the trip through NSIS and cmd.
  StrCpy $R9 "JABzAD0AWwBTAGUAYwB1AHIAaQB0AHkALgBQAHIAaQBuAGMAaQBwAGEAbAAuAFcAaQBuAGQAbwB3AHMASQBkAGUAbgB0AGkAdAB5AF0AOgA6AEcAZQB0AEMAdQByAHIAZQBuAHQAKAApAC4AVQBzAGUAcgAuAFYAYQBsAHUAZQA7ACQAaAA9AFsAUwBlAGMAdQByAGkAdAB5AC4AQwByAHkAcAB0AG8AZwByAGEAcABoAHkALgBNAEQANQBdADoAOgBDAHIAZQBhAHQAZQAoACkALgBDAG8AbQBwAHUAdABlAEgAYQBzAGgAKABbAFQAZQB4AHQALgBFAG4AYwBvAGQAaQBuAGcAXQA6ADoAQQBTAEMASQBJAC4ARwBlAHQAQgB5AHQAZQBzACgAJABzACkAKQA7ACQAYQA9ACcAQQBCAEMARABFAEYARwBIAEkASgBLAEwATQBOAE8AUABRAFIAUwBUAFUAVgBXAFgAWQBaADIAMwA0ADUANgA3ACcAOwAkAGIAPQAwADsAJAB2AD0AMAA7ACQAbwA9ACcAJwA7ACQAaAB8ACUAewAkAHYAPQAoACQAdgAtAHMAaABsACAAOAApAC0AYgBvAHIAJABfADsAJABiACsAPQA4ADsAdwBoAGkAbABlACgAJABiAC0AZwBlACAANQApAHsAJABiAC0APQA1ADsAJABvACsAPQAkAGEAWwAoACQAdgAtAHMAaAByACQAYgApAC0AYgBhAG4AZAAgADMAMQBdAH0AfQA7AGkAZgAoACQAYgApAHsAJABvACsAPQAkAGEAWwAoACQAdgAtAHMAaABsACgANQAtACQAYgApACkALQBiAGEAbgBkACAAMwAxAF0AfQA7AFsAQwBvAG4AcwBvAGwAZQBdADoAOgBPAHUAdAAuAFcAcgBpAHQAZQAoACQAbwApAA=="
  nsExec::ExecToStack "powershell -NoProfile -NonInteractive -EncodedCommand $R9"
  Pop $0 ; exit code
  Pop $R0 ; the suffix, e.g. .R7RDE42JOQPHHNPNRDKUX6TV7I
  StrCpy $R0 $R0 26
  StrLen $0 $R0
  StrCmp $0 26 registry_identity_ok
    MessageBox MB_ICONSTOP "Hook Browser could not work out this Windows user's registry identity, so it cannot register itself as a browser." /SD IDOK
    Abort
  registry_identity_ok:

  WriteRegStr HKCU "Software\${APP_ID}" "BrowserSuffix" "$R0"
  StrCpy $R1 "$INSTDIR\chrome.exe"
  StrCpy $R2 "$\"$INSTDIR\chrome.exe$\""
  StrCpy $R3 "$\"$INSTDIR\chrome.exe$\" --single-argument %1"

  ; The document ProgIDs: HTML and PDF.
  WriteRegStr HKCU "Software\Classes\HookHTML.$R0" "" "Hook Browser HTML Document"
  WriteRegStr HKCU "Software\Classes\HookHTML.$R0" "AppUserModelId" "${APP_ID}.$R0"
  WriteRegStr HKCU "Software\Classes\HookHTML.$R0\DefaultIcon" "" "$R1,3"
  WriteRegStr HKCU "Software\Classes\HookHTML.$R0\shell\open\command" "" "$R3"
  WriteRegStr HKCU "Software\Classes\HookHTML.$R0\Application" "AppUserModelId" "${APP_ID}.$R0"
  WriteRegStr HKCU "Software\Classes\HookHTML.$R0\Application" "ApplicationIcon" "$R1,0"
  WriteRegStr HKCU "Software\Classes\HookHTML.$R0\Application" "ApplicationName" "Hook Browser"
  WriteRegStr HKCU "Software\Classes\HookHTML.$R0\Application" "ApplicationDescription" "Access the Internet"
  WriteRegStr HKCU "Software\Classes\HookHTML.$R0\Application" "ApplicationCompany" "The Chromium Authors"

  WriteRegStr HKCU "Software\Classes\HookPDF.$R0" "" "Hook Browser PDF Document"
  WriteRegStr HKCU "Software\Classes\HookPDF.$R0" "AppUserModelId" "${APP_ID}.$R0"
  WriteRegStr HKCU "Software\Classes\HookPDF.$R0\DefaultIcon" "" "$R1,4"
  WriteRegStr HKCU "Software\Classes\HookPDF.$R0\shell\open\command" "" "$R3"
  WriteRegStr HKCU "Software\Classes\HookPDF.$R0\Application" "AppUserModelId" "${APP_ID}.$R0"
  WriteRegStr HKCU "Software\Classes\HookPDF.$R0\Application" "ApplicationIcon" "$R1,0"
  WriteRegStr HKCU "Software\Classes\HookPDF.$R0\Application" "ApplicationName" "Hook Browser"
  WriteRegStr HKCU "Software\Classes\HookPDF.$R0\Application" "ApplicationDescription" "Access the Internet"
  WriteRegStr HKCU "Software\Classes\HookPDF.$R0\Application" "ApplicationCompany" "The Chromium Authors"

  ; The Start Menu's Internet client and the Default Programs capabilities.
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0" "" "Hook Browser"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\shell\open\command" "" "$R2"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\DefaultIcon" "" "$R1,0"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\InstallInfo" "ReinstallCommand" "$R2 --make-default-browser"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\InstallInfo" "HideIconsCommand" "$R2 --hide-icons"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\InstallInfo" "ShowIconsCommand" "$R2 --show-icons"
  WriteRegDWORD HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\InstallInfo" "IconsVisible" 1
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\Capabilities" "ApplicationDescription" "Hook Browser is a web browser that runs webpages and applications with lightning speed. It's fast, stable, and easy to use. Browse the web more safely with malware and phishing protection built into Hook Browser."
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\Capabilities" "ApplicationIcon" "$R1,0"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\Capabilities" "ApplicationName" "Hook Browser"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\Capabilities\Startmenu" "StartMenuInternet" "Hook Browser.$R0"

  ; What Hook Browser can open: the file types and protocols Chromium claims.
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\Capabilities\FileAssociations" ".htm" "HookHTML.$R0"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\Capabilities\FileAssociations" ".html" "HookHTML.$R0"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\Capabilities\FileAssociations" ".mhtml" "HookHTML.$R0"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\Capabilities\FileAssociations" ".shtml" "HookHTML.$R0"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\Capabilities\FileAssociations" ".svg" "HookHTML.$R0"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\Capabilities\FileAssociations" ".xht" "HookHTML.$R0"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\Capabilities\FileAssociations" ".xhtml" "HookHTML.$R0"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\Capabilities\FileAssociations" ".webp" "HookHTML.$R0"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\Capabilities\FileAssociations" ".pdf" "HookPDF.$R0"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\Capabilities\URLAssociations" "http" "HookHTML.$R0"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\Capabilities\URLAssociations" "https" "HookHTML.$R0"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\Capabilities\URLAssociations" "irc" "HookHTML.$R0"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\Capabilities\URLAssociations" "mailto" "HookHTML.$R0"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\Capabilities\URLAssociations" "mms" "HookHTML.$R0"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\Capabilities\URLAssociations" "news" "HookHTML.$R0"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\Capabilities\URLAssociations" "nntp" "HookHTML.$R0"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\Capabilities\URLAssociations" "sms" "HookHTML.$R0"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\Capabilities\URLAssociations" "smsto" "HookHTML.$R0"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\Capabilities\URLAssociations" "snews" "HookHTML.$R0"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\Capabilities\URLAssociations" "tel" "HookHTML.$R0"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\Capabilities\URLAssociations" "urn" "HookHTML.$R0"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\Capabilities\URLAssociations" "webcal" "HookHTML.$R0"
  WriteRegStr HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0\Capabilities\URLAssociations" "hook-browser" "HookHTML.$R0"

  ; Registered with Default Programs: this is what puts Hook Browser in
  ; Windows' Default apps list and behind the ms-settings deep link.
  WriteRegStr HKCU "Software\RegisteredApplications" "Hook Browser.$R0" "Software\Clients\StartMenuInternet\Hook Browser.$R0\Capabilities"

  ; `chrome` in Run, and the "Open with" list for the file types.
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe" "" "$R1"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe" "Path" "$INSTDIR"
  WriteRegStr HKCU "Software\Classes\.htm\OpenWithProgids" "HookHTML.$R0" ""
  WriteRegStr HKCU "Software\Classes\.html\OpenWithProgids" "HookHTML.$R0" ""
  WriteRegStr HKCU "Software\Classes\.mhtml\OpenWithProgids" "HookHTML.$R0" ""
  WriteRegStr HKCU "Software\Classes\.shtml\OpenWithProgids" "HookHTML.$R0" ""
  WriteRegStr HKCU "Software\Classes\.svg\OpenWithProgids" "HookHTML.$R0" ""
  WriteRegStr HKCU "Software\Classes\.xht\OpenWithProgids" "HookHTML.$R0" ""
  WriteRegStr HKCU "Software\Classes\.xhtml\OpenWithProgids" "HookHTML.$R0" ""
  WriteRegStr HKCU "Software\Classes\.webp\OpenWithProgids" "HookHTML.$R0" ""
  WriteRegStr HKCU "Software\Classes\.pdf\OpenWithProgids" "HookPDF.$R0" ""

  ; The direct-launch scheme the browser answers (hook-browser://).
  WriteRegStr HKCU "Software\Classes\hook-browser" "" "URL:hook-browser"
  WriteRegStr HKCU "Software\Classes\hook-browser" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\hook-browser\shell\open\command" "" "$R3"
  WriteRegStr HKCU "Software\${APP_ID}" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}" "DisplayIcon" "$INSTDIR\chrome.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}" "Publisher" "${APP_PUBLISHER}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}" "NoModify" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}" "NoRepair" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}" "EstimatedSize" ${ESTIMATED_KB}
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  Delete "$DESKTOP\${APP_NAME}.lnk"
  RMDir /r "$SMPROGRAMS\${APP_NAME}"

  ; Take the browser registration back out — the keys the install wrote and
  ; the ones the browser adds when it is asked to make itself default (they
  ; are all inside these). The suffix was stored at install: it is derived
  ; from the user's SID, so it is not a value this script can recompute.
  ReadRegStr $R0 HKCU "Software\${APP_ID}" "BrowserSuffix"
  StrCmp $R0 "" uninstall_done
    DeleteRegValue HKCU "Software\RegisteredApplications" "Hook Browser.$R0"
    DeleteRegKey HKCU "Software\Clients\StartMenuInternet\Hook Browser.$R0"
    DeleteRegKey HKCU "Software\Classes\HookHTML.$R0"
    DeleteRegKey HKCU "Software\Classes\HookPDF.$R0"
    DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe"
    DeleteRegValue HKCU "Software\Classes\.htm\OpenWithProgids" "HookHTML.$R0"
    DeleteRegValue HKCU "Software\Classes\.html\OpenWithProgids" "HookHTML.$R0"
    DeleteRegValue HKCU "Software\Classes\.mhtml\OpenWithProgids" "HookHTML.$R0"
    DeleteRegValue HKCU "Software\Classes\.shtml\OpenWithProgids" "HookHTML.$R0"
    DeleteRegValue HKCU "Software\Classes\.svg\OpenWithProgids" "HookHTML.$R0"
    DeleteRegValue HKCU "Software\Classes\.xht\OpenWithProgids" "HookHTML.$R0"
    DeleteRegValue HKCU "Software\Classes\.xhtml\OpenWithProgids" "HookHTML.$R0"
    DeleteRegValue HKCU "Software\Classes\.webp\OpenWithProgids" "HookHTML.$R0"
    DeleteRegValue HKCU "Software\Classes\.pdf\OpenWithProgids" "HookPDF.$R0"
    DeleteRegKey HKCU "Software\Classes\hook-browser"
  uninstall_done:

  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}"
  DeleteRegKey HKCU "Software\${APP_ID}"
  RMDir /r "$INSTDIR"
SectionEnd
