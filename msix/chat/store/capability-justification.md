# Capability justifications — HookChat 0.6.7

Partner Center → your product → the capability questions. Paste one answer per
field. (These are the chat app's answers; Workspace's are in
`msix/workspace/store/capability-justification.md`.)

Package: `HookChat-0.6.7-x64.msix`
Identity: `BenTimor.HookCode` · Publisher `CN=62C8B736-…` · Display name `HookChat`

## Why do you need the runFullTrust capability, and how will it be used in your product?

HookChat is a full-trust Win32 desktop application, not a sandboxed WinRT app.
Its window is a Tauri (Rust) process that renders the interface with the
Evergreen WebView2 runtime, and it needs full trust for four concrete things:

1. Running coding agents on this computer. The package ships its own Node
   runtime, the pi coding agent and a copy of git under `resources\`, and the app
   starts them as child processes to work inside a project folder the user
   chooses (by default `%USERPROFILE%\Documents\Hook`). An agent reads and edits
   files in that folder, runs commands with a timeout, and can use git there. The
   processes stop when the app quits.
2. Serving a live preview of the page an agent is building. A small HTTP server
   listens on the loopback interface only and serves files from the active
   project folder; nothing is exposed to the network.
3. Running as the user's normal desktop application with its own window, tray
   icon and the standard system dialogs. "Export as PDF" asks for a destination
   with the Windows save dialog and the window writes the PDF itself with
   WebView2's PrintToPdf; adding a picture opens the standard file picker.
4. Reading and writing the user's own data in their roaming profile:
   `%APPDATA%\app.hook.chat` (conversations, settings, picture cache, imported
   history) and the shared `%APPDATA%\app.hook` folder, where `account.json` holds
   the signed-in account and the device id that every Hook product on the machine
   uses. Requests to the user's account go to https://hookcode.io over HTTPS; a
   model endpoint the user adds is called directly with the key the user entered.

HookChat opens only the folders named above. It does not scan or enumerate the
file system, and the commands it runs are the ones an agent writes while working
in the project folder the user chose.

Shorter version, if the field is limited:

HookChat is a Tauri/Win32 desktop app whose interface is rendered by the WebView2
runtime, so it must run as a full-trust desktop process rather than in the app
sandbox. It uses that trust to run its bundled coding engine — its own Node
runtime, the pi agent and git, shipped inside the package — as child processes in
a project folder the user chooses, to serve a loopback-only preview of the page an
agent is building, to write a PDF where the user chooses in the save dialog, to
keep conversations and settings in `%APPDATA%\app.hook.chat`, and to share the
signed-in account and device id with the other Hook products through
`%APPDATA%\app.hook\account.json`. It opens no folder the user did not choose and
executes nothing it did not ship.

## Why do you need the unvirtualizedResources capability, and how will it be used in your product?

MSIX normally redirects writes under `%APPDATA%` into a private per-package
folder. HookChat is distributed two ways — this Store package and the direct
installer from hookcode.io — and its data folders are shared with the other Hook
products on the same PC, so that redirection would break three things:

1. The Store build and the direct build would stop seeing each other's
   conversations, settings and sign-in state, so a user who installed both would
   be signed out on one of them and the same computer would look like two devices
   on the account.
2. HookChat and HookWorkspace would stop sharing `%APPDATA%\app.hook`, which holds
   `account.json` (one sign-in for every product), the device id and the memory
   folder. Signing in to one product is supposed to sign in all of them.
3. Uninstalling the Store package would discard the virtual copy, which looks like
   the app deleted conversations the direct build still uses and needs.

The manifest therefore declares `unvirtualizedResources`, disables file-system
write virtualization for the package (`desktop6:FileSystemWriteVirtualization`),
and — for Windows 10 versions that only understand the older form — excludes
exactly two directories: `%APPDATA%\app.hook.chat` and the shared
`%APPDATA%\app.hook`. Nothing outside the user's own profile is written by the
app: it keeps JSON conversations, settings, a picture cache, sync state, the
shared account file, project folders the user chose, and the files the user
exports or asks to save. It writes no system folder, no registry key and no
location shared with other users.

Shorter version, if the field is limited:

MSIX would redirect `%APPDATA%` writes into a per-package folder, which would hide
the conversations and sign-in that the direct installer wrote, stop this product
from sharing `%APPDATA%\app.hook\account.json` (one sign-in and one device id for
HookChat, Hook Workspace and Hook on a phone), and make uninstalling look like it
deleted the user's conversations. The capability is used to disable file-system
write virtualization for exactly two folders, `%APPDATA%\app.hook.chat` and
`%APPDATA%\app.hook`, so the Store package writes the same ordinary user data as
the direct build. No system folder or registry key is written.
