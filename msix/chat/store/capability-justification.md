# Capability justifications — HookChat 0.6.8

Partner Center → your product → the capability questions. Paste one answer per
field. (These are the chat app's answers; Workspace's are in
`msix/workspace/store/capability-justification.md`.)

Package: `HookChat-0.6.8-x64.msix`
Identity: `BenTimor.HookCode` · Publisher `CN=62C8B736-…` · Display name `HookChat`

## Why do you need the runFullTrust capability, and how will it be used in your product?

HookChat is a full-trust Win32 desktop application, not a sandboxed WinRT app.
Its window is a Tauri (Rust) process that renders the interface with the
Evergreen WebView2 runtime, and it needs full trust for four concrete things:

1. Running the agent on this computer. The agent engine is part of the
   application (QuickJS inside the Rust process, no Node or pi runtime); it reads
   and edits files in a project folder the user chooses (by default
   `%USERPROFILE%\Documents\Hook`), runs commands with a timeout, and can use the
   bundled git there. Work stops when the app quits.
2. Serving a live preview of the page an agent is building. A small HTTP server
   listens on the loopback interface only and serves files from the active
   project folder; nothing is exposed to the network.
3. Running as the user's normal desktop application with its own window, tray
   icon and the standard system dialogs. "Export as PDF" asks for a destination
   with the Windows save dialog and the window writes the PDF itself with
   WebView2's PrintToPdf; adding a picture opens the standard file picker.
4. Reading and writing the user's own data: `%APPDATA%\app.hook.chat`
   (conversations, settings, picture cache, imported history) and
   `%USERPROFILE%\.hook` (the shared folder described under
   `unvirtualizedResources` below, holding the signed-in account and the device
   id that every Hook product on the machine uses). Requests to the user's
   account go to https://hookcode.io over HTTPS; a model endpoint the user adds
   is called directly with the key the user entered.

HookChat opens only the folders named above. It does not scan or enumerate the
file system, and the commands it runs are the ones an agent writes while working
in the project folder the user chose.

Shorter version, if the field is limited:

HookChat is a Tauri/Win32 desktop app whose interface is rendered by the WebView2
runtime, so it must run as a full-trust desktop process rather than in the app
sandbox. It uses that trust to run its agent engine in-process and its bundled
git in a project folder the user chooses, to serve a loopback-only preview of the
page an agent is building, to write a PDF where the user chooses in the save
dialog, to keep conversations and settings in `%APPDATA%\app.hook.chat`, and to
read and write the account file every Hook product on the computer shares,
`%USERPROFILE%\.hook\account.json`. It opens no folder the user did not choose and
runs only commands the agent asks for in that folder.

## unvirtualizedResources — not requested

This package does not declare `unvirtualizedResources`, and it does not use
`desktop6:FileSystemWriteVirtualization` or the `virtualization:` namespace. If
the submission form asks why the capability is absent, the answer is:

The one thing this app needs to be visible outside its own package is the account
file shared with Hook Workspace and with Hook on the user's phone — one sign-in
and one device id for every Hook product on the machine. MSIX would redirect a
package's writes under `%APPDATA%` into a private per-package folder, so each
product would keep its own copy. Rather than ask for the restricted capability
that turns that redirection off, the shared folder lives at `%USERPROFILE%\.hook`,
outside `AppData` entirely, where MSIX writes through untouched. Each product is
still isolated in its own `%APPDATA%\app.hook.<product>` folder for its
conversations, settings and cache; only the account file, the memory files and
the browser channel descriptor sit in the shared folder, and all three are plain
JSON the app itself writes.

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
| Website | `https://hookcode.io` |
| Privacy policy | `https://hookcode.io/privacy` |

`waitlist/publicContent.ts` holds the routes those pages answer on, and
`waitlist/SiteLinks.tsx` is where the site links them.
