import test from "node:test";
import assert from "node:assert/strict";
import { EditorState, Transaction } from "@codemirror/state";
import { history, undo } from "@codemirror/commands";

import { documentTextChange } from "./documentUpdates.ts";

test("an agent's orientation change keeps the caret in the untouched paragraph", () => {
  const before = "::meta{direction=rtl pages=a4 layout=landscape}\n# מסמך\n\nהסמן נשאר כאן";
  const after = before.replace(" layout=landscape", "");
  const head = before.indexOf("כאן");
  const state = EditorState.create({ doc: before, selection: { anchor: head } });
  const next = state.update({ changes: documentTextChange(before, after) }).state;
  assert.equal(next.doc.toString(), after);
  assert.equal(next.selection.main.head, after.indexOf("כאן"));
});

test("undoing a local edit preserves an agent edit elsewhere in the document", () => {
  let state = EditorState.create({ doc: "Header\n\nMy draft", extensions: [history()] });
  state = state.update({ changes: { from: state.doc.length, insert: "!" }, userEvent: "input" }).state;
  const before = state.doc.toString();
  const after = before.replace("Header", "A new header from Hook");
  state = state.update({
    changes: documentTextChange(before, after),
    annotations: Transaction.addToHistory.of(false),
  }).state;
  assert.equal(undo({ state, dispatch: (transaction) => { state = transaction.state; } }), true);
  assert.equal(state.doc.toString(), "A new header from Hook\n\nMy draft");
});

test("an emoji replacement keeps whole characters at the edges of an agent edit", () => {
  const before = "Start 😀 then a draft";
  const after = "Start 😎 then a draft";
  const change = documentTextChange(before, after);
  assert.equal(before.slice(change.from, change.to), "😀");
  assert.equal(change.insert, "😎");
  const state = EditorState.create({ doc: before, selection: { anchor: before.indexOf("draft") } });
  const next = state.update({ changes: change }).state;
  assert.equal(next.doc.toString(), after);
  assert.equal(next.selection.main.head, after.indexOf("draft"));
});

test("external replacement can clear a document or insert its first text", () => {
  for (const [before, after] of [["", "מסמך חדש"], ["Old text", ""], ["Same text", "Same text"]]) {
    const state = EditorState.create({ doc: before });
    assert.equal(state.update({ changes: documentTextChange(before, after) }).state.doc.toString(), after);
  }
});
