import test from "node:test";
import assert from "node:assert/strict";

import { buildBlocks, visibleError } from "./turns.ts";
import type { ChatMessage } from "./types.ts";

/**
 * The thread's live rule, from the messages to what the reader is offered.
 *
 * A reply that another of the account's machines is writing reaches this device
 * as a checkpoint whose in-flight row is marked `interrupted`. While a turn is
 * running that is a reply in progress — not one that stopped — so the thread
 * draws it as running and offers no Continue for it.
 */

const user = (id: string): ChatMessage => ({
  id,
  role: "user",
  content: "go",
  status: "complete",
});

const assistant = (id: string, status: string): ChatMessage => ({
  id,
  role: "assistant",
  content: "",
  status,
});

const simple = (messages: ChatMessage[], turnRunning: boolean) =>
  buildBlocks(messages, { showDetails: false, finalOnly: true, turnRunning });

test("an interrupted last reply is live while a turn is running", () => {
  const blocks = simple([user("u1"), assistant("a1", "interrupted")], true);
  const answer = blocks[blocks.length - 1];
  assert.equal(answer.type, "answer");
  assert.equal(answer.live, true, "the checkpoint of a turn running elsewhere is in progress");
});

test("an interrupted last reply with no turn running is a stopped one", () => {
  const blocks = simple([user("u1"), assistant("a1", "interrupted")], false);
  const answer = blocks[blocks.length - 1];
  assert.equal(answer.type, "answer");
  assert.equal(answer.live, false, "nothing is running it, so the person may continue it");
});

test("a continued reply is one block: the answer that finished it", () => {
  // A continue adds a hidden frame between the cut-off reply and the one that
  // carries on from it. The simple view does not draw the frame, and the two
  // rows are one reply, so the reader sees the finished answer and no stray
  // "Interrupted" label above it.
  const blocks = simple(
    [
      user("u1"),
      assistant("a1", "interrupted"),
      { id: "c1", role: "user", content: "continue", status: "complete", hidden: true },
      { ...assistant("a2", "complete"), content: "done" },
    ],
    false,
  );
  const answers = blocks.filter((block) => block.type === "answer");
  assert.equal(answers.length, 1);
  assert.equal(answers[0].key, "a2");
  assert.equal(answers[0].live, false);
});

test("a question asked mid-turn is a card of its own under the round that asked", () => {
  // The ask is answered into the streaming placeholder the turn is writing, so
  // the card is written after it: the reader sees the work that asked, then
  // the question, and never a card with the work of the round above it.
  const question: ChatMessage = {
    id: "q1",
    role: "question",
    content: "",
    status: "waiting",
    question: { questions: [{ question: "Which one?", options: [] }] },
  };
  const messages = [
    user("u1"),
    { ...assistant("a1", "streaming"), content: "Thinking about it." },
    question,
  ];
  for (const showDetails of [false, true]) {
    const blocks = buildBlocks(messages, {
      showDetails,
      finalOnly: true,
      turnRunning: true,
    });
    const kinds = blocks.map((block) => block.type);
    assert.deepEqual(kinds, ["message", "answer", "question"]);
    const card = blocks[blocks.length - 1];
    assert.equal(card.type, "question");
    assert.equal(card.key, "q1", "the card is the row the window was sent");
  }
});

test("an interrupted reply shows the error that stopped it, unless it is live elsewhere", () => {
  const failed: ChatMessage = {
    ...assistant("a1", "interrupted"),
    error: "Could not connect to opencode.ai. Check the endpoint in the build config.",
  };
  assert.equal(
    visibleError(failed),
    "Could not connect to opencode.ai. Check the endpoint in the build config.",
    "a stopped reply with an error says why it stopped",
  );
  assert.equal(
    visibleError(failed, true),
    undefined,
    "a checkpoint of a reply still running on another machine has not failed",
  );
  assert.equal(visibleError({ ...assistant("a2", "error"), error: "boom" }), "boom");
  assert.equal(visibleError(assistant("a3", "interrupted")), undefined);
});

test("an interrupted reply that is not the last turn is history", () => {
  const blocks = simple(
    [user("u1"), assistant("a1", "interrupted"), user("u2"), assistant("a2", "complete")],
    true,
  );
  const first = blocks.find((block) => block.type === "answer");
  assert.equal(first?.type, "answer");
  assert.equal(first.live, false);
});
