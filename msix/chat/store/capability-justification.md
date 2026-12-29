# Capability justifications — Hook Chat 0.6.13

Partner Center → your product → the capability questions. Paste one answer per
field. (These are the chat app's answers; Workspace's are in
`msix/workspace/store/capability-justification.md`.)

Package: `Hook-Chat-0.6.13-x64.msix`
Identity: `BenTimor.HookCode` · Publisher `CN=62C8B736-…` · Display name `Hook Chat`

## Why do you need the runFullTrust capability, and how will it be used in your product?

Hook Chat is a full-trust Win32 desktop application; Partner Center asks for the justification
below. **The paragraph under it is one line and one paragraph** — paste it as it is, there
are no line breaks to clean up. It is under 500 characters.

```
Hook Chat is a Win32 desktop app (Tauri/WebView2), not a sandboxed UWP app, so it needs full trust: to run its AI agent in the project folders the user chooses (with a bundled git), to serve a loopback-only preview of the page it builds, to write PDFs and open pictures through the standard Windows dialogs, and to keep its conversations and Hook's shared account file in the user's own profile. It opens no folder the user did not choose.
```

If a reviewer asks for more, these are the four things that trust buys:

- Running the agent engine in-process, in a project folder the user chose, using the bundled
  git; work stops when the app quits.
- A preview server on the loopback interface only, serving files from that project folder.
- Its own window and the standard Windows dialogs: "Export as PDF" writes the file where the
  user picks, and adding a picture opens the file picker.
- Its conversations, settings and picture cache in `%APPDATA%\app.hook.chat`, plus the account
  file every Hook product on the computer shares.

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
