//! Starting and driving another conversation of the same engine.
//!
//! Schemas only: what a function takes and returns. The code that runs one
//! stays in `hook-core`, next to the data it reads.

use serde_json::{json, Value};

/// The five functions the agent sees under `agents.*`.
pub fn definitions() -> Vec<Value> {
    vec![
        json!({
            "type": "function",
            "function": {
                "name": "agents_spawn",
                "description": "Start a sub-agent: another conversation running the same engine, with its own task, machine and working directory. It runs in the background; use agents.list, agents.wait, agents.send and agents.stop to work with it. Spawn more than one when the work splits into independent pieces.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "task": {
                            "type": "string",
                            "description": "The complete brief: the goal, the constraints, anything the user said that matters, and how to verify success. The child sees only this, not the parent conversation."
                        },
                        "cwd": {
                            "type": "string",
                            "description": "Optional working directory for the child, on the machine running this script."
                        },
                        "title": {
                            "type": "string",
                            "description": "Optional short label for the sidebar tree, three to six words."
                        }
                    },
                    "required": ["task"],
                    "additionalProperties": false
                }
            },
            "documentation": {
              "returns": {
                "type": "object",
                "note": "The new child as an AgentInfo; the turn runs in the background.",
                "fields": [
                  {
                    "name": "id",
                    "type": "string",
                    "note": "The child conversation id."
                  },
                  {
                    "name": "chatId",
                    "type": "string",
                    "note": "The parent conversation id."
                  },
                  {
                    "name": "project",
                    "type": "string",
                    "note": "Parent conversation title."
                  },
                  {
                    "name": "projectPath",
                    "type": "string",
                    "note": "The child's working directory if set, else \"\"."
                  },
                  {
                    "name": "title",
                    "type": "string",
                    "note": "Display title."
                  },
                  {
                    "name": "task",
                    "type": "string",
                    "note": "The brief it was spawned with (the task text, before the machine footer is added)."
                  },
                  {
                    "name": "sessionId",
                    "type": "string",
                    "note": "Always \"\" for sub-agents."
                  },
                  {
                    "name": "state",
                    "type": "string",
                    "note": "\"running\", \"done\", \"failed\", \"stopped\" or \"needs_input\"."
                  },
                  {
                    "name": "createdAt",
                    "type": "number",
                    "note": "Creation time ms."
                  },
                  {
                    "name": "updatedAt",
                    "type": "number",
                    "note": "Last update ms."
                  },
                  {
                    "name": "finishedAt",
                    "type": "number",
                    "optional": true,
                    "note": "Present once finished."
                  },
                  {
                    "name": "steps",
                    "type": "number",
                    "note": "Assistant messages with tool calls so far."
                  },
                  {
                    "name": "lastStep",
                    "type": "string",
                    "optional": true,
                    "note": "Name of the last tool call, omitted when none."
                  },
                  {
                    "name": "lastMessage",
                    "type": "string",
                    "optional": true,
                    "note": "Latest visible assistant text, up to 280 chars; omitted when none."
                  },
                  {
                    "name": "error",
                    "type": "string",
                    "optional": true,
                    "note": "Present when failed."
                  },
                  {
                    "name": "plan",
                    "type": "array",
                    "optional": true,
                    "note": "Omitted when empty (always empty today).",
                    "items": {
                      "type": "object",
                      "fields": [
                        {
                          "name": "title",
                          "type": "string",
                          "note": "Step title."
                        },
                        {
                          "name": "status",
                          "type": "string",
                          "note": "Step status."
                        },
                        {
                          "name": "startedAt",
                          "type": "number",
                          "optional": true,
                          "note": "Start time ms, omitted when not started."
                        },
                        {
                          "name": "finishedAt",
                          "type": "number",
                          "optional": true,
                          "note": "Finish time ms, omitted until finished."
                        }
                      ]
                    }
                  },
                  {
                    "name": "planTitle",
                    "type": "string",
                    "optional": true,
                    "note": "Present only when set."
                  },
                  {
                    "name": "direct",
                    "type": "boolean",
                    "optional": true,
                    "note": "Omitted when false (always false today)."
                  },
                  {
                    "name": "deviceId",
                    "type": "string",
                    "optional": true,
                    "note": "Omitted when empty."
                  },
                  {
                    "name": "deviceName",
                    "type": "string",
                    "optional": true,
                    "note": "Omitted when empty."
                  }
                ]
              },
              "errors": [
                "Sub-agents start because the user asked for work. Report this update, or wait for their next message. — not user-initiated (e.g. a wake turn).",
                "The spawn arguments are invalid: {serde error} — missing task or wrong type.",
                "This conversation is a cached copy; its sub-agents belong to its owner.",
                "A sub-agent needs a task.",
                "That brief is too long; keep it under 16,000 characters.",
                "Sub-agents are nested too deeply. Finish this piece before starting another. — max_subagent_depth exceeded.",
                "There are already {running} sub-agents running. Wait for one to finish before starting another. — max_subagents reached.",
                "Could not open {path}: {os error} / {path} is not a folder. — cwd does not resolve to a folder.",
                "The sub-agent could not be read back.",
                "Sub-agents run on a computer. Open Hook there, or use Hook's desktop app. — Hook Web refuses agents.*."
              ],
              "notes": [
                "The child runs on the machine the script runs on (the machine named on execute_code); to start a child on another machine, run agents.spawn in a script sent there. A child is an ordinary conversation that syncs with the account; it inherits only its task (plus a machine footer), not the parent's history.",
                "Served locally by the app holding the conversation on desktop, phone and Hook Workspace. Hook Web refuses all agents.* with: Sub-agents run on a computer. Open Hook there, or use Hook's desktop app.",
                "Only the conversation that spawned a child can send, wait on or stop it; a sub-agent has its own children and cannot reach another conversation's.",
                "Spawn is user-initiated only and returns immediately; several children may run at once (up to max_subagents). title defaults to the task's first line, at most 80 chars; cwd defaults to the parent's working directory if one is set."
              ]
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "agents_list",
                "description": "List the sub-agents spawned by this conversation, with their state and a short summary. Use it to see what is still running or to find an id for send, wait or stop.",
                "parameters": {
                    "type": "object",
                    "properties": {},
                    "additionalProperties": false
                }
            },
            "documentation": {
              "returns": {
                "type": "array",
                "note": "A plain array (not an object) of this conversation's sub-agents, from the store's chat list.",
                "items": {
                  "type": "object",
                  "fields": [
                    {
                      "name": "id",
                      "type": "string",
                      "note": "The sub-agent's conversation id; pass to agents.send/wait/stop."
                    },
                    {
                      "name": "chatId",
                      "type": "string",
                      "note": "The parent conversation's id."
                    },
                    {
                      "name": "title",
                      "type": "string",
                      "note": "Display title."
                    },
                    {
                      "name": "project",
                      "type": "string",
                      "note": "Parent conversation title (mostly empty in practice)."
                    },
                    {
                      "name": "state",
                      "type": "string",
                      "note": "\"running\", \"done\", \"failed\", \"stopped\" or \"needs_input\" (parked on an ask)."
                    },
                    {
                      "name": "steps",
                      "type": "number",
                      "note": "Count of assistant messages with tool calls."
                    },
                    {
                      "name": "plan",
                      "type": "array",
                      "note": "Always [] for sub-agents today.",
                      "items": {
                        "type": "object",
                        "fields": [
                          {
                            "name": "title",
                            "type": "string",
                            "note": "Step title."
                          },
                          {
                            "name": "status",
                            "type": "string",
                            "note": "Step status."
                          },
                          {
                            "name": "startedAt",
                            "type": "number",
                            "optional": true,
                            "note": "Start time ms, omitted when not started."
                          },
                          {
                            "name": "finishedAt",
                            "type": "number",
                            "optional": true,
                            "note": "Finish time ms, omitted until finished."
                          }
                        ]
                      }
                    },
                    {
                      "name": "planTitle",
                      "type": "string",
                      "optional": true,
                      "note": "Present only when a plan has a title."
                    },
                    {
                      "name": "createdAt",
                      "type": "number",
                      "note": "Creation time ms."
                    },
                    {
                      "name": "updatedAt",
                      "type": "number",
                      "note": "Last update ms."
                    },
                    {
                      "name": "finishedAt",
                      "type": "number",
                      "optional": true,
                      "note": "Present once finished."
                    },
                    {
                      "name": "error",
                      "type": "string",
                      "optional": true,
                      "note": "Present when failed."
                    },
                    {
                      "name": "waiting",
                      "type": "boolean",
                      "note": "Always false in agents.list today."
                    },
                    {
                      "name": "direct",
                      "type": "boolean",
                      "note": "Always false in agents.list today."
                    },
                    {
                      "name": "deviceId",
                      "type": "string",
                      "optional": true,
                      "note": "Omitted when empty; the machine that holds the child."
                    },
                    {
                      "name": "deviceName",
                      "type": "string",
                      "optional": true,
                      "note": "Omitted when empty; display name of that machine."
                    }
                  ]
                }
              },
              "errors": [
                "Sub-agents run on a computer. Open Hook there, or use Hook's desktop app. — Hook Web refuses agents.*."
              ],
              "notes": [
                "The child runs on the machine the script runs on (the machine named on execute_code); to start a child on another machine, run agents.spawn in a script sent there. A child is an ordinary conversation that syncs with the account; it inherits only its task (plus a machine footer), not the parent's history.",
                "Served locally by the app holding the conversation on desktop, phone and Hook Workspace. Hook Web refuses all agents.* with: Sub-agents run on a computer. Open Hook there, or use Hook's desktop app.",
                "Only the conversation that spawned a child can send, wait on or stop it; a sub-agent has its own children and cannot reach another conversation's.",
                "Reads stored chats whose agent.parent is this conversation; a store read failure answers an empty array rather than throwing. Children stay listed after they finish."
              ]
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "agents_send",
                "description": "Send a message to a sub-agent of this conversation. It becomes a user message in the child's own conversation; the child answers it on its next turn.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "description": "The id from agents.spawn or agents.list." },
                        "message": { "type": "string", "description": "The instruction, answer or extra context." }
                    },
                    "required": ["id", "message"],
                    "additionalProperties": false
                }
            },
            "documentation": {
              "returns": {
                "type": "object",
                "note": "The child's AgentSummary (its state becomes running and its conversation syncs once the message is delivered).",
                "fields": [
                  {
                    "name": "id",
                    "type": "string",
                    "note": "The sub-agent's conversation id; pass to agents.send/wait/stop."
                  },
                  {
                    "name": "chatId",
                    "type": "string",
                    "note": "The parent conversation's id."
                  },
                  {
                    "name": "title",
                    "type": "string",
                    "note": "Display title."
                  },
                  {
                    "name": "project",
                    "type": "string",
                    "note": "Parent conversation title (mostly empty in practice)."
                  },
                  {
                    "name": "state",
                    "type": "string",
                    "note": "\"running\", \"done\", \"failed\", \"stopped\" or \"needs_input\" (parked on an ask)."
                  },
                  {
                    "name": "steps",
                    "type": "number",
                    "note": "Count of assistant messages with tool calls."
                  },
                  {
                    "name": "plan",
                    "type": "array",
                    "note": "Always [] for sub-agents today.",
                    "items": {
                      "type": "object",
                      "fields": [
                        {
                          "name": "title",
                          "type": "string",
                          "note": "Step title."
                        },
                        {
                          "name": "status",
                          "type": "string",
                          "note": "Step status."
                        },
                        {
                          "name": "startedAt",
                          "type": "number",
                          "optional": true,
                          "note": "Start time ms, omitted when not started."
                        },
                        {
                          "name": "finishedAt",
                          "type": "number",
                          "optional": true,
                          "note": "Finish time ms, omitted until finished."
                        }
                      ]
                    }
                  },
                  {
                    "name": "planTitle",
                    "type": "string",
                    "optional": true,
                    "note": "Present only when a plan has a title."
                  },
                  {
                    "name": "createdAt",
                    "type": "number",
                    "note": "Creation time ms."
                  },
                  {
                    "name": "updatedAt",
                    "type": "number",
                    "note": "Last update ms."
                  },
                  {
                    "name": "finishedAt",
                    "type": "number",
                    "optional": true,
                    "note": "Present once finished."
                  },
                  {
                    "name": "error",
                    "type": "string",
                    "optional": true,
                    "note": "Present when failed."
                  },
                  {
                    "name": "waiting",
                    "type": "boolean",
                    "note": "Always false in agents.list today."
                  },
                  {
                    "name": "direct",
                    "type": "boolean",
                    "note": "Always false in agents.list today."
                  },
                  {
                    "name": "deviceId",
                    "type": "string",
                    "optional": true,
                    "note": "Omitted when empty; the machine that holds the child."
                  },
                  {
                    "name": "deviceName",
                    "type": "string",
                    "optional": true,
                    "note": "Omitted when empty; display name of that machine."
                  }
                ]
              },
              "errors": [
                "Sub-agents are steered because the user asked. Report this update, or wait for their next message. — not user-initiated.",
                "The send arguments are invalid: {serde error} — missing id or message.",
                "That sub-agent does not belong to this conversation.",
                "The message is empty.",
                "This sub-agent is still working. Wait for it, or stop it, before sending another message. — the child is in state running.",
                "This sub-agent runs on {device}. Send it there. — the child belongs to another machine.",
                "The sub-agent could not be read back.",
                "Sub-agents run on a computer. Open Hook there, or use Hook's desktop app. — Hook Web refuses agents.*."
              ],
              "notes": [
                "The child runs on the machine the script runs on (the machine named on execute_code); to start a child on another machine, run agents.spawn in a script sent there. A child is an ordinary conversation that syncs with the account; it inherits only its task (plus a machine footer), not the parent's history.",
                "Served locally by the app holding the conversation on desktop, phone and Hook Workspace. Hook Web refuses all agents.* with: Sub-agents run on a computer. Open Hook there, or use Hook's desktop app.",
                "Only the conversation that spawned a child can send, wait on or stop it; a sub-agent has its own children and cannot reach another conversation's.",
                "The message becomes an ordinary user message in the child's conversation and starts its next turn; send only after the child finished or was stopped."
              ]
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "agents_wait",
                "description": "Wait for a sub-agent to finish, up to the given number of seconds. Returns its state and final message. A child that is still working when the wait ends keeps running.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "description": "The id from agents.spawn or agents.list." },
                        "timeout": { "type": "number", "description": "Seconds to wait, 1 to 300. Default 120." }
                    },
                    "required": ["id"],
                    "additionalProperties": false
                }
            },
            "documentation": {
              "returns": {
                "type": "object",
                "note": "When the child settles: { id, state, summary, error } with state \"done\", \"failed\" or \"stopped\". When the wait times out while it is live: { id, state, note }. When this process holds no live run: { id, state, summary, error, note } from the stored metadata.",
                "fields": [
                  {
                    "name": "id",
                    "type": "string",
                    "note": "The child conversation id."
                  },
                  {
                    "name": "state",
                    "type": "string",
                    "note": "\"running\", \"done\", \"failed\", \"stopped\" or \"needs_input\"."
                  },
                  {
                    "name": "summary",
                    "type": "string | null",
                    "optional": true,
                    "note": "The child's final written answer when settled, else null."
                  },
                  {
                    "name": "error",
                    "type": "string | null",
                    "optional": true,
                    "note": "The failure message when failed, else null."
                  },
                  {
                    "name": "note",
                    "type": "string",
                    "optional": true,
                    "note": "Present when still running: \"Still working. Wait again or read its conversation from the tree.\", or \"The sub-agent is waiting for an answer in its own conversation.\" for needs_input; when no live run: \"No live run is held by this process; it may still be finishing.\" or \"\"."
                  }
                ]
              },
              "errors": [
                "The wait arguments are invalid: {serde error} — missing id or wrong timeout type.",
                "That sub-agent does not belong to this conversation.",
                "This sub-agent runs on {device}. Its result will sync when it finishes; use agents.list to check. — the child belongs to another machine.",
                "That conversation is not a sub-agent.",
                "Agents.* on Hook Web: Sub-agents run on a computer. Open Hook there, or use Hook's desktop app."
              ],
              "notes": [
                "The child runs on the machine the script runs on (the machine named on execute_code); to start a child on another machine, run agents.spawn in a script sent there. A child is an ordinary conversation that syncs with the account; it inherits only its task (plus a machine footer), not the parent's history.",
                "Served locally by the app holding the conversation on desktop, phone and Hook Workspace. Hook Web refuses all agents.* with: Sub-agents run on a computer. Open Hook there, or use Hook's desktop app.",
                "Only the conversation that spawned a child can send, wait on or stop it; a sub-agent has its own children and cannot reach another conversation's.",
                "timeout is in seconds: default 120, clamped 1..300. Waiting on a live child that finishes consumes the pending completion wake so the parent is not woken twice; it never restarts the child."
              ]
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "agents_stop",
                "description": "Stop a sub-agent of this conversation. The child's current script is cancelled and its conversation is marked stopped.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "description": "The id from agents.spawn or agents.list." }
                    },
                    "required": ["id"],
                    "additionalProperties": false
                }
            },
            "documentation": {
              "returns": {
                "type": "object",
                "fields": [
                  {
                    "name": "stopped",
                    "type": "boolean",
                    "note": "Always true when it returns."
                  },
                  {
                    "name": "id",
                    "type": "string",
                    "note": "The child conversation id."
                  }
                ]
              },
              "errors": [
                "The stop arguments are invalid: {serde error} — missing id or wrong type.",
                "That sub-agent does not belong to this conversation.",
                "This sub-agent runs on {device}. — the child belongs to another machine.",
                "Sub-agents run on a computer. Open Hook there, or use Hook's desktop app. — Hook Web refuses agents.*."
              ],
              "notes": [
                "The child runs on the machine the script runs on (the machine named on execute_code); to start a child on another machine, run agents.spawn in a script sent there. A child is an ordinary conversation that syncs with the account; it inherits only its task (plus a machine footer), not the parent's history.",
                "Served locally by the app holding the conversation on desktop, phone and Hook Workspace. Hook Web refuses all agents.* with: Sub-agents run on a computer. Open Hook there, or use Hook's desktop app.",
                "Only the conversation that spawned a child can send, wait on or stop it; a sub-agent has its own children and cannot reach another conversation's.",
                "Cancels the child's current script/turn and marks its conversation stopped; the stored chat remains (use agents.list to see it)."
              ]
            }
        }),
    ]
}