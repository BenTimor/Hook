# Hook on Google Play — Data safety answers

Use this as the answer sheet for **Play Console → App content → Data safety**.
Play's form changes; if a category below is not offered, skip it rather than
inventing an answer.

## Form summary

| Question | Answer |
| --- | --- |
| Does your app collect or share any of the required user data types? | **Yes** |
| Is all of the user data collected by your app encrypted in transit? | **Yes** |
| Do you provide a way for users to request that their data be deleted? | **Yes** |
| Account deletion URL | `https://hookcode.io/privacy#removing` |
| Does the app allow users to create an account from within the app? | **Yes** — the first Google sign-in creates an approved account. There is no separate signup form; the same sign-in screen is the only step. |
| Does the app let users sign in? | **Yes**, with Google. A person can also use the app locally without an account. |

Play treats the first sign-in as account creation. The app provides the in-app
deletion path (`Settings → Account & Credits → Delete account`) and the web
resource (`https://hookcode.io/privacy#removing`); answer those questions as
**Yes** and test both on the internal track.

## Data types

| Play category | Collected | Shared | Required or optional | Purpose | Why Hook has it | Processed ephemerally? |
| --- | --- | --- | --- | --- | --- | --- |
| Personal info → Email address | Yes | No | Optional — only collected when signing in; the app works locally without an account | Account management | Google Sign-In gives the verified address; the account is the same one the desktop uses. | No |
| Personal info → Name | Yes (only if Google returns it) | No | Optional | Account management, personalization | Used for the greeting and the account row. | No |
| Photos and videos → Photos | Yes (only when the person attaches one) | Yes — only if sent, to the model provider chosen for that request | Optional | App functionality | The composer's Camera/Photos actions use the system picker; no storage or camera permission is requested. A model that cannot see pictures receives a note instead. | No |
| Messages → Other in-app messages | Yes | Yes — with the model provider chosen for that request | Required for AI chat | App functionality | The chat text, prompts, tool results and any Workspace context are sent so a model can answer. | No |
| Files and docs → Documents or other files | Yes (only when a Workspace preview or task/document context is used) | Yes — with the model provider when the person asks the agent about it | Optional | App functionality | A document is displayed from the account; a Workspace tool can read account data for the agent. The phone does not upload a document from the device. | No |
| App activity → Other actions in the app | Yes | No | Optional — collected without an account too, on by default and off from Settings → Data & Sync → Usage analytics | Analytics | A fixed set of event kinds: opening the product, choosing local-only use, personal provider saved, removed, its model list loaded or used for a turn, a model or thinking level chosen, Cloud Sync enabled/disabled. Signed in, the account and plan label are stored with it; without an account, mode local/guest and a random per-install id. No message, path, endpoint, key, model name or IP address is stored in this record. | No |
| Device or other IDs → Device or other IDs | Yes | No | Optional — the machine registry id when signed in, and the random install id when no-account analytics is on | Account management, app functionality, analytics | The account's machine list stores a device id, name, platform and app version, so a phone can start work on a computer. Without an account a random per-install id in this product's settings lets repeat use count as one install. | No |
| App info and performance → Crash logs | Yes | No | Required | App functionality, Analytics | Uncaught errors, panics and React render errors are reported to Sentry (Functional Software, Inc., our processor) with the product, app version, error type, message and stack, and the account subject or the anonymous install id. Never a message, prompt, file, path, provider key, cookie or screenshot. No in-app switch; the DSN can be turned off only at build time. | No |
| App info and performance → Diagnostics | Yes | No | Required | App functionality, Analytics | The same Sentry error events: when an error happened, which product and version, and the account or install id, to diagnose failures. | No |
| Location | No | No | — | — | The app does not request location. | — |
| Contacts, calendar, SMS, call logs | No | No | — | — | No such permission or API. | — |
| Health and fitness | No | No | — | — | Not a health app. | — |
| Financial info | No | No | — | — | The app shows a prepaid credit balance, but does not collect payment details. Purchases are not offered in this build. | — |
| Web browsing history | No | No | — | — | No in-app browser history is collected. Links open in the system browser. | — |
| Audio / music files | No | No | — | — | Only photos are attached. | — |
| In-app search history | No | No | — | — | Chat search is local and is not sent. | — |
| Installed apps | No | No | — | — | Not collected. | — |

**Ephemeral processing.** Every collected row is stored, so every answer is
**No**. Account fields, chats, pictures, Workspace data, analytics events and
device records stay in the account or on the device until they are deleted. A
model provider may process a request transiently under its own policy, but
Hook's copy in the conversation is stored, so **Messages** and **Photos** are
not ephemeral either. Uncollected categories are marked `—`.

**Required or optional.** Email address, name and the account's machine
registry id are only collected for a signed-in account; a person can use Hook
locally without signing in, so declare them **optional** in Play Console.
App-activity analytics and the random install id are collected without an
account too, but on by default and switchable off in Settings → Data & Sync →
Usage analytics, so they are **optional** as well. The message text is part of
the chat's primary functionality and is **required** when a person uses chat.
Photos and Workspace documents are **optional** because the person chooses
whether to attach or use them.

### Error reporting (Sentry)

Crash logs and diagnostics are declared because a release build reports uncaught
errors to Sentry (see `docs/observability.md`): Rust panics, startup failures,
the first sync failure of a streak (an offline or gateway 502 is not reported),
browser-channel lifecycle failures, and the web frontend's unhandled errors,
promise rejections and React render errors. An event carries the product tag,
the app version, the error's type, message and stack, and the account subject
(or the anonymous install id when signed out). It never carries a message,
prompt, file, path, provider key, cookie, screenshot or breadcrumb. It goes only
to Hook's Sentry project, a processor acting on Hook's behalf, so it is declared
Collected and not Shared. There is no in-app switch; a build can leave the DSN
out (`HOOK_SENTRY_DSN=` or the per-product variable).

### Sharing detail

- **Model providers.** A request goes to the provider selected for that
  conversation: the person's own OpenAI-compatible endpoint, or Hook's relay
  when they spend credits. Hook's relay forwards to the upstream model provider
  named by the catalogue. The request contains the prompt, recent messages,
  tool definitions/results and, when the model accepts them, pictures. The
  provider's privacy policy applies.
- **Google.** Google processes the sign-in and returns the email, name and
  stable subject. Hook does not send Google the chat.
- **No sale, no advertising, no third-party analytics.** The only analytics
  endpoints are Hook's own `/api/events` (signed in) and
  `/api/events/anonymous` (no account, random install id); both are described
  above.

### Retention and deletion

- Chats, pictures, memory, project metadata and Workspace content stay in the
  account until the person deletes them or asks for the account to be deleted.
- A signed-out, local-only phone keeps its data on the device. Uninstalling the
  app removes the app's private storage, including its random analytics install
  id; the person can also delete individual chats in the drawer. The Usage
  analytics switch stops further no-account events.
- The privacy policy's **Removing your data** section
  (`https://hookcode.io/privacy#removing`) lists both the in-app path and the
  support address. The server then removes the account's chats, pictures,
  project data, provider keys and Workspace data.
- Reports of AI output are kept until reviewed and for as long as needed to
  handle the issue; the privacy policy records what a report contains.

### Before submitting

1. The privacy policy source now covers the phone app and the deletion path.
   It is not live until the site is deployed; deploy it before submitting so
   the listing and this form point at the current page.
2. The phone now has an in-app **Delete account** path (Settings → Account &
   Plan), backed by `DELETE /api/auth/account`. It also has the web path in the
   privacy policy. Test both on the internal track, and make sure the policy is
   deployed before pointing the Data safety form at it.
3. Do not declare "No data collected" or "No data shared". Both are false for a
   signed-in chat turn.

### Model usage metadata

When a request goes through Hook's relay, the server records the account id,
chat id, request time, model name, input/output/cached token counts, duration
and HTTP status. It is used to run the service and charge the prepaid balance.
The message content is not stored for that request. If Play's form asks where
this fits, declare it under **App activity → Other actions in the app**
(analytics and app functionality), not as financial information. The app also
reads the prepaid balance, but this build has no payment or purchase flow.
