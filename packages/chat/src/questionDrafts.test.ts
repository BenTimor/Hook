import test from "node:test";
import assert from "node:assert/strict";

import {
  clearQuestionDraft,
  composeOutgoing,
  draftAnsweredCount,
  ensureQuestions,
  pruneDraft,
  questionDraftOf,
  restorePendingAnswers,
  setDraftAnswer,
  setDraftSkipped,
  takePendingAnswers,
} from "./questionDrafts.ts";

/**
 * The picked-but-unsent answers of the last turn's questions: the chip, the
 * Send answers button, and the next message that carries them.
 */

const question = (text: string) => ({ question: text, options: [], multi: false });

test("picked answers become the next message and clear the draft", () => {
  const id = "conv-picked";
  ensureQuestions(id, "m1", [
    { blockIndex: 0, index: 0, question: question("Which database?") },
    { blockIndex: 0, index: 1, question: question("Anything to keep?") },
  ]);
  const draft = questionDraftOf(id);
  assert.equal(draft?.items.length, 2);
  assert.equal(draftAnsweredCount(draft), 0);

  setDraftAnswer(id, draft!.items[0].key, { selected: ["SQLite"] });
  assert.equal(draftAnsweredCount(questionDraftOf(id)), 1);

  // Typed words take the answers along.
  const outgoing = composeOutgoing(id, "  and keep the old rows ");
  assert.equal(
    outgoing.text,
    'and keep the old rows\n\nAnswers: "Which database?"="SQLite". "Anything to keep?"="skipped"',
  );
  assert.equal(questionDraftOf(id), undefined, "the draft is taken by the send");

  // A failed send can put it back exactly.
  restorePendingAnswers(id, outgoing.taken);
  assert.equal(questionDraftOf(id)?.items[0].answer.selected[0], "SQLite");
  clearQuestionDraft(id);
});

test("an empty box sends the answers alone; nothing answered sends nothing", () => {
  const id = "conv-alone";
  ensureQuestions(id, "m1", [{ blockIndex: 0, index: 0, question: question("Ship?") }]);
  // No answer: the draft is still taken (the message it belonged to is no
  // longer the last turn) but there is no text to send.
  const empty = composeOutgoing(id, "");
  assert.equal(empty.text, "");
  assert.equal(empty.taken?.text, null);
  assert.equal(questionDraftOf(id), undefined);

  ensureQuestions(id, "m2", [{ blockIndex: 0, index: 0, question: question("Ship?") }]);
  const itemKey = questionDraftOf(id)!.items[0].key;
  setDraftAnswer(id, itemKey, { text: "yes" });
  const outgoing = composeOutgoing(id, "");
  assert.equal(outgoing.text, 'Answers: "Ship?"="yes"');
});

test("skip clears what was given and takes answering it back", () => {
  const id = "conv-skip";
  ensureQuestions(id, "m1", [{ blockIndex: 0, index: 0, question: question("Ship?") }]);
  const key = questionDraftOf(id)!.items[0].key;
  setDraftAnswer(id, key, { selected: ["Now"], note: "careful" });
  setDraftSkipped(id, key, true);
  assert.equal(questionDraftOf(id)!.items[0].skipped, true);
  assert.deepEqual(questionDraftOf(id)!.items[0].answer, { selected: [], text: "", note: "" });
  assert.equal(draftAnsweredCount(questionDraftOf(id)), 0);
  setDraftSkipped(id, key, false);
  setDraftAnswer(id, key, { selected: ["Now"] });
  assert.equal(questionDraftOf(id)!.items[0].skipped, false);
  clearQuestionDraft(id);
});

test("answers survive a re-register of the same message and drop for a new one", () => {
  const id = "conv-message";
  ensureQuestions(id, "m1", [{ blockIndex: 0, index: 0, question: question("Ship?") }]);
  const key = questionDraftOf(id)!.items[0].key;
  setDraftAnswer(id, key, { selected: ["Now"] });
  // The same message rendered again keeps what was picked.
  ensureQuestions(id, "m1", [{ blockIndex: 0, index: 0, question: question("Ship?") }]);
  assert.equal(questionDraftOf(id)!.items[0].answer.selected[0], "Now");
  // A different message replaces the draft: the old questions are not last any more.
  ensureQuestions(id, "m2", [{ blockIndex: 0, index: 0, question: question("Later?") }]);
  assert.equal(questionDraftOf(id)!.messageId, "m2");
  assert.equal(questionDraftOf(id)!.items[0].answer.selected.length, 0);
  // And an old draft is pruned once its message is no longer the last turn.
  pruneDraft(id, "m9");
  assert.equal(questionDraftOf(id), undefined);
  // A taken draft reports no text when nothing was answered, but still clears.
  ensureQuestions(id, "m3", [{ blockIndex: 0, index: 0, question: question("Later?") }]);
  const taken = takePendingAnswers(id);
  assert.equal(taken?.text, null);
  assert.equal(questionDraftOf(id), undefined);
});
