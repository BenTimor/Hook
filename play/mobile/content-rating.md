# Hook on Google Play — content rating and target audience

Play Console routes this through the IARC questionnaire. The questions change;
these are the answers that match Hook, not a substitute for reading each screen.

## Target audience

- **Age groups: 16–17 and 18+.** The privacy policy says Hook is not intended
  for anyone under 16.
- **Appeals to children?** No.
- **Designed for families?** No.
- The app runs on phones and on Android tablets, but the interface is designed
  for a phone. Do not select "Designed for tablets" unless tablet screenshots
  and a tablet layout are added.

## Content rating questionnaire

| Topic | Answer | Notes |
| --- | --- | --- |
| Violence, blood, gore | No | Model replies can contain anything the model writes; reporting is the control. |
| Sexuality, nudity | No | Same. |
| Profanity, crude humor | No | Same. |
| Alcohol, tobacco, drugs | No | Same. |
| Gambling, simulated gambling | No | Hook has no games or wagering. |
| Horror, fear | No | — |
| User-generated content | **Yes** | Chats, Workspace tasks, documents, comments and names. A person can report an AI reply in every conversation; the preview can report a task comment or document. |
| Users interact with each other | **Limited** | The phone reads shared Workspace content but does not compose comments or person-to-person chat. The desktop products do. If IARC requires a binary answer, answer **Yes** and explain the read-only phone role. |
| Shares personal information with others | No | Chat content goes to the model provider the person chose, not to a public audience. Workspace sharing is a desktop action and is not public by default. |
| Shares location | No | No location permission. |
| Digital purchases | No | No purchase flow in this build. Credits are shown, not sold in the app. |
| Contains ads | No | No ad SDK. |
| Unrestricted web access | No | Links open in the system browser; there is no in-app browser. |
| AI-generated content | **Yes** | Chat replies and coding-agent output are model-generated. Every reply has **Report**. |
| Can users report offensive AI content? | **Yes** | The Report action is on the assistant message; reports go to the review queue (`scripts/ai-reports.sh`). |

If the questionnaire asks for the **expected rating**, do not pre-empt IARC.
The combination of an AI chatbot, user-generated Workspace content and a report
flow usually lands above "Everyone"; the assigned rating is the one to publish.

## Other App content declarations

| Item | Answer |
| --- | --- |
| Ads | **No ads.** |
| App access | Core app opens without an account; AI replies need a model provider. See `review-notes.md`. |
| News app | No. |
| COVID-19 contact tracing / status | No. |
| Data safety | See `data-safety.md`. |
| Government app | No. |
| Financial features | No. A prepaid balance is displayed; no lending, banking, payments or trading. |
| Health | No. |
| Political advertising | No. |
| AI-generated content declaration | **Yes** — the app is a generative-AI chat app. The listing's sample replies are AI-written text shown inside real app screenshots; declare listing assets that show model-written text as containing AI-generated content if the asset flow asks. |
| Photo and video permissions | **None requested.** Camera and Photos go through the system picker/intent; the app declares only `INTERNET`. |
| Sensitive permissions | None. |
| Foreground services | None. |
| Deep links | None required for review; Google Sign-In uses Credential Manager. |
| In-app updates | No Play Core in-app update flow. |

## Age gate and content

There is no age gate in the app. The store listing and privacy policy set the
intended audience at 16+, and Google Play distributes it on that basis. If a
reviewer asks for an age gate, that is a product change, not a listing tweak.
