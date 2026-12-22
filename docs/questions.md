# Questions: the agent asks, the turn waits

An agent can stop and ask. Not a message in the middle of an answer — a card in
the conversation with written choices, a place for the reader's own words, and a
note on every question. The turn parks until the answer arrives, and the model
continues with it. The design follows `@juicesharp/rpiv-ask-user-question`,
adapted to a window instead of a terminal.

## What the model can ask for

One call, `ask_user_question`, with one to six questions:

```jsonc
{
  "questions": [
    {
      "question": "Which database should the cache use?",
      "header": "Database",                       // optional chip
      "options": [
        { "label": "Postgres", "description": "One server, familiar tooling" },
        { "label": "SQLite",   "description": "No server; one file per project" }
      ]
    },
    {
      "question": "Anything the migration has to keep?",
      "multiSelect": false                        // no options: free text
    },
    {
      "question": "Which parts ship first?",
      "options": [{ "label": "Search" }, { "label": "Boards" }, { "label": "Docs" }],
      "multiSelect": true
    }
  ]
}
```

| Shape | Drawn as |
| --- | --- |
| `options` with `multiSelect` false | Radio list: one answer |
| `options` with `multiSelect` true | Checkboxes: any number, plus typed text |
| no `options` | A free-text box |

Every option list also ends in **Something else**, which opens a text box: the
model never writes an "Other" option, and the card refuses one. Every question
takes a **note**, and the card takes one note for all of it. Neither counts as an
answer, so a reader can say "Search — but keep the taxonomy tokens" without
having to invent an option.

### One question at a time

The card is a walk, not a wall. It shows one question, with a thin progress line
and `2 of 3` in its corner: **Next** (and **Back**) move between questions, and
the last one forwards to **Review answers** — every answer on one screen, the
note that covers all of them, and one **Submit**. A row on the review screen
jumps back to its question, and that question's forward arrow returns straight
to the review instead of walking through the rest again. `Skip` stays available
the whole way and declines the questionnaire.

A questionnaire with a single question has no review step: the one question
carries Submit itself.

Limits are enforced in `question::parse` and repeated in the tool schema: 1–6
questions, 2–8 options per question, and an option label that is a word or five.
A refusal is written for the model to act on ("Offer at least 2 options, or none
at all for a free-text answer"), not for a log.

## The round trip

1. The turn calls the tool. `question::parse` checks the arguments; a refusal is
   an ordinary tool result and the model tries again.
2. `question::ask` writes a message with `role: "question"`, `status: "waiting"`
   and the questionnaire on `message.question`, emits the chat, and parks on a
   oneshot channel in `QuestionDesk`. The card is on screen before the wait
   starts — a turn that painted nothing would look hung.
3. The reader answers and submits. `answer_question` (or `question.answer` over
   the relay) delivers the reply, marks the message `answered` with the answers,
   emits the chat, and the parked tool returns.
4. The turn continues. The model reads one envelope:

   ```
   The user has answered your questions: "Which database?"="SQLite (their
   words: zero setup)" (note: no Docker here). You can now continue with the
   user's answers in mind. They left "Anything the migration has to keep?"
   unanswered; decide those yourself and say what you assumed. Note on all of
   it: both machines.
   ```

Submission is deliberately partial-tolerant: a blank question is named to the
model instead of blocking the Submit button. **Skip** declines the whole card and
reads as "The user skipped the questions without answering them".

## Statuses

`waiting` is the only state that accepts an answer, and it is true only while a
turn is parked on it in *this* process. Everything else is a record:

| Status | Meaning |
| --- | --- |
| `answered` | The reader submitted; the answers are on the message |
| `declined` | They pressed Skip |
| `expired` | The turn that asked is gone — Stop, a stopped agent, a restart, a closed app |

An answer to a question whose turn has died is refused, and the card is marked
`expired` in the same breath, so nothing keeps looking answerable.

## The card in the window

The row is announced on its own (`StreamEvent::Question`, the one message) the
moment the question is asked, and again when its status changes — answered,
skipped or expired. It does not ride on the conversation a `done` carries, so
the card shows at once however large the chat is; the desktop and the phone
merge that one row into the thread.

`ask` cuts its round before the card is written: the thinking and the script
that asked become the rows they would be at the end of the round, and a fresh
streaming placeholder takes over after them (`engine_turn.rs`, `cut_round`).
The card stands under the work that asked, and the reply that follows the answer
streams below the card. Every round boundary writes its rows and announces the
chat as it now stands, so the window's order is always the order of the rows.

A turn that ends while a question waits — Stop, a closed app, a dead run —
expires the card: `turn::finish` closes the chat's open questions, and a
cancelled `ask` expires its own, so nothing keeps looking answerable.

## Who can ask, and where the answer goes

- **The chat agent** (`turn.rs`): the tool is in `definitions()`, so the model
  sees it in every product. Stop reaches the wait through the turn's cancel
  token.
- **A sub-agent:** the question is an ordinary `question` message in the child
  conversation; the parent's `agents.wait` does not answer it. The person opens
  the child from the tree or the history and answers with `answer_question`;
  the child's own turn is parked on it.
- **A controller** (phone, Workspace) looking at a conversation another machine
  owns: `answer_question` sends `question.answer` / `question.decline` over the
  relay, and the host that owns the turn applies it.
- **Hook Browser's dock.** It can draw the conversation but has no binding for
  answering, so a `question` row reads "Answer it in Hook on the computer running
  this conversation" instead of a form whose Submit would go nowhere.

## Where it lives

| Piece | File |
| --- | --- |
| Types, the limits, the wait, the envelope | `crates/hook-core/src/question.rs` |
| The tool schema and its prompt section | `tools.rs` (`question_definition`), `turn.rs` (`## Asking the user`) |
| The IPC commands | `commands.rs` (`answer_question`, `decline_question`) |
| The relay methods | `remote.rs` (`question.answer`, `question.decline`) |
| The card | `packages/chat/src/QuestionItem.tsx`, drawn by `Thread.tsx` as its own block |
| The adapter, per product | `apps/chat/src/components/Thread.tsx`, `apps/mobile/src/components/Conversation.tsx`, `ChatTransport.answerQuestion` for the docks |

## Adding a question kind

A new shape is a change in four places, in this order: `Question` in
`question.rs` (and `parse`) → `question_definition()` in `tools.rs` → the
`ChatQuestion` type in `packages/chat/src/types.ts` → `QuestionItem.tsx`. If the
answer needs a different envelope, `envelope()` in `question.rs` is the only
writer of it. Never let the card and the type disagree: the message is stored as
JSON and synced, so an older product drawing a newer questionnaire must degrade
to what it knows rather than break.
