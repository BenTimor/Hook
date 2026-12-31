import test from "node:test";
import assert from "node:assert/strict";

import { Compartment, EditorSelection, EditorState, type Transaction } from "@codemirror/state";
import { deleteCharBackward, deleteCharForward, history, undo } from "@codemirror/commands";
import { BidiSpan, Direction, EditorView, WidgetType } from "@codemirror/view";

import {
  MARK_FORMATS,
  activeFormats,
  alignmentAt,
  applyRule,
  blockDecorations,
  decorationsFor,
  documentDirection,
  documentPages,
  enterHeading,
  enterInline,
  formatAssist,
  insertPageBreak,
  livePreview,
  nativeCaretAtCoords,
  nativePointerSelection,
  protectMeta,
  repairTransaction,
  ruleFormat,
  setAlignment,
  setBlockDirection,
  setDocumentDirection,
  setDocumentPages,
  setPageLayouts,
  settle,
  settleSelection,
  toggleDirection,
  toggleInline,
  toggleLinePrefix,
  wrapBlock,
  type LiveOptions,
} from "./live.ts";
import { ruleFor } from "./rules.ts";
import { documentLayouts } from "./pages.ts";

type Range = { from: number; to: number; className?: string };

test("turning a range restores the unselected pages after it", () => {
  const doc = "::meta{direction=rtl pages=a4}\none\ntwo\nthree\nfour";
  const state = EditorState.create({ doc });
  const starts = [0, doc.indexOf("two"), doc.indexOf("three"), doc.indexOf("four")]
    .map((from) => ({ from, layout: "portrait" as const }));
  const next = state.update(setPageLayouts(state, "landscape", [2, 3], starts)).state;
  assert.equal(next.doc.toString(), "::meta{direction=rtl pages=a4}\none\n::pagebreak{layout=landscape}\ntwo\nthree\n::pagebreak{layout=portrait}\nfour");
});

test("nonconsecutive pages are changed together and undo restores the whole edit", () => {
  const doc = "::meta{pages=letter}\none\n::pagebreak\ntwo\n::pagebreak\nthree\n::pagebreak\nfour";
  let state = EditorState.create({ doc, selection: { anchor: doc.indexOf("two") + 1 }, extensions: [history()] });
  const original = state;
  const starts = [0, doc.indexOf("two"), doc.indexOf("three"), doc.indexOf("four")]
    .map((from) => ({ from, layout: "portrait" as const }));
  state = state.update(setPageLayouts(state, "landscape", [1, 3], starts)).state;
  const lines = state.doc.toString().split("\n");
  const layouts = documentLayouts(state.doc.toString());
  for (const [word, layout] of [["one", "landscape"], ["two", "portrait"], ["three", "landscape"], ["four", "portrait"]]) {
    assert.equal(layouts[lines.indexOf(word)], layout);
  }
  assert.equal(state.doc.sliceString(state.selection.main.head - 1, state.selection.main.head + 2), "two");
  assert.equal(undo({ state, dispatch: (transaction) => { state = transaction.state; } }), true);
  assert.equal(state.doc.toString(), original.doc.toString());
  assert.equal(state.selection.main.head, original.selection.main.head);
});

test("range changes preserve mixed unselected pages and reuse existing markers", () => {
  const doc = "::meta{pages=a4}\none\n::pagebreak{layout=landscape}\n\ntwo\n::pagebreak{layout=portrait}\nthree";
  const state = EditorState.create({ doc });
  const starts = [
    { from: 0, layout: "portrait" as const },
    { from: doc.indexOf("\n\ntwo") + 1, layout: "landscape" as const },
    { from: doc.indexOf("three"), layout: "portrait" as const },
  ];
  const next = state.update(setPageLayouts(state, "landscape", [3], starts)).state;
  assert.equal(next.doc.toString(), doc.replace("::pagebreak{layout=portrait}", "::pagebreak{layout=landscape}"));
  assert.equal((next.doc.toString().match(/::pagebreak/g) ?? []).length, 2);
});

test("an automatic blank page does not reuse the preceding page's marker", () => {
  const doc = "::meta{pages=a4}\none\n::pagebreak\n\n\n\n\n";
  const state = EditorState.create({ doc });
  const starts = [0, state.doc.line(4).from, state.doc.line(7).from]
    .map((from) => ({ from, layout: "portrait" as const }));
  const next = state.update(setPageLayouts(state, "landscape", [3], starts)).state;
  assert.equal(next.doc.toString(), "::meta{pages=a4}\none\n::pagebreak\n\n\n\n::pagebreak{layout=landscape}\n\n");
});

test("the final empty page can turn without changing the page above it", () => {
  const doc = "::meta{pages=a4}\none\n::pagebreak";
  const state = EditorState.create({ doc });
  const next = state.update(setPageLayouts(state, "landscape", [2], [
    { from: 0, layout: "portrait" }, { from: doc.length, layout: "portrait" },
  ])).state;
  assert.equal(next.doc.toString(), `${doc}{layout=landscape}`);
  assert.throws(() => setPageLayouts(state, "landscape", [3], [{ from: 0, layout: "portrait" }]), RangeError);
});

test("page reconfiguration survives a caret on the hidden metadata line", () => {
  const config = new Compartment();
  const state = EditorState.create({
    doc: "::meta{direction=rtl pages=a4}\nשלום",
    extensions: [config.of(EditorState.tabSize.of(4)), EditorState.transactionFilter.of(settleSelection)],
  });
  const next = state.update({ effects: config.reconfigure(EditorState.tabSize.of(8)) }).state;
  assert.equal(next.facet(EditorState.tabSize), 8);
  assert.equal(next.selection.main.head, 0);
});

test("settling a selection preserves configuration effects in the same transaction", () => {
  const config = new Compartment();
  const doc = "::meta{direction=rtl pages=a4}\nשלום";
  const start = doc.indexOf("שלום");
  const state = EditorState.create({
    doc,
    selection: { anchor: start },
    extensions: [config.of(EditorState.tabSize.of(4)), EditorState.transactionFilter.of(settleSelection)],
  });
  const next = state.update({
    selection: { anchor: 0 },
    effects: config.reconfigure(EditorState.tabSize.of(8)),
  }).state;
  assert.equal(next.facet(EditorState.tabSize), 8);
  assert.equal(next.selection.main.head, start);
});

function marks(state: EditorState): Range[] {
  const { all } = decorationsFor(state, [{ from: 0, to: state.doc.length }]);
  const found: Range[] = [];
  all.between(0, state.doc.length, (from, to, decoration) => {
    const className = typeof decoration.spec.class === "string" ? decoration.spec.class : undefined;
    if (className) found.push({ from, to, className });
  });
  return found;
}

function hidden(state: EditorState): Range[] {
  const set = decorationsFor(state, [{ from: 0, to: state.doc.length }]).hidden;
  const found: Range[] = [];
  set.between(0, state.doc.length, (from, to) => {
    found.push({ from, to });
  });
  return found;
}

function lineClasses(state: EditorState, options: LiveOptions = {}): Map<number, string> {
  const classes = new Map<number, string>();
  const { all } = decorationsFor(state, [{ from: 0, to: state.doc.length }], options);
  for (let number = 1; number <= state.doc.lines; number += 1) {
    const line = state.doc.line(number);
    let name = "";
    all.between(line.from, line.to || line.from + 1, (from, to, decoration) => {
      if (from === to && from === line.from && typeof decoration.spec.class === "string") {
        name += ` ${decoration.spec.class}`;
      }
    });
    if (name) classes.set(number, name.trim());
  }
  return classes;
}

function stateFor(doc: string, from = 0, to = from): EditorState {
  return EditorState.create({ doc, selection: { anchor: from, head: to } });
}

/** The formatted editor, with the filters a real keystroke meets. */
function editable(doc: string, caret: number): EditorState {
  return EditorState.create({
    doc,
    selection: { anchor: caret },
    extensions: [history(), livePreview()],
  });
}

function press(state: EditorState, command: (view: EditorView) => boolean): EditorState {
  let next = state;
  command({
    state: next,
    dispatch: (transaction: Transaction) => {
      next = next.update(transaction).state;
    },
  } as unknown as EditorView);
  return next;
}

/** The document a toolbar action produces, as text. */
function applied(state: EditorState, spec: ReturnType<typeof setDocumentPages>): string {
  return state.update(spec).state.doc.toString();
}

function remove(
  doc: string,
  from: number,
  to: number,
  userEvent = "delete.backward",
  caret = to,
): string {
  const state = EditorState.create({
    doc,
    selection: { anchor: caret },
    extensions: [EditorState.transactionFilter.of(repairTransaction), history()],
  });
  return state.update({ changes: { from, to }, userEvent }).state.doc.toString();
}

/** An ordinary edit, through the same filters the formatted editor installs. */
function write(
  doc: string,
  change: { from: number; to?: number; insert?: string },
  userEvent = "input.type",
  caret = change.to ?? change.from,
): string {
  const state = EditorState.create({
    doc,
    selection: { anchor: caret },
    extensions: [
      EditorState.transactionFilter.of((transaction) => repairTransaction(transaction)),
      EditorState.transactionFilter.of((transaction) => protectMeta(transaction)),
    ],
  });
  return state.update({
    changes: { from: change.from, to: change.to ?? change.from, insert: change.insert },
    userEvent,
  }).state.doc.toString();
}

/** The `dir` each line carries, from the line decorations. */
function lineDirections(state: EditorState): Map<number, string> {
  const directions = new Map<number, string>();
  const { all } = decorationsFor(state, [{ from: 0, to: state.doc.length }]);
  for (let number = 1; number <= state.doc.lines; number += 1) {
    const line = state.doc.line(number);
    all.between(line.from, line.to || line.from + 1, (from, to, decoration) => {
      if (from !== to || from !== line.from) return;
      const dir = (decoration.spec.attributes as Record<string, string> | undefined)?.dir;
      if (dir) directions.set(number, dir);
    });
  }
  return directions;
}

// ── Decorations ──────────────────────────────────────────────────────────────

test("a rule hides its markup and styles its content", () => {
  const text = "a :red[red here] b";
  const state = stateFor(text);
  const covered = hidden(state).map((range) => text.slice(range.from, range.to));
  assert.deepEqual(covered, [":red[", "]"]);
  assert.deepEqual(
    marks(state).filter((range) => range.className === "hook-color-red"),
    [{ from: 7, to: 15, className: "hook-color-red" }],
  );
});

test("markdown's own markup is hidden the same way", () => {
  const text = "**bold** and `code`";
  const covered = hidden(stateFor(text)).map((range) => text.slice(range.from, range.to));
  assert.deepEqual(covered, ["**", "**", "`", "`"]);
});

test("a link keeps its label and carries its address", () => {
  const text = "[label](https://x.dev)";
  const state = stateFor(text);
  assert.deepEqual(
    marks(state).map(({ from, to, className }) => [text.slice(from, to), className]),
    [["label", "cm-link"]],
  );
  const { all } = decorationsFor(state, [{ from: 0, to: text.length }]);
  let attributes: Record<string, string> | undefined;
  all.between(0, text.length, (_from, _to, decoration) => {
    if (decoration.spec.class === "cm-link") {
      attributes = decoration.spec.attributes as Record<string, string> | undefined;
    }
  });
  assert.equal(attributes?.["data-link-url"], "https://x.dev/");
});

test("an unknown word keeps every character on screen", () => {
  const text = ":reed[typo] and :note[1]";
  assert.deepEqual(hidden(stateFor(text)), []);
});

test("a callout draws a heading, a body and a quiet fence", () => {
  const text = "before\n:::note[Heads up]\nbody\n:::";
  const state = stateFor(text);
  const classes = lineClasses(state);
  assert.match(classes.get(2) ?? "", /cm-callout-head/);
  assert.match(classes.get(3) ?? "", /cm-callout-body/);
  assert.match(classes.get(3) ?? "", /cm-callout-body-first/);
  assert.match(classes.get(3) ?? "", /cm-callout-body-last/);
  assert.match(classes.get(4) ?? "", /cm-callout-close/);
  const covered = hidden(state).map((range) => text.slice(range.from, range.to));
  assert.ok(covered.includes(":::note["));
  assert.ok(covered.includes(":::"));
});

test("a nested callout inside a callout is drawn", () => {
  const text = "::::note[Outer]\n:::tip[Inner]\ninner body\n:::\n::::";
  const classes = lineClasses(stateFor(text));
  assert.match(classes.get(1) ?? "", /cm-callout-head/);
  assert.match(classes.get(2) ?? "", /cm-callout-head/);
  for (const line of [1, 2, 3, 4, 5]) assert.ok(classes.get(line), `line ${line}`);
});

test("callouts opened with the same colon count still nest one closer each", () => {
  // What a model (or a hand) writes: both fences are three colons. The editor
  // closes one block per closer, the same pairing the read view repairs toward.
  const text = ":::note[Outer]\n:::tip[Inner]\ninner body\n:::\n:::";
  const classes = lineClasses(stateFor(text));
  assert.match(classes.get(1) ?? "", /cm-callout-head/);
  assert.match(classes.get(2) ?? "", /cm-callout-head/);
  assert.match(classes.get(5) ?? "", /cm-callout-close/);
  for (const line of [1, 2, 3, 4, 5]) assert.ok(classes.get(line), `line ${line}`);
});

// ── Deletion ─────────────────────────────────────────────────────────────────

const RUN = "a :red[red here] b";
const OPEN = RUN.indexOf(":red[");
const CONTENT = OPEN + ":red[".length;
const CLOSE = RUN.indexOf("]", CONTENT);

test("deleting the whole content deletes the whole run", () => {
  assert.equal(remove(RUN, CONTENT, CLOSE), "a  b");
});

test("deleting inside the content deletes one character", () => {
  assert.equal(remove(RUN, CONTENT + 1, CONTENT + 3), "a :red[r here] b");
});

test("deleting only the invisible markup changes nothing visible", () => {
  assert.equal(remove(RUN, OPEN, CONTENT), RUN);
});

test("a backspace that lands on the opening marker deletes the word before it", () => {
  assert.equal(remove(RUN, CONTENT - 1, CONTENT, "delete.backward"), "a:red[red here] b");
});

test("a backspace that lands on the closing marker deletes a character, not the run", () => {
  assert.equal(remove(RUN, CLOSE, CLOSE + 1, "delete.backward"), "a :red[red her] b");
});

test("a forward delete that lands on the closing marker deletes the next character", () => {
  assert.equal(remove(RUN, CLOSE, CLOSE + 1, "delete.forward", CLOSE), "a :red[red here]b");
  const wide = "a :red[red] bc";
  const at = wide.indexOf("]");
  assert.equal(remove(wide, at, at + 1, "delete.forward", at), "a :red[red]bc");
});

test("a selection across the end of a run keeps what it did not delete", () => {
  assert.equal(remove(":blue[hello] world", 9, 17), ":blue[hel]d");
});

test("the reported case: a trailing space inside a run", () => {
  const text = "a :blue[hello what's ]up?";
  const close = text.indexOf("]");
  // Backspace with the caret just past the marker removes the space inside the
  // run, exactly as if the marker were not there.
  assert.equal(remove(text, close, close + 1, "delete.backward"), "a :blue[hello what's]up?");
  // Delete with the caret just before the marker removes the next character.
  assert.equal(remove(text, close, close + 1, "delete.forward", close), "a :blue[hello what's ]p?");
});

test("deleting content plus the following word removes everything", () => {
  assert.equal(remove(RUN, CONTENT, RUN.length), "a ");
});

test("a backspace at the end of the content keeps the run", () => {
  assert.equal(remove(RUN, CLOSE - 1, CLOSE), "a :red[red her] b");
});

test("leaving a run crosses one visible character, not the marker", () => {
  const text = ":green[hello] world";
  const stop = text.indexOf("]");      // the content edge, where the caret rests
  const ghost = stop + 1;              // after the hidden `]`, same place on screen
  const state = stateFor(text, stop);
  // Right: the space after the run is crossed in the same press.
  assert.equal(settle(state, stop, ghost), ghost + 1);
  // Back again: the caret comes back to the same stop, one press.
  assert.equal(settle(state, ghost + 1, ghost), stop);
});

test("leaving a run to the left happens before it", () => {
  const text = "a :green[hello]";
  const state = stateFor(text, 0);
  const from = text.indexOf(":");         // the hidden `:green[`
  const openTo = text.indexOf("[") + 1;   // the content edge, where the caret rests
  assert.equal(settle(state, openTo, from), from - 1);
});

test("a jump onto a marker settles on the content edge", () => {
  const text = ":green[hello] world";
  const stop = text.indexOf("]");
  const state = stateFor(text, stop);
  assert.equal(settle(state, 0, stop + 1), stop);
  assert.equal(settle(state, stop, stop), stop);
});

test("the editor applies the settle rule to a selection change", () => {
  const text = ":green[hello] world";
  const stop = text.indexOf("]");
  const ghost = stop + 1;
  const filter = [EditorState.transactionFilter.of(settleSelection)];
  const resting = EditorState.create({ doc: text, selection: { anchor: stop }, extensions: filter });
  // A press right that would cross only the marker crosses the next character.
  assert.equal(resting.update({ selection: { anchor: ghost } }).state.selection.main.head, ghost + 1);
  // A click that lands on the marker settles on the content edge.
  const elsewhere = EditorState.create({ doc: text, selection: { anchor: 0 }, extensions: filter });
  assert.equal(elsewhere.update({ selection: { anchor: ghost } }).state.selection.main.head, stop);
  assert.equal(elsewhere.update({ selection: { anchor: stop } }).state.selection.main.head, stop);
});

test("bold text is repaired the same way", () => {
  const text = "a **bold** b";
  const open = text.indexOf("**");
  assert.equal(remove(text, open + 2, open + 6), "a  b");
  // A selection of only the invisible markers changes nothing visible.
  assert.equal(remove(text, open, open + 2), text);
  // A backspace that lands on one removes a character instead.
  assert.equal(remove(text, open + 1, open + 2), "a**bold** b");
});

test("a backspace beside an image line removes the image", () => {
  const text = "![alt](https://x.dev/a.png)\ntext";
  const breakAt = text.indexOf("\n");
  assert.equal(remove(text, breakAt, breakAt + 1), "text");
  assert.equal(remove(text, breakAt - 1, breakAt), "text");
});

test("emptying a callout removes the block", () => {
  const text = "before\n:::note[Title]\nbody\n:::\nafter";
  const body = text.indexOf("body");
  assert.equal(remove(text, body, body + 4), "before\nafter");
});

test("joining the body to the heading unwraps the callout", () => {
  const text = ":::note[Title]\nbody\n:::";
  const breakAt = text.indexOf("\n");
  assert.equal(remove(text, breakAt, breakAt + 1), "Titlebody");
});

test("deleting across a run and its neighbours never leaves markup", () => {
  const text = "x :mark[one two] y";
  for (let from = 0; from <= text.length; from += 1) {
    for (let to = from; to <= text.length; to += 1) {
      const result = remove(text, from, to, "delete");
      assert.ok(!/:(mark|red|green|blue|purple)\[/.test(result) || /:mark\[[^\]]*\]/.test(result),
        `[${from},${to}) left ${JSON.stringify(result)}`);
    }
  }
});

test("one undo puts the document back", () => {
  const state = EditorState.create({
    doc: RUN,
    extensions: [EditorState.transactionFilter.of(repairTransaction), history()],
  });
  const after = state.update({ changes: { from: CONTENT, to: CLOSE }, userEvent: "delete.backward" }).state;
  assert.equal(after.doc.toString(), "a  b");
  let undone = after;
  const done = undo({ state: after, dispatch: (transaction) => { undone = transaction.state; } });
  assert.equal(done, true);
  assert.equal(undone.doc.toString(), RUN);
});

// ── Toolbar ──────────────────────────────────────────────────────────────────

test("a colour replaces a colour instead of nesting", () => {
  const text = ":red[hello]";
  const state = stateFor(text, 5, 10);
  const spec = applyRule(state, ruleFor("green", "inline"), "color");
  assert.ok(spec);
  assert.equal(state.update(spec).state.doc.toString(), ":green[hello]");
});

test("a colour chosen at a caret inside another replaces it", () => {
  const state = stateFor(":red[hello]", 5);
  const spec = applyRule(state, ruleFor("green", "inline"), "color");
  assert.ok(spec);
  assert.equal(state.update(spec).state.doc.toString(), ":green[hello]");
});

test("a second armed colour replaces the first", () => {
  let state = formatState("", 0);
  state = state.update(toggleInline(state, ruleFormat(ruleFor("red", "inline")!))).state;
  state = state.update(toggleInline(state, ruleFormat(ruleFor("green", "inline")!))).state;
  state = state.update({
    changes: { from: 0, insert: "x" },
    userEvent: "input.type",
  }).state;
  assert.equal(state.doc.toString(), ":green[x]");
});

test("default removes the run under the cursor", () => {
  const text = "a :red[hello] b";
  const state = stateFor(text, 9);
  const spec = applyRule(state, null, "color");
  assert.ok(spec);
  assert.equal(state.update(spec).state.doc.toString(), "a hello b");
});

test("a rule wraps a plain selection and keeps it selected", () => {
  const text = "hello there";
  const state = stateFor(text, 6, 11);
  const spec = applyRule(state, ruleFor("mark", "inline"), "mark");
  assert.ok(spec);
  const next = state.update(spec).state;
  assert.equal(next.doc.toString(), "hello :mark[there]");
  assert.equal(next.sliceDoc(next.selection.main.from, next.selection.main.to), "there");
});

test("a rule with a bare cursor waits for the next typed text", () => {
  let state = EditorState.create({
    doc: "hello",
    selection: { anchor: 5 },
    extensions: [formatAssist()],
  });
  const spec = applyRule(state, ruleFor("kbd", "inline"), "kbd");
  assert.ok(spec);
  state = state.update(spec).state;
  assert.equal(state.doc.toString(), "hello", "nothing is written before a character arrives");
  assert.ok(activeFormats(state).has("kbd"));
  state = state.update({
    changes: { from: 5, insert: "x" },
    userEvent: "input.type",
  }).state;
  assert.equal(state.doc.toString(), "hello:kbd[x]");
  assert.ok(hidden(state).some((range) => state.doc.sliceString(range.from, range.to) === ":kbd["));
});

// ── Inline formats ────────────────────────────────────────────────────────────

/** A state with the editor's format assist installed. */
function formatState(doc: string, from = 0, to = from): EditorState {
  return EditorState.create({
    doc,
    selection: { anchor: from, head: to },
    extensions: [formatAssist(), livePreview(), history()],
  });
}

test("bold applied to a selection can be taken off again", () => {
  const start = "hello world";
  const state = formatState(start, 6, 11);
  const on = state.update(toggleInline(state, MARK_FORMATS.bold)).state;
  assert.equal(on.doc.toString(), "hello **world**");
  assert.ok(activeFormats(on).has("bold"));
  // The markers are hidden, so the page shows only the words.
  const covered = hidden(on).map((range) => on.doc.sliceString(range.from, range.to));
  assert.deepEqual(covered, ["**", "**"]);
  const off = on.update(toggleInline(on, MARK_FORMATS.bold)).state;
  assert.equal(off.doc.toString(), start);
  assert.ok(!activeFormats(off).has("bold"));
});

test("italic, struck and code toggle the same way", () => {
  for (const [format, text] of [
    [MARK_FORMATS.italic, "a *word* b"],
    [MARK_FORMATS.strike, "a ~~word~~ b"],
    [MARK_FORMATS.code, "a `word` b"],
  ] as const) {
    const start = "a word b";
    const state = formatState(start, 2, 6);
    const on = state.update(toggleInline(state, format)).state;
    assert.equal(on.doc.toString(), text);
    const off = on.update(toggleInline(on, format)).state;
    assert.equal(off.doc.toString(), start);
  }
});

test("a dialect rule toggles through the same button path", () => {
  const state = formatState("hello world", 6, 11);
  const format = ruleFormat(ruleFor("underline", "inline")!);
  const on = state.update(toggleInline(state, format)).state;
  assert.equal(on.doc.toString(), "hello :underline[world]");
  assert.ok(activeFormats(on).has("underline"));
  const off = on.update(toggleInline(on, format)).state;
  assert.equal(off.doc.toString(), "hello world");
  assert.ok(!activeFormats(off).has("underline"));
});

test("bold on a Hebrew word keeps its markers out of the text", () => {
  const text = "::meta{direction=rtl}\nשלום עולם";
  const start = text.length - "עולם".length;
  const state = formatState(text, start, text.length);
  const on = state.update(toggleInline(state, MARK_FORMATS.bold)).state;
  assert.equal(documentDirection(on), "rtl");
  assert.equal(on.doc.toString(), `${text.slice(0, start)}**עולם**`);
  // The markers are hidden, so the run reads in the document's own direction.
  assert.deepEqual(
    hidden(on)
      .map((range) => on.doc.sliceString(range.from, range.to))
      .filter((text) => text === "**"),
    ["**", "**"],
  );
  assert.deepEqual(
    marks(on)
      .filter((range) => range.className === "cm-strong")
      .map((range) => on.doc.sliceString(range.from, range.to)),
    ["עולם"],
  );
  const off = on.update(toggleInline(on, MARK_FORMATS.bold)).state;
  assert.equal(off.doc.toString(), text);
});

test("pressing bold twice with an empty caret writes nothing", () => {
  let state = formatState("hello", 5);
  state = state.update(toggleInline(state, MARK_FORMATS.bold)).state;
  assert.equal(state.doc.toString(), "hello");
  assert.ok(activeFormats(state).has("bold"), "the format is armed");
  state = state.update(toggleInline(state, MARK_FORMATS.bold)).state;
  assert.equal(state.doc.toString(), "hello");
  assert.ok(!activeFormats(state).has("bold"), "the second press disarms it");
});

test("an armed format wraps the first typed text and Undo takes both back", () => {
  let state = formatState("", 0);
  state = state.update(toggleInline(state, MARK_FORMATS.bold)).state;
  state = state.update({ changes: { from: 0, insert: "x" }, userEvent: "input.type" }).state;
  assert.equal(state.doc.toString(), "**x**");
  assert.equal(state.selection.main.head, 3, "the caret stays inside the run");
  // The caret is in the run now, so the format is still reported at the caret.
  assert.ok(activeFormats(state).has("bold"));
  const stopped = state.update(toggleInline(state, MARK_FORMATS.bold)).state;
  assert.equal(stopped.doc.toString(), "**x**", "the run stays; only typing stops");
  assert.equal(stopped.selection.main.head, 5, "the caret is after the closing markers");
  const undone: EditorState[] = [];
  undo({ state, dispatch: (transaction) => undone.push(transaction.state) });
  assert.equal(undone[0]?.doc.toString(), "", "one undo step, no marker left behind");
});

test("removing the format from part of a run keeps the rest bold", () => {
  const state = formatState("**hello world**", 2, 7);
  const next = state.update(toggleInline(state, MARK_FORMATS.bold)).state;
  assert.equal(next.doc.toString(), "hello **world**");
  // The rest still reads bold; the selected word is plain.
  const shown = hidden(next).map((range) => next.doc.sliceString(range.from, range.to));
  assert.deepEqual(shown, ["**", "**"]);
  assert.deepEqual(
    marks(next).filter((range) => range.className === "cm-strong").map((range) => next.doc.sliceString(range.from, range.to)),
    ["world"],
  );
});

test("a selection's surrounding spaces stay out of the run", () => {
  const state = formatState("hello world", 5, 11);
  const on = state.update(toggleInline(state, MARK_FORMATS.bold)).state;
  assert.equal(on.doc.toString(), "hello **world**");
  const off = on.update(toggleInline(on, MARK_FORMATS.bold)).state;
  assert.equal(off.doc.toString(), "hello world");
});

test("a format is never nested a second time", () => {
  // A selection that includes both formatted and plain words becomes one run,
  // not `**bold****new**`.
  const state = formatState("**bold** and new", 2, 16);
  const next = state.update(toggleInline(state, MARK_FORMATS.bold)).state;
  assert.equal(next.doc.toString(), "**bold and new**");
  assert.equal((next.doc.toString().match(/\*\*/g) ?? []).length, 2);
});

test("a format across blocks writes one run per block", () => {
  const text = "first\n\nsecond";
  const state = formatState(text, 0, text.length);
  const on = state.update(toggleInline(state, MARK_FORMATS.bold)).state;
  assert.equal(on.doc.toString(), "**first**\n\n**second**");
  assert.deepEqual(
    marks(on)
      .filter((range) => range.className === "cm-strong")
      .map((range) => on.doc.sliceString(range.from, range.to)),
    ["first", "second"],
  );
  assert.ok(activeFormats(on).has("bold"), "the whole selection is bold");
  const off = on.update(toggleInline(on, MARK_FORMATS.bold)).state;
  assert.equal(off.doc.toString(), text);
});

test("a format across a document leaves the metadata line alone", () => {
  const text = "::meta{direction=rtl}\nשלום\n\nעולם";
  const state = formatState(text, 0, text.length);
  const on = state.update(toggleInline(state, MARK_FORMATS.bold)).state;
  assert.equal(on.doc.toString(), "::meta{direction=rtl}\n**שלום**\n\n**עולם**");
});

test("a selection over a heading marker never wraps the marker", () => {
  const state = formatState("## Title", 0, 8);
  const on = state.update(toggleInline(state, MARK_FORMATS.bold)).state;
  assert.equal(on.doc.toString(), "## **Title**");
  assert.ok(activeFormats(on).has("bold"));
  const off = on.update(toggleInline(on, MARK_FORMATS.bold)).state;
  assert.equal(off.doc.toString(), "## Title");
});

test("the toolbar knows which format sits at the caret", () => {
  assert.ok(activeFormats(formatState("**bold**", 4)).has("bold"));
  assert.ok(activeFormats(formatState("*italic*", 3)).has("italic"));
  assert.ok(activeFormats(formatState("~~gone~~", 4)).has("strike"));
  assert.ok(activeFormats(formatState("`code`", 3)).has("code"));
  assert.ok(activeFormats(formatState("## Title", 4)).has("heading2"));
  assert.ok(activeFormats(formatState("- item", 3)).has("bullet"));
  assert.ok(activeFormats(formatState("1. item", 4)).has("number"));
  assert.ok(activeFormats(formatState("- [ ] task", 6)).has("check"));
  assert.ok(activeFormats(formatState("> quoted", 4)).has("quote"));
  assert.ok(!activeFormats(formatState("plain", 2)).has("bold"));
  // Partly formatted is not pressed: the button would add the rest, not remove.
  assert.ok(!activeFormats(formatState("**bold** and plain", 2, 16)).has("bold"));
});

test("an empty caret inside a run stops the format without taking the text off", () => {
  const state = formatState("a **bold** word", 6);
  assert.ok(activeFormats(state).has("bold"));
  const next = state.update(toggleInline(state, MARK_FORMATS.bold)).state;
  assert.equal(next.doc.toString(), "a **bold** word", "the run stays");
  assert.equal(next.selection.main.head, 10, "the caret is after the closing markers");
  assert.ok(!activeFormats(next).has("bold"), "the toolbar is no longer pressed");
  // Typing there is plain: the run is behind the caret, not being replaced.
  const typed = next.update({
    changes: { from: 10, insert: "X" },
    userEvent: "input.type",
  }).state;
  assert.equal(typed.doc.toString(), "a **bold**X word");
});

test("the stop is the same for italic and underline", () => {
  const italic = formatState("a *word* b", 4);
  const stopped = italic.update(toggleInline(italic, MARK_FORMATS.italic)).state;
  assert.equal(stopped.doc.toString(), "a *word* b");
  assert.equal(stopped.doc.sliceString(stopped.selection.main.head - 1, stopped.selection.main.head), "*");

  const underline = formatState("a :u[word] b", 5);
  const stopU = underline.update(
    toggleInline(underline, ruleFormat(ruleFor("underline", "inline")!)),
  ).state;
  assert.equal(stopU.doc.toString(), "a :u[word] b");
  assert.equal(stopU.doc.sliceString(stopU.selection.main.head - 1, stopU.selection.main.head), "]");
});

test("a space at the end of a bold run stays out of it", () => {
  let state = formatState("", 0);
  state = state.update(toggleInline(state, MARK_FORMATS.bold)).state;
  state = state.update({
    changes: { from: 0, insert: "x" },
    userEvent: "input.type",
  }).state;
  assert.equal(state.doc.toString(), "**x**");
  // The keystroke is at the content end; the space goes after the closing
  // markers, so `**x **` (which would show its markers) is never written.
  state = state.update({
    changes: { from: state.selection.main.head, insert: " " },
    userEvent: "input.type",
  }).state;
  assert.equal(state.doc.toString(), "**x** ");
  assert.equal(state.selection.main.head, 6);
  assert.ok(activeFormats(state).has("bold"), "the format stays armed for the next word");
  const hiddenMarkers = hidden(state)
    .map((range) => state.doc.sliceString(range.from, range.to))
    .filter((text) => text === "**");
  assert.deepEqual(hiddenMarkers, ["**", "**"], "no extra marker pair is visible");
  state = state.update({
    changes: { from: 6, insert: "y" },
    userEvent: "input.type",
  }).state;
  assert.equal(state.doc.toString(), "**x** **y**");
  // And pressing bold again stops the next word.
  state = state.update(toggleInline(state, MARK_FORMATS.bold)).state;
  assert.equal(state.doc.toString(), "**x** **y**");
});

test("a space at the end of an italic run stays out of it", () => {
  let state = formatState("*x*", 2);
  state = state.update({
    changes: { from: 2, insert: " " },
    userEvent: "input.type",
  }).state;
  assert.equal(state.doc.toString(), "*x* ");
  assert.ok(activeFormats(state).has("italic"));
});

test("a space at the end of an underline run stays inside its directive", () => {
  let state = formatState(":u[x]", 4);
  state = state.update({
    changes: { from: 4, insert: " " },
    userEvent: "input.type",
  }).state;
  assert.equal(state.doc.toString(), ":u[x ]");
});

test("a space at the start of a bold run goes before its marker", () => {
  let state = formatState("**x**", 2);
  state = state.update({
    changes: { from: 2, insert: " " },
    userEvent: "input.type",
  }).state;
  assert.equal(state.doc.toString(), " **x**");
  assert.equal(state.selection.main.head, 3, "the caret is inside, before the word");
});

test("a caret just after a run extends it instead of writing a second pair", () => {
  // `**x**` + `**y**` would be `**x****y**`, whose middle markers show as text.
  let state = formatState("**x**", 5);
  state = state.update(toggleInline(state, MARK_FORMATS.bold)).state;
  state = state.update({
    changes: { from: state.selection.main.head, insert: "y" },
    userEvent: "input.type",
  }).state;
  assert.equal(state.doc.toString(), "**xy**");
  assert.deepEqual(
    hidden(state)
      .map((range) => state.doc.sliceString(range.from, range.to))
      .filter((text) => text === "**"),
    ["**", "**"],
  );
});

test("a caret just before a run extends it to the left", () => {
  let state = formatState("**x**", 0);
  state = state.update(toggleInline(state, MARK_FORMATS.bold)).state;
  state = state.update({
    changes: { from: state.selection.main.head, insert: "y" },
    userEvent: "input.type",
  }).state;
  assert.equal(state.doc.toString(), "**yx**");
});

// ── Bulleted lists and headings ──────────────────────────────────────────────

/** The line attributes the live preview gives each line. */
function lineAttributes(state: EditorState): Map<number, Record<string, string>> {
  const attributes = new Map<number, Record<string, string>>();
  const { all } = decorationsFor(state, [{ from: 0, to: state.doc.length }]);
  for (let number = 1; number <= state.doc.lines; number += 1) {
    const line = state.doc.line(number);
    all.between(line.from, line.to || line.from + 1, (from, to, decoration) => {
      if (from !== to || from !== line.from) return;
      const values = decoration.spec.attributes as Record<string, string> | undefined;
      if (values) attributes.set(number, values);
    });
  }
  return attributes;
}

test("the bullet button makes real list items with a marker per level", () => {
  // A selection of an indented list keeps each level: the source uses a
  // different marker word, and the page draws a different bullet shape.
  const text = "one\n  two\n    three";
  const state = formatState(text, 0, text.length);
  const listed = state.update(toggleLinePrefix(state, "bullet")).state;
  assert.equal(listed.doc.toString(), "- one\n  * two\n    + three");

  const classes = lineClasses(listed);
  assert.match(classes.get(1) ?? "", /cm-list-level-0/);
  assert.match(classes.get(2) ?? "", /cm-list-level-1/);
  assert.match(classes.get(3) ?? "", /cm-list-level-2/);
  const markers = lineAttributes(listed);
  assert.equal(markers.get(1)?.["data-list-marker"], "•");
  assert.equal(markers.get(2)?.["data-list-marker"], "◦");
  assert.equal(markers.get(3)?.["data-list-marker"], "▪");
  for (const bullet of markers.values()) assert.notEqual(bullet["data-list-marker"], "-");
  // The Markdown marker itself is hidden, never drawn.
  const covered = hidden(listed).map((range) => listed.doc.sliceString(range.from, range.to));
  for (const marker of ["-", "*", "+"]) {
    assert.ok(covered.some((text) => text.trim() === marker), `${marker} is hidden`);
  }

  // A second press takes the list off, and one Undo step would too.
  const back = listed.update(toggleLinePrefix(listed, "bullet")).state;
  assert.equal(back.doc.toString(), text);
});

test("a bullet list selection of several lines has one item per line", () => {
  const text = "one\ntwo\nthree";
  const state = formatState(text, 0, text.length);
  const listed = state.update(toggleLinePrefix(state, "bullet")).state;
  assert.equal(listed.doc.toString(), "- one\n- two\n- three");
  const back = listed.update(toggleLinePrefix(listed, "bullet")).state;
  assert.equal(back.doc.toString(), text);
  // One Undo is the same as the second press.
  const undone: EditorState[] = [];
  undo({ state: listed, dispatch: (transaction) => undone.push(transaction.state) });
  assert.equal(undone[0]?.doc.toString(), text);
});

test("Enter at the start of bold text opens a line above it", () => {
  const state = formatState("**bold**", 2);
  const next = state.update(enterInline(state)!).state;
  assert.equal(next.doc.toString(), "\n**bold**");
  assert.equal(next.selection.main.head, 0, "the run stays together below the line");
});

test("Enter at the end of bold text opens a line below it", () => {
  const state = formatState("**bold**", 6);
  const next = state.update(enterInline(state)!).state;
  assert.equal(next.doc.toString(), "**bold**\n");
  assert.equal(next.selection.main.head, 9);
});

test("Enter inside bold text closes and reopens the run", () => {
  const state = formatState("**bold**", 4);
  const next = state.update(enterInline(state)!).state;
  assert.equal(next.doc.toString(), "**bo**\n**ld**");
  assert.equal(next.selection.main.head, 9, "the caret is at the start of the second run");
});

test("Enter inside bold text in a list keeps the list marker", () => {
  const state = formatState("- **bold**", 6);
  const next = state.update(enterInline(state)!).state;
  assert.equal(next.doc.toString(), "- **bo**\n- **ld**");
});

test("Enter inside bold text in a heading keeps the heading", () => {
  const state = formatState("## **bold**", 7);
  const next = state.update(enterInline(state)!).state;
  assert.equal(next.doc.toString(), "## **bo**\n## **ld**");
});

test("Enter at the start of a heading opens a paragraph above it", () => {
  const state = formatState("## Title", 3);
  const next = state.update(enterHeading(state)!).state;
  assert.equal(next.doc.toString(), "\n## Title");
  assert.equal(next.selection.main.head, 0, "the caret is on the new paragraph");
});

test("Enter at the end of a heading opens a paragraph below it", () => {
  const state = formatState("## Title", 8);
  const next = state.update(enterHeading(state)!).state;
  assert.equal(next.doc.toString(), "## Title\n");
  assert.equal(next.selection.main.head, 9, "the caret is on the new line");
});

test("Enter in the middle of a heading splits it without losing the level", () => {
  const state = formatState("## Title", 5);
  const next = state.update(enterHeading(state)!).state;
  assert.equal(next.doc.toString(), "## Ti\n## tle");
  assert.equal(activeFormats(next).has("heading2"), true);
});

test("one Undo takes the heading split back", () => {
  const text = "## Title";
  const state = formatState(text, 5);
  const split = state.update(enterHeading(state)!).state;
  const undone: EditorState[] = [];
  undo({ state: split, dispatch: (transaction) => undone.push(transaction.state) });
  assert.equal(undone[0]?.doc.toString(), text);
});

test("Enter on an empty heading makes it a plain paragraph", () => {
  const state = formatState("## ", 3);
  const next = state.update(enterHeading(state)!).state;
  assert.equal(next.doc.toString(), "");
  assert.ok(!activeFormats(next).has("heading2"));
});

test("Backspace at the start of a heading joins it upward and keeps the level", () => {
  const state = editable("intro\n## Overview", 9);
  const next = press(state, deleteCharBackward);
  assert.equal(next.doc.toString(), "## introOverview");
  assert.equal(activeFormats(next).has("heading2"), true);
  assert.equal(next.doc.line(1).text.startsWith("## "), true);
  assert.equal(next.selection.main.head, 8);

  const undone: EditorState[] = [];
  undo({ state: next, dispatch: (transaction) => undone.push(transaction.state) });
  assert.equal(undone[0]?.doc.toString(), "intro\n## Overview");
});

test("a virtual keyboard's bare delete is read from its change", () => {
  const state = editable("intro\n## Overview", 9);
  const next = state.update({ changes: { from: 8, to: 9 }, userEvent: "delete" }).state;
  assert.equal(next.doc.toString(), "## introOverview");
  assert.equal(activeFormats(next).has("heading2"), true);
});

test("Backspace at the first heading does not silently demote it", () => {
  const state = editable("## Title", 3);
  assert.equal(press(state, deleteCharBackward).doc.toString(), "## Title");
});

test("the first heading under the metadata line is not demoted", () => {
  const text = "::meta{direction=rtl}\n## Title";
  assert.equal(
    press(editable(text, text.indexOf("Title")), deleteCharBackward).doc.toString(),
    text,
  );
});

test("Backspace on an empty heading removes only its marker", () => {
  const state = editable("intro\n## ", 9);
  assert.equal(press(state, deleteCharBackward).doc.toString(), "intro\n");
});

test("Backspace inside a heading deletes one character and keeps the heading", () => {
  const state = editable("intro\n## Overview", 10);
  const next = press(state, deleteCharBackward);
  assert.equal(next.doc.toString(), "intro\n## verview");
  assert.equal(activeFormats(next).has("heading2"), true);
});

test("Backspace at the start of a list, quote and checkbox keeps their content", () => {
  assert.equal(press(editable("intro\n- item", 8), deleteCharBackward).doc.toString(), "- introitem");
  assert.equal(press(editable("intro\n> item", 8), deleteCharBackward).doc.toString(), "> introitem");
  assert.equal(
    press(editable("intro\n- [ ] item", 12), deleteCharBackward).doc.toString(),
    "- [ ] introitem",
  );
});

test("Backspace beside a code fence never pulls the fence into the code", () => {
  const text = "intro\n```\ncode";
  assert.equal(press(editable(text, 10), deleteCharBackward).doc.toString(), text);
});

test("Delete at the end of the line above a heading leaves the heading alone", () => {
  const text = "intro\n## Overview";
  assert.equal(press(editable(text, 5), deleteCharForward).doc.toString(), text);
});

test("a heading keeps its level in a right-to-left document", () => {
  const text = "::meta{direction=rtl}\n## שלום";
  // Line 2 starts at 22 and its text at 25; the caret splits the word in two.
  const state = formatState(text, 27);
  const next = state.update(enterHeading(state)!).state;
  assert.equal(next.doc.toString(), "::meta{direction=rtl}\n## של\n## ום");
  // The inserted prefix is at the logical start of the new line, and the line
  // still reads right to left.
  assert.equal(next.doc.line(3).text.startsWith("## "), true);
});

test("the caret never stops before a heading's or a list item's marker", () => {
  const text = "one\n## Title";
  const state = stateFor(text, 4);
  // Coming from above lands at the text, not before the hidden `## `.
  assert.equal(settle(state, 0, 4), 7);
  // A left press at that stop crosses the marker to the end of the line above.
  assert.equal(settle(state, 7, 6), 3);
  // The first line has nowhere to cross to, so the stop holds.
  const first = stateFor("## Title", 0);
  assert.equal(settle(first, 3, 2), 3);
  // A bullet is structure the same way.
  const list = stateFor("- item", 0);
  assert.equal(settle(list, -1, 0), 2);
  // Typing there keeps the heading and the list item.
  assert.equal(write(text, { from: 7, insert: "X" }), "one\n## XTitle");
  assert.equal(write("- item", { from: 2, insert: "X" }), "- Xitem");
});

test("the callout button fences the selection as the body", () => {
  const text = "one\ntwo";
  const state = stateFor(text, 0, text.length);
  const next = state.update(wrapBlock(state, ruleFor("tip", "block")!)).state;
  assert.equal(next.doc.toString(), ":::tip[Tip]\none\ntwo\n:::");
  assert.equal(next.sliceDoc(next.selection.main.from, next.selection.main.to), "Tip");
});

// ── The metadata line ────────────────────────────────────────────────────────

const META = "::meta{direction=rtl}";
const RTL_DOC = `${META}\nhello`;

test("the metadata line is hidden and takes no caret stop", () => {
  const state = stateFor(RTL_DOC, 0);
  const covered = hidden(state).map((range) => RTL_DOC.slice(range.from, range.to));
  assert.ok(covered.includes(META), "the line itself is not drawn");
  assert.match(lineClasses(state).get(1) ?? "", /cm-meta/);
  // The document really starts on the line under it.
  assert.equal(settle(state, 0, 5), META.length + 1);
  assert.equal(settle(state, 0, 0), META.length + 1);
});

test("typing at the very start happens under the metadata line", () => {
  assert.equal(write(RTL_DOC, { from: 0, insert: "x" }), `${META}\nxhello`);
  // A document that is nothing but the line still gets a line to type on.
  assert.equal(write(META, { from: 0, insert: "x" }), `${META}\nx`);
});

test("deleting next to the metadata line never corrupts it", () => {
  // Backspace at the start of the text aims at the break: nothing to delete.
  assert.equal(write(RTL_DOC, { from: META.length, to: META.length + 1 }, "delete.backward"), RTL_DOC);
  // A character after it goes as usual.
  assert.equal(
    write(RTL_DOC, { from: META.length + 1, to: META.length + 2 }, "delete.backward"),
    `${META}\nello`,
  );
  // Select all and delete: the document's setting is not the user's to lose.
  assert.equal(write(RTL_DOC, { from: 0, to: RTL_DOC.length }, "delete"), `${META}\n`);
});

test("undo and a paste are not steered away from the line", () => {
  // Not a user typing event: a whole-document replacement lands as written.
  assert.equal(write(RTL_DOC, { from: 0, to: RTL_DOC.length, insert: "# x" }, "undo"), "# x");
});

test("the direction button writes and removes the document's line", () => {
  const state = stateFor("hello", 2);
  assert.equal(documentDirection(state), "ltr");
  const on = state.update(toggleDirection(state)).state;
  assert.equal(on.doc.toString(), `${META}\nhello`);
  assert.equal(documentDirection(on), "rtl");
  // The caret follows its text below the new line.
  assert.equal(on.selection.main.head, 2 + META.length + 1);
  const off = on.update(toggleDirection(on)).state;
  assert.equal(off.doc.toString(), "hello");
  assert.equal(off.selection.main.head, 2);
});

test("the document's line is what the editor calls its direction", () => {
  assert.equal(documentDirection(stateFor(RTL_DOC)), "rtl");
  assert.equal(documentDirection(stateFor("hello")), "ltr");
  const ltrLine = stateFor("::meta{direction=ltr}\nhello");
  assert.equal(documentDirection(ltrLine), "ltr");
  // A line that is not at the top is body text, not the setting.
  assert.equal(documentDirection(stateFor(`hello\n${META}`)), "ltr");
});

test("setDocumentDirection leaves a written line alone when it already says so", () => {
  const state = stateFor(`${META}\nhello`);
  assert.equal(state.update(setDocumentDirection(state, "rtl")).state.doc.toString(), `${META}\nhello`);
});

// ── Direction wrappers ───────────────────────────────────────────────────────

test("native hit testing preserves the paragraph boundary for Hebrew insertion", () => {
  const state = stateFor("שלום English");
  const textNode = {};
  const view = {
    contentDOM: {
      ownerDocument: { caretPositionFromPoint: () => ({ offsetNode: textNode, offset: state.doc.length }) },
      contains: (node: unknown) => node === textNode,
    },
    posAtDOM: (_node: unknown, offset: number) => offset,
    // The logical paragraph end and the start of English share a visual edge.
    // Keep the native end, rather than snapping to that English character.
    posAtCoords: () => 5,
    coordsAtPos: (_pos: number, side: number) => ({ left: side < 0 ? 200 : 100, top: 0, bottom: 20 }),
  } as unknown as EditorView;
  const point = nativeCaretAtCoords(view, { x: 80, y: 10 });
  assert.deepEqual(point, { pos: state.doc.length, assoc: 1 });
  const clicked = state.update({ selection: { anchor: point!.pos } }).state;
  assert.equal(clicked.update(clicked.replaceSelection("חדש")).state.doc.toString(), "שלום Englishחדש");
});

test("typing and erasing Hebrew restores the clicked caret side in both editor modes", () => {
  for (const formatted of [false, true]) {
    const doc = formatted ? "שלום **English**" : "שלום English";
    const at = formatted ? doc.lastIndexOf("**") : doc.length;
    let state = EditorState.create({
      doc,
      selection: EditorSelection.create([EditorSelection.cursor(at, 1)]),
      extensions: [nativePointerSelection(), ...(formatted ? [livePreview()] : [])],
    });
    // Repeat the cycle: restoring the side must also govern the next word.
    for (let cycle = 0; cycle < 2; cycle += 1) {
      state = state.update({
        changes: { from: at, insert: "חדש" },
        selection: EditorSelection.cursor(at + 3, -1),
        userEvent: "input.type",
      }).state;
      for (let index = 0; index < 3; index += 1) state = press(state, deleteCharBackward);
      assert.equal(state.doc.toString(), doc);
      assert.equal(state.selection.main.head, at);
      assert.equal(state.selection.main.assoc, 1, `cycle ${cycle}, formatted=${formatted}`);
    }
  }
});

test("deleting a selected inserted word restores the original caret side", () => {
  const doc = "שלום English";
  let state = EditorState.create({
    doc,
    selection: EditorSelection.create([EditorSelection.cursor(doc.length, 1)]),
    extensions: [nativePointerSelection()],
  });
  state = state.update({
    changes: { from: doc.length, insert: "חדש" },
    selection: EditorSelection.cursor(doc.length + 3, -1),
    userEvent: "input.type",
  }).state;
  state = state.update({ selection: { anchor: doc.length, head: doc.length + 3 }, userEvent: "select" }).state;
  state = press(state, deleteCharBackward);
  assert.equal(state.doc.toString(), doc);
  assert.equal(state.selection.main.assoc, 1);
});

test("spaces left after erasing a word keep the clicked side in both editor modes", () => {
  for (const formatted of [false, true]) {
    for (const padding of [" ", "   ", "\t", "\u00a0"]) {
      const doc = "שלום English";
      let state = EditorState.create({
        doc,
        selection: EditorSelection.create([EditorSelection.cursor(doc.length, 1)]),
        extensions: [nativePointerSelection(), ...(formatted ? [livePreview(), formatAssist()] : [])],
      });
      const type = (text: string) => {
        const at = state.selection.main.head;
        state = state.update({ changes: { from: at, insert: text }, selection: EditorSelection.cursor(at + text.length, -1), userEvent: "input.type" }).state;
      };
      type(padding);
      for (let cycle = 0; cycle < 2; cycle += 1) {
        type("חדש");
        for (let index = 0; index < 3; index += 1) state = press(state, deleteCharBackward);
        assert.equal(state.doc.toString(), doc + padding);
        assert.equal(state.selection.main.assoc, 1, `padding=${JSON.stringify(padding)}, cycle=${cycle}, formatted=${formatted}`);
      }
      for (let index = 0; index < padding.length; index += 1) state = press(state, deleteCharBackward);
      assert.equal(state.doc.toString(), doc);
      assert.equal(state.selection.main.assoc, 1);
    }
  }
});

test("selecting and deleting a word after typed spaces retains the original side", () => {
  for (const backward of [false, true]) {
    const doc = "שלום English";
    let state = EditorState.create({
      doc,
      selection: EditorSelection.create([EditorSelection.cursor(doc.length, 1)]),
      extensions: [nativePointerSelection()],
    });
    state = state.update({ changes: { from: doc.length, insert: "  חדש" }, selection: EditorSelection.cursor(doc.length + 5, -1), userEvent: "input.type" }).state;
    const from = doc.length + 2, to = from + 3;
    state = state.update({ selection: { anchor: backward ? to : from, head: backward ? from : to }, userEvent: "select" }).state;
    state = press(state, deleteCharBackward);
    assert.equal(state.doc.toString(), doc + "  ");
    assert.equal(state.selection.main.assoc, 1, `backward selection=${backward}`);
  }
});

test("caret affinity does not cross a paragraph break", () => {
  const doc = "שלום English";
  let state = EditorState.create({
    doc,
    selection: EditorSelection.create([EditorSelection.cursor(doc.length, 1)]),
    extensions: [nativePointerSelection()],
  });
  state = state.update({ changes: { from: doc.length, insert: "\n חדש" }, selection: EditorSelection.cursor(doc.length + 5, -1), userEvent: "input.type" }).state;
  for (let index = 0; index < 3; index += 1) state = press(state, deleteCharBackward);
  assert.equal(state.doc.toString(), doc + "\n ");
  assert.equal(state.selection.main.assoc, -1, "the previous paragraph must not determine the new paragraph's side");
});

test("an explicit new caret side replaces the remembered click", () => {
  const doc = "שלום English";
  let state = EditorState.create({
    doc,
    selection: EditorSelection.create([EditorSelection.cursor(doc.length, 1)]),
    extensions: [nativePointerSelection()],
  });
  state = state.update({
    changes: { from: doc.length, insert: "חדש" },
    selection: EditorSelection.cursor(doc.length + 3, -1),
    userEvent: "input.type",
  }).state;
  state = state.update({ selection: EditorSelection.cursor(doc.length + 3, -1), userEvent: "select.pointer" }).state;
  for (let index = 0; index < 3; index += 1) state = press(state, deleteCharBackward);
  assert.equal(state.selection.main.assoc, -1, "an old click must not override a newer caret choice");
});

test("a native paragraph-edge click retains its side for subsequent arrow movement", (t) => {
  // The selection factory only needs these DOM type guards; no layout engine
  // is needed to exercise CodeMirror's actual bidi movement from that range.
  class TestNode {}
  class TestElement extends TestNode { closest() { return null; } }
  for (const [name, value] of [["Node", TestNode], ["Element", TestElement]] as const) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  const state = EditorState.create({ doc: "שלום English", extensions: [nativePointerSelection()] });
  const target = new TestElement();
  const view = {
    state,
    contentDOM: {
      ownerDocument: { caretPositionFromPoint: () => ({ offsetNode: target, offset: state.doc.length }) },
      contains: () => true,
    },
    posAtDOM: (_node: unknown, offset: number) => offset,
    coordsAtPos: (_pos: number, side: number) => ({ left: side < 0 ? 200 : 100, top: 0, bottom: 20 }),
    textDirectionAt: () => Direction.RTL,
    bidiSpans: () => [
      Object.assign(new BidiSpan(), { from: 0, to: 5, level: 1 }),
      Object.assign(new BidiSpan(), { from: 5, to: state.doc.length, level: 2 }),
    ],
  } as unknown as EditorView;
  const event = { button: 0, detail: 1, target, clientX: 80, clientY: 10 } as unknown as MouseEvent;
  const style = state.facet(EditorView.mouseSelectionStyle)[0](view, event)!;
  const range = style.get(event, false, false).main;
  assert.equal(range.head, state.doc.length);
  assert.equal(range.assoc, 1, "the cursor must point out of the paragraph at its visual edge");
  assert.equal(range.goalColumn, undefined, "association is not a vertical goal column");
  const right = EditorView.prototype.moveByChar.call(view, range, false);
  assert.equal(right.head, 6, "Right crosses the first English character instead of jumping into Hebrew");
});

test("native hit testing supports the WebKit range API and either visual side", () => {
  const textNode = {};
  const view = {
    contentDOM: {
      ownerDocument: { caretRangeFromPoint: () => ({ startContainer: textNode, startOffset: 12 }) },
      contains: () => true,
    },
    posAtDOM: (_node: unknown, offset: number) => offset,
    coordsAtPos: (_pos: number, side: number) => ({ left: side < 0 ? 200 : 100, top: 0, bottom: 20 }),
  } as unknown as EditorView;
  assert.deepEqual(nativeCaretAtCoords(view, { x: 210, y: 10 }), { pos: 12, assoc: -1 });
  assert.deepEqual(nativeCaretAtCoords(view, { x: 90, y: 10 }), { pos: 12, assoc: 1 });
});

test("a native point outside the editor is left to CodeMirror", () => {
  const view = {
    contentDOM: {
      ownerDocument: { caretPositionFromPoint: () => ({ offsetNode: {}, offset: 0 }) },
      contains: () => false,
    },
    posAtDOM: () => { throw new Error("outside points must not map into the document"); },
  } as unknown as EditorView;
  assert.equal(nativeCaretAtCoords(view, { x: 0, y: 0 }), null);
});

test("browsers without native caret hit testing keep the default selection", () => {
  const view = { contentDOM: { ownerDocument: {} } } as unknown as EditorView;
  assert.equal(nativeCaretAtCoords(view, { x: 0, y: 0 }), null);
});

test("every paragraph delegates first-strong direction to the browser", () => {
  const text = "שלום world 123!\nHello עולם 456?\n  (123) שלום English\n  (123) Hello עברית\n\n123?!";
  const state = stateFor(text);
  assert.deepEqual([...lineDirections(state).values()], Array(6).fill("auto"));
  assert.equal(state.doc.toString(), text, "direction never rewrites the stored text");
});

test("automatic direction covers headings, list continuations and empty lines", () => {
  const state = stateFor("## שלום English\n\n- Hello עולם\n  המשך English\n\nlast");
  assert.deepEqual([...lineDirections(state).keys()], [1, 2, 3, 4, 5, 6]);
  assert.ok([...lineDirections(state).values()].every((dir) => dir === "auto"));
});

test("explicit document and passage directions override automatic paragraphs", () => {
  const state = stateFor("::meta{direction=rtl}\nHello עולם\n:::ltr\nשלום English\n:::\n123");
  const directions = lineDirections(state);
  assert.equal(directions.get(2), "rtl");
  assert.equal(directions.get(4), "ltr");
  assert.equal(directions.get(6), "rtl");
  assert.equal(lineDirections(stateFor("::meta{pages=a4}\nשלום English")).get(2), "auto");
});

test("splitting, joining and replacing a first character keep automatic direction", () => {
  let state = stateFor("Hello שלום 123", 0);
  state = state.update({ changes: { from: 0, to: 5, insert: "עברית" } }).state;
  state = state.update({ changes: { from: 6, insert: "\n" } }).state;
  assert.deepEqual([...lineDirections(state).values()], ["auto", "auto"]);
  state = state.update({ changes: { from: 6, to: 7 } }).state;
  assert.equal(state.doc.toString(), "עברית שלום 123");
  assert.deepEqual([...lineDirections(state).values()], ["auto"]);
});

test("a direction wrapper flips its lines and draws no box", () => {
  const text = "before\n:::rtl\nשלום\n:::\nafter";
  const state = stateFor(text);
  const classes = lineClasses(state);
  assert.match(classes.get(2) ?? "", /cm-dir-head/);
  assert.match(classes.get(3) ?? "", /cm-dir-body/);
  assert.match(classes.get(4) ?? "", /cm-dir-close/);
  assert.doesNotMatch(classes.get(3) ?? "", /cm-callout/);
  const directions = lineDirections(state);
  assert.equal(directions.get(3), "rtl");
  assert.equal(directions.get(1), "auto");
  assert.equal(directions.get(5), "auto");
  // The fence markers are hidden; the word that names the direction is not.
  const covered = hidden(state).map((range) => text.slice(range.from, range.to));
  assert.ok(covered.includes(":::"));
});

test("a direction wrapper inside a document keeps the page's own direction", () => {
  const text = `${META}\n:::ltr\nhello\n:::`;
  assert.equal(documentDirection(stateFor(text)), "rtl");
  assert.equal(lineDirections(stateFor(text)).get(3), "ltr");
});

test("the direction button fences the selection and the next press unwraps it", () => {
  const text = "one\ntwo";
  const state = stateFor(text, 0, text.length);
  const wrapped = state.update(toggleDirection(state)).state;
  assert.equal(wrapped.doc.toString(), ":::rtl\none\ntwo\n:::");
  // The lines it wrapped stay selected: the passage is the subject.
  assert.equal(wrapped.sliceDoc(wrapped.selection.main.from, wrapped.selection.main.to), "one\ntwo");
  const back = wrapped.update(toggleDirection(wrapped)).state;
  assert.equal(back.doc.toString(), text);
});

test("setBlockDirection writes either direction and a second press removes it", () => {
  const text = "one\ntwo";
  const state = stateFor(text, 0, text.length);
  const rtl = state.update(setBlockDirection(state, "rtl")).state;
  assert.equal(rtl.doc.toString(), ":::rtl\none\ntwo\n:::");
  assert.ok(activeFormats(rtl).has("dir-rtl"));
  assert.ok(!activeFormats(rtl).has("dir-ltr"));

  // LTR is an explicit choice too, not "undo RTL": the passage keeps its
  // selection and only the fence's word changes.
  const ltr = rtl.update(setBlockDirection(rtl, "ltr")).state;
  assert.equal(ltr.doc.toString(), ":::ltr\none\ntwo\n:::");
  assert.equal(ltr.sliceDoc(ltr.selection.main.from, ltr.selection.main.to), "one\ntwo");
  assert.ok(activeFormats(ltr).has("dir-ltr"));

  const off = ltr.update(setBlockDirection(ltr, "ltr")).state;
  assert.equal(off.doc.toString(), text);
  assert.ok(activeFormats(off).has("dir-ltr"), "the page's own direction is what is pressed");
});

test("setBlockDirection on a caret changes the document's line", () => {
  const state = stateFor("hello", 2);
  const rtl = state.update(setBlockDirection(state, "rtl")).state;
  assert.equal(rtl.doc.toString(), `${META}\nhello`);
  assert.ok(activeFormats(rtl).has("dir-rtl"));
  const ltr = rtl.update(setBlockDirection(rtl, "ltr")).state;
  assert.equal(ltr.doc.toString(), "hello");
  assert.ok(activeFormats(ltr).has("dir-ltr"));
});

test("the fence follows the document's direction", () => {
  const text = `${META}\none\ntwo`;
  const state = stateFor(text, META.length + 1, text.length);
  assert.equal(state.update(toggleDirection(state)).state.doc.toString(), `${META}\n:::ltr\none\ntwo\n:::`);
});

test("a caret inside a wrapper unwraps it instead of moving the page", () => {
  const text = ":::rtl\none\ntwo\n:::";
  const state = stateFor(text, 10);
  assert.equal(state.update(toggleDirection(state)).state.doc.toString(), "one\ntwo");
});

test("the fences come off a wrapper inside a callout", () => {
  const text = ":::note[Title]\n:::rtl\none\n:::\n:::";
  const state = stateFor(text, 22);
  assert.equal(
    state.update(toggleDirection(state)).state.doc.toString(),
    ":::note[Title]\none\n:::",
  );
});

test("a fence around everything leaves the metadata line where it is", () => {
  const text = `${META}\none\ntwo`;
  const state = stateFor(text, 0, text.length);
  assert.equal(
    state.update(wrapBlock(state, ruleFor("rtl", "block")!)).state.doc.toString(),
    `${META}\n:::rtl\none\ntwo\n:::`,
  );
});

test("a replacement that covered the line does not bring a copy back", () => {
  const text = `${META}\none\ntwo`;
  const inserted = `${META}\n:::rtl\none\ntwo\n:::`;
  assert.equal(write(text, { from: 0, to: text.length, insert: inserted }), inserted);
});

// ── Alignment ────────────────────────────────────────────────────────────────

test("alignment fences whole paragraphs, even from a partial selection", () => {
  const text = "before\n\none\ntwo\n\nafter";
  const state = stateFor(text, text.indexOf("one") + 1, text.indexOf("two") + 2);
  const next = state.update(setAlignment(state, "center")).state;
  assert.equal(next.doc.toString(), "before\n\n:::align{at=center}\none\ntwo\n:::\n\nafter");
  // The paragraphs it fenced stay selected, so the next action is about them.
  assert.equal(next.sliceDoc(next.selection.main.from, next.selection.main.to), "one\ntwo");
  const classes = lineClasses(next);
  assert.match(classes.get(3) ?? "", /cm-align-head/);
  assert.match(classes.get(4) ?? "", /cm-align-center/);
  assert.match(classes.get(5) ?? "", /cm-align-center/);
  assert.match(classes.get(6) ?? "", /cm-align-close/);
  assert.equal(alignmentAt(next), "center");
});

test("clearing alignment removes the fence and returns the paragraph to its direction", () => {
  const wrapped = ":::align{at=center}\none\ntwo\n:::";
  const state = stateFor(wrapped, wrapped.indexOf("one"), wrapped.indexOf("two") + 3);
  const next = state.update(setAlignment(state, null)).state;
  assert.equal(next.doc.toString(), "one\ntwo");
  assert.equal(alignmentAt(next), null);
});

test("changing alignment changes the value and never writes a second fence", () => {
  const wrapped = ":::align{at=center}\none\n:::";
  const state = stateFor(wrapped, wrapped.indexOf("one"));
  const next = state.update(setAlignment(state, "end")).state;
  assert.equal(next.doc.toString(), ":::align{at=end}\none\n:::");
  assert.equal(alignmentAt(next), "end");
});

test("an alignment fence keeps a quote's prefix and a list item's indent", () => {
  const quoted = "> one";
  const quoteState = stateFor(quoted, quoted.indexOf("one"));
  assert.equal(
    quoteState.update(setAlignment(quoteState, "center")).state.doc.toString(),
    "> :::align{at=center}\n> one\n> :::",
  );

  const indented = "  one";
  const indentState = stateFor(indented, indented.indexOf("one"));
  assert.equal(
    indentState.update(setAlignment(indentState, "start")).state.doc.toString(),
    "  :::align{at=start}\n  one\n  :::",
  );
});

test("a heading takes alignment, and an unknown value reads as no alignment", () => {
  const text = "## Title";
  const state = stateFor(text, 3);
  const next = state.update(setAlignment(state, "center")).state;
  assert.equal(next.doc.toString(), ":::align{at=center}\n## Title\n:::");
  assert.equal(alignmentAt(next), "center");
  assert.match(lineClasses(next).get(2) ?? "", /cm-align-center/);
  assert.doesNotMatch(lineClasses(next).get(2) ?? "", /cm-callout/);

  const unknown = ":::align{at=sideways}\ntext\n:::";
  assert.equal(alignmentAt(stateFor(unknown, unknown.indexOf("text"))), null);
});

test("the toolbar's alignment state follows the caret", () => {
  const text = ":::align{at=justify}\ntext\n:::\nplain";
  const inside = activeFormats(stateFor(text, text.indexOf("text")));
  assert.ok(inside.has("align-justify"));
  const outside = activeFormats(stateFor(text, text.indexOf("plain")));
  assert.ok(!outside.has("align-justify"));
});

/** A stand-in for the editor's MathWidget: only its presence matters here. */
class MathStub extends WidgetType {
  toDOM() {
    return document.createElement("span");
  }
}

function maths(state: EditorState) {
  const widgets: Range[] = [];
  const marks: Range[] = [];
  const { all } = decorationsFor(state, [{ from: 0, to: state.doc.length }], {
    math: () => new MathStub(),
  });
  all.between(0, state.doc.length, (from, to, decoration) => {
    if (decoration.spec?.widget) widgets.push({ from, to });
    const className = typeof decoration.spec?.class === "string" ? decoration.spec.class : "";
    if (className === "cm-math-source") marks.push({ from, to, className });
  });
  return { widgets, marks };
}

test("a formula is drawn while the caret is elsewhere", () => {
  const state = EditorState.create({ doc: "before $x^2$ after" });
  const { widgets, marks } = maths(state);
  assert.equal(widgets.length, 1, "the formula is a widget");
  assert.equal(marks.length, 0, "no source while it is not being edited");
  assert.equal(state.doc.sliceString(widgets[0].from, widgets[0].to), "$x^2$");
});

test("a formula shows its TeX while the caret is inside it", () => {
  const state = EditorState.create({ doc: "before $x^2$ after", selection: { anchor: 9 } });
  const { widgets, marks } = maths(state);
  assert.equal(widgets.length, 0, "the caret is in it, so the source shows");
  assert.equal(marks.length, 1, "the source run is marked");
});

test("a formula shows its TeX when the caret is at either end of it", () => {
  // `$x^2$` sits at 7..12. A click on the drawn maths lands at an edge, because
  // the widget takes no clicks of its own, so both ends show the source.
  for (const anchor of [7, 12]) {
    const state = EditorState.create({ doc: "before $x^2$ after", selection: { anchor } });
    const { widgets, marks } = maths(state);
    assert.equal(widgets.length, 0, `caret at ${anchor} shows the source`);
    assert.equal(marks.length, 1, `caret at ${anchor} marks the source`);
  }
  // One character further out is the sentence, not the formula.
  for (const anchor of [6, 13]) {
    const state = EditorState.create({ doc: "before $x^2$ after", selection: { anchor } });
    const { widgets, marks } = maths(state);
    assert.equal(widgets.length, 1, `caret at ${anchor} leaves the maths drawn`);
    assert.equal(marks.length, 0, `caret at ${anchor} shows no TeX`);
  }
});

test("a displayed formula keeps its TeX to itself", () => {
  // `$$` on the first line, the TeX in the middle, `$$` again: 7..16 in the
  // buffer. The line above ends at 6 and the line below starts at 17 — neither
  // is the formula, so walking past it leaves the maths drawn.
  const text = "Before\n$$\nx^2\n$$\nAfter";
  for (const anchor of [6, 17]) {
    const state = EditorState.create({ doc: text, selection: { anchor } });
    const { widgets, marks } = maths(state);
    assert.equal(widgets.length, 1, `caret at ${anchor} leaves the block drawn`);
    assert.equal(marks.length, 0, `caret at ${anchor} shows no TeX`);
  }
  // Inside it — or on either `$$` line — the source is what is being written.
  for (const anchor of [7, 10, 16]) {
    const state = EditorState.create({ doc: text, selection: { anchor } });
    const { widgets, marks } = maths(state);
    assert.equal(widgets.length, 0, `caret at ${anchor} shows the source`);
    assert.equal(marks.length, 1, `caret at ${anchor} marks the source`);
  }
});

test("a displayed formula's TeX reads left to right, an RTL document included", () => {
  const text = "Before\n$$\nx^2\n$$\nAfter";
  const math = { math: () => new MathStub() };
  const inside = EditorState.create({ doc: text, selection: { anchor: 10 } });
  const classes = lineClasses(inside, math);
  for (const number of [2, 3, 4]) {
    assert.match(classes.get(number) ?? "", /cm-math-source-line/, `line ${number} is left to right`);
  }
  assert.doesNotMatch(classes.get(1) ?? "", /cm-math-source-line/);
  assert.doesNotMatch(classes.get(5) ?? "", /cm-math-source-line/);

  // An inline formula is isolated inside its sentence instead: the paragraph
  // around it keeps the document's direction, so there is no line to flip.
  const sentence = EditorState.create({ doc: "a $x^2$ b", selection: { anchor: 4 } });
  for (const name of lineClasses(sentence, math).values()) {
    assert.doesNotMatch(name, /cm-math-source-line/);
  }
});

test("the TeX that shows is isolated left to right for the editor's own model", () => {
  // The CSS isolates the run; the caret is measured by CodeMirror's copy of the
  // line's order, so the mark has to say the same thing (`bidiIsolatedRanges`).
  const state = EditorState.create({ doc: "a $x^2$ b", selection: { anchor: 4 } });
  const { sources } = decorationsFor(state, [{ from: 0, to: state.doc.length }], {
    math: () => new MathStub(),
  });
  const isolates: unknown[] = [];
  sources.between(0, state.doc.length, (_from, _to, decoration) => {
    isolates.push(decoration.spec.bidiIsolate);
  });
  assert.deepEqual(isolates, [Direction.LTR]);
});

test("a drawn formula is not atomic, so the caret can step into it", () => {
  const state = EditorState.create({ doc: "before $x^2$ after" });
  const { hidden } = decorationsFor(state, [{ from: 0, to: state.doc.length }], {
    math: () => new MathStub(),
  });
  const ranges: Range[] = [];
  hidden.between(0, state.doc.length, (from, to) => {
    ranges.push({ from, to });
  });
  assert.ok(
    !ranges.some((range) => range.from === 7 && range.to === 12),
    "the formula is not a hidden, atomic range",
  );
});

test("a backspace inside a revealed formula takes one character", () => {
  // `$x^2$` sits at 7..12; the caret is inside it, so the TeX is on screen and
  // the keystroke is about one character, not the whole run.
  const text = "before $x^2$ after";
  assert.equal(remove(text, 10, 11, "delete.backward", 11), "before $x^$ after");
  assert.equal(remove(text, 11, 12, "delete.backward", 12), "before $x^2 after");
});

test("deleting a drawn formula still removes the whole run", () => {
  // The caret is well away from it: the formula is a picture-like unit.
  const text = "before $x^2$ after";
  assert.equal(remove(text, 7, 12, "delete", 5), "before  after");
});

test("a price is not a formula in the editor either", () => {
  const state = EditorState.create({ doc: "it costs $5 and the rest $10" });
  const { widgets } = maths(state);
  assert.equal(widgets.length, 0);
});

test("a page break is hidden and its line is marked", () => {
  const state = stateFor("one\n::pagebreak\ntwo");
  const classes = lineClasses(state);
  assert.ok(classes.get(2)?.includes("cm-pagebreak"), "the marker's line carries the class");
  // The word itself is never on the page: the line is the break.
  assert.ok(
    hidden(state).some((range) => range.from === 4 && range.to === 15),
    "the marker is hidden",
  );
  // A `::pagebreak` inside a sentence is prose, and stays visible.
  const prose = stateFor("see ::pagebreak here");
  assert.equal(lineClasses(prose).get(1), undefined);
});

test("the pages setting is written and kept beside the direction", () => {
  const plain = stateFor("one");
  const paged = applied(plain, setDocumentPages(plain, "a4"));
  assert.equal(paged, "::meta{pages=a4}\none");
  const after = stateFor(paged);
  assert.equal(documentPages(after), "a4");
  assert.equal(documentDirection(after), "ltr");

  // A direction written later keeps the paper, and one line carries both.
  const flipped = stateFor(applied(after, setDocumentDirection(after, "rtl")));
  assert.equal(documentDirection(flipped), "rtl");
  assert.equal(documentPages(flipped), "a4");
  assert.equal(flipped.doc.line(1).text, "::meta{direction=rtl pages=a4}");

  // Back to one column keeps the direction.
  const merged = stateFor(applied(flipped, setDocumentPages(flipped, null)));
  assert.equal(documentPages(merged), null);
  assert.equal(documentDirection(merged), "rtl");

  // Nothing left to say: the line goes, and the first sentence is the first line.
  assert.equal(applied(merged, setDocumentDirection(merged, "ltr")), "one");
});

test("the page-break button writes a marker where a page can start", () => {
  // At the start of a line, the marker goes above it: that line starts the page.
  const atStart = stateFor("one\ntwo");
  assert.equal(applied(atStart, insertPageBreak(atStart)), "::pagebreak\n\none\ntwo");
  // In the middle of a line, the break falls after the line: nothing already
  // written is moved between paragraphs.
  const inside = stateFor("one\ntwo", 5);
  assert.equal(applied(inside, insertPageBreak(inside)), "one\ntwo\n\n::pagebreak\n");
  // A marker is never doubled.
  const marker = stateFor("::pagebreak\ntwo");
  assert.equal(applied(marker, insertPageBreak(marker)), "::pagebreak\ntwo");
  // Above the metadata line is not a place a page can start.
  const meta = stateFor("::meta{pages=a4}\none");
  assert.equal(applied(meta, insertPageBreak(meta)), "::meta{pages=a4}\n\n::pagebreak\n\none");
});

// ── The three data blocks ────────────────────────────────────────────────────

const CHART = ":::chart[Revenue]{type=bar}\n| Q | V |\n| --- | --- |\n| a | 1 |\n:::";

test("a data block reads as its source in the editor, in a box of its own", () => {
  const classes = lineClasses(stateFor(CHART, 0));
  assert.match(classes.get(1) ?? "", /cm-data-head/);
  assert.match(classes.get(2) ?? "", /cm-data-body/);
  assert.match(classes.get(5) ?? "", /cm-data-close/);
  // Not a callout: a chart is not a box around prose, and its body is not prose.
  for (const [, name] of classes) assert.doesNotMatch(name, /cm-callout/);
});

test("nothing inside a data block is parsed as Markdown", () => {
  const state = stateFor(":::sketch\nline from (0,0) to (1,1) label=\"**a**\"\n:::", 0);
  // The line classes are the block's own frame; nothing in the body is a run.
  const runs = marks(state).filter((range) => /cm-(em|strong|code|link|strike)/.test(range.className ?? ""));
  assert.deepEqual(runs, []);
});

test("deleting a chart's fence takes the whole block, not the table out of it", () => {
  // A keystroke on the opening fence is a keystroke on the block: what is left
  // is not a chart drawn from a paragraph of numbers.
  assert.equal(remove(CHART, 2, 3, "delete.backward", 3), "");
  // Inside the body it is an ordinary edit, and the block is still a block.
  const edited = remove(CHART, 29, 30, "delete.backward", 30);
  assert.match(edited, /^:::chart\[Revenue\]/);
  assert.match(edited, /\|Q \| V \|/);
});

// ── Drawings in the editor ───────────────────────────────────────────────────

/** A widget stand-in: the editor never renders one in these tests. */
class FakeBlock extends WidgetType {
  toDOM() {
    return document.createElement("div");
  }
}

const CHART_BLOCK = [":::chart[Revenue]{type=bar}", "| Q | V |", "| --- | --- |", "| a | 1 |", ":::"].join("\n");

/** The block ranges the field draws, as `from..to` text. */
function drawings(doc: string, caret: number): string[] {
  const state = stateFor(doc, caret);
  const set = blockDecorations(state, { block: () => new FakeBlock() });
  const spans: string[] = [];
  set.between(0, doc.length, (from, to) => {
    spans.push(doc.slice(from, to));
  });
  return spans;
}

test("a data block is drawn while the caret is away from it", () => {
  const around = `${CHART_BLOCK}\n\nafter`;
  assert.deepEqual(drawings(around, around.length), [CHART_BLOCK]);
});

test("the source comes back when the caret is inside the block", () => {
  // Anywhere on the fences or in the body: what you edit is the source.
  assert.deepEqual(drawings(CHART_BLOCK, 8), []);
  assert.deepEqual(drawings(CHART_BLOCK, CHART_BLOCK.indexOf("| a |")), []);
  // An unclosed block is not drawn: there is no end to replace.
  assert.deepEqual(drawings(":::chart\n| a | 1 |", 0), []);
  // And a block with no renderer asked for is just the source.
  const state = stateFor(CHART_BLOCK, 0);
  assert.equal(blockDecorations(state, {}).size, 0);
});
