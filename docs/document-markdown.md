# Hook document Markdown

A Hook Workspace document, a task description and a comment are Markdown. The
text is the data: there is no rich-text copy beside it, so anything that can
read and write text can edit one, and the same words reach every surface.

Plain Markdown works as usual. On top of it Hook has one directive syntax for
the formatting Markdown has no word for — colour, highlight, underline, keys and
callout boxes — and three blocks that draw: a chart of a table, a sketch and a
diagram. A directive is a word between a colon and brackets, `:red[text]`,
or the same word on a fenced line, `:::note[Title]`.

The formatted editor and every read view (the Workspace window, the chat side
panel, the phone sheet) parse this file with the same rules, so what you write is
what the reader sees. A chat reply in Hook uses the same dialect: a callout, a
colour or a key in an answer draws exactly as it does on a page.

**Raw HTML is never parsed.** `.md`-style HTML is not a second language here: a
document cannot contain elements, and `<u>x</u>` is shown as the text it is. Never
write `<span>`, `<u>`, `<mark>` or `<br>` and expect formatting.

## How the formatted editor shows it

The formatted editor has one model: **the markers are structure, not text**. A
construct the buffer really holds draws as the thing it means — bold words, a
heading, a list line with a dot — and its Markdown markers stay hidden. There is
no in-between state where half-written markers flash on screen: a format button
with no selection waits for the next typed word instead of writing an empty pair,
and pressing it again finishes the run — the words already written stay
formatted, and the next text is plain. Selecting words is how you take their
format off.

A space typed at the edge of bold, italic or struck text stays outside the run,
so `**x **` (which would show its markers) is never written; the run stays
armed for the next word. The result reads as bold words separated by plain
spaces.

Source mode is the deliberate exception: it shows the raw Markdown and lets you
edit it directly.

- A heading's markers are hidden. Enter at its start opens a paragraph above it,
  at its end a paragraph below it, and in the middle splits it into two headings
  of the same level; Enter on an empty heading turns it back into a paragraph.
- A list item draws its own bullet — a different shape at each nesting level — or
  its number, or a checkbox. The `- `, `1. ` or `- [ ] ` it is written with is
  never drawn as text.
- The toolbar's format buttons show as pressed when the caret or selection has
  that format, and the shortcut that toggles a format never writes a marker just
  to remove it again. Undo takes a whole toggle back in one step.

## What Markdown already does

| Write | You get |
| --- | --- |
| `# Heading` to `#### Heading` | the four heading levels the toolbar writes |
| `**bold**`, `*italic*`, `~~struck~~` | bold, italic, and struck-through text |
| `` `code` `` and a fence with a language | inline code, and a code block |
| `[label](https://example.com)` | a link |
| `![alt](https://example.com/a.png)` | an image (see Images) |
| `- item`, `1. item`, `- [ ] item` | bulleted, numbered and checklist |
| `> quote` | a quote |
| `---` on its own line | a divider |
| a `\| a \| b \|` header and a `\| --- \|` row | a table |
| a newline inside a paragraph | a line break, on its own line |

A blank line starts a new paragraph; a single newline is a line break. That is
the formatted editor's view of the text, so a paragraph written across three
lines reads as three lines — keep a paragraph on one line, and put each row of
a plain list (`1 - 5`) on its own.

## Colour

Wrap the words to colour:

```markdown
The invoice totals are :red[still wrong], and the copy is :green[approved].
```

- `:red[text]`, `:green[text]`, `:blue[text]`, `:purple[text]`.
- A colour inside a colour is allowed; the inner one wins where they overlap.
- Use colour for a phrase, not a paragraph. It is emphasis, not a heading.

## Highlight, underline and keys

| Write | You get |
| --- | --- |
| `:mark[text]` | a highlighter wash (also `:highlight[text]`) |
| `:underline[text]` | an underline (also `:u[text]`) |
| `:kbd[Ctrl+S]` | a key, drawn like one on a keyboard |

## Callouts

A callout is a fence whose word names the kind, a title in brackets, the body,
and a closing fence. There are four kinds:

````markdown
:::note[Before you start]
The body is ordinary Markdown: paragraphs, **bold**, lists, a table, code.
:::
````

| Kind | Use it for |
| --- | --- |
| `:::note[Title]` | something worth saying beside the text |
| `:::tip[Title]` | a shortcut, a better way |
| `:::warning[Title]` | something that will cost time if it is missed |
| `:::danger[Title]` | data loss, a destructive command, a hard mistake |

- The title is optional. `:::tip` with no brackets gets the word as its title
  ("Tip"), so `:::warning` reads as a warning without inventing one.
- A title is one line of Markdown: text, a colour, a link. It cannot wrap.
- Close the callout. An unclosed one runs to the end of the document.
- A callout can hold any block, including another callout.
- To nest, give the outer fence **one more colon** than the inner one:

````markdown
::::note[Release day]
Everything here happens together.

:::tip[Order]
Run the build first.
:::
::::
```

- Written with the same number of colons (`:::note` holding a `:::tip`), the
  page still nests them the way they read: a closing fence closes one block, and
  the outer fence is read as having the extra colon it needs. The editor pairs
  them the same way. Writing the outer colon yourself stays the explicit form —
  and is what a code sample with a colon line inside a callout needs (see
  Traps).`

## Math

LaTeX, as everyone already writes it. `$x^2 + y^2 = r^2$` in a sentence, and
`$$` on lines of its own for a formula that gets a line. The read view also
accepts `$$...$$` with the formula on the same lines as the fences, because
models write it that way; it moves both fences onto their own lines first so
the whole formula is kept:

```markdown
The area is $\pi r^2$, so the radius is $\sqrt{A/\pi}$.

$$
\int_0^1 x^2 \, dx = \tfrac{1}{3}
$$
```

A fraction can be written the short way: `$1/2$` and `$\frac{1}{2}$` are the
same, and so are `$x^2/y$`, `$(a+b)/(c+d)$` and `$1/(2x)$`. The slash is only
read as a fraction where both sides are unambiguous — a number, a word, a group —
so `\sqrt{2}/2` is left exactly as written, and text in `\text{…}` (`\text{km/h}`)
and the arguments of `\href{…}` never change.

It renders as MathML in the read view — every surface, no stylesheet, no fonts.
The formatted editor draws it too, and turns it back into the TeX while the
caret is in the formula, because the thing you edit is the formula's source:
click a formula and it opens; type in it and you are typing TeX. A caret beside
it is not in it — on a `$$` block, the line above and the line below keep the
maths drawn. The TeX reads left to right while it is edited, in a right-to-left
document too, and a `$$` block stays a block: its lines start at the left edge
rather than flipping with the passage around it. A `$…$` that is plainly prose — a space, a word, and no TeX in it — is
left as the text it is, so "it costs $5 and the other costs $10" keeps its
dollars instead of becoming an equation. A formula that does not parse stays on the page as the TeX that was
written, in red, so nothing is ever lost silently. Math is left to right even
inside `:::rtl`, as it should be.

## Text direction

A document reads left to right unless it says otherwise. Two directives say so,
and neither one is ever drawn.

**The whole document** is a metadata line at the very top:

```markdown
::meta{direction=rtl}
# שלום

Everything below reads right to left.
```

- `rtl` for Hebrew, Arabic and similar; `ltr` for everything else.
- The line has to be the first line of the document. It is invisible in the read
  view and in the formatted editor, and the caret never lands on it.
- A document with no such line, or with `::meta{direction=ltr}`, is left to
  right. Every document written before this line existed is left to right too.

**One passage** is fenced, the way a callout is:

````markdown
An English document quoting Hebrew:

:::rtl
שלום, עולם
:::
````

- `:::rtl` … `:::` flips the lines it holds; `:::ltr` … `:::` flips them back
  inside a right-to-left document.
- A callout inside a direction wrapper may be written with the same three
  colons as the wrapper: the callout's `:::` closes the callout, and the
  wrapper's own `:::` closes the wrapper.
- A direction fence is not a box: it draws nothing of its own.
- Code is left to right wherever it sits, a fenced block inside `:::rtl`
  included.

**A chat reply** needs neither to be read right to left: it is laid out from its
own first strong character, the way the user's own messages are, so a reply
written in Hebrew reads right to left and one that opens in English does not.
The directives above still win where the text cannot say it alone — a passage
quoted in an English reply is wrapped in `:::rtl`, and a `::meta{direction=…}`
line on the top of a reply sets the whole message.

A reply's Copy button leaves the markers out: they are structure, not text, so
what is pasted is the message with its plain Markdown and no `:::rtl` fences.

## Alignment

A paragraph's alignment is written in the document, as a fence over whole
paragraphs. The fence draws nothing of its own:

````markdown
:::align{at=center}
## Quarterly report
:::

:::align{at=start}
This paragraph begins on the side the document reads from.
:::
````

- Values are `center`, `start`, `end` and `justify`. `start` and `end` are
  logical: they follow the paragraph's direction, so `start` is the left in an
  English document and the right in a Hebrew one.
- `left` and `right` are read as the physical sides an older document may hold.
  Hook never writes them; the toolbar and the agent write the four words above.
- Alignment is a paragraph property. A fence around a heading centres the
  heading. A fence with no value, or with a value Hook does not know, has no
  effect: its paragraphs read as they would without it.
- A list item and a quote can hold one, with the container's indent or `>`
  prefix. A table cell cannot: a table's own column alignment is the only
  alignment inside it, and an align fence aimed at a table is refused rather
  than written.
- An align fence inside another align fence is an error, not a setting. Keep one
  fence around the paragraph.
- To clear it, remove the fence (the toolbar's **Clear alignment** does this).
  The paragraph then follows its text direction again — it is not forced to the
  left. A document with no align fences reads exactly as it did before this
  directive existed.
- Copy leaves the fence out, like a direction marker: the words are what is
  pasted. The PDF and the read view print the alignment; Markdown export keeps
  the fence as text.
- In the editor, the alignment menu is the toolbar button. Ctrl/Cmd+E centres,
  Ctrl/Cmd+L starts, Ctrl/Cmd+R ends, Ctrl/Cmd+J justifies, and
  Ctrl/Cmd+Shift+E clears. The buttons name both the meaning and the physical
  side — **Start (right)** in a Hebrew document.

## Pages and page breaks

A document is one endless column unless it says otherwise. The metadata line at
its top can lay it out as pages of a standard paper:

```markdown
::meta{pages=a4 layout=landscape}
# Quarterly report
```

- `pages=a4` (210 × 297 mm) or `pages=letter` (216 × 279 mm). A4 is the default
  in the editor and what most of the world prints on; any other word here means
  one scrolling column, not a broken document.
- `layout=landscape` turns every sheet sideways. `layout=portrait` is the default
  and is not written. The setting works without `pages=` too: a scrolling
  document uses it as its writing width and as the orientation of its PDF.
- A `::pagebreak` can turn the sheet it starts: `::pagebreak{layout=landscape}`
  begins a landscape page, and `::pagebreak{layout=portrait}` begins a portrait
  one. A bare `::pagebreak` carries the sheet in force above it. This is how one
  landscape page sits inside a portrait document, the way a word processor's
  section break does.
- The measure is the paper's, not the window's, so what fits on a page on screen
  is what fits on the page that prints.
- Turning pages on changes nothing in the text: the words, the paragraphs and
  every break stay exactly where they were. The pages in between are laid out
  from the text each time, so editing can move where a page ends — and turning
  pages off again does not put the old boundaries back.
- Reading surfaces that are too narrow for a page (the chat's side panel, the
  phone) draw the document as one column and show the breaks as seams.

`::pagebreak` on a line of its own starts a new page, the way a page break in a
word processor does:

```markdown
## Quarter one

::pagebreak

## Quarter two
```

- It is a marker, not a divider: no blank lines are needed to make a page, and
  `---` is still just a line across the page.
- It has to be the whole line, at the top level of the document — not inside a
  sentence, a list, a callout or a table.
- A break written here is exact: the page ends there on screen, in the preview
  and in the PDF. A page that fills up by itself breaks wherever the text runs
  out, and a line that does not fit — a heading, a table, a picture — moves down
  to the next page rather than hanging over the edge. Inside a fenced code
  block a `::pagebreak` line is code, never a break, so a long block is cut by
  the page itself: the printed page closes the fence where it ends and opens it
  again, with the same language, at the top of the next page.
- In a document that is not laid out as pages the marker draws a seam in the
  column, so a break written today still means the same thing tomorrow.

**Switching a document to pages — for the agent.** It is one line at the top of
the Markdown, and it is worth a moment's thought before writing it:

- The document is laid out again from the text, so a reader who knows it as one
  column will find it cut into pages somewhere else. Long tables, tall pictures
  and round-numbered sections can end up straddling a page. The person reading
  gets no warning from the app when the text changes under them.
- Write `::meta{pages=a4}` (or `pages=letter`) as the first line, keeping any
  `direction=` it already has, and add `::pagebreak` lines where a page should
  start.
- To turn a sheet, add `layout=landscape` to that first line (the whole
  document) or to the break that starts the page (`::pagebreak{layout=landscape}`).
  A later break returns the rest to portrait with `{layout=portrait}`.
- Then read the document back and check it: `get` reports each page break, the
  sheet it starts and the words that follow it, and `outline` reports the same
  for the whole document. Move a break if a section is split somewhere that
  reads badly.
- Never do it silently in the middle of another edit: say that the document is
  now laid out as pages, and which paper and orientation.

## Charts, sketches and diagrams

Three blocks draw something. A **chart** of a table, a **sketch** written as
drawing commands, and a **diagram** of boxes and arrows. In all three,
the body is **data, not Markdown**: it is handed to a renderer that ships with
Hook, exactly as it was typed. Nothing is executed, nothing is fetched, and no
block has a click of its own — a drawing is a picture of the words above it, so
it prints, it is the same in a reply and on a page, and the next person to edit
the document edits the data.

Use them for what a table, a callout or a formula cannot say. A chart of four
numbers is a table with a picture on top; a sketch of a triangle is a sentence
about a triangle. If an ordinary construct would do, write the construct.

How every one of the three is written:

```markdown
:::name[Caption above the picture]{setting=value other=value}
…the body…
:::
```

- The caption is optional and draws above the picture, like a callout's title.
- Settings are **space separated**. A comma between them is the mistake
everyone makes and it is tolerated, but `{type=line height=240}` is the form.
  Quote a value that has a space in it: `label="2 kg"`.
- The body is not Markdown. `**bold**`, `:red[x]`, `$x^2$` and a link all stay
  the characters they are inside a chart's table, a sketch's commands or a
  diagram's own text. Put the words you want in the caption instead.
- A block sits on its own at the top level of a document — not inside a callout,
  a list, a quote or a table cell.
- In the formatted editor a block is drawn too, in the place the source was.
  The source comes back the moment the caret is inside the block — click the
  drawing and it is the table or the commands again — because the body is what
  you edit and nothing else can edit a picture.
- If a block cannot be read, it draws what is wrong with it — `line 3: “angle”
is not a setting of particle` — and keeps the body underneath, so nothing is
ever lost silently. The body is the block's own syntax, so it reads left to
right wherever the reply does.

### Charts

The body is a Markdown table. The first column is the label, and **every column
after it is a series**, named by its heading:

```markdown
:::chart[Revenue by quarter]{type=line height=240 unit=$k}
| Quarter | 2024 | 2025 |
| --- | --- | --- |
| Q1 | 12 | 18 |
| Q2 | 14 | 22 |
| Q3 |  | 26 |
:::
```

| Setting | Values | Default |
| --- | --- | --- |
| `type` | `bar`, `line`, `area`, `scatter`, `pie` | `bar` |
| `height` | the picture's height in pixels, 120–900 | `240` |
| `unit` | what the numbers are, drawn up the vertical axis: `$k`, `ms`, `%` | none |
| `legend` | `off` to hide it | on when there is more than one series |
| `stacked` | `on` to pile the series up | off |

- **An empty cell is a gap**, not a zero: the line breaks, the bar is missing.
- **Numbers are plain.** `1200`, `1,200`, `12.5`, `-3` and `12%` all read as
  numbers; an `n/a` in a value column is an error, with the row and the column
  named, rather than a silent zero. Use an empty cell for "no data here".
- A `pie` uses the label column and the first value column only.
- A `scatter` reads the label column as the x values when they are numbers, and
  as the row's position when they are words.
- Every chart is drawn from the document's own colours. There is nothing to
  style, and no per-block colour: the graph belongs to the page.

### Sketches

A sketch is a list of drawing commands, one per line. `#` starts a comment.
Coordinates are **world coordinates with y up**, the way a graph is drawn, and
angles are **degrees, counter-clockwise from `+x`**. Lengths are in world units,
so `size=2` is twice as long as `size=1`.

```markdown
:::sketch[Block on a slope]{height=220}
axes
grid
ground at (0,0)
slope from (0,0) angle=30 length=6
particle at (3,2) label="2 kg"
force at (3,2) angle=-90 size=1.2 label="W"
force at (3,2) angle=120 size=1.5 label="N"
angle at (3,2) between=-90,120 radius=0.8 label="θ"
:::
```

| Command | What it draws |
| --- | --- |
| `axes` | the x and y axes through the origin, with tick numbers |
| `grid` | faint grid lines at the same step as the axes |
| `ground at (0,0)` | a floor line, hatched underneath; `ground 2` is y = 2 |
| `slope from (0,0) angle=30 length=6` | a surface at an angle; `length` defaults to 4 |
| `line from (0,0) to (2,2) dash=4 label="a"` | a plain segment |
| `arrow from (0,0) to (2,2) label="v"` | a segment with a head at the `to` end |
| `force at (3,2) angle=-90 size=1.2 label="W"` | a physics force: an arrow from the point, outwards |
| `particle at (3,2) label="2 kg"` | a dot with a name beside it |
| `angle at (3,2) between=-90,120 label="θ"` | an arc between two directions; `radius` defaults to 1 |
| `dimension from (0,0) to (3,2) label="3 m"` | a measured length, with a head at each end |
| `rect from (0,0) to (2,1) label="box"` | a rectangle |
| `circle at (1,1) radius=0.5 label="O"` | a circle |
| `text at (6,5) "μ = 0.2"` | words; the point is the left end of the line |

- **The frame is measured for you.** The drawing is scaled to fit what the
  commands touch, so there is nothing to set to make it fit. `extent="-4..8,-2..6"`
  fixes the world rectangle when a distance has to read at its true scale.
- **Labels are plain text.** No Markdown and no `$…$` inside a label — use the
  characters themselves: `θ`, `μ`, `°`, `×`, `→`. Keep them short.
- `style=hand` gives the strokes a hand-drawn waver. `height` is the picture's
  height in pixels (default 220).
- Every label is optional. A force with no label is still a force.
- A command that is not on the list, or a setting the command does not take, is
  an error naming the word — so a typo is a message, not a missing arrow.

### Diagrams

The body is one line per box or arrow:

```markdown
:::diagram[Request flow]
# the path a request takes
User --> Gateway : https
Gateway --> Service
Service --> Database
Service --> Cache
gw[Gateway] --> Auth[Authentication]
:::
```

- `A --> B` draws an arrow from one box to the other. A box shows the word
  itself, so `Gateway --> Service` needs no labels. Both sides of an arrow need
  a box: `A -->` with nothing after it is an error that names the line and
  shows the corrected line.
- `id[Label]` is a box whose words differ from its id: write `gw[Gateway]` once
  and every later `gw` draws "Gateway".
- **A name can be a whole phrase.** `שקע אבחון OBD-II --> שער` is a diagram:
  the words on a box do not have to be one word, and no id has to be invented
  for them — the phrase itself is the box, so writing the same phrase again
  (or quoted, `"שקע אבחון OBD-II"`) names the same box. Quote a label that
  carries a comma, a colon, brackets or an arrow (`"א, ב" --> ג`); a bare
  phrase with one of those is an error, and the message shows the corrected
  line with an id it invented: `n1[…] --> …`.
- **A name is a word in any language.** `מחשב, טלפון --> esp[ESP32]` is the same
  diagram as `pc, phone --> esp[ESP32]`: the id is one word in the script the
  reader reads, so a reply in Hebrew or Arabic names its boxes in Hebrew or
  Arabic. `esp[לוח ESP32]` is the bracketed spelling of the same thing.
- **One into several, and several into one.** `Gateway --> Service, Cache` fans
  out; `Auth, Gateway --> Service` joins; `A, B --> C, D` is all four arrows on
  one line. Commas split boxes outside brackets and quotes.
- `A --> B : what it carries` puts a word on the arrow. The words sit in the
  gap between the two columns, so that gap widens to hold the longest one on an
  arrow: a long label makes the drawing wider (and, on a narrow page, smaller)
  rather than being drawn over the boxes beside it.
- A line with nothing but a word is a box on its own.
- `#` starts a comment, and a blank line is nothing.
- **Boxes go in columns**, one to the right of whatever feeds them, and a box
  with several sources sits with its sources. That is the whole layout: a
  diagram cannot place a box by hand. One that needs exact positions is a
  `:::sketch`.
- **A label is prose.** Commas, colons and dashes inside the brackets (or
  inside quotes) are just words: `ets[Member list, roles, presence in ETS]` is
  one box, and `a[Key: value] --> b` has no word on its arrow. Long labels wrap
  inside their box.
- **A wide diagram is drawn smaller**, because it has to fit the page. Six or
  more columns of long labels come out at a few pixels of type: split a big
  diagram into two, or shorten the labels, rather than reading a tiny one.
- `height` caps the drawing's height in pixels. Left out, the drawing keeps its
  own proportions, which is usually what you want.
- Nothing in a diagram is clickable, and a label is plain text: no `**bold**` and
  no Hook directives inside one.

## Where the syntax works

- Inline rules work anywhere text does: paragraphs, headings, list items, table
  cells, quotes, and callout titles and bodies. A label holds ordinary Markdown,
  so `:red[a **b**]` colours "a b" and keeps the bold.
- A block rule works at the top level, and inside a list item or a quote when
  its lines carry the container's indent or `>` prefix. Indent two spaces under a
  `- ` bullet, three under `1. `:

````markdown
- Rebuild the site.

  :::warning[Cache]
  Clear it, or the old page stays.
  :::
````

- A data block — `:::chart`, `:::sketch`, `:::diagram` — is **top level only**.
  Its body is data rather than Markdown, so an indent or a `>` prefix would
  change what the block is handed; keep it out of lists, quotes and callouts.

## What stays literal

Nothing is reformatted by a typo. Each of these is shown exactly as typed:

- an unregistered word in either position: `:wave[1]`, `:::sidebar`;
- a registered word in the wrong position: `:note[x]` in a sentence, a
  `:::red` fence, or `:chart[x]` (a chart is a block, never a word in a line);
- an empty label: `:red[]`;
- anything inside inline code or a fenced code block;
- raw HTML, and any text that merely looks like a directive: `at 10:30`,
  `localhost:8080`, `NYSE:SHEL`, `A1:A10` are untouched.

There is no backslash escape for a directive — `\:red[x]` still draws a colour.
To show the syntax as an example, put it in inline code: `` `:red[x]` ``.

## Traps

- **A paragraph typed across lines keeps those lines.** A newline is a line
  break here, not the space Markdown prints elsewhere, so a long paragraph
  wrapped by hand reads as several short ones. Write it on one line, and use a
  blank line (or a list, or a table) to separate things.
- **A colon-only line inside a fenced code block.** A line of `:::` inside a code
  sample closes the callout around it, and the rest spills out. Give the callout
  one more colon than the sample needs (`::::note` … `::::`) and it closes where
  you meant.
- **A title that wraps** is not a title: the whole fence shows up as text.
- **A half-written fence** — `:::note` with no closer — is a callout, not a typo,
  and takes the rest of the document with it. The same is true of a chart, a
  sketch or a diagram: the block ends at the next `:::` line, and its body cannot
  hold one.
- **A data block's body is not Markdown.** A `**` in a sketch's label, a `|` in
  a diagram's node text and a `#` at the start of a sketch line all mean what
  their own language says they mean — `#` starts a comment in a sketch — and
  never what Markdown would have done with them.

## Images

`![alt](https://example.com/a.png)` draws an image when the address is absolute:
`https://`, `http://`, `hook:picture/pic_…` (a picture Hook holds), or a
`data:image/png|jpeg|gif|webp;base64,…` an older document embedded. Anything else
(a path, a `file:` URL, an SVG data URL) is replaced with the alt text, so a
document can never make the window load something else.

```
![A red panda in a spacesuit](hook:picture/pic_1a2b3c4d5e6f708192a3b4c5)
```

A picture Hook holds is named by its **id**, never by its bytes: every picture in
Hook has one (the `pictures` tool lists them, and `generate_image` answers with
them), and the Markdown that names it stays small. Use the `pictures` tool with
`action: "add_to_document"` rather than writing the line yourself — it uploads
the picture to the document's project first, which is what makes it visible to
the people the document is shared with. A `pic_…` id you invented draws its alt
text and nothing else.

The alt text is the caption, so write one: it is what a reader sees while the
picture loads, or instead of it.

**An image's title is its width.** Dragging the picture's corner in the
formatted editor writes a `w=` into the title, and the same title sizes it in a
preview, on the phone and in the PDF:

```
![A red panda in a spacesuit](hook:picture/pic_1a2b3c4d5e6f708192a3b4c5 "w=60")
```

`w=` is a whole number from 1 to 100 and means a share of the text column, not a
pixel count, so the picture keeps its proportions on a page, in a narrow panel
and on a phone. No title — or a title that is not `w=…` — draws the picture at
its natural size, up to the column's width.

## The document around the Markdown

These are properties of the document, not words in the text. Set them with the
`workspace_documents` tool:

- **title** — the name in the tree, separate from the first heading.
- **baseRev** — on an update, the revision you read. A stale one is refused and
  the current copy comes back so the change can be re-applied.

Direction is not one of these: it is the `::meta{direction=…}` line in the text
(see Text direction), so the Markdown alone says how a document reads.

## A whole document

````markdown
# Release checklist

Everything that has to ship before **Friday**, in the order it ships.

:::warning[Before the release]
The invoice totals are :red[still wrong]. Ask Mallory about the 14th.
:::

## Copy

- [x] Pricing page
- [ ] Release notes — see :mark[the draft]

## Owners

| Step | Owner |
| --- | --- |
| Copy | :green[Mallory] |
| Pricing | :mark[Ben] |

> Run `pnpm release` once the page is :underline[approved].

```js
const steps = ["build", "sign", "publish"];
```
````