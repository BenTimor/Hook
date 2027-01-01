# Hook appearance

Hook is a daily AI and Workspace tool. Keep its existing Inter and JetBrains
Mono typography, layout, density, radii, responsive behaviour and interactions.
The dark direction is calm, restrained and neutral, with Hook green as a small
recognizable signal. Colour changes must not alter Light Mode.

## Palette and roles

`packages/ui/src/tokens.css` is the source of truth. Use the existing
`data-theme` mechanism and shared `ThemeChoice`; do not add a parallel theme.

| Role | Dark token | Value |
| --- | --- | --- |
| Main canvas | `--canvas` | `#1a1a1a` |
| Navigation rail | `--surface-sidebar` | `#151515` |
| Quiet panel | `--panel` | `#202020` |
| Raised content / composer | `--panel-strong`, `--ivory` | `#242424` |
| Dialog, menu, tooltip, notification | `--surface-overlay` | `#282828` |
| Hover | `--panel-hover` | `#303030` |
| Selected control | `--surface-selected` | `#353535` |
| Divider | `--line` | `#383838` |
| Primary text | `--ink` | `#f0f0ed` |
| Secondary text | `--ink-2` | `#bcbcbc` |
| Supporting text | `--ink-3`, `--ink-4` | `#a0a0a0`, `#9b9b9b` |
| Hook green | `--accent` | `#a3b899` |
| Primary action / hover | `--action`, `--action-hover` | `#416d50`, `#4b7a5b` |
| Primary action text | `--on-action` | `#ffffff` |

Green belongs on primary actions, the send button, keyboard focus, links and
small meaningful selected indicators. Secondary actions, user messages,
navigation fills, tooltips, notifications and table headers stay neutral.
Filled CTAs use the deeper forest `--action` palette with white text; keep
`--accent` lighter for readable links and focus on charcoal. Use
`--action-active` for press feedback and `--action-border` for a clear boundary.
`--accent-soft` deliberately resolves to neutral gray in Dark Mode: existing
components also use that token for large regions.

Semantic success is the cooler `--ok`; warning, error and information have
their own tokens. Document colour annotations and Workspace status labels use
these shared roles. Never use a light-paper colour literal in a dark override.
Prefer opaque layers and subtle borders; avoid green gradients, glows and deep
shadows. Shadow colours use `--shade-rgb`, never the light text's `--ink-rgb`.

## States and rendering

Chat and standalone Workspace share `ProviderOnboarding.tsx` and its stylesheet;
the phone's provider stage uses the same shared `ModelProviders` onboarding
variant and stylesheet behind its own sign-in hero. The desktop welcome screen
uses the opaque canvas, a 76px Hook mark (64px on
narrow windows), a 34px title (30px narrow) and a 410px content column. Its header
stays fixed in the composition while Motion fades and translates only the body
between account choice, approval, loading and the inline provider form. Grouped
fields share one neutral raised surface with subtle dividers; the primary action
uses forest green. Name, endpoint and key are the shared `ModelProviders` workflow
in its onboarding variant, including inline errors and manual model entry.
The mark draws once on entry. Reduced motion removes the draw, translation and
spinner animation. Short windows scroll the setup content without hiding actions.
When the desktop scan finds providers, onboarding shows "Import from this
computer" in place of manual setup. Each row shows its source and a Select
button that toggles to a green Selected check. The forest-green "Import selected
(N)" and outlined "Import all (N)" buttons finish setup after a successful
import. The quiet "Add my own provider" link switches to manual setup. Manual
setup opens directly when the scan is empty. Its full-width OpenRouter button
sits above an OR divider, search and a two-column grid of branded presets. The
grid starts with six choices and expands in place. The desktop provider stage
uses a 520px column. After a manual save, "Want to add another provider?" offers
Continue beneath the saved providers. Settings › Models shows the import and
connection sections on one page with the full grid. A chosen preset opens the
grouped form with a back link, a “Get an API key” link and its note. The
account choice comes first; this provider step is always after it. The disabled-chat empty state is the `ProviderNeeded` banner above
the composer: a soft accent mark, one bold sentence, one line of explanation
and the two actions in the composer's width; on a phone the actions drop to a
full-width row. The disabled composer dims its field and actions rather than
hiding them.

The mobile palette also owns the system-facing canvas: HTML, body and root,
color-scheme/theme-color metadata, and iOS window/WebView/scroll-view backing
surfaces must agree. Native traits follow the selected palette; only the sign-in
hero overrides status icons to light. Dark screens suppress iOS edge fades so
gray/white system material cannot cover the dark safe areas. Use the canvas
token's RGB rather than maintaining another native palette.

Keep the existing short press, reveal and disclosure transitions and shared
reduced-motion fallback. Keyboard focus uses a visible green outline. The
composer's border owns its textarea focus indicator, avoiding a second box.
The shared `ModelProviders` form has one primary Add provider action: discover models,
then save them for the chat picker. Discovery shows a compact inline status
panel with a CPU mark and a moving ring; reduced motion keeps a static ring.
Only empty/failed discovery opens the shared manual-model dialog. On every product it
accepts comma-separated IDs, with all models saved and the first as default. Provider rows
show explicit Edit and Remove actions; edits retain the stored API key when its
field is blank. Name/default-model changes save directly, while connection
changes rediscover using the draft values before saving.
On phones, provider names and endpoint details sit above explicit Edit / Remove
actions, with 44px touch targets and 16px input text to avoid iOS focus zoom.
Android Back dismisses the model-entry dialog before the Settings page. The
same shared component owns discovery cancellation and comma-separated lists.
During phone discovery the form fields give way to the status panel and Cancel
action, keeping progress visible in the Settings sheet after the keyboard closes.
Below 640px the desktop Settings categories become a horizontal strip, keeping
the provider form readable at the same density as the other settings pages.
On phones, text always sits above a separate row of attachment, model and
send/stop controls. Keep a real layout gap between them; scrollable textarea
padding cannot reserve space for overlaid buttons at every scroll position.
The main chat and Workspace's chat dock share `Composer layout="stacked"`:
the draft takes the full width above attachments, model and Send, all inside
one rounded frame. The main chat leaves at least 44px for the writing area;
the dock keeps its compact sizing. Stop stays beside Send while steering an
agent. Reuse the shared searchable picker, keep personal providers before
Hook's catalogue, and cap its menu to the panel width even at the 320px minimum split.
The phone's Plus opens a small rounded popover anchored above the button,
not a full-width sheet. Camera and Photos have circular icon wells, 56px rows,
and direct native actions; Files carries a quiet Soon label and stays disabled.
Keep the conversation visible, use opaque palette surfaces in both themes,
and support outside-tap, Escape, Android back and keyboard menu navigation.
Disabled controls stay neutral and keep their existing interaction semantics.

Code uses a neutral `--surface-code` with Shiki's dark syntax colours. Canvas
charts read semantic tokens and redraw on theme changes; CSS alone cannot
recolour a canvas. Light chart defaults remain the print palette. Keep the
shared print reset and white-paper export contract intact.

## Evidence and future checks

The desktop window opens with the **app rail** at its leading edge: 68px wide,
the Hook mark on top (the brand, not a button), **Chat** and **Workspace**
below it as buttons with the name under the icon (the open one takes
`--surface-selected` and a 3px `--accent` bar on the rail's edge; tooltips
carry the name and Cmd/Ctrl+1 and +2), and **Settings** and the **account
disc** (the person's initials) at the bottom. In Dark Mode the rail takes
`--surface-rail`: the canvas grey (`--canvas`, #1a1a1a), a step lighter than
the sidebar beside it (`--surface-sidebar`, #151515), so the strip that
switches spaces is visible for the window's whole height without a tint of its
own. Light Mode leaves it transparent over the window's paper. Both spaces draw from one icon
family — one stroke, 1.8 at 19px: Lucide's `MessageSquare` for Chat and
`WorkspaceIcon` (@hook/ui) for Workspace, the Workspace mark's three shapes
(circle, square, triangle — triangle, square, circle read from the right) as a
line icon instead of its filled tile. The rail never puts a filled product
mark beside a line glyph. There is no Home space: the window opens in the last
space that was open. The rail is
`--surface-sidebar` with a `--line` divider, and the open space's own
sidebar — the chat list or the Workspace project rail — is the column beside
it. The account disc opens Settings on Account & Credits; neither sidebar
repeats a Settings row. On macOS the rail clears the traffic lights (38px top
padding); on Windows the rail is the drag region. A visited space stays
mounted: switching is instant and keeps an open document, its caret, the draft
and the scroll.

Workspace's Ask Hook action is labeled in the rail footer, separate from window
controls; in Hook the window's single Settings lives at the bottom of the app
rail instead of the Workspace rail. The chat starts at 380px with a visible grip on
its leading edge; pointer and keyboard resizing share the same bounds and
retain working room. Below 720px of workbench width it becomes a drawer with
no resizing handle. A quiet line/grip gains accent on hover, focus and drag;
resizing itself has no width animation. The composer and sent pictures reuse
Hook Chat's shared picker, paste/drop, six-image limit, thumbnails and lightbox.

Workspace's rail footer groups Ask Hook and Settings; account controls stay
inside Settings, matching the chat product. Its Settings uses the same shared
pages and sections as Hook Chat and Hook Web, so groups, labels, order, icons,
account row, credits card and section markup do not drift between products.
Show account identity and Sign out together on the Account & Credits settings
page, using the existing account row and a quiet button with a logout icon.
The credits card matches Hook Chat's USD amount, prepaid status and Add credits /
Refresh balance actions, with visible loading and failure states.
In narrow Workspace windows, settings categories become a horizontal scrollable
strip above the content so account details and credits retain usable width.

The project overview is a compact library. The user's project screenshot is
the before reference: preserve its warm paper palette, Inter typography and
quiet icons while replacing uneven type-specific columns with a complete list.
The Board toolbar supplies the local reference for tabs, search and restrained
counts; Sidebar and PopupMenu supply stable tree order and keyboard actions.
Design variance and motion stay low; information density is medium. Use a
23px project title, 12–13px item names, muted secondary metadata and tabular
counts. All text, icon and surface colors come from shared tokens in both themes.
Favorites form a compact personal shelf above a single list surface; recently
opened items form a quiet text strip. A shared New menu replaces repeated
creation buttons. Every item type has a consistent name, type, modified time
and actions. The table has no Location column; folder paths remain searchable
and folder navigation uses breadcrumbs. Narrow screens move type under the name and
keep type tabs scrollable. Menu reveals and drag insertion cues communicate
state; rows never animate incidental sorting changes. Reduced motion removes
the library reveal. Shared Dialog, TextFieldDialog, SelectMenu and PopupMenu
remain the controls; Lucide remains the icon source. No new UI dependency.
Favorites keep a uniform 122px content preview above their name: real Markdown,
board rows, milestone nodes, idea branches or folder children. They reuse the
existing QuickPreview renderer and lazy loading for documents and boards.
Thumbnail content is inert and clipped; opening the card, reordering by its
handle and removing the star remain separate. On narrow screens, preview cards
stay in the horizontal favorites strip rather than stacking above the library.
Verified with a populated project (nine documents and mixed item types) at
1440px, 1200px and 390px in light/dark themes: search, tabs, sorting, folder
navigation, rename/move, creation, People, drag/keyboard favorite ordering,
reload persistence, empty states and viewer permissions. The live announcement
is positioned inside the library so it cannot scroll the outer window shell.

Workspace boards keep three stable levels: the title and New task action,
saved-view tabs with personal/shared scope icons, then a compact toolbar with
temporary title search, Filter, Display and a result count. Display owns layout,
sorting, grouping and visible properties; the shared property schema belongs
under Board settings. Meaningful edits to a named view reveal compact Modified,
Save/Update and Reset controls in the toolbar; opening a view must not show
them. Personal working state is remembered automatically, while named snapshots
are saved explicitly. A lock beside each view switches visibility without a
copy, and only its owner can toggle it. Visibility choices pair a lock with
“Private (Only me)” and a people icon with “Shared”; keep both icons visible
and put the current selection's checkmark at the end. Keep tabs horizontally scrollable with
the New view plus immediately after the tabs, and let the toolbar wrap without
squeezing the board title. Saved-view actions live in a right-click context menu
(also Shift+F10 or touch long-press), keeping per-tab overflow buttons out of
the navigation row.
Menus use the shared overlay tokens and short reveal transition. Rows wait for
the view and task snapshot, and only a deliberate reorder runs the row motion;
loading and filtering must not animate an incorrect intermediate order.

The user's Claude-inspired direction supplies the restraint, not a replacement
layout. [Carbon's colour guidance](https://www.carbondesignsystem.com/building-blocks/foundations/color/overview)
supports semantic roles and progressively lighter dark layers;
[WCAG contrast guidance](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html)
sets the 4.5:1 normal-text target.

In a browser tab the account lives in the pane's header, and the installed
product is offered from the rail. A guest's Sign in with Google is the
top-right pill of the chat tab's header (`SignInButton`), not a card in the
middle of the hero: it stays above a conversation the guest is already having
with their own endpoint, and it stands down while Settings is open, where the
Account page draws its own Sign in row and Models lets a guest add one
endpoint. A failed
attempt or a refused callback is said on the composer's error line, the one
place the tab puts every other failure. The chat rail, Workspace's rail and
Workspace's sign-in card end with `InstallCta`: one accent-tinted row — a pill
under Workspace's sign-in button, where every other action is a pill and the
two share the card's content width so neither reads as the afterthought — that
opens the product's homepage section (`hookcode.io/#chat` for Hook,
`hookcode.io/#workspace` for Workspace) in a new tab, with the download and new-tab icons and the
sentence in its tooltip and accessible name. It is a row, not a second primary
action: the accent tints its surface and its type, and Dark Mode keeps the
neutral `--accent-soft` surface with sage ink. Only a browser draws it —
`isTauri()` keeps the desktop window and the macOS Workspace view from linking
to the product already running — and Workspace's 232px rail cannot hold "for
desktop" beside the two icons, so its label is "Get Hook Workspace" there; at
860px the rail is an icon strip and the row keeps its download icon alone.
Checked at 1440 × 900 and 860 × 900 in both themes, on the chat tab's hero,
Settings and Account pages and on Workspace's sign-in card and rail.

Validated in browser previews: desktop chat/history, enabled and disabled
composer, syntax highlighting, model menu, settings, report selection,
Workspace project, table, board, task details, document, filters and phone
home/settings at 390 × 844. Charts and highlighted code were also checked
through a temporary renderer fixture in both themes. Sampled stable rendered
text and 32 token foreground/surface pairs met 4.5:1. This is a contrast sample,
not a full accessibility certification. Recheck hover, focus, theme changes,
print/export and narrow screens when changing these roles.

---

[Documentation](README.md) · [Hook](../README.md)
