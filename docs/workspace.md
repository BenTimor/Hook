# Hook Workspace

Projects, boards, tasks, documents, roadmaps, permissions — and the service behind all of it.

![A document in the preview panel: a callout, a checklist, a table and keyboard keys](assets/hook-document.png)

![A board in the preview panel, beside the conversation that is discussing it](assets/hook-preview.png)

The second product. A project holds boards of tasks, Markdown documents,
roadmaps of milestones, brainstorms of ideas and the people they are shared with; folders organize
them, and can nest. It is its own installer
(`apps/workspace`, identifier `app.hook.workspace`) with the same window chrome,
the same account and the same chat beside it — and, on macOS, it is also inside
Hook's chat window.

The standalone desktop opens the same animated welcome surface as Hook Chat:
Google sign-in or local mode, followed by inline provider setup. It awaits account
provider sync before deciding whether setup is needed. **Skip for now** opens
Workspace with chat disabled; **Add a provider** in the composer returns to the
welcome form. A signed-in user can use projects without a provider. Without an
account the shell offers local chat and a sign-in prompt for projects, boards and
documents; it never requests Workspace account data. The embedded product uses
its host's gate, and the Workspace web sign-in flow is unchanged.

Contents:
[The window](#the-window-and-two-doors) ·
[Home and the rail](#home-and-the-rail) ·
[The tree](#the-tree) ·
[The project overview](#the-project-overview) ·
[Boards and properties](#boards-and-properties) ·
[Tasks, views and filters](#tasks-views-and-filters) ·
[Roles and the service](#roles-and-the-service-behind-the-window) ·
[Assignments and change tracking](#assignments-and-change-tracking) ·
[Documents](#documents) ·
[Roadmaps, brainstorms and comments](#roadmaps-brainstorms-and-comments) ·
[The agent in Workspace](#the-agent-in-workspace) ·
[Previews and the dock](#previews-and-the-dock) ·
[Folders, sync and the window](#folders-sync-and-the-window) ·
[Versioning](#versioning) ·
[Hook Workspace in a browser](#hook-workspace-in-a-browser)

## The window, and two doors

**Two doors, one Workspace.** The macOS Hook window switches between Chat and
Workspace at the top of either rail. The Workspace view is this product's own
UI: the same rail and tree, boards, documents, properties, templates, editor,
roles and `/api/ws` calls, rendered by `apps/chat/src/WorkspaceView.tsx` from
the `Workspace` component this app exports. It is not a Mac-only copy and there
is no second backend. Switching to Chat hides the view but not the store, so
the open project, board or document returns where it was. The standalone
installer above remains the Windows product, and the same UI also builds as a
standalone macOS app/DMG (`pnpm --dir apps/workspace run app:bundle`, unsigned,
native traffic lights, no bundled engine or MinGit); a macOS window uses the
system's traffic lights, so the chat window's chrome is the only one drawn.

## Home and the rail

Home surfaces pending invitations before the getting-started actions, with the
project name, inviter profile when available, and Accept/Decline buttons. Accept
opens the joined project. Home also lists existing projects and offers Create a
project and Plan with Hook. Home and Invites sit near the top of the rail;
the invite count stays visible while working inside a project.
The rail ends with **Settings**, matching Hook Chat. It uses the same shared
page directory and section components as Hook Chat and Hook Web: General,
Conversations, Account & Credits, Models, Memory, Data & Sync, Devices &
Projects, Extensions and About, in that order. Account identity and
**Sign out** live in **Settings → Account & Credits**. Signing out uses the shared
account operation and returns to sign-in; a failure keeps Settings open with
an error so the user can retry. The same page shows the prepaid USD balance
from the shared `credits_balance` command, with the same credits card and
actions as Hook Chat. Opening the page loads the balance; a refresh failure
keeps the last known amount and shows an error with a retry action. The Rust
half is the same `hook-core`, so memory, devices, the projects folder,
extensions, models and updates work through its commands; in
`workspace.hookcode.io` the browser answers the account-backed pages and
explains the computer-only ones.

## The tree

One rail, one tree: projects read as special folders (they are the unit of
sharing), and everything inside one — nested folders, boards, documents — is a
row under it. Nothing lives in a second column. Right-click anything in the
tree to rename, delete, create inside it, or move it to another folder; the
same menu opens from the plus on a project or folder. A board opens as a table
with one task per row, the board's own columns across, and a grip to reorder
the rows (the kanban is the second tab, not the only view).
The rail has one saved order across folders, boards, documents, roadmaps and
brainstorms. Opening, renaming or editing an item does not change that order;
new items appear first in their folder. Drag between rows to reorder, onto a
folder to move inside it, or onto the project to return to its top level.
The insertion line or folder highlight shows the destination, and hovering
over a folder opens it. **Move up / Move down** in the menu and
**Alt+ArrowUp / Alt+ArrowDown** on a focused row offer the same ordering without
dragging. Editors, managers and owners can move items within their project;
viewers cannot. A folder cannot contain itself or its descendants. Order and
folder changes are saved together by `PATCH /projects/:id/tree` and shared
with the project; expansion is still saved only on this device.

## The project overview

The project overview is a complete library: All, Boards, Documents, Roadmaps,
Brainstorms and Folders tabs share a name/folder search and Project order,
Name A–Z or Last updated sorting. The list shows name, type, last updated time
and actions, without a Location column. Project order follows the sidebar depth-first
without moving items when they are opened or edited. Nothing is truncated to
the four most recent items. Opening a folder scopes the library to its contents;
breadcrumbs navigate back. A single **New** menu creates all five item types in
the current folder; **People** opens members and invitations.
Favorites appear first as compact shortcuts for every item type. Drag their
handles, use Alt+ArrowUp/ArrowDown, or use the context menu to order them.
Favorite cards include a read-only content preview: documents and board tasks
load when visible, while roadmaps, brainstorms and folders use the project's
loaded milestones, ideas and children. Preview content is inert; clicking the
card opens the item, and the separate drag handle and star keep their actions.
Recently opened work appears in a separate compact strip without repeating
favorites. Favorites, recent history and the selected sort are device-local,
scoped to the account and project. Existing board/document shortcuts are kept.
Each row has an accessible actions button as well as a right-click/Shift+F10
menu for opening, favoriting, renaming and moving to a folder. Viewer accounts
can browse and manage personal favorites, while shared edits still require an
editor role. Folder moves use the same server-validated tree operation as the
sidebar, with cycles excluded from the destination picker.

## Boards and properties

Creating a board opens a **template picker** grouped for personal use, study,
product/engineering and business, plus a blank board. Templates are data, not
features: each one is just a name suggestion, a set of properties, a default
view and example rows. A to-do list, assignment tracker, roadmap, sprint, CRM
and content calendar are all the same board underneath.
`apps/workspace/src/lib/boardTemplates.ts` owns the presets.

A board's columns are **properties**. From **Properties** in the board header an
editor can add, rename, reorder, hide or remove them, and add/rename/reorder/
recolour/remove choice and status options. Supported types are title, text, long
text, number, checkbox, select, multi-select, status, person, date, date & time,
timeline, progress, URL, email and phone. Values live in the task's `fields`
object (status and assignees stay first-class columns), so adding a property
never requires a new database table. Simple boards only show the properties
their template chose; the table no longer invents an assignee column.

## Tasks, views and filters

Opening or creating a board task shows its details, description and comments in
a full task view with a properties sidebar for status, multiple assignees and
dates. The description uses the document formatting toolbar and automatically
saves edits. Back to board returns to the selected personal view. Saved views
are tabs below the board title, with personal/shared scope icons. Right-click
a saved view to rename, change visibility, set the default or delete it; Shift+F10 and
touch long-press open the same menu. The adjacent **+** (New view) saves the current
filters and display settings privately. Its lock switches the same view between
private and project-member visibility, without a copy. Only the view's creator
may change visibility or delete it, enforced by the server even for project
owners. The always-visible title search is temporary and
clears on switching views; use a Task title filter to save a search in a view.
**Filter** opens a searchable property list directly, and active filter chips
reopen their editor. Filtering
narrows both the table and board views by any property, with operators chosen
for its type; several rules combine with AND, and a rule's value list means any
of. Dates accept absolute values and the relative tokens `@today`,
`@this_week`, `@last_7_days` and `@next_7_days`, with a Week starts on choice
saved on the account. The board view can group by any status or select property,
and tasks can be sorted by one property. **Display** owns Table/Kanban layout,
sort, grouping, property visibility and personal column order. **Board settings
→ Manage properties** edits the shared schema. A narrow drag handle on each table header changes
column widths on this device only. The last row of the table is an inline quick
add: click **New task**, type a title and press Enter to append it without
opening the task view; if a filter would hide the new task, the window says so
instead of letting it vanish. The list waits for personal preferences and task
loading so it never flashes an unfiltered board. Manual task order uses
position, creation time and id everywhere; filtered drags preserve the slots
of hidden tasks and a property sort disables manual dragging.

## Roles, and the service behind the window

The important structural decision: **the workspace service is the product; the
window is a client.** `server/workspace.mjs` owns projects, memberships,
invitations, folders, boards, tasks, comments and documents, and enforces roles
on every request. That is what lets Hook's chat agent do the same work on a
machine where Workspace is not installed, and it is why there is no local merge
to write: a device applies `/api/ws/changes` and converges.

Roles: `viewer` reads, `editor` creates and edits, `manager` also invites
viewers and editors, `owner` deletes the project and transfers ownership. A
manager cannot mint another manager, and ownership only moves to someone who
accepted the invitation and is already a manager — the Workspace dialog says
that it is permanent and cannot be undone.

## Assignments and change tracking

- **Work is assigned by account, or by address before the account joins.** A
task holds an `assignees` list, so several people can own it; `assignee` mirrors
the first entry for older clients and tools. Each value is a member's account
subject. Someone invited has no subject on the project until they accept, so a
task assigned to them carries the address the invitation went to, and that is
all anyone sees of them. The members endpoint returns those addresses under
`pending` (for the people who can invite, like the invitations list); accepting
the invitation rewrites every matching entry to the account, each with a new
`seq`, so it becomes their name on every board and every device. An address that
already belongs to a member is stored as the subject in the first place, and
rows written before this rule are adopted when the service starts.

- **One cursor.** Every workspace row carries `seq` from one global counter;
  `GET /api/ws/changes?since=N` returns rows in projects the caller belongs to,
  tombstones included, bounded by rows and bytes. Clients keep the last `seq`.
- **Agent changes appear in the open workspace.** A successful tool write
  signals the window to fetch the existing changes feed immediately, even when
  no preview panel is open. Changes that arrive during a fetch request one
  follow-up fetch; the normal five-second poll still covers other windows and
  processes. The open document adopts a newer revision in place, including its
  paper, direction and orientation. External updates do not create autosaves or
  undo entries, and keep the caret in unchanged text. An unsaved document draft
  stays in the editor with **Load latest** / **Keep mine** choices; loading the
  latest version cancels the old pending autosave. Task and milestone
  descriptions also follow changes while their editor is clean. This uses
  revision-based refresh, without introducing simultaneous text merging.

## Documents

- **Documents are Markdown.** The buffer is the document, so there is no
  round-trip to lose formatting. A formatting toolbar adds headings, lists,
  checklists, links, inline styles, code blocks, dividers and Markdown tables.
  The formatted editor is the default and lets people edit table cells directly.
- **Formatting beyond Markdown is a directive, not HTML.** Inline styles are
  written in the text itself — `:red[…]`, `:green[…]`, `:blue[…]`, `:purple[…]`,
  `:mark[…]`, `:underline[…]`, `:kbd[…]` — and a callout is a block:
  `:::note[Title]` … `:::` (also `tip`, `warning`, `danger`). A label holds
  ordinary Markdown, so `:red[a **bold** word]` works, and blocks nest by adding
  a colon (`::::note[…]` around `:::tip[…]`). A word that is not a registered
  rule, an empty label and a block word used in a sentence all stay exactly as
  typed, so prose like `localhost:8080` is never reformatted. Raw HTML is not
  rendered at all — it is shown as the text it is — which is why every surface
  (the Workspace window, the chat side panel and the phone) draws the same
  document the same way, without a sanitizer.
  **Alignment is a block directive too**, not an HTML attribute or a class:
  `:::align{at=center}` wraps whole paragraphs and draws nothing itself. `start`
  and `end` follow the paragraph's direction; `left` and `right` are accepted
  on read but never written. Headings align, a list item or quote holds one with
  its container prefix, and a table cell keeps its own column alignment — an
  align fence aimed at a table is refused. Align fences never nest. **Clear
  alignment** removes the fence, returning the paragraph to its direction's
  default rather than forcing the left. The toolbar's alignment menu offers
  Start (with its physical side), Center, End and Justify, with Ctrl/Cmd+E/L/R/J
  and Ctrl/Cmd+Shift+E to clear. The value is in the Markdown, so it survives
  reopening, export, an agent's edit and Copy (which drops the fence).
  **`document-markdown.md` is the syntax**, written for a person and for
  the chat agent at once: the rules, where each works, what stays literal, the
  traps and the document options. The agent reads it on demand through the
  `document_markdown` tool instead of carrying it in every prompt, and
  `pnpm test:markdown` fails if a registered rule is missing from it.
  `packages/markdown/src/rules.ts` is the whole registry: one entry names a
  word, an element and a class, and the live editor, the toolbar and every
  preview pick it up together. Reading draws the page with `.hook-doc`
  (`packages/ui/src/tokens.css`), whose numbers are the formatted editor's, so
  the chat side panel, the phone sheet and the dashboard tile show a document
  the way the Workspace window does — direction and line breaks included.
  Editing behaves the way a word processor does:
  inline markup is invisible, so an edit only ever changes the text it wraps and
  the markers are put back around whatever survived. The caret stops at the
  content edge of a run — never on a marker — so an arrow key always crosses a
  visible character, a click at the end of a run lands inside it (typing
  continues the run), and Backspace removes a character rather than the colour.
  Delete the whole content and the construct goes with it. A callout or a picture is a unit instead: deleting at
  its edge removes it. Block markers follow the same rule: Backspace at a
  heading, list, quote or checkbox content edge joins a plain line above into
  that block and keeps the current marker; the first block does nothing, an
  empty block loses only its marker, and Delete never joins a marked block
  below. Each paragraph defaults to native first-strong direction detection
  (`dir="auto"`), so Hebrew and English can share a line without changing the
  whole document. Explicit document and passage directions still apply in the
  formatted view. Source mode also detects direction per line. CodeMirror reads
  each line's resolved direction for caret movement and selection. The
  editor's own scroller takes the document's direction too (`dir` on
  `.cm-editor` follows `documentDirection`): a right-to-left document in a
  left-to-right scroller keeps the vertical scrollbar on the right, and
  CodeMirror's drawn caret and selection layer then sits one scrollbar-width
  (about 16px) left of its text. Single
  clicks, shift-clicks and dragging use the browser's native caret hit testing
  (`caretPositionFromPoint` / `caretRangeFromPoint`), mapped back to the Markdown
  buffer. At an opposite-direction run's edge, preserving the native paragraph
  boundary keeps newly typed Hebrew on the clicked side of the English text.
  CodeMirror handles keyboard navigation, word/line selection and multiple
  cursor gestures. Its built-in `drawSelection`
  layer draws the caret on the selected side of a bidi boundary; the native
  caret stays hidden, since Chromium can draw it on the opposite side of the
  same text offset.
  The last deliberately chosen caret side is remembered while text is edited.
  Erasing back to that surviving insertion point restores its side, including
  at hidden formatting markers. When only horizontal spaces/tabs remain
  between that point and the caret, deleting a word keeps the same side too,
  whether erased character by character or as a selection. This never carries
  across another word or a paragraph break. A newer caret choice replaces the
  remembered one. The text itself is unchanged by this bookkeeping.
  Inline HTML from older documents
  (`<span class="hook-color-red">`, `<mark>`, `<u>`) is rewritten to the
  directive syntax when the service starts; a code sample keeps its HTML.
  One upstream trap to know: a fenced code block inside a callout must not
  contain a line of nothing but colons, because that closes the callout early.
  Give the callout one more colon than the sample needs.
  Use **Add image** in a document or task description to insert a web image or
  select a PNG, JPEG, GIF, or WebP file. You can also paste an image from the
  clipboard or drop an image file onto the editor. A picture you add is stored
  in the document's project and the Markdown keeps its id
  (`![caption](hook:picture/pic_…)`), so the text stays the size of text, the
  picture is the same picture in every document and chat that names it, and the
  people the document is shared with see it too. Large files are resized before
  they are uploaded; animated GIFs may become still images when resized. An
  older document whose picture is a `data:` URL still draws it —
  [Pictures](pictures.md) has the whole model.
  A document is one endless column unless its first line says otherwise. The
  **A4 / Scroll** button on the document's bar is that setting: it writes
  `::meta{pages=a4}` (or `pages=letter`) into the Markdown, so the paper travels
  with the text and an agent can read it. Pages are a layout over the same
  Markdown — turning them on moves no words — and every page is the paper
  itself: 210×297mm for A4, 8.5×11in for Letter, measured from the paper and
  never from its content. A page that ends three lines in is still a whole
  sheet; the editor draws the paper it is short of before the seam and the next
  sheet. Empty lines count toward the sheet, so pressing Enter past the foot of
  a page opens the next one. An empty page is full height too, whether a
  `::pagebreak` is typed by hand, written by the chat agent, or left at the very
  end of the document.
  **Orientation is the same kind of setting.** `layout=landscape` on the first
  line turns the whole document (and sets a scrolling document's writing width
  and PDF direction). The toolbar keeps text formatting, colour and images
  together on the left and the orientation button fixed on the right; the
  formatting group scrolls independently in a narrow pane. In **Scroll**, that
  button toggles portrait/landscape directly. In **A4 or Letter**, it opens a
  page-setup popover: choose Portrait or Landscape, then optionally enter page
  numbers in **Pages** (`1`, `1-3`, `1, 3-5`). Empty means all pages. Choosing a
  direction only changes the draft; **Apply to all pages**, **Apply to page 2**
  or **Apply to 3 pages** confirms the scope. Invalid ranges disable Apply and
  show the reason. Escape or clicking outside discards the draft. A range uses
  the pages as numbered before the change and is one undo step, even when
  its new widths reflow the text. Turning one page writes
  `::pagebreak{layout=landscape}` on the break that starts it and writes the old
  sheet back on the next break, so one page can sit sideways between portrait
  ones. The editor fits its widest sheet to the pane, scaling width, margins and
  type together, so no page is ever cut off at the side; the PDF still uses the
  paper's real millimetres.
  Turning a scrolling document widens its writing area as well as its paper.
  In pages mode the sheet uses the available editor pane, keeping its paper
  proportions and margins as it fits. List markers, nesting, tables and
  drawings stay inside those margins (a block is painted on the sheet, so it
  never shows a strip of canvas around it) in both left-to-right and
  right-to-left documents. Switching
  paper, orientation or back to scrolling recomputes the layout without
  retaining the previous sheet's text width or scale; changing one page is a
  single undo step.
  The first and last margins are part of the editor's content padding, so a
  click uses the same page geometry as the text, including at a reduced scale
  and in right-to-left lists.
  `::pagebreak` on a line of its own starts a page exactly there, in the editor,
  in a preview and in the PDF. The editor draws a dashed guide in Scroll and
  only the actual gap between sheets in A4/Letter mode. The toolbar writes it
  at the caret's line, and **Portrait page** / **Landscape page** at the foot of the
  editor add one after the last sheet and put the caret on it; they appear only
  when the scroll is at or near the end. Enter in bold, italic or another inline
  run keeps the run together by opening the line above or below it, or closing
  and reopening it when the line splits. Changing the paper (A4 or Letter)
  re-lays the document out at once, without a restart: the caret stays where it
  was. The switch warns before it turns pages on: the document is laid out
  again, and turning pages off does not bring the page boundaries back. The
  choice is per document (there is no project-wide default), and the bar shows
  which mode and orientation are on without opening anything. A
  half-width surface — the chat's side panel, the Hook Browser dock, the phone
  sheet — deliberately reads the document as one column, with each break as the
  same seam instead of a page frame; it never draws half a sheet. A PDF of a
  paginated document has the screen's page count and cuts at the screen's
  breaks. A document that mixes orientations is
  written one run of sheets at a time and the parts are merged, so a landscape
  page stays landscape in the file.
  **Zoom is the reader's, not the document's.** Ctrl + wheel zooms the document
  in and out in steps from 50% to 300% (on a Mac ⌘ + wheel and a trackpad pinch
  are the same gesture, and Ctrl/Cmd + `+` and `−` do it from the keyboard),
  holding the point under the cursor still while the page scales. The editor
  scales as a whole — text, tables, drawings and pictures together — so the
  document bar, the toolbar and the rest of the window keep their own size; in
  pages mode the sheet grows and scrolls sideways like a PDF reader, with the
  page breaks staying where the editor measured them. The document bar shows the
  percentage between **−** and **+**; pressing the percentage (or Ctrl/Cmd + 0)
  returns to 100%. The zoom is remembered on this machine
  (`hook.workspace.document.zoom` in localStorage) and is never written into the
  Markdown or its metadata, so another reader sees the document at their own
  zoom.
  In the formatted editor, Backspace and Delete remove an adjacent image as a unit.
  Hover over a web link for its address and open action, or Ctrl-click it to open.
  Document options also offers Markdown source editing, **Export PDF** and
  deletion. In the Workspace menu the page field sits beside **Export PDF**: an
  empty field exports every page, a range (`1`, `1,3`, `1-3, 7, 9-12`) picks
  pages. Ranges are inclusive, spaces are ignored, duplicates collapse, and a
  page past the end is refused with the real count. Only the chosen pages print,
  in document order; a sheet carries no page number of its own, and a subset
  says so in the file name (`report-p1-3.pdf`). **A PDF is always paginated:** it
  uses the document's own paper, or A4 when the document is being written as one
  continuous column. The document itself is not changed; only its export copy is
  laid out.
  **The PDF writer** writes the document, not the window: the buffer is
  drawn once outside the editor (CodeMirror only holds the lines it is showing),
  the print stylesheet hides the app around it, and the platform's print engine
  draws the sheet — WebView2's `PrintToPdf` straight into a file the person
  names, the system print dialog everywhere else. Each exported page is the
  paper itself at 100% real size, with the export copy's `::pagebreak` at every
  automatic page start (in the copy only; the document is not changed), so the
  PDF has the same page count and the same cuts as the screen, including an
  empty last page. A start the editor measured inside a fenced code block
  closes the fence above the marker and opens it again below it, with the same
  language, so a long code block flows across pages and the marker is never
  printed as a line of the program.
  A document preview in the chat panel, the Hook Browser dock and the phone
  sheet carries the same two actions in its header: **Open in Workspace** lands
  on that document (on the phone it opens the document screen and Back returns
  to the chat), and **Export** opens the PDF dialog on the copy the panel is
  showing. An empty page field exports every page and the button reads **Quick Export**. If the document changed since
  the panel loaded, the dialog says so before it writes. Viewers can export what
  they can read.
  The toolbar's direction button
  asks the document itself: with nothing selected it
  writes `::meta{direction=rtl}` as the first line (or takes it off), and with a
  selection it fences those lines in `:::rtl` … `:::` (or `:::ltr`), a second
  press taking the fence off. So the direction travels with the Markdown, is
  applied to the editor and every preview, and the chat agent sets it the same
  way through `workspace_documents`.
  A write carries the revision it was based
  on; a stale one is refused with the current copy rather than silently overwriting
  someone else's paragraph.

### Editing a document by the piece

- **The agent changes a document by the piece, never by the whole.**
  `workspace_documents` with action `edit` carries a list of operations and
  writes them back as one revision: `replace` (an exact run of text, refused if
  it is not unique unless `all` is true), `replace_section` (the lines under a
  heading, the heading kept), `insert_after_section` and
  `insert_before_section`, `delete_section` and `append`. A section is addressed
  by its heading (`Pricing`) or a path (`Pricing > Cards`), and `occurrence`
  picks between headings that share a name. `outline` returns the heading tree
  and `get` with a `section` returns just that part, so a 512 KB document can be
  changed without being retyped — which is what made whole-document writes
  expensive and, when a model restated a paragraph it did not mean to touch,
  lossy. A task's description takes the same `edits`, because it is Markdown too.
  The surgery is `crates/hook-core/src/markdown_edit.rs`: a heading inside a
  fenced code block is code, `>` in a heading is matched whole before the string
  is read as a path, line endings are normalised to LF, and an edit that would
  leave a `:::note[…]` callout unclosed is refused rather than written. A refused
  write hands back the current headings, so re-aiming the change is a correction
  instead of a re-read.

## Roadmaps, brainstorms and comments

- **A roadmap is a project item; milestones live inside it.** A roadmap sits in
  the tree and the project overview like a board or document. It opens as a
  horizontal timeline where each milestone is a large circle carrying its date,
  status, title and description preview, connected by a line. It scrolls left
  to right with momentum and elastic edges, supports drag from anywhere and
  Ctrl + wheel zoom, and never jumps back to the start when you click a
  milestone. Clicking a circle opens that milestone in a centered panel
  (title, status, date and description), never a side drawer. The panel owns its
  vertical scroll and fits whatever room the page has, so the chat beside it
  cannot clip the close button or the date. The description uses the same
  Markdown editor as documents, with a deliberately small toolbar: bold,
  italic, underline, and explicit RTL/LTR. Those buttons write the same
  `**`, `*`, `:u[…]`/`:underline[…]`, `::meta{direction=…}` and
  `:::rtl`/`:::ltr` forms a document does; the fences stay invisible, a second
  press removes them, and undo reverses one choice. All other formatting stays
  in documents. Hovering a gap or using the always-visible right-edge button
  adds another milestone there, dated one day after the milestone before it.
  Milestones themselves are not tree items. A Timeline/List switch at the top
  keeps the same roadmap readable as rows (date, status, title and description),
  and the choice is remembered on the device. The chat is a resizable split
  beside the page; its separator supports dragging, arrow keys, Home/End and
  a double-click reset. Width is remembered on this device, clamped to
  320–760px while leaving 360px for the work. Below 720px of
  working space it becomes a drawer over the page, closed by its own X. Closing
  it hides the mounted panel, so the draft, the selected chat and its scroll
  survive; reopening loses nothing. The split, the preview timeline and the
  scrollbars use logical sides, so a Hebrew window flips them without a content
  jump. The milestone's close control sits at the inline start, which keeps it
  reachable when the chat is the drawer over the page.
- **A brainstorm is a word with ideas around it.** It sits in the tree and the
  project overview like a roadmap. The page draws the brainstorm's name in the
  middle and places every idea around it, connected by a line. The name wraps
  to two lines in a wider center so a real title is not cut to an ellipsis.
  Ideas are text only and carry a position; the map is laid out from that order,
  so two people see the same shape. Adding and removing an idea is immediate for
  everyone in the project. A Map/List switch at the top shows the same ideas as
  numbered rows, with the choice remembered on the device. Right-click an idea
  in either view for Edit and Delete; in the list a row (or its grip) drags to
  change the stored order. Both lists follow the text's own direction, so Hebrew
  and Arabic ideas align from the right.
- **A board has per-user views, and an optional shared preset.** Filtering is
  personal: `ws_board_prefs` holds one state per account per board
  (`GET/PATCH /api/ws/boards/:id/prefs`, with a `rev` for conflicts). The state
  carries the working `filters`, `hiddenColumns`, `columnOrder`, one `sort`,
  `groupBy`, `layout`, the active view and the person's private `views`. It is
  not put in the board row or the project changes feed, so one person's filter
  can never appear in another person's window. A personal view is saved with an
  explicit Save. Only meaningful changes show a compact Modified / Save changes
  (Update view for shared views) and Reset action in the toolbar, without a
  banner. Equality ignores JSON property order, generated rule ids and the
  order of any-of selections. All tasks remembers its own personal lens.
  The working lens auto-saves, with Saving / Saved / Retry feedback;
  acknowledgements never replace a newer draft, and leaving flushes pending
  edits before a reopen loads the saved state. An explicit shared-view update
  carries only that view's settings in the preference request's `viewChanges`
  outbox; the server commits both the snapshot and the personal state together.
  "All tasks" is a real personal choice too: it wins over the board default.
  Shared views stay on the board row (`views`, `default_view` in `ws_boards`).
  An editor may create or edit a shared view. Each view has an immutable `owner`
  account id. `PATCH /boards/:id/views/:viewId` moves it atomically between
  scopes while preserving its id, name, settings and selection. Ownership
  cannot be reassigned by a board or preference write. Existing shared views
  without a recorded creator are adopted to the project owner once during
  migration. Only a manager or owner may set the board default; making its view
  private clears the default automatically. A board
  default is only the starting point for a person with no personal state.
  Column widths are the exception: they are device-local in `localStorage`
  because a phone and a desktop do not have the same pixels. Removing a member
  soft-deletes their prefs for 30 days; a re-invite inside that window restores
  them, while deleting the board or project removes them with it.
- **The filter shape is one rule per column: `{field, op, value}`.** `field` is
  a column id or `title` (free text in the title only - a description is a
  document, not a row). The operators are chosen by type: text uses contains /
  not_contains / empty / not_empty; number and progress use is / gt / lt /
  empty / not_empty; select, multi-select, status and person use is / is_not /
  empty / not_empty (an array means any-of for is and none-of for is_not);
  checkbox uses checked/unchecked; date, datetime and timeline add `between`.
  `value` is a string or a list of strings, and rules combine with AND. Date
  values may be ISO dates or `@today`, `@this_week`, `@last_7_days` and
  `@next_7_days`; the token stays in the view and is evaluated at read time.
  `@this_week` uses the account-wide `weekStart` preference
  (`GET/PATCH /api/ws/me/prefs`, default `auto`), and the filter editor shows the
  effective date range beside a small Week starts on control. Individual date
  columns offer "Past due" (`< @today`); the generic Overdue recipe waits for
  a board-level due-date column and Done option, which do not exist yet.
  A rule's column or option may be removed, or its type may change: the server
  and the window drop the stale value, hidden id, order, sort or group instead
  of leaving an empty board, and the window explains the cleanup. The window
  filters in `apps/workspace/src/lib/boardFilters.ts`; the agent tools filter
  the same shape in `crates/hook-core/src/workspace.rs`.
- **Comments know how they were written.** `author_kind` is `user` or `agent`,
  and an agent comment carries the conversation it came from, so a teammate sees
  "via Hook agent" instead of mistaking it for something the user typed. The
  author can edit or delete their own comment; a manager or owner can edit or
  delete any comment on the task.

## The agent in Workspace

- **The chat agent can do everything a person can, except transfer ownership.**
  `workspace_projects`, `workspace_folders`, `workspace_boards`,
  `workspace_tasks`, `workspace_comments`, `workspace_documents`,
  `workspace_roadmaps`, `workspace_milestones`, `workspace_brainstorms`,
  `workspace_brainstorm_ideas`, `workspace_members`, `workspace_invites` and
  `workspace_preview` are ordinary
  chat tools (`crates/hook-core/src/workspace.rs`) that call the account API with
  the user's token, so the server checks the user's real role. `document_markdown`
  is the one that answers from the binary: the dialect's reference, so a style it
  writes is a style documents can render. `workspace_boards` also owns views:
  `views`, `create_view`, `update_view`, `delete_view`, `share_view`, `set_view_visibility` and
  `set_default_view`. `create_view` defaults to a personal view; `scope:
  "project"` creates a project-visible view. `share_view` changes visibility
  without copying, and only the view owner can use `set_view_visibility` to
  lock/unlock it. `makeDefault` is accepted only
  for a shared view and enforced by the server for managers/owners.
  `workspace_tasks` `list` accepts `view`, `filters` or `search`, reports
  `total`/`shown`, and defaults to the whole board rather than a person's
  active view. `workspace_preview` for a board defaults to the whole board too;
  a named view is opt-in.
- **Who is asking is context, not a deduction.** Every chat agent request ends
  with a `## Who you are talking to` block naming the signed-in person: their
  name, address, account subject and plan (`turn.rs::identity_frame`). It is a
  trailing frame rather than part of the instructions because the instructions
  are cached and shared by every account on this machine, and the account can
  change between turns. This is what stops the agent answering as the person
  whose name is on most of the board: an editor looking at the owner's board
  used to be answered as the owner. The role is per project. The Workspace
  window sends `Project: ...` and, on the next line, the signed-in person's
  role there in the context it already pushes, so a switch of project updates
  the role instead of carrying the last one; `workspace_members` marks the
  caller's row with `you: true` and repeats it under `you` for anyone who did
  not get the context. `workspace_tasks` accepts `me` in a person filter and as
  an `assignee`, resolved to the account subject in
  `crates/hook-core/src/workspace.rs`, so "what is assigned to me" is one rule
  and never a name match. The block is built in `hook-core`, so the desktop
  window, the 380px dock, Hook Browser's dock and the phone answer the same
  way.

## Previews and the dock

- **Previews.** `workspace_preview` puts a task, board, document, roadmap or brainstorm in the preview
  panel. It is a second kind of preview next to the HTML page an agent can show,
  and the panel renders it directly instead of in an iframe. A roadmap
  draws its milestones on a vertical timeline. A brainstorm
  shows its central word with the ideas around it, or the ideas as a list when
  the panel is too narrow for a ring. A board preview defaults to the whole
  board; the agent may name a `view` or narrow it with its own `filters`; the
  panel shows the view's name and "N of M tasks", so a partial answer is never
  mistaken for the whole board. Every conversation opens it through the same
  `EngineHost`: the agent's turn and a sub-agent's turn both call
  `turn::workspace_tool`, which is the tool plus the panel half, so a preview
  asked for from either appears exactly as it does from the chat agent.

## Folders, sync and the window

- **Folders are rows, not a client feature.** A folder carries a name, an
  optional parent and a position; a board, a document, a roadmap or a
  brainstorm carries a `folderId`. Deleting a folder deletes what it holds — nested folders, boards with their
  tasks and comments, documents, roadmaps and their milestones, brainstorms
  and their ideas — each row a tombstone of its own, and the
  dialog counts what goes before it happens. Two people see the same tree
  because it is the project's, not theirs.
- **The window is online-first.** The server is the source of truth, so the app
  keeps an in-memory copy and applies `/api/ws/changes` every five seconds while
  visible (and on focus). Nothing on disk can drift from the account, and there
  is no merge to get wrong. Offline work is the next step, not a promise made
  here.
- **The chat sits beside the work.** A collapsible right-hand panel embeds the
  same conversations as Hook (`packages/chat`). **Ask Hook** above Settings in
  the left rail opens it; the window-control area contains only window controls.
  It starts at 380px and can be widened,
  not a reduced panel: the same greeting and suggestions on an empty
  conversation, the same thread and composer, and one button that covers the
  column with the conversation list — search and new chat included — because a
  panel inside a panel cannot show both. The thread, the messages and the
  composer are the ones the chat window renders, so there is one chat surface
  to fix, not two. It has no preview panel; a preview is a
  wide, page-shaped thing. The composer accepts up to six images through its
  picker, clipboard paste or drop, including a message with pictures alone.
  It uses Hook Chat's resize-before-send and image storage commands, and sent
  pictures open in the same lightbox. Draft text and pictures survive hiding
  the dock; starting or selecting another chat clears them. A failed send keeps
  them available to retry. The window tells
  the backend what it is showing — project, board, open task, selected text — and
  that rides on the next request as context, so "summarise this board" means the
  board on screen. The context is never stored in the chat.

## Versioning

- **Its own version slot.** `/api/releases/workspace` publishes the Workspace
  version and floor; the chat app keeps its historical URL. Workspace ships
  through the Microsoft Store like the chat app, so the server serves no
  installer for either product — the index names the versions and never bytes.
  Installers are still uploaded under versioned names and the index is swapped
  last, exactly like the chat app.

## Hook Workspace in a browser

`workspace.hookcode.io` is this product in a page. `apps/workspace-web` mounts
the very same `Workspace` export from `apps/workspace/src/App.tsx` — the rail,
the tree, boards with their views and filters, the document editor, roadmaps,
brainstorms, settings — with the desktop's three stylesheets in the desktop's
order. There is no second Workspace UI and no second data model; a change to one
shows up in both, which is the point.

What a page does not have is the Rust half. Every call was already decided in one
place — `apps/workspace/src/lib/bridge.ts`, `isTauri() ? invoke : demo` — so it
grew one more answer instead of a second client: `setWebHooks` / `setWebApi`
install a browser's implementation before React mounts. `call()`, the single
function behind all forty-odd endpoints, then asks the account service at
`{origin}/api/ws…` with the session's bearer token, and the auth, settings,
credits and sync calls are answered by `apps/workspace-web/src/web.ts`. A method a
web host leaves out keeps the desktop's demo answer, which is why
`pnpm workspace:web` (the mock people design against) still behaves exactly as it
did.

The Workspace tab shares Google sign-in with the landing site and Chat. On
startup `@hook/account` exchanges the host-only session on `hookcode.io` for
an in-memory API token. Sign out ends that browser session on all three sites.

Three differences are deliberate rather than missing:

- **The chat dock is not mounted.** "Ask Hook" needs an engine beside it; this
  product has the chat tab instead, so the rail's Chat row opens
  `chat.hookcode.io` and no dock is drawn. The desktop window and the macOS
  Workspace view still have it.
- **Export as PDF** is the browser's print dialog ("Save as PDF"), the same
  `direct: false` answer the desktop gives on macOS. A document that mixes page
  orientations cannot be merged in a page, and says so.
- **Finding a model endpoint's models** asks the endpoint from the page, so it
  works where that endpoint allows a browser to call it. Adding the provider in
  Hook on a computer always works, and reaches this account through the
  encrypted endpoint copy.

A browser also offers what the window already is. The rail ends with
`InstallCta` — "Get Hook Workspace", `hookcode.io/#workspace` in a new tab — and
the sign-in card carries the same link as a pill under Sign in with Google;
`isTauri()` keeps both out of the desktop window and the macOS view, which are
the product they would point at. `docs/design.md` has the placement and the
reasoning.

The page is static and uses its own origin for Workspace API calls
(`infra/workspace.caddy`). Browser sign-in uses the dedicated account routes
on `hookcode.io`. The policy in `index.html` parses document Markdown without
running it.

---

[Documentation](README.md) · [Hook](../README.md)
