# Capability justifications — HookWorkspace 0.1.10

Partner Center → your product → the capability questions. Paste one answer per
field. (These are Workspace's answers; the chat app's are in
`msix/chat/store/capability-justification.md`.)

Package: `HookWorkspace-0.1.10-x64.msix`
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
   sync state) and `%USERPROFILE%\.hook`, the shared folder described under
   `unvirtualizedResources` below, where `account.json` holds the signed-in
   account and the device id that every Hook product on the machine uses.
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
state in `%APPDATA%\app.hook.workspace`, to read and write the account file every
Hook product on the computer shares (`%USERPROFILE%\.hook\account.json`), to let
its assistant work inside the project folders the user configured, to call the
user's account service at https://hookcode.io over HTTPS, to write a PDF where the
user chooses in the save dialog, and to open links in the default browser. It
starts no child processes and runs no coding engine; it never touches files the
user did not name or configure.

## unvirtualizedResources — not requested

This package does not declare `unvirtualizedResources` (it was denied for this
product in review, correctly: the app can work without it), and it does not use
`desktop6:FileSystemWriteVirtualization` or the `virtualization:` namespace. If
the submission form asks why the capability is absent, the answer is:

The one thing this app needs to be visible outside its own package is the account
file shared with HookChat and with Hook on the user's phone — one sign-in and one
device id for every Hook product on the machine. MSIX redirects a package's writes
under `%APPDATA%` into a private per-package folder, so each product would keep
its own copy of that file and the same computer would look like two machines on
the account. Rather than ask for the restricted capability that turns that
redirection off, the shared folder lives at `%USERPROFILE%\.hook`, outside
`AppData` entirely, where MSIX writes through untouched. This product's own
boards, tasks, documents and cache stay in `%APPDATA%\app.hook.workspace`, where
MSIX manages them and removes them on uninstall.

Nothing outside the user's own profile is written: no system folder, no registry
key, and no location shared with other users.

## Support and developer URLs

Partner Center requires these as listing fields of their own
(Properties → Support contact / Website / Privacy policy), not as text in a
capability answer. A submission that leaves them blank is refused with "a valid
support contact or a developer website URL".

| Field | Value |
| --- | --- |
| Support contact | `https://hookcode.io/faq` |
| Support email | `support@hookcode.io` |
| Website (and the product page) | `https://hookcode.io/workspace` |
| Privacy policy | `https://hookcode.io/privacy` |

`waitlist/publicContent.ts` holds the routes those pages answer on, and
`waitlist/SiteLinks.tsx` is where the site links them.
