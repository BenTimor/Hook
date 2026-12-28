# Hook on Google Play — review notes and app access

Paste the relevant parts into **Play Console → App content → App access** and the
reviewer notes on the release. Fill the placeholders in Play Console only; never
commit the credentials.

## App access

Hook's main chat can be reviewed without a Hook account. Hook's own models need
an account with credits; a personal OpenAI-compatible provider does not.

**Option A — no account (fastest for the chat):**

1. Install and open Hook.
2. Choose **Use this phone on its own**.
3. Hook opens **Connect a provider** — it supports Bring Your Own Key (BYOK).
   Enter the review provider below and tap **Connect & continue**.
4. Pick a model and send a message. (**Skip for now** opens the app with the
   composer disabled until a provider is added in Settings → Models.)

```text
Base URL: <REVIEW_PROVIDER_BASE_URL>
API key:  <REVIEW_PROVIDER_KEY>
Model:    <REVIEW_MODEL_ID>
```

**Option B — full review (Workspace, sync, machines), recommended:**

Create a **dedicated review Google account**, not your personal one, and sign
in to Hook once to create its account. Give it a positive credit balance, so
Hook's model catalogue is offered, plus a sample Workspace project/board/task
and a document. A fresh phone uses Hook's default model until the reviewer picks
another one in the composer. That is enough to review the chat and Workspace
without handing over your own account. Add credits on the server with
`./scripts/waitlist-admin.sh --credits-add <email> <usd>`.

```text
Google account: <REVIEW_GOOGLE_EMAIL>
Password:       <REVIEW_GOOGLE_PASSWORD>
2FA backup code: <REVIEW_GOOGLE_BACKUP_CODE>
```

The app creates an approved account on the first Google sign-in, so a
reviewer's own Google account is accepted without a separate website signup.
That account starts with no credits, and Hook's catalogue is empty at zero, so
the dedicated funded account above is still what makes the default models and a
populated Workspace reviewable. Signing in again reuses the same account.

Add that Google account to the review device's system accounts first
(Settings → Passwords & accounts → Add account), because the app's **Sign in**
button opens Android's Credential Manager and lists the accounts already on the
device. Put the same instructions in Play Console → App access. A new sign-in
from the reviewer's country may trigger Google's security check, so keep the
2FA backup code available and be ready to approve the sign-in. Coding agents
still need a Hook computer online; the review account cannot exercise them
without one.

## What to look at

- **Home:** greeting, composer, model picker, history drawer.
- **Chat:** send a prompt, wait for the reply, open the model picker, and use
  **Report** on a reply. The report dialog is the in-app AI-content control.
- **Picture:** the **+** button opens Camera / Photos. The web build uses a file
  input; the Android build uses the native picker and camera intent. No storage
  or camera permission prompt is expected.
- **Workspace:** sign in with the review account, open the drawer → Workspace,
  tap a task, then open a board preview from a conversation. The phone's
  Workspace list is read-only; editing is a desktop feature.
- **Coding agents:** these run on a Hook computer, not on the phone. They are
  not required to review the chat. If a reviewer has a computer running Hook on
  the same account, turn on **Advanced mode** and use **Code on <machine>**.
- **Account deletion:** Settings → Account & Credits → Delete account. Do not use
  it on the shared review account — it deletes the account and ends the review.
  Use a throwaway account for that test; the web path is listed below.

## AI-generated content notes

- Hook is a generative-AI chat app. Replies and agent output are
  model-generated.
- Every reply has **Report**; a preview can report a task comment or document.
  Reports are reviewed through `scripts/ai-reports.sh`.
- Hook does not present model output as medical, legal or financial advice.
- The model picker shows the provider, the price and whether the model is known
  to see pictures, so the person can choose what handles their request.

## Account deletion

The in-app path is **Settings → Account & Credits → Delete account**. It calls
`DELETE /api/auth/account` after a typed **DELETE** confirmation, then returns
the phone to the sign-in screen. The server removes the account row, tokens,
devices, chats, memory, pictures, provider keys, owned Workspace projects, usage
rows, reports and the credit ledger; it closes the account's relay sockets.
Other people's projects survive, minus this member, their comments and their
assignments. The phone's local chats, pictures, memory and provider keys are
wiped as well.

The web link required by Play is:

```text
https://hookcode.io/privacy#removing
```

It offers the same deletion by email and documents the in-app path. Do not run
the in-app deletion on the shared review account unless the review is over;
use a throwaway account for that test.

## Reviewer checklist for the first upload

- [ ] Package is `app.hook.mobile`.
- [ ] The uploaded bundle is signed with the upload key and Play App Signing is
      enrolled.
- [ ] The Play app-signing SHA-1 is in the Android OAuth client; Google Sign-In
      works on a build installed from Play, not just a local one.
- [ ] The review provider or review Google account is filled in.
- [ ] The privacy policy covers the phone app and the deletion link is live.
- [ ] Data safety and content rating forms are complete.
- [ ] Internal testing track installs cleanly on a clean device.
