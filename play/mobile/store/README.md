# Hook on Google Play — store assets

The feature graphic and screenshots are 8-bit RGB PNG with no alpha channel.
The icon is a 32-bit RGBA PNG whose alpha is fully opaque, matching Play's icon
spec (Play applies its own mask). Upload the files from this folder; Play
resizes and crops the graphics where its layout needs to.

| File | Size | Use |
| --- | --- | --- |
| `icon-512.png` | 512 × 512 | App icon |
| `feature-graphic-1024x500.png` | 1024 × 500 | Feature graphic |
| `screenshots/01-home.png` | 1080 × 1920 (9:16) | Phone screenshot |
| `screenshots/02-chat.png` | 1080 × 1920 (9:16) | Phone screenshot |
| `screenshots/03-board-preview.png` | 1080 × 1920 (9:16) | Phone screenshot |
| `screenshots/04-tasks.png` | 1080 × 1920 (9:16) | Phone screenshot |
| `screenshots/05-task-preview.png` | 1080 × 1920 (9:16) | Phone screenshot |
| `screenshots/06-history.png` | 1080 × 1920 (9:16) | Phone screenshot |
| `screenshots/07-models.png` | 1080 × 1920 (9:16) | Phone screenshot |
| `screenshots/08-settings.png` | 1080 × 1920 (9:16) | Phone screenshot |

Play accepts 2–8 phone screenshots. All eight above fit; the first four are the
strongest and should be the order if fewer are used.

## What each screenshot shows

1. **Home** — the greeting, the composer and the quick-start rows. Account
   optional.
2. **Chat** — a real streamed answer, the model picker, the preview action and
   the Report action.
3. **Board preview** — a Workspace board drawn in the phone's bottom sheet, the
   same renderer the desktop panel uses.
4. **Tasks** — tasks across Workspace projects, read-only on the phone.
5. **Task preview** — a task's description and fields in a sheet.
6. **History** — the drawer with search, Today/Yesterday/Previous 7 days, and
   the account row.
7. **Models** — the model picker with price and vision hints, over the composer.
8. **Settings** — the shared Settings categories, including Account & Plan,
   Models, and Data & Sync.

The screenshots use the demo backend's sample account ("Sam", two sample chats
and the Q1 launch board). They are not screenshots of a real person's data.

## Feature graphic

The 1024×500 graphic is composed from two of the captures: the chat screen on
the front phone and the board preview on the back phone. The text is live text,
not a screenshot, so it stays sharp. It has no transparency.

## AI-generated content in the assets

The app screenshots contain model-written chat text. If Play Console's asset
flow asks whether an asset contains AI-generated content, answer **yes** for
the screenshots and the feature graphic (the feature graphic embeds one). The
images themselves are unedited app captures plus CSS layout; no generative
image tool was used.
