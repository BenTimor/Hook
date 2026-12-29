import test from "node:test";
import assert from "node:assert/strict";

import {
  formatAnswersMessage,
  isAnswersMessage,
  parseQuestionnaire,
  questionBlocksOf,
  splitQuestionBlocks,
  withAnswers,
} from "./chatQuestions.ts";

/**
 * End-of-turn questions: the fenced `question` block inside an assistant
 * message, and the `Answers:` line the person sends back.
 */

const FENCE = "```";
const block = (value: unknown) =>
  "Here is what I found.\n\n" + FENCE + "question\n" + JSON.stringify(value) + "\n" + FENCE + "\n\nShall I go on?";

test("a question block between prose becomes a questionnaire where it stands", () => {
  const content = block({
    questions: [
      {
        question: "Which database?",
        header: "Storage",
        options: [
          { label: "Postgres", description: "one server" },
          { label: "SQLite", description: "one file" },
        ],
      },
      { question: "Anything to keep?", multiSelect: true, options: ["a", "b"] },
      { question: "Anything else?" },
    ],
  });
  const parts = splitQuestionBlocks(content);
  assert.equal(parts.length, 3);
  assert.equal(parts[0].kind, "text");
  assert.ok(parts[0].kind === "text" && parts[0].text.startsWith("Here is what I found."));
  assert.equal(parts[1].kind, "questions");
  if (parts[1].kind !== "questions") return;
  assert.equal(parts[1].questions.length, 3);
  assert.deepEqual(parts[1].questions[0], {
    question: "Which database?",
    header: "Storage",
    options: [
      { label: "Postgres", description: "one server" },
      { label: "SQLite", description: "one file" },
    ],
    multi: false,
  });
  assert.equal(parts[1].questions[1].multi, true);
  assert.equal(parts[1].questions[1].options.length, 2);
  assert.deepEqual(parts[1].questions[2].options, []);
  assert.ok(parts[2].kind === "text" && parts[2].text.startsWith("Shall I go on?"));
  assert.equal(questionBlocksOf(content).length, 1);
});

test("a block still streaming, or whose JSON is refused, stays the text it is", () => {
  const streaming = "Intro\n\n" + FENCE + "question\n{\"questions\": [";
  assert.deepEqual(splitQuestionBlocks(streaming), [{ kind: "text", text: streaming }]);
  const bad = FENCE + "question\nnot json\n" + FENCE;
  assert.equal(splitQuestionBlocks(bad).length, 1);
  assert.equal(splitQuestionBlocks(bad)[0].kind, "text");
  // The same limits as ask: one option is refused, "Other" is the card's own row.
  assert.equal(parseQuestionnaire({ questions: [{ question: "Pick", options: ["only"] }] }), null);
  assert.equal(
    parseQuestionnaire({ questions: [{ question: "Pick", options: ["Other", "Postgres"] }] }),
    null,
  );
  assert.equal(parseQuestionnaire({ questions: [] }), null);
  assert.equal(parseQuestionnaire({ questions: [{ question: "  " }] }), null);
});

test("several blocks in one message keep their reading order", () => {
  const step = (q: string) => FENCE + "question\n" + JSON.stringify({ questions: [{ question: q }] }) + "\n" + FENCE;
  const content = ["First:", step("A?"), "Then:", step("B?"), "Done."].join("\n");
  assert.deepEqual(questionBlocksOf(content), [
    [{ question: "A?", options: [], multi: false }],
    [{ question: "B?", options: [], multi: false }],
  ]);
});

test("the sent answers are one Answers line, notes included and skipped named", () => {
  const text = formatAnswersMessage([
    {
      question: "Which database?",
      answer: { selected: ["SQLite"], text: "zero setup", note: "no Docker here" },
      skipped: false,
    },
    { question: "Anything to keep?", answer: { selected: [], text: "", note: "" }, skipped: false },
    { question: "Ship now?", answer: { selected: [], text: "yes" }, skipped: false },
  ]);
  assert.equal(
    text,
    'Answers: "Which database?"="SQLite (their words: zero setup)" (note: no Docker here). "Anything to keep?"="skipped". "Ship now?"="yes"',
  );
  assert.equal(isAnswersMessage(text!), true);
  assert.equal(isAnswersMessage("Here is my answer"), false);
  assert.equal(
    formatAnswersMessage([
      { question: "Which?", answer: { selected: [], text: "", note: "a note alone" }, skipped: false },
      { question: "Skipped?", answer: { selected: [], text: "", note: "" }, skipped: true },
    ]),
    null,
  );
});

test("typed words and answers become one message, words first", () => {
  assert.equal(
    withAnswers("  also keep the old rows  ", 'Answers: "Which?"="SQLite"'),
    'also keep the old rows\n\nAnswers: "Which?"="SQLite"',
  );
  assert.equal(withAnswers("   ", 'Answers: "Which?"="SQLite"'), 'Answers: "Which?"="SQLite"');
});
