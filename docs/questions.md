# Questions: the agent asks, and the person answers

An agent can ask. There are two ways, picked by whether the agent can carry on
without the answer:

- **Mid-turn (`ask`)** — a tool call inside `execute_code`. The script parks
  until the person answers, skips, or the script's own `timeout` runs out. For
  a quick decision the agent can live without: if the timeout passes first, the
  card is taken off the screen at once and the tool result says the question
  timed out and was **not** answered, so the agent assumes and carries on.
- **End of turn (`question` block)** — the questions live inside the assistant's
  reply, in a special fenced block, with prose above, around or below them. The
  last turn's message draws them as a form; the person's next message brings
  the answers back and wakes the agent. For a question the agent cannot continue
  without: it ends its turn there.

Both use the same questionnaire shape: written choices (a radio list, a checkbox
list, or options with descriptions), or no options at all for a free-text box.
The mid-turn design follows `@juicesharp/rpiv-ask-user-question`, adapted to a
window instead of a terminal.

## What the model can ask for

One questionnaire holds one to six questions:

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
model never writes an "Other" option, and both parsers refuse one. Every question
takes a **note** — a note alone is not an answer, but it travels with one.

Limits are enforced in `question::parse` for `ask` and repeated in
`parseQuestionnaire` (`packages/chat/src/chatQuestions.ts`) for the in-message
block: 1–6 questions, 2–8 options per question, and an option label that is a
word or five. A refusal is written for the model to act on ("Offer at least 2
options, or none at all for a free-text answer"), not for a log.

## Way 1: mid-turn — `ask`

One call, `ask_user_question` (through `ask` inside `execute_code`), asks the
whole questionnaire. The turn waits in the conversation until the person
submits:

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

The card is a walk, not a wall: one question at a time with a thin progress
line and `2 of 3`, **Next**/**Back**, and a **Review answers** step that lists
every answer, takes one note for all of it, and submits once. A questionnaire
with a single question has no review step. `Skip` declines the whole card and
reads as "The user skipped the questions without answering them".

Submission is deliberately partial-tolerant: a blank question is named to the
model as unanswered instead of blocking Submit.

### Timeout, stop and late answers

`ask` has **no timeout of its own**: it ends with the script that asked it.
When it runs inside `execute_code`, the execution's deadline reaches the wait
(`EngineHost` hands the script's deadline to `question::ask`):

- **Deadline passes first.** The wait gives up 60 ms before the script's hard
  deadline (so the sandbox does not replace this question's own timeout sentence
  with its generic one). The card is expired and emitted at once — the person
  never sees an answerable question nobody will read — and the host call fails
  with `code: "timeout"` carrying a sentence that says the question was removed
  and was not answered. The sandbox keeps that sentence on the timeout
  it reports, so the agent's tool result reads `Timed out: execution exceeded
  its time limit while a question was waiting for the person to answer. The
  question was taken off their screen and was not answered — no answer reached
  you. …` and tells the agent to assume, say what it assumed and carry on, or
  end its turn with the `question` block. A host call that reaches the deadline
  some other way is still the ordinary `Timed out: execution exceeded N
  seconds`.
- **The waiting future is dropped** (a script cut short, a torn-down turn):
  `question::ask`'s wait guard expires the card too, so nothing looks
  answerable when nobody is listening.
- **Stop** still cancels the parked wait through the turn's cancel token and
  expires the card the same way.
- **An answer that arrives in that last instant, right as the deadline
  passes**, is not dropped: the timeout the model reads says the question was
  answered and carries the answers with it. One that arrives after the card
  expired is refused with a sentence that says what happened — "That question timed out before an answer arrived, so
  the agent was told it went unanswered and moved on. If your answer still
  matters, send it as a message." — and the card is already marked `expired`.
  It is never silently dropped, and never delivered to a turn that has moved on.

If the agent cannot continue without the answer, it does not park on it: it
ends its turn with the questions in its message (way 2).

## Way 2: end-of-turn questions in the message

The agent writes its explanation and, where the questions belong, one or more
fenced code blocks tagged `question`:

````markdown
The schema is ready. I need two decisions before I can seed it:

```question
{"questions":[{"question":"Which database should the cache use?","header":"Database","options":[{"label":"Postgres","description":"One server, familiar tooling"},{"label":"SQLite","description":"No server; one file per project"}],"multiSelect":false},{"question":"Anything the migration has to keep?"}]}
```

Once you pick, I will run the migration and report back.
````

The block holds the **same JSON as `ask`'s argument** — one object with a
`questions` array — so the shapes, limits and refusal rules are the same. It
is **chat-only syntax**: it is parsed by `packages/chat` for an assistant
message and never by the document dialect, so a Hook Workspace document or a
user's own Markdown does not grow a question form. An older product that does
not know the block draws it as the code block it is (the JSON stays readable),
and a block whose fence is not closed yet (still streaming) or whose JSON does
not pass the limits also stays a code block instead of becoming a form.

### Only the last turn is interactive

The questions inside the **last turn's last assistant message** are a form,
provided the turn has finished (not streaming, not interrupted), nothing
newer has taken its place, and the surface can send a message. Every other
`question` block — older messages, earlier messages of the same turn, a
message that is no longer last — is drawn **static**: the questions and their
options as a read-only record, with no inputs. The thread decides this and
passes it to `AnswerBody` / `InlineQuestions`; the parser does no such work.

Each interactive question is its own small card: radio list or checkboxes or a
free-text box, optional descriptions and header chip, "Something else" and an
optional note, and a per-question **Skip** (which clears what was given and
marks the question skipped; **Answer instead** takes it back). Answers may be
partial: the reader can answer any subset and leave the rest alone, and what is
left alone is marked skipped in the message that goes back.

### Picked answers, the chip and Send answers

Picked-but-unsent answers live in the shared chat client store
(`packages/chat/src/questionDrafts.ts`), keyed by conversation id. It is
**memory only** — not persisted, not synced: a reload, another device or a new
turn starts with nothing picked, and the questions of an older turn are static
anyway. A draft is dropped when the message it belongs to stops being the last
turn, when the chip is discarded, or when a send takes it.

- As soon as **at least one question** has an answer (a selection or typed
  words; a note alone does not count), an **Answers** chip appears above the
  composer beside the path and picture chips: `Answers · 2`, with the answers
  in its title and an × that discards the draft.
- A **Send answers** button sits right after the agent's last turn, disabled
  until at least one question is answered. Pressing it sends the answers and
  wakes the agent with a new turn, with no typing needed. It goes through the
  same send as the composer, so any text already typed in the box rides along.
- If the person types a message while answers are picked, the answers attach to
  that message instead — the composer's Send (or Enter) sends the typed words
  with the `Answers: …` line below them.
- A failed send puts the draft back, so nothing picked is lost to a network
  error.

### The sent message

The answers become an ordinary **user message**, so sync, history and the model
need nothing new. It is one line starting with `Answers:`, using the same
`"Q"="A"` shape as the mid-turn envelope:

```
Answers: "Which database?"="SQLite (their words: zero setup)" (note: no Docker
here). "Anything the migration has to keep?"="skipped"
```

(with the pieces on one line). Every question of every block in that message is
named, in reading order; answers in the person's own words appear in
`(their words: …)`, a note in `(note: …)`, and a question they left alone is
`"…"="skipped"`. When typed words came with the answers, the words come first
and the `Answers:` line sits below them after a blank line. The transcript
draws a user message that starts with `Answers:` compactly (smaller, dashed
bubble). The agent reads the answers from that message on the next turn; a user
message that is not an answers message is never changed by this.

## Statuses

`waiting` is the only state that accepts an answer, and it is true only while a
turn is parked on it in *this* process. Everything else is a record:

| Status | Meaning |
| --- | --- |
| `answered` | The reader submitted; the answers are on the message |
| `declined` | They pressed Skip |
| `expired` | The turn that asked is gone — the script's deadline passed, Stop, a stopped agent, a restart, a closed app |

An answer to a question whose turn has died is refused with the reason, and an
`expired` card stays `expired` in the same breath, so nothing keeps looking
answerable and no answer is lost without a word.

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
cancelled `ask` expires its own, so nothing keeps looking answerable. The
script's deadline does the same at the moment it passes (see above).

## Who can ask, and where the answer goes

- **The chat agent** (`turn.rs`): the tool is in `definitions()`, so the model
  sees it in every product. Stop reaches the wait through the turn's cancel
  token; the script's deadline reaches it through `EngineHost`.
- **A sub-agent:** the question is an ordinary `question` message in the child
  conversation; the parent's `agents.wait` does not answer it. The person opens
  the child from the tree or the history and answers with `answer_question`;
  the child's own turn is parked on it.
- **A controller** (phone, Workspace) looking at a conversation another machine
  owns: `answer_question` sends `question.answer` / `question.decline` over the
  relay, and the host that owns the turn applies it.
- **Hook Browser's dock.** It can draw the conversation but has no binding for
  answering a mid-turn card, so a `question` row reads "Answer it in Hook on the
  computer running this conversation" instead of a form whose Submit would go
  nowhere. **End-of-turn questions** need no binding at all: they are drawn in
  the dock's thread like everywhere else, and their answers go as the next
  ordinary message through the dock's own transport.
- **Hook Web (a tab)** has no parked `ask` yet (it answers "ask in the
  conversation instead"), and `question` blocks in a reply work there because
  the answer is just the next message.

## Where it lives

| Piece | File |
| --- | --- |
| Mid-turn types, limits, the wait, the envelope, the timeout reply | `crates/hook-core/src/question.rs` |
| The tool schema and its description | `crates/hook-api/src/schemas/tools.rs` (`question_definition`) |
| The prompt section (`## Asking the person`) | `crates/hook-api/src/prompt.rs` |
| Deadline handed to `ask`, timeout code kept | `crates/hook-core/src/{engine_turn.rs,turn.rs}`, `crates/hook-code/src/quickjs.rs` |
| The IPC commands | `commands.rs` (`answer_question`, `decline_question`) |
| The relay methods | `remote.rs` (`question.answer`, `question.decline`) |
| The mid-turn card | `packages/chat/src/QuestionItem.tsx`, drawn by `Thread.tsx` as its own block |
| The in-message `question` block: parsing and the `Answers:` format | `packages/chat/src/chatQuestions.ts` |
| Picked-but-unsent answers (chat client store) | `packages/chat/src/questionDrafts.ts`, `useQuestionDraft.ts` |
| The inline form and static record | `packages/chat/src/InlineQuestions.tsx`, `AnswerBody.tsx`, `MessageItem.tsx` |
| The Answers chip and Send answers button | `packages/chat/src/Composer.tsx`, `Thread.tsx` |
| The adapters, per product | `apps/chat/src/{components/Thread.tsx,components/Composer.tsx,store/useChatStore.ts}`, `apps/mobile/src/{components/Conversation.tsx,components/ChatComposer.tsx,store/useMobileChat.ts}`, `apps/web/src/App.tsx`, `packages/chat/src/ChatDock.tsx` |

## Adding a question kind

A new shape is a change in four places, in this order: `Question` in
`question.rs` (and `parse`) → `question_definition()` in `schemas/tools.rs` →
the `ChatQuestion` type in `packages/chat/src/types.ts` and `parseQuestionnaire`
in `chatQuestions.ts` → `QuestionItem.tsx` and `InlineQuestions.tsx`. If the
answer needs a different envelope, `envelope()` in `question.rs` is the only
writer of the mid-turn one and `formatAnswersMessage` in `chatQuestions.ts` the
only writer of the `Answers:` line; keep them the same shape. Never let the card
and the type disagree: the message is stored as JSON and synced, so an older
product drawing a newer questionnaire must degrade to what it knows rather than
break.
