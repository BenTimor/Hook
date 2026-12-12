# Capability justifications — HookWorkspace 0.1.9

Partner Center → your product → the capability questions. Paste one answer per
field.

Package: `HookWorkspace-0.1.9-x64.msix`
Identity: `BenTimor.HookWorkspace` · Publisher `CN=62C8B736-…`

## Why do you need the runFullTrust capability, and how will it be used in your product?

HookWorkspace is a full-trust Win32 desktop application, not a sandboxed WinRT
app. Its window is a Tauri (Rust) process that renders the interface with the
Evergreen WebView2 runtime, and it needs full trust for four concrete things:

1. Running as the user's normal desktop application with its own window and the
   standard system dialogs. "Export as PDF" asks for a destination with the
   Windows save dialog and the window writes the PDF itself with WebView2's
   PrintToPdf; adding a picture to a document opens the standard Windows file
   picker.
2. Reading and writing the user's own data in their roaming profile:
   `%APPDATA%\app.hook.workspace` (this product's settings, picture cache and
   sync state) and the shared `%APPDATA%\app.hook` folder, where `account.json`
   holds the signed-in account and the device id that every Hook product on the
   machine uses. That shared file is what makes one sign-in and one device across
   HookChat, HookWorkspace and Hook on a phone.
3. Working with the user's project folders. The built-in assistant can list the
   projects folder the user chose in Settings (by default
   `%USERPROFILE%\Documents\Hook`), read a project's files, and record notes in
   that project's own `AGENTS.md`. It never goes outside the folder the user
   configured.
4. Talking to the user's account at https://hookcode.io over HTTPS. A project —
   its boards, tasks, documents, roadmaps, brainstorms and members — is account
   data on the user's own account service, not a local file. Sign-in uses the
   OAuth device flow: the app opens the user's browser, the user approves, and
   the returned token is stored in the account file above. Links are opened in
   the user's default browser.

HookWorkspace does not start child processes and does not bundle or run a coding
engine — coding agents run in the separate Hook desktop app on a computer that
hosts them, and Workspace only drives them over the account connection. It does
not scan or enumerate the file system: it opens the folders named above plus
files the user picks, pastes or drops. The WebView2 runtime keeps its own browser
cache in the standard per-user location.

Shorter version, if the field is limited:

HookWorkspace is a Tauri/Win32 desktop app whose interface is rendered by the
WebView2 runtime, so it must run as a full-trust desktop process rather than in
the app sandbox. It uses that trust to keep its settings, picture cache and sync
state in `%APPDATA%\app.hook.workspace`, to share the signed-in account and
device id with the other Hook products through `%APPDATA%\app.hook\account.json`,
to let its assistant work inside the project folders the user configured, to call
the user's account service at https://hookcode.io over HTTPS, to write a PDF where
the user chooses in the save dialog, and to open links in the default browser. It
starts no child processes and runs no coding engine; it never touches files the
user did not name or configure.

## Why do you need the unvirtualizedResources capability, and how will it be used in your product?

MSIX normally redirects writes under `%APPDATA%` into a private per-package
folder. HookWorkspace is distributed two ways — this Store package and the direct
installer from hookcode.io — and its data folders are shared with the other Hook
products on the same PC, so that redirection would break three things:

1. The Store build and the direct build would stop seeing each other's settings
   and sign-in state, so a user who installed both would be signed out on one of
   them and the same computer would look like two devices on the account.
2. HookChat and HookWorkspace would stop sharing `%APPDATA%\app.hook`, which holds
   `account.json` (one sign-in for every product), the device id and the memory
   folder. Signing in to one product is supposed to sign in all of them.
3. Uninstalling the Store package would discard the virtual copy, which looks like
   the app deleted data that the direct build still uses and needs.

The manifest therefore declares `unvirtualizedResources`, disables file-system
write virtualization for the package (`desktop6:FileSystemWriteVirtualization`),
and — for Windows 10 versions that only understand the older form — excludes
exactly two directories: `%APPDATA%\app.hook.workspace` and the shared
`%APPDATA%\app.hook`. Nothing outside the user's own profile is written by the
app: it keeps JSON settings, a picture cache, sync state, the shared account
file, the notes it writes into a project folder the user configured, and the
files the user exports or asks to save. It writes no system folder, no registry
key and no location shared with other users.

Shorter version, if the field is limited:

MSIX would redirect `%APPDATA%` writes into a per-package folder, which would hide
the settings and sign-in that the direct installer wrote, stop this product from
sharing `%APPDATA%\app.hook\account.json` (one sign-in and one device id for
HookChat, HookWorkspace and Hook on a phone), and make uninstalling look like it
deleted the user's data. The capability is used to disable file-system write
virtualization for exactly two folders, `%APPDATA%\app.hook.workspace` and
`%APPDATA%\app.hook`, so the Store package writes the same ordinary user data as
the direct build. No system folder or registry key is written.
