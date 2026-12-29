# Capability justifications — Hook Workspace 0.1.14

Partner Center → your product → the capability questions. Paste one answer per
field. (These are Workspace's answers; the chat app's are in
`msix/chat/store/capability-justification.md`.)

Package: `Hook-Workspace-0.1.14-x64.msix`
Identity: `BenTimor.HookWorkspace` · Publisher `CN=62C8B736-…`

## Why do you need the runFullTrust capability, and how will it be used in your product?

Hook Workspace is a full-trust Win32 desktop application; Partner Center asks for the justification
below. **The paragraph under it is one line and one paragraph** — paste it as it is, there
are no line breaks to clean up. It is under 500 characters.

```
Hook Workspace is a Win32 desktop app (Tauri/WebView2), not a sandboxed UWP app, so it needs full trust: to run its assistant in the project folders the user chooses, to serve a loopback-only preview of what it builds, to write PDFs and open pictures through the standard Windows dialogs, and to keep its settings and Hook's shared account file in the user's own profile. It starts no other process and writes no system folder or registry key.
```

If a reviewer asks for more, these are the four things that trust buys:

- Its own window and the standard Windows dialogs: "Export as PDF" picks a destination and
  the window writes the file, and adding a picture opens the file picker.
- Its own data in the user's roaming profile: `%APPDATA%\app.hook.workspace` (settings,
  picture cache, sync state), plus the account file every Hook product on the computer shares.
- The assistant working inside the project folders the user configured in Settings, and
  nowhere else.
- The user's account service at https://hookcode.io over HTTPS; links open in the default
  browser. It starts no child processes and runs no coding engine.

## unvirtualizedResources — not requested

This package does not declare `unvirtualizedResources` (it was denied for this
product in review, correctly: the app can work without it), and it does not use
`desktop6:FileSystemWriteVirtualization` or the `virtualization:` namespace. If
the submission form asks why the capability is absent, the answer is:

The one thing this app needs to be visible outside its own package is the account
file shared with Hook Chat and with Hook on the user's phone — one sign-in and one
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
