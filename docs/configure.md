# Configure

Everything a build compiles in: `harness.config.toml`, its sections, and what each key changes.

Everything lives in **`harness.config.toml`** at the repo root. It is compiled
into the binary with `include_str!`, so the build's endpoint and model cannot be
changed at runtime. The one deliberate override is a user's own model endpoint
in Settings (see [Credits, models and your own provider](credits.md)): it replaces the
provider and model for that product only, and it is stored on the machine, never
in this config:

The production config (`harness.config.ci.toml`) points at Hook's own proxy:

```toml
[provider]
base_url = "https://hookcode.io/api/v1"
path = "/chat/completions"
api_key = ""                 # unused: the signed-in session supplies the token
reasoning_param = "reasoning_effort"
stream_usage = true
tools = true
reasoning_echo = "auto"

[model]
name = "hook"                # must match HOOK_MODEL_ID on the server
thinking = "low"

[auth]
base_url = "https://hookcode.io"
required = true              # false only for the local mock provider
```

`thinking` is sent using `reasoning_param` (mapped to `reasoning_effort` for
OpenAI-style APIs) and is never shown in the UI. Hook passes the level through
verbatim; what a level *means* is the provider's decision. DeepSeek, the
provider the proxy forwards to, has three: `minimal`/`low` are its `low`,
`medium`/`high`/`xhigh` are its `high`, and `max`/`ultra` are its `max` — so
`high` and `medium` buy the same reasoning, and only `low` or `max` changes
anything (see its [thinking mode guide](https://api-docs.deepseek.com/guides/thinking_mode/)).
Thinking-mode APIs (DeepSeek among them) reject the follow-up request unless
the assistant's `reasoning_content` is replayed on tool-calling turns — an
empty string counts.
Hook records the field each answer was streamed in and sends it back
automatically (`reasoning_echo = "auto"`). That is true on a personal endpoint
too: the build's `thinking` level belongs to the build's model and is dropped for
BYOK, but the model's own reasoning is still replayed — without it a long
tool-calling turn re-plans from the transcript on every round.

The level in `[model] thinking` is the default a conversation starts from. With
advanced mode on, the composer carries a thinking control beside the model; it
offers the levels that model's `/models` card publishes (`thinking_levels`,
`supported_reasoning_efforts`, …) and falls back to `none`, `low`, `medium`,
`high` and `max` when the card is silent. A choice belongs to the conversation
and becomes this computer's default for the next one; **Provider default**
clears it. With advanced mode off the control is not drawn and no level is sent,
so the build's `thinking` — or nothing on a personal endpoint — is what the
request carries. `none` is sent as no level at all, which is how a thinking
model is switched off.

The provider key lives on the server. The binary is built without it and sends
the signed-in user's opaque token instead, so extracting strings from the
executable no longer yields a usable model key.

The chat agent's instructions, the engine's limits and the sub-agent caps have
their own optional sections. `[coding]` keeps its historical name so an existing
config still parses; it no longer launches anything. The one value read from it
is the context window compaction falls back to.

```toml
[coding]
# The window compaction falls back to when the model's /models card has none.
context_window = 1000000

[agent]
system_prompt = ""    # empty = Hook's built-in instructions

[engine]
# max_steps = 32          # optional ceiling on the model rounds one turn may
#                         # take; unset — the default — is no ceiling, so a turn
#                         # runs until the model answers or you press Stop
max_subagents = 4         # live child conversations in this process
max_subagent_depth = 3    # how deep a child may nest another child
default_output_bytes = 65536    # the cap a script gets unless it asks for more
max_output_bytes = 8388608      # the hard cap a script may ask for
default_output_lines = 2000
max_output_lines = 20000
memory_bytes = 67108864   # QuickJS heap
stack_bytes = 1048576
max_host_calls = 1000     # one script's host calls

[memory]
enabled = true
max_entries = 400        # stored entries, pinned and not
max_pinned = 40          # the ones in every prompt
pinned_budget_chars = 2400   # about 600 tokens; the block stops there
max_text_chars = 400     # longer facts are cut, not rejected
context_role = "system"  # "user" for an endpoint that rejects a trailing
                         # system message; "none" drops the live context

[compact]
enabled = true   # false: this build never compacts on its own
at = 0.70        # the share of the window, when the person has not chosen one
keep_turns = 3   # recent user turns kept verbatim after the summary; a shorter
                 # conversation keeps what it has and a single long turn keeps
                 # its newest rounds
window = 0       # 0 = the model's card, then [coding] context_window

[image]
enabled = true   # false = the tools are never offered
max_per_call = 4 # ceiling on `count` in one call; the service clamps again
```

`[engine]` is the one agent: the model writes TypeScript, one `execute_code`
call names the machine for the whole script, and every function it can reach is
in the API section of the system message. The `execute_code` timeout has
no ceiling on the machine running the script; output is capped per call and the
model may raise it up to `max_output_bytes` / `max_output_lines`. A script sent
to another machine over the relay is limited to 50 seconds by the transport.
See [The agent engine](agent-engine.md).

`[compact]` is the one place the request prefix is rewritten on purpose: a long
conversation would otherwise be replayed in full on every turn. It fires on the
first round of a turn, only when the estimate crosses the share, and it is a
model call of its own that repeats the user's message id, so the turn counts as
one message in `usage_events`. See [Advanced mode](hook.md#advanced-mode) for how
the cut is drawn.

****The window is the model's, not the build's.** `[compact] window` and
`[coding] context_window` are only the fallback. `compact::Rules::resolve` first
asks what the conversation's `/models` card published — `context_window`,
`context_length`, or OpenRouter's nested `top_provider.context_length` — and only
an endpoint that publishes nothing falls back to this section: `[compact] window`,
else `[coding] context_window`, which defaults to **1,048,576**, the number Hook's
own service advertises. There is no smaller ceiling for a personal endpoint: a
128k assumption folded a model with a million tokens of room at a fifth of it, and
an endpoint that publishes nothing and has less is caught by the overflow path
below. Cards are read at boot and whenever a provider or model changes
(`provider::refresh_capabilities`) and remembered per endpoint and model
(`provider::ModelCards`), so two conversations on two models are measured against
their own windows.

The person's switches win over this section.** Settings → Conversations holds
three account-wide values: whether long conversations fold automatically, the
share of the window that triggers it (40–95%, 70% by default), and whether the
agent may fold its own context during a run. They are account state like
advanced mode, so the phone and every computer agree; `enabled = false` here is
a build that never folds on its own whatever the account says, and `at` is what
an account that has never chosen a share gets. The resolved values reach a turn
through `compact::Rules::resolve`, which is the only place they are decided —
`/compact`, the automatic fold at turn start and between rounds, the agent's
`context.compact`, the turn-start hint and the near-threshold reminder all read
the same rules.

The share is an estimate of the window, and a model can be smaller than the
number this build was told. When an endpoint answers "too long" anyway, the turn
fails with that answer, Hook folds the conversation once it is over
(`looks_like_overflow` decides), and the person can send the message again. It is
not retried automatically: the script that asked for the request may already have
changed something.

The agent's own fold (`context.compact`) costs no model call: the conversation's
model writes the summary. It is applied immediately, mid-turn: the engine rebuilds
its history from the store and carries on, so a long run is not carried by a
context that can no longer grow. See
[the agent engine](agent-engine.md#compacting-from-inside-a-turn).

`harness.config.example.toml` remains a direct-provider template if you want to
build a standalone copy without the account service.

## Pictures

`[image]` has no secret in it: a picture is an account request. The app posts
`{ prompt, aspect_ratio?, n? }` to `POST /api/v1/images` with the same opaque
token a message uses, and the service asks the image endpoint with its own key
(`OPENROUTER_API_KEY` in the server's `.env`, see [Server](server.md)). A key
compiled into a desktop binary is a key anyone who extracts strings from it has,
and Hook's model key already lives on the server for exactly that reason.

What comes back is an ordinary attachment: the bytes are stored in
`<product data>/pictures/<id>.<ext>`, named by the computed id, uploaded by the
sync engine, drawn by the same strip and opened by the same lightbox as a
screenshot. `images/<chat>/` is read only, for chats written before pictures had
ids. `enabled = false` is for a standalone build
with no account service behind it; a mock or offline build has no pictures to
make either.

One endpoint serves three callers, and they differ in what they can do with the
result:

| Caller | What it gets |
| --- | --- |
| the chat agent | `generate_image` (up to ten reference pictures, in the conversation, optionally saved to a folder or file) and `attach_image` (a file on this computer, put in front of the user) |
| a sub-agent | the same functions on the machine that runs the child; a picture it makes is a `picture` message in its own conversation and syncs |

A picture Hook made or one an agent attached is a message of role `picture`: the
thread draws it with its caption, and `engine_history` replays it as a user frame
where it sits, so the model reads it on the next turn. `look_at_picture` is the
other half — it opens a picture for the model without claiming anything about it.

A picture can be made *from* pictures. `generate_image` takes up to ten
references, each either a picture in the conversation (`#3`, `#last` — the thread
numbers them from 1 and every picture tool reports the number it was given) or a
path on this computer. They travel as data URLs and become the endpoint's
`input_references`: the route accepts only inline bytes, so nothing a caller
names can make the server fetch a URL. A reference over 3 MB is refused with a
sentence about the picture rather than a 400 from halfway through.

The shape is the model's own choice, from the ratios the endpoint lists
(`1:1`, `16:9`, `9:16`, `21:9` …), and the request validates it: an unrecognised
ratio is dropped instead of forwarded.

The service decides what a picture costs the account — which, today, is nothing:
pictures are not sold. They are switched on above the `free` plan label
(`PICTURES_PLANS` in `server/images.mjs`), so a free account is told the feature
is coming soon and never reaches the endpoint. `docs/credits.md` has the rule.

---

[Documentation](README.md) · [Hook](../README.md)
