import test from "node:test";
import assert from "node:assert/strict";

import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkDirective from "remark-directive";
import remarkRehype from "remark-rehype";
import rehypeStringify from "rehype-stringify";

import {
  MATH_REHYPE,
  mathFractions,
  mathProse,
  normalizeDisplayMath,
  remarkMath,
} from "./math.ts";
import { documentBreaks, documentDirectives } from "./remark.ts";
import { closesCount, normalizeContainerFences } from "./fences.ts";

/**
 * The read view, end to end: the same remark pipeline `DocumentMarkdown` hands
 * to react-markdown, rendered to HTML. No DOM is needed, and the assertions are
 * about the tree a document becomes, which is what "it renders properly" means.
 */
async function render(markdown: string, pageGaps = false): Promise<string> {
  let pipeline = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkDirective)
    .use(remarkMath)
    .use(mathProse)
    .use(mathFractions)
    .use(pageGaps ? () => documentDirectives({ gaps: true }) : documentDirectives)
    .use(documentBreaks)
    .use(remarkRehype);
  // `use` wants the plugin and its options separately, and the shared constant
  // pairs them, so this pipeline never drifts from the read view's.
  for (const [plugin, options] of MATH_REHYPE) {
    pipeline = pipeline.use(plugin, options);
  }
  const file = await pipeline
    .use(rehypeStringify)
    .process(normalizeContainerFences(normalizeDisplayMath(markdown)));
  return String(file);
}

test("a rule becomes its element and class", async () => {
  assert.equal(await render(":red[red] :mark[m] :kbd[Ctrl]"), '<p><span class="hook-color-red">red</span> <mark class="hook-mark">m</mark> <kbd class="hook-kbd">Ctrl</kbd></p>');
});

test("markdown inside a label is markdown", async () => {
  assert.equal(
    await render(":red[a **b** c]"),
    '<p><span class="hook-color-red">a <strong>b</strong> c</span></p>',
  );
});

test("a callout is a block with a title and its body", async () => {
  assert.equal(
    await render(":::note[Heads up]\nBody with **bold**.\n:::"),
    '<div class="hook-callout hook-callout-note"><p class="hook-callout-title">Heads up</p><p>Body with <strong>bold</strong>.</p></div>',
  );
});

test("a callout with no label gets the rule's word", async () => {
  assert.match(await render(":::warning\nx\n:::"), /<p class="hook-callout-title">Warning<\/p>/);
});

test("callouts nest, and hold lists, tables and rules", async () => {
  const html = await render(
    ["::::note[Outer]", "Outer body.", "", ":::tip[Inner]", "- a :mark[b]", ":::", "", "Back.", "::::"].join("\n"),
  );
  assert.match(html, /<div class="hook-callout hook-callout-note">/);
  assert.match(html, /<div class="hook-callout hook-callout-tip">/);
  assert.match(html, /<mark class="hook-mark">b<\/mark>/);
  assert.equal(html.match(/hook-callout hook-callout-note/g)?.length, 1);
  assert.equal(html.match(/hook-callout hook-callout-tip/g)?.length, 1);
});

test("a callout inside a blockquote and a list item is still a callout", async () => {
  assert.match(
    await render("> :::note[x]\n> body\n> :::"),
    /<blockquote>\s*<div class="hook-callout hook-callout-note">/,
  );
  assert.match(
    await render("- item\n\n  :::note[x]\n  body\n  :::"),
    /<li>\s*<p>item<\/p>\s*<div class="hook-callout hook-callout-note">/,
  );
});

test("an unknown word is left exactly as typed", async () => {
  assert.equal(await render("a :reed[typo] b"), "<p>a :reed[typo] b</p>");
  assert.equal(await render("a :note[x] b"), "<p>a :note[x] b</p>");
  assert.equal(await render("a :red[] b"), "<p>a :red[] b</p>");
  assert.equal(await render("the port :red is free"), "<p>the port :red is free</p>");
});

test("an unknown block keeps its body and shows its fences", async () => {
  const html = await render(":::nope[x]\nbody\n:::");
  assert.match(html, /:::nope\[x\]/);
  assert.match(html, /<p>body<\/p>/);
  assert.doesNotMatch(html, /hook-callout/);
});

test("raw HTML is text, never an element", async () => {
  assert.equal(await render("a <b>bold</b> word"), "<p>a &#x3C;b>bold&#x3C;/b> word</p>");
  assert.equal(await render("<div>block</div>"), "<p>&#x3C;div>block&#x3C;/div></p>");
});

test("a single newline is a line break, not a space", async () => {
  // The formatted editor draws the document's own lines, so the page has to
  // keep them: a document's rows at the bottom are not a list and not a table.
  assert.equal(await render("1 - 5\n2 - 3\n3 - 6"), "<p>1 - 5<br>\n2 - 3<br>\n3 - 6</p>");
});

test("a continuation line inside a list item keeps its line", async () => {
  assert.equal(await render("1. title\nbody"), "<ol>\n<li>title<br>\nbody</li>\n</ol>");
});

test("a blank line is still a paragraph, and a hard break is not doubled", async () => {
  assert.equal(await render("a\n\nb"), "<p>a</p>\n<p>b</p>");
  assert.equal(await render("a  \nb"), "<p>a<br>\nb</p>");
});

test("a print sheet carries the empty lines the editor measured its pages with", async () => {
  // The read view draws a blank line as nothing; the print copy needs the same
  // line box the editor counted, or its page fills with words the editor put on
  // the next one.
  assert.equal(await render("a\n\nb", true), '<p>a</p>\n<p data-gap="1">b</p>');
  assert.equal(
    await render("a\n\n\n\nb", true),
    '<p>a</p>\n<p data-gap="3">b</p>',
  );
  // A display formula is rehype-katex's inline span: it keeps no box to carry a
  // margin, so the gap above it goes on the block before it.
  assert.equal(
    await render("a\n\n$$x$$\n\nb", true),
    '<p data-gap-after="1">a</p>\n<span class="katex"><math xmlns="http://www.w3.org/1998/Math/MathML" display="block"><semantics><mrow><mi>x</mi></mrow><annotation encoding="application/x-tex">x</annotation></semantics></math></span>\n<p data-gap="1">b</p>',
  );
});

test("a line break inside a directive label draws, and code is untouched", async () => {
  assert.match(await render(":red[a\nb]"), /class="hook-color-red">a<br>\nb<\/span>/);
  assert.equal(await render("```\na\nb\n```"), "<pre><code>a\nb\n</code></pre>");
});

test("a colon-only line inside a code fence still closes the callout", async () => {
  // Upstream: micromark closes a container at any line of colons, fence or not
  // (remarkjs/remark-directive#25). The editor draws what this produces, and
  // `docs` teach the workaround: give the callout more colons than the sample.
  const html = await render(":::note[Fenced]\n```\n:::\n```\nAfter.\n:::");
  assert.equal(html.match(/hook-callout-note/g)?.length, 1);
  const safe = await render("::::note[Fenced]\n```\n:::\n```\nAfter.\n::::");
  assert.match(safe, /<p>After.<\/p>/);
});

test("a same-length callout inside a direction wrapper keeps the wrapper open", async () => {
  // The shape a Hebrew reply with a callout takes: `:::rtl` wrapping a
  // `:::warning[…]`, both opened with three colons. Before the repair the
  // callout's closer ended the wrapper too, the line after fell out of it and
  // the wrapper's own closer was left as literal text.
  const markdown = [
    ":::rtl",
    "שלום, עולם",
    "",
    ":::warning[מה לא נבדק]",
    "אין כאן iPhone.",
    ":::",
    "",
    "השינויים יושבים בעץ העבודה.",
    ":::",
  ].join("\n");
  const html = await render(markdown);
  assert.equal(html.match(/hook-dir-rtl/g)?.length, 1);
  assert.doesNotMatch(html, /:::/);
  assert.match(html, /^<div class="hook-dir hook-dir-rtl" dir="rtl"><p>שלום, עולם<\/p><div class="hook-callout hook-callout-warning">/);
  assert.match(html, /<\/div><p>השינויים יושבים בעץ העבודה\.<\/p><\/div>$/);
});

test("same-length callouts nest once the outer fence gets its colon", async () => {
  const html = await render(":::note[חיצוני]\n:::tip[פנימי]\nbody\n:::\n:::");
  assert.match(html, /^<div class="hook-callout hook-callout-note"><p class="hook-callout-title">חיצוני<\/p><div class="hook-callout hook-callout-tip"><p class="hook-callout-title">פנימי<\/p><p>body<\/p><\/div><\/div>$/);
});

test("normalizeContainerFences leaves clear fences exactly as written", () => {
  const flat = ":::note[Note]\nbody\n:::";
  assert.equal(normalizeContainerFences(flat), flat);
  const nested = "::::note[Outer]\n:::tip[Inner]\nbody\n:::\n::::";
  assert.equal(normalizeContainerFences(nested), nested);
  const quoted = "> :::rtl\n> text\n> :::";
  assert.equal(normalizeContainerFences(quoted), quoted);
  const sample = "```markdown\n:::note[x]\nbody\n:::\n```";
  assert.equal(normalizeContainerFences(sample), sample);
  assert.equal(normalizeContainerFences("text\n:::"), "text\n:::");
});

test("normalizeContainerFences numbers same-length nesting by depth", () => {
  assert.equal(
    normalizeContainerFences(":::rtl\nשלום\n\n:::warning[W]\nx\n:::\n\nאחרי\n:::"),
    "::::rtl\nשלום\n\n:::warning[W]\nx\n:::\n\nאחרי\n::::",
  );
  assert.equal(
    normalizeContainerFences(":::note[a]\n:::tip[b]\n:::warning[c]\nx\n:::\n:::\n:::"),
    ":::::note[a]\n::::tip[b]\n:::warning[c]\nx\n:::\n::::\n:::::",
  );
});

test("closesCount closes equal fences one at a time", () => {
  assert.equal(closesCount([3], 3), 1);
  assert.equal(closesCount([3], 2), 0);
  assert.equal(closesCount([3, 3], 3), 1);
  assert.equal(closesCount([3, 3], 4), 2);
  assert.equal(closesCount([4, 3], 3), 1);
  assert.equal(closesCount([4, 3], 4), 2);
  assert.equal(closesCount([4, 3], 5), 2);
  assert.equal(closesCount([5, 4, 3], 5), 3);
});

test("the metadata line is the document's setting, not its text", async () => {
  assert.equal(await render("::meta{direction=rtl}\ntext"), "<p>text</p>");
  // Only the top line: below it, the word is unregistered and reads as typed.
  assert.match(await render("text\n\n::meta{direction=rtl}"), /::meta\{direction=rtl\}/);
});

test("a direction wrapper carries dir and no heading", async () => {
  assert.equal(
    await render(":::rtl\nשלום\n:::"),
    '<div class="hook-dir hook-dir-rtl" dir="rtl"><p>שלום</p></div>',
  );
  assert.equal(
    await render(":::ltr\nhello\n:::"),
    '<div class="hook-dir hook-dir-ltr" dir="ltr"><p>hello</p></div>',
  );
});

test("a direction wrapper is not a callout and holds any block", async () => {
  const html = await render(":::rtl\n# Title\n\n- a :mark[b]\n:::");
  assert.doesNotMatch(html, /hook-callout/);
  assert.match(html, /<h1>Title<\/h1>/);
  assert.match(html, /<mark class="hook-mark">b<\/mark>/);
});

test("an alignment wrapper carries its value and has no heading", async () => {
  assert.equal(
    await render(":::align{at=center}\n## Quarterly report\n:::"),
    '<div class="hook-align" data-align="center"><h2>Quarterly report</h2></div>',
  );
  assert.equal(
    await render(":::align{at=justify}\nbody\n:::"),
    '<div class="hook-align" data-align="justify"><p>body</p></div>',
  );
  assert.equal(
    await render(":::align{at=sideways}\nbody\n:::"),
    '<div class="hook-align"><p>body</p></div>',
  );
});

test("an alignment wrapper holds a quote and a list, and never nests", async () => {
  assert.match(
    await render("> :::align{at=end}\n> body\n> :::"),
    /<blockquote>\s*<div class="hook-align" data-align="end"><p>body<\/p><\/div>/,
  );
  assert.match(
    await render("- item\n\n  :::align{at=start}\n  body\n  :::"),
    /<li>\s*<p>item<\/p>\s*<div class="hook-align" data-align="start"><p>body<\/p><\/div>/,
  );
  const nested = await render(":::align{at=center}\n:::align{at=end}\ntext\n:::\n:::");
  assert.equal(nested.match(/class="hook-align"/g)?.length, 1);
  assert.match(nested, /:::align\{at=end\}/);
  assert.match(nested, /<p>text<\/p>/);
});

test("math is LaTeX, and it renders as MathML", async () => {
  const html = await render(String.raw`The area is $\pi r^2$, so $x^2$ grows.`);
  assert.match(html, /<math/);
  assert.match(html, /<msup>/);
  assert.doesNotMatch(html, /katex-error/);
});

test("a display formula gets a block of its own", async () => {
  const html = await render(String.raw`$$
\int_0^1 x^2 \, dx = \tfrac{1}{3}
$$`);
  assert.match(html, /<math[^>]*display="block"/);
});

test("display math can start and end on the same line as its content", async () => {
  const html = await render(String.raw`**ג. האנרגיה** — בשתי הדרכים:

$$\Phi_B=\ell\int_a^b\frac{\mu_0I}{2\pi r}\,dr
\qquad\Rightarrow\qquad
L=\frac{\mu_0\ell}{2\pi}\ln\left(\frac{b}{a}\right)$$

$$U=\frac12LI^2$$

**אחרי:** המשיכה נמשכת.

$$mg=\frac{B^2a^2v}{R}\qquad\Rightarrow\qquad v=\frac{mgR}{B^2a^2}$$`);

  assert.doesNotMatch(html, /katex-error/);
  assert.equal((html.match(/display="block"/g) ?? []).length, 3);
  assert.match(html, /<strong>ג\. האנרגיה<\/strong>/);
  assert.match(html, /המשיכה נמשכת/);
  assert.doesNotMatch(html, /\$\$/);
});

test("display math in code stays code", async () => {
  const fence = "```";
  const html = await render(`${fence}\n$$\n\\Phi = B A\n$$\n${fence}`);
  assert.match(html, /\$\$\n\\Phi = B A\n\$\$/);
  assert.doesNotMatch(html, /display="block"/);
});

test("a price is not a formula", async () => {
  const html = await render("It costs $5 and the other costs $10.");
  assert.doesNotMatch(html, /<math/);
  assert.match(html, /\$5 and the other costs \$10\./);
});

test("a formula that does not parse keeps the TeX on the page", async () => {
  const html = await render(String.raw`broken: $\frac{1$ here`);
  assert.match(html, /katex-error/);
});

test("a formula stays a formula, in any language", async () => {
  assert.match(await render(String.raw`$x = 5$ and $\pi r^2$`), /<math/);
  // A price in Hebrew is still a price: the content is words, not TeX.
  assert.doesNotMatch(await render(String.raw`המחיר $5 והשני $10`), /<math/);
});

test("a slash is a fraction, and \\frac is the same thing", async () => {
  const slash = await render(String.raw`the cost is $w / 28$ a pixel`);
  const frac = await render(String.raw`the cost is $\frac{w}{28}$ a pixel`);
  // MathML is identical except for the TeX KaTeX keeps in <annotation>.
  const strip = (html: string) => html.replace(/<annotation[^>]*>[^<]*<\/annotation>/, "");
  assert.match(slash, /<mfrac>/);
  assert.equal(strip(slash), strip(frac));
});

test("a page break starts a page even against the line above it", async () => {
  // Written without blank lines, the marker is still a block: a page break is
  // not a line of the paragraph it follows.
  assert.equal(
    await render("one\n::pagebreak\ntwo"),
    '<p>one</p>\n<div class="hook-pagebreak"></div>\n<p>two</p>',
  );
  // A break that turns the next sheet is the same rule, and its layout is not
  // the words of the page.
  assert.equal(
    await render("one\n::pagebreak{layout=landscape}\ntwo"),
    '<p>one</p>\n<div class="hook-pagebreak"></div>\n<p>two</p>',
  );
});

// ── The three data blocks ────────────────────────────────────────────────────

test("a chart is a box carrying its table, not a table", async () => {
  const html = await render(
    [":::chart[Revenue]{type=line height=200}", "| Q | V |", "| --- | --- |", "| a | 1 |", ":::"].join("\n"),
  );
  assert.match(html, /class="hook-chart"/);
  assert.match(html, /data-block="chart"/);
  assert.match(html, /data-caption="Revenue"/);
  // Only the settings the rule declares, and they cross as JSON.
  assert.match(html, /data-attrs="\{&#x22;type&#x22;:&#x22;line&#x22;,&(?:#x22|quot);height&(?:#x22|quot);:&(?:#x22|quot);200&(?:#x22|quot);\}"/);
  // The body is handed over as it was typed: the page does not also draw it.
  assert.match(html, /data-body="\| Q \| V \|/);
  assert.doesNotMatch(html, /<table>/);
});

test("a sketch's body is data, so its asterisks are asterisks", async () => {
  const html = await render(':::sketch\nline from (0,0) to (1,1) label="**a**"\n:::');
  assert.match(html, /class="hook-sketch"/);
  assert.doesNotMatch(html, /<strong>/);
  assert.match(html, /\*\*a\*\*/);
});

test("an attribute nobody declared is not a setting", async () => {
  const html = await render([":::diagram{colour=red}", "A --> B", ":::"].join("\n"));
  assert.match(html, /data-block="diagram"/);
  assert.match(html, /data-attrs="\{\}"/);
  assert.doesNotMatch(html, /colour/);
});

test("a data block with no label has no caption, and takes no heading", async () => {
  const html = await render([":::chart", "| a | b |", "| --- | --- |", "| 1 | 2 |", ":::"].join("\n"));
  assert.match(html, /data-caption=""/);
  assert.doesNotMatch(html, /hook-callout-title/);
});
