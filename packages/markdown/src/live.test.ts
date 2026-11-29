import test from "node:test";
import assert from "node:assert/strict";

import { EditorState } from "@codemirror/state";
import { history, undo } from "@codemirror/commands";
import { Direction, WidgetType } from "@codemirror/view";

import {
  applyRule,
  decorationsFor,
  documentDirection,
  documentPages,
  insertPageBreak,
  protectMeta,
  repairTransaction,
  setDocumentDirection,
  setDocumentPages,
  settle,
  settleSelection,
  toggleDirection,
  wrapBlock,
  type LiveOptions,
} from "./live.ts";
import { ruleFor } from "./rules.ts";

type Range = { from: number; to: number; className?: string };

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

test("a rule applies to a bare cursor", () => {
  const state = stateFor("hello", 5);
  const spec = applyRule(state, ruleFor("kbd", "inline"), "kbd");
  assert.ok(spec);
  const next = state.update(spec).state;
  assert.equal(next.doc.toString(), "hello:kbd[]");
  assert.equal(next.selection.main.from, 10);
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
  assert.equal(directions.get(1), undefined);
  assert.equal(directions.get(5), undefined);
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
