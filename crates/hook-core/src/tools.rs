use serde_json::{json, Value};

use crate::config::HarnessConfig;
use crate::projects::ProjectsStore;
use crate::settings::SettingsStore;
use crate::store::{Chat, truncate};

/// Tools that may have to travel to another machine. They are the only ones
/// the async dispatcher intercepts; everything else stays a local call.
pub const MACHINE_TOOLS: [&str; 6] = [
    "list_machines",
    "list_projects",
    "create_project",
    "delete_project",
    "restore_project",
    "list_folders",
];

/// The tools that reach a browser: a tab's address and title, its text, the
/// words inside it — and then everything the DevTools protocol can do to it.
/// A machine operation like the agent tools, and dispatched the same way: the
/// machine named in the call is the machine with the browser, and `this
/// computer` is only the right answer on the browser's own host.
///
/// `run_js` and `browser_cdp` are the two that are not a fixed vocabulary: the
/// first runs a script with [`crate::browser::AGENT_RUNTIME`] installed, the
/// second sends one raw protocol command. Everything a page can do is behind
/// one of them, which is why a new capability does not need a new tool here.
pub const BROWSER_TOOLS: [&str; 14] = [
    "list_tabs",
    "read_page",
    "find_in_page",
    "wait_for_text",
    "browser_fill",
    "browser_type",
    "browser_upload",
    "open_tab",
    "show_tab",
    "switch_tab",
    "close_tab",
    "navigate",
    "run_js",
    "browser_cdp",
];

/// The tools that reach a *folder on this computer*. A phone has no projects
/// directory — the folders live on the desktops signed into the account — so
/// these are removed together with the prompt section that explains them.
/// `remember_in_project` is here rather than in the memory set because what it
/// writes is a line in the project's own `AGENTS.md`; `look_at_picture` opens a
/// file, which is the same kind of thing.
pub const PROJECT_TOOLS: [&str; 4] = [
    "list_projects",
    "update_project_description",
    "remember_in_project",
    "look_at_picture",
];

/// The tools that make a picture or put one into the conversation. They need an
/// endpoint to ask (`[image]` in `harness.config.toml`); `attach_image` also
/// needs a folder on this machine to read the picture from, which a phone has
/// none of.
pub const IMAGE_TOOLS: [&str; 2] = ["generate_image", "attach_image"];




/// `set_title`: the name the model gives its own conversation.
///
/// Applied by whoever holds the chat - the turn loop keeps it in memory, the
/// engine host saves it through the store - so the rule and the answer live
/// here and the caller only decides where the chat is saved.
pub fn title(chat: &mut Chat, args: &Value) -> Result<Value, String> {
    let title = args.get("title").and_then(Value::as_str).unwrap_or_default();
    let title = chat.set_agent_title(title)?;
    Ok(json!({
        "title": title,
        "note": "The conversation is named this now. Only change it again when the user asks.",
    }))
}

pub struct ToolEnv<'a> {
    pub projects: &'a ProjectsStore,
    pub settings: &'a SettingsStore,
    pub chat_id: &'a str,
    /// True only when the user asked for something and has not been answered
    /// yet. A turn woken by a coding-agent note is not user-initiated.
    pub user_initiated: bool,
    /// The app state, when this is a chat-agent turn. Direct coding agents and
    /// unit tests have no relay and therefore no machines.
    pub state: Option<&'a crate::state::AppState>,
}

/// Runs one tool call and returns the JSON text handed back to the model.
pub fn execute(env: &ToolEnv<'_>, name: &str, args: &Value) -> String {
    match run(env, name, args) {
        Ok(value) => value.to_string(),
        Err(message) => json!({ "error": message }).to_string(),
    }
}

/// Run a tool that may need another process or another machine. Local tools fall
/// through to the synchronous dispatcher, so their behaviour and tests are
/// unchanged.
pub async fn execute_async(env: &ToolEnv<'_>, name: &str, args: &Value) -> String {
    if !needs_async(name) {
        return execute(env, name, args);
    }
    let result = if BROWSER_TOOLS.contains(&name) {
        run_browser(env, name, args).await
    } else {
        run_machine(env, name, args).await
    };
    match result {
        Ok(value) => value.to_string(),
        Err(message) => json!({ "error": message }).to_string(),
    }
}

/// Whether a tool's answer may come from another process (a browser) or another
/// machine (an agent run). Those are the ones the turn loop and the coding
/// agent's bridge hand to [`execute_async`]; everything else stays a local call.
pub fn needs_async(name: &str) -> bool {
    BROWSER_TOOLS.contains(&name) || MACHINE_TOOLS.contains(&name)
}

#[derive(Debug, Clone)]
struct TargetMachine {
    id: String,
    name: String,
    /// This process can execute the work itself (it is Hook, and the machine is
    /// this one).
    local: bool,
    /// The machine runs Hook Browser, so a tab can be read there.
    can_read_pages: bool,
    /// This machine is the one this process runs on.
    is_self: bool,
}

pub(crate) fn machine_view(state: &crate::state::AppState) -> Value {
    let view = state.relay.view();
    let mut machines: Vec<Value> = view
        .devices
        .iter()
        .map(|device| hook_engine::machines::device_row(device, &view.self_id))
        .collect();
    // The machine this process runs on, when it hosts a browser. A tab is local
    // work: it does not need the relay, and a chat on Hook Browser must not be
    // told "no computers are connected" while the browser is right here.
    if state.capabilities.browser && !machines.iter().any(|row| row["id"] == json!(view.self_id)) {
        machines.insert(
            0,
            json!({
                "machine": view.self_name,
                "id": view.self_id,
                "kind": "desktop",
                "platform": std::env::consts::OS,
                "online": true,
                "can_run_agents": false,
                "this_computer": true,
                "remote_allowed": false,
                "projects": Value::Null,
                "can_read_pages": true,
            }),
        );
    }
    // A desktop that can run code is a machine even when no relay is
    // connected: the engine runs locally, and the model needs a name to put on
    // `execute_code`. The row is the same shape the account's registry uses, so
    // the model does not have two kinds of machine to learn.
    if !machines.iter().any(|row| row["this_computer"] == json!(true)) {
        let name = crate::devices::local_name(state);
        let id = crate::devices::local_id(state);
        machines.insert(
            0,
            json!({
                "machine": name,
                "id": id,
                "kind": "desktop",
                "platform": std::env::consts::OS,
                "online": true,
                "can_run_agents": state.capabilities.coding_agents,
                "can_run_code": true,
                "this_computer": true,
                "remote_allowed": false,
                "projects": Value::Null,
                "can_read_pages": state.capabilities.browser,
            }),
        );
    }
    hook_engine::machines::machines_view(
        machines,
        view.state == "online" || state.capabilities.browser,
        view.message,
    )
}

/// Reads a browser: here when this process hosts the browser, over the relay
/// when another machine does. Both halves answer the same JSON, because both run
/// `browser::perform` — the difference is only which process can see the tabs.
async fn run_browser(env: &ToolEnv<'_>, name: &str, args: &Value) -> Result<Value, String> {
    let state = env
        .state
        .ok_or("This build cannot reach a browser.")?;
    let machine = arg_str(args, "machine")?;
    let target = resolve_machine(env, Some(machine), Need::Browser)?;
    let op = crate::browser::Op::parse(name).ok_or("That is not a page tool.")?;

    // The body of the call: everything the tool was given but the machine,
    // which is this call's addressing and not the browser's business. Passing it
    // through instead of naming each key is what keeps a new argument from
    // being silently dropped on the way to `browser::perform`.
    let mut params = serde_json::Map::new();
    for (key, value) in args.as_object().into_iter().flatten() {
        if key == "machine" {
            continue;
        }
        params.insert(key.clone(), value.clone());
    }
    let params = Value::Object(params);

    // Local means this process is the one hosting the browser, which is what
    // `Capabilities::browser` says. A Hook app on the same computer is not: it
    // reaches the browser's host over the relay, like any other machine — and
    // the relay knows which socket that is (the browser's, not this host's).
    if target.is_self && state.capabilities.browser {
        return crate::browser::perform(state, op, &params).await;
    }
    if !target.can_read_pages {
        return Err(format!(
            "Hook Browser is not answering on {}, so there are no tabs to read. Open Hook Browser there, then try again; list_machines marks the machines that can read pages.",
            target.name
        ));
    }
    // The controller waits a little longer than the host does, so a slow script
    // is answered by the machine that ran it instead of by this timeout.
    let wait = op.budget() + std::time::Duration::from_secs(5);
    state
        .relay
        .rpc(&target.id, op.method(), params, wait)
        .await
        .map_err(|error| error.message)
}


/// What `screenshot_tab` captured: the tab's identity and the PNG bytes as
/// base64. The turn saves it into the conversation (`turn::screenshot_tab`) —
/// this half is only the machine operation.
pub(crate) struct Screenshot {
    pub tab: String,
    pub title: String,
    pub url: String,
    pub data: String,
}

/// `screenshot_tab`: ask the machine that has the browser for a PNG of a tab —
/// here when this process hosts it, over the relay when another machine does.
/// The picture is the one thing a browser tool hands back that is not text, so
/// it does not go through `run_browser`'s JSON answer: the caller decodes it
/// and makes it a picture message.
pub(crate) async fn screenshot_tab(
    env: &ToolEnv<'_>,
    args: &Value,
) -> Result<Screenshot, String> {
    let state = env.state.ok_or("This build cannot reach a browser.")?;
    let machine = arg_str(args, "machine")?;
    let target = resolve_machine(env, Some(machine), Need::Browser)?;
    let mut params = serde_json::Map::new();
    for (key, value) in args.as_object().into_iter().flatten() {
        if key == "machine" {
            continue;
        }
        params.insert(key.clone(), value.clone());
    }
    let params = Value::Object(params);
    let answer = if target.is_self && state.capabilities.browser {
        crate::browser::perform(state, crate::browser::Op::Screenshot, &params).await?
    } else {
        let wait = crate::browser::Op::Screenshot.budget() + std::time::Duration::from_secs(5);
        state
            .relay
            .rpc(&target.id, "browser.screenshot", params, wait)
            .await
            .map_err(|error| error.message)?
    };
    let data = answer
        .get("data")
        .and_then(Value::as_str)
        .filter(|data| !data.is_empty())
        .ok_or("The browser returned no screenshot.")?
        .to_string();
    Ok(Screenshot {
        tab: answer
            .get("tab")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        title: answer
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        url: answer
            .get("url")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        data,
    })
}

/// What the tool that is asking needs from a machine. The same name resolves to
/// a different verdict: `this computer` is the right answer for an agent only
/// where Hook hosts agents, and for a page only where Hook Browser runs. A
/// browser is a controller, so its machine is never a host — which is exactly
/// why this cannot be one function with one answer.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Need {
    /// Run a coding agent: the machine must accept work.
    Agents,
    /// Reach a browser: this machine has to be running Hook Browser.
    Browser,
}

/// Whether a page can be read on this computer right now. This process hosts
/// the browser when `Capabilities::browser` is on; another product on the same
/// machine (the Hook app, Workspace) is not the browser's host and reaches it
/// over the relay like any other machine. Its live connection is the device
/// row's `browser_online`: products share one row, and the relay reads the
/// sockets, not the last-stored capabilities.
fn self_can_read_pages(
    local_browser: bool,
    devices: &[hook_engine::machines::DeviceView],
    self_id: &str,
) -> bool {
    local_browser
        || (!self_id.trim().is_empty()
            && devices
                .iter()
                .any(|device| device.id == self_id && device.browser_online))
}

fn resolve_machine(
    env: &ToolEnv<'_>,
    requested: Option<&str>,
    need: Need,
) -> Result<TargetMachine, String> {
    let state = env
        .state
        .ok_or("This build cannot reach other machines.")?;
    let view = state.relay.view();
    let requested = requested.map(str::trim).unwrap_or("");
    // The engine names the machine exactly; `this computer` is left for older
    // callers. A machine that is not in the relay's view still has a local row
    // when the account is signed out, so the name has to resolve here too.
    let local_name = crate::devices::local_name(state);
    let named_local = !requested.is_empty()
        && ((!view.self_name.trim().is_empty()
            && requested.eq_ignore_ascii_case(&view.self_name))
            || (!local_name.trim().is_empty() && requested.eq_ignore_ascii_case(&local_name))
            || (!view.self_id.trim().is_empty() && requested == view.self_id));
    let this_computer = named_local
        || matches!(
            requested.to_ascii_lowercase().as_str(),
            "this computer" | "this machine" | "this pc" | "local"
        );
    let self_id = if view.self_id.trim().is_empty() {
        crate::devices::local_id(state)
    } else {
        view.self_id.clone()
    };
    let mine = TargetMachine {
        id: self_id.clone(),
        name: if view.self_name.trim().is_empty() {
            local_name
        } else {
            view.self_name.clone()
        },
        // This process can execute a local call; whether the machine has the
        // thing the call needs (a projects folder, a browser) is decided by the
        // tool, not by a capability that used to trim the API.
        local: true,
        is_self: true,
        can_read_pages: self_can_read_pages(state.capabilities.browser, &view.devices, &self_id),
    };
    if this_computer {
        if need == Need::Browser {
            return if mine.can_read_pages {
                Ok(mine)
            } else if state.product == crate::Product::Mobile {
                Err("This device has no browser. Run the script on a computer that does: name it on execute_code.".into())
            } else {
                Err(format!(
                    "Hook Browser is not answering on {}: it is not running there, or not installed. Open Hook Browser on {}, then try again — or name a machine whose machines.list row says can_read_pages: true.",
                    mine.name, mine.name
                ))
            };
        }
        if state.product == crate::Product::Mobile {
            return Err(
                "Run the script on one of the user's computers: name it on execute_code."
                    .into(),
            );
        }
        return Ok(mine);
    }
    if requested.is_empty() {
        if need == Need::Browser {
            return Err(
                "Run this on a machine with Hook Browser: name it on execute_code."
                    .into(),
            );
        }
        if state.capabilities.coding_agents {
            return Ok(mine);
        }
        return Err(
            "This machine has no projects of its own. Run the script on a computer that does: name it on execute_code."
                .into(),
        );
    }
    let one = hook_engine::machines::pick_device(&view.devices, requested)?;
    let has_browser = one.browser_online;
    if need == Need::Browser {
        if !has_browser {
            return Err(format!(
                "Hook Browser is not answering on {}: it is not running there, or not installed. Open Hook Browser on {}, then try again; list_machines marks the machines that can read pages.",
                one.name, one.name
            ));
        }
        if !one.online {
            return Err(format!(
                "{} is not running right now, so its browser cannot be read. Turn it on, then ask again.",
                one.name
            ));
        }
        return Ok(TargetMachine {
            id: one.id.clone(),
            name: one.name.clone(),
            local: false,
            is_self: one.id == view.self_id,
            can_read_pages: true,
        });
    }
    if let Some(reason) = hook_engine::machines::agent_refusal(one) {
        return Err(reason);
    }
    Ok(TargetMachine {
        id: one.id.clone(),
        name: one.name.clone(),
        local: one.id == view.self_id && state.capabilities.coding_agents,
        is_self: one.id == view.self_id,
        can_read_pages: has_browser,
    })
}

async fn run_machine(env: &ToolEnv<'_>, name: &str, args: &Value) -> Result<Value, String> {
    if name == "list_machines" {
        let Some(state) = env.state else {
            return Ok(json!({ "machines": [], "connected": false }));
        };
        return Ok(machine_view(state));
    }

    // `list_projects` and `list_folders` are optional on the machine: a desktop
    // with folders of its own can keep using them as before. A phone must name
    // the machine whose folders it wants, because it has none of its own.
    if matches!(name, "list_projects" | "list_folders") && args.get("machine").is_none() {
        if env
            .state
            .map(|state| state.capabilities.projects)
            .unwrap_or(true)
        {
            return run(env, name, args);
        }
        return Err(format!(
            "Run this on the machine whose {} you want: name it on execute_code.",
            if name == "list_folders" { "folders" } else { "projects" }
        ));
    }

    let requested = args.get("machine").and_then(Value::as_str);
    let target = resolve_machine(env, requested, Need::Agents)?;
    if target.local {
        return run(env, name, args);
    }
    let state = env
        .state
        .ok_or("This build cannot reach other machines.")?;
    if !state.capabilities.remote_agents {
        return Err("This product cannot control other machines.".into());
    }

    let (method, params, timeout) = match name {
        "list_projects" => (
            "projects.list",
            json!({}),
            std::time::Duration::from_secs(20),
        ),
        "create_project" => (
            "projects.create",
            json!({
                "name": arg_str(args, "name")?,
                "description": arg_str(args, "description")?,
            }),
            std::time::Duration::from_secs(30),
        ),
        "delete_project" => (
            "projects.delete",
            json!({ "project": arg_str(args, "project")? }),
            std::time::Duration::from_secs(30),
        ),
        "restore_project" => {
            // No project is a question, not a request: what is in the trash.
            let project = args
                .get("project")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if project.is_empty() {
                ("projects.trash", json!({}), std::time::Duration::from_secs(20))
            } else {
                (
                    "projects.restore",
                    json!({ "project": project }),
                    std::time::Duration::from_secs(30),
                )
            }
        }
        "list_agents" => (
            "agent.list",
            json!({ "chatId": env.chat_id }),
            std::time::Duration::from_secs(20),
        ),
        "agent_status" => (
            "agent.status",
            json!({ "agentId": arg_str(args, "agent_id")? }),
            std::time::Duration::from_secs(20),
        ),
        "steer_agent" => (
            "agent.steer",
            json!({
                "agentId": arg_str(args, "agent_id")?,
                "text": arg_str(args, "message")?,
            }),
            std::time::Duration::from_secs(30),
        ),
        "answer_agent" => (
            "agent.answer",
            json!({
                "agentId": arg_str(args, "agent_id")?,
                "answer": arg_str(args, "answer")?,
            }),
            std::time::Duration::from_secs(30),
        ),
        "stop_agent" => (
            "agent.stop",
            json!({ "agentId": arg_str(args, "agent_id")? }),
            std::time::Duration::from_secs(20),
        ),
        "list_folders" => (
            "folders.browse",
            json!({
                "path": args.get("path").and_then(Value::as_str).map(str::trim).filter(|p| !p.is_empty()),
            }),
            std::time::Duration::from_secs(20),
        ),
        other => return Err(format!("Unknown machine tool: {other}")),
    };

    let mut value = state
        .relay
        .rpc(&target.id, method, params, timeout)
        .await
        .map_err(|error| {
            if error.code == "device_offline" {
                format!(
                    "{} is not running Hook right now. Turn it on, then ask again.",
                    target.name
                )
            } else {
                error.message
            }
        })?;
    if let Some(object) = value.as_object_mut() {
        object
            .entry("machine")
            .or_insert_with(|| Value::String(target.name.clone()));
    }
    Ok(value)
}

fn arg_str<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    args.get(key)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| format!("Missing \"{key}\"."))
}

/// An optional string argument. Missing, empty and whitespace-only all mean the
/// same thing, so a model that fills in every field still names one folder.
fn optional_str(args: &Value, key: &str) -> Option<String> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn run(env: &ToolEnv<'_>, name: &str, args: &Value) -> Result<Value, String> {
    if matches!(
        name,
        "list_projects"
            | "create_project"
            | "delete_project"
            | "restore_project"
            | "update_project_description"
            | "remember_in_project"
            | "list_folders"
    ) && !env
        .state
        .map(|state| state.capabilities.projects)
        .unwrap_or(true)
    {
        return Err(
            "This machine has no project folders. Run the script on one of the user's computers."
                .into(),
        );
    }
    let root = env.settings.projects_dir();

    match name {
        "list_projects" => {
            let projects = env.projects.list(&root)?;
            let items: Vec<Value> = projects
                .iter()
                .map(|p| {
                    json!({
                        "project": p.name,
                        "description": if p.description.is_empty() { "(no description yet)" } else { p.description.as_str() },
                        "git": p.is_git,
                    })
                })
                .collect();
            Ok(json!({
                "projects": items,
                "hint": if items.is_empty() { "No projects yet. Create one with create_project." } else { "" },
            }))
        }
        "create_project" => {
            let name = arg_str(args, "name")?;
            let description = arg_str(args, "description")?;
            let project = env.projects.create(&root, name, description)?;
            Ok(json!({
                "created": project.name,
                "description": project.description,
            }))
        }
        "delete_project" => {
            let reference = arg_str(args, "project")?;
            let project = env.projects.delete_reference(&root, reference)?;
            // The account has to hear about it, or the next pull creates the
            // folder again: `delete` removes the note, and the tombstone is
            // what takes the account's row with it (see `sync::project_deleted`).
            if let Some(state) = env.state {
                state.sync.project_deleted(&project.id);
                state.sync.wake();
                state.events.emit_value(
                    "hook://sync",
                    json!({
                        "chats": false,
                        "projects": true,
                        "memory": false,
                        "at": crate::store::now_ms(),
                    }),
                );
            }
            Ok(json!({
                "deleted": project.name,
                "hint": format!(
                    "It is out of the projects list and off the account. Its folder is in this computer's trash for {} days; restore_project brings it back.",
                    crate::projects::TRASH_DAYS
                ),
            }))
        }
        "restore_project" => {
            let reference = args
                .get("project")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if reference.is_empty() {
                let now = crate::store::now_ms();
                const DAY: i64 = 24 * 60 * 60 * 1000;
                let items: Vec<Value> = env
                    .projects
                    .trashed()
                    .iter()
                    .map(|entry| {
                        json!({
                            "project": entry.name,
                            "days_left": ((entry.expires_at - now).max(0) + DAY - 1) / DAY,
                            "has_files": entry.has_folder,
                        })
                    })
                    .collect();
                return Ok(json!({
                    "trashed": items,
                    "hint": if items.is_empty() {
                        "Nothing has been deleted in the last seven days."
                    } else {
                        "Pass one of these to restore_project to bring it back."
                    },
                }));
            }
            let restored = env.projects.restore(&root, &reference)?;
            if let Some(state) = env.state {
                state.sync.project_restored(&restored.project.id);
                state.sync.wake();
                state.events.emit_value(
                    "hook://sync",
                    json!({
                        "chats": false,
                        "projects": true,
                        "memory": false,
                        "at": crate::store::now_ms(),
                    }),
                );
            }
            Ok(json!({
                "restored": restored.project.name,
                "fromTrash": restored.from_trash,
                "hint": if restored.from_trash {
                    "Its folder is back where it was, with the files it had."
                } else {
                    "The folder is empty for now; the work saved to the account comes back on the next sync."
                },
            }))
        }
        "update_project_description" => {
            let project = arg_str(args, "project")?;
            let description = arg_str(args, "description")?;
            let updated = env.projects.describe(&root, project, description)?;
            Ok(json!({ "project": updated.name, "description": updated.description }))
        }
        "remember_in_project" => {
            let project = arg_str(args, "project")?;
            let note = arg_str(args, "note")?;
            let path = env.projects.resolve(&root, project)?;
            let file = ProjectsStore::append_agent_note(&path, note)?;
            let notes = ProjectsStore::agent_notes(&path);
            Ok(json!({
                "project": path
                    .file_name()
                    .map(|name| name.to_string_lossy().to_string())
                    .unwrap_or_else(|| project.to_string()),
                "file": file.to_string_lossy(),
                "notes": notes,
                "note": "Every coding agent in this project now reads it.",
            }))
        }
        "list_folders" => {
            // The same list the folder picker walks, so the agent reaches the
            // folders a person could reach — including the starred ones.
            let state = env
                .state
                .ok_or("This build cannot look through the machine's folders.")?;
            let path = optional_str(args, "path");
            crate::remote::folders_browse(state, path.as_deref())
                .map_err(|error| error.message)
        }
        // Applied by the caller that holds the chat (the turn loop, the tool
        // bridge), so there is nothing to do here.
        "set_title" => Err("The conversation's title is set where the chat is held.".into()),
        // Intercepted by the turn loop before it gets here; the arm exists so
        // an unexpected call still behaves.
        "no_update" => Ok(json!({ "sent": false })),
        other => Err(format!("Unknown tool: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schemas_cover_every_implemented_tool() {
        let defs = hook_api::schemas::tools::definitions();
        let names: Vec<&str> = defs
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|d| d.pointer("/function/name").and_then(|n| n.as_str()))
            .collect();
        for expected in [
            "set_title",
            "list_projects",
            "create_project",
            "delete_project",
            "restore_project",
            "update_project_description",
            "list_folders",
            "web_search",
            "look_at_picture",
            "generate_image",
            "attach_image",
        ] {
            assert!(names.contains(&expected), "{expected} missing");
        }
    }

    #[test]
    fn the_title_tool_names_the_chat() {
        let mut chat = Chat::new();
        chat.messages.push(crate::store::Message::new("user", "hi", "complete"));
        let answer = title(&mut chat, &json!({ "title": "Setting up the invoice parser" })).unwrap();
        assert_eq!(answer["title"], "Setting up the invoice parser");
        assert_eq!(chat.meta.title, "Setting up the invoice parser");
        // When the user asks for a different name the tool answers the same
        // way: they can ask the agent to rename a conversation at any time.
        let renamed = title(&mut chat, &json!({ "title": "Invoice parser" })).unwrap();
        assert_eq!(renamed["title"], "Invoice parser");
        assert_eq!(chat.meta.title, "Invoice parser");
        // A missing argument is a sentence, not a blank title.
        let mut fresh = Chat::new();
        fresh.messages.push(crate::store::Message::new("user", "hi", "complete"));
        assert!(title(&mut fresh, &json!({})).is_err());
    }

    #[test]
    fn every_agent_tool_names_a_machine() {
        let defs = hook_api::schemas::tools::definitions();
        for name in [
            "create_project",
            "delete_project",
            "restore_project",
            "list_folders",
        ] {
            let tool = defs
                .as_array()
                .unwrap()
                .iter()
                .find(|tool| tool["function"]["name"] == name)
                .unwrap_or_else(|| panic!("{name} is defined"));
            let required = tool["function"]["parameters"]["required"]
                .as_array()
                .unwrap();
            assert!(
                required.contains(&json!("machine")),
                "{name} must require a machine"
            );
        }
        let machines = defs
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["function"]["name"] == "list_machines");
        assert!(machines.is_some(), "list_machines is advertised");
    }

    #[test]
    fn the_question_tool_says_what_a_question_may_carry() {
        let definitions = hook_api::schemas::tools::definitions();
        let tool = definitions
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["function"]["name"] == "ask_user_question")
            .expect("ask_user_question is advertised");
        let questions = &tool["function"]["parameters"]["properties"]["questions"];
        assert_eq!(questions["minItems"], 1);
        assert_eq!(questions["maxItems"], 6);
        let option = &questions["items"]["properties"]["options"]["items"];
        assert_eq!(option["required"], json!(["label"]));
        // The card appends its own free-text row, so the schema must not invite
        // the model to write one as an option.
        let description = tool["function"]["description"].as_str().unwrap();
        assert!(description.contains("Something else"), "{description}");
    }

    #[test]
    fn a_project_is_deleted_by_the_name_the_agent_knows() {
        let base = std::env::temp_dir().join(format!("hook-tools-{}", uuid::Uuid::new_v4()));
        let projects_dir = base.join("projects");
        std::fs::create_dir_all(&projects_dir).unwrap();
        let settings = SettingsStore::new(&base);
        settings
            .set_projects_dir(&projects_dir.to_string_lossy())
            .unwrap();
        let projects = ProjectsStore::new(&base);
        let env = ToolEnv {
            projects: &projects,
            settings: &settings,
            chat_id: "c1",
            user_initiated: true,
            state: None,
        };

        // A duplicate is what this is for: an empty folder the account knows.
        let created = execute(
            &env,
            "create_project",
            &json!({ "name": "site (2)", "description": "a copy" }),
        );
        assert!(created.contains("\"created\":\"site (2)\""), "{created}");
        let removed = execute(&env, "delete_project", &json!({ "project": "site (2)" }));
        assert!(removed.contains("\"deleted\":\"site (2)\""), "{removed}");
        assert!(!projects_dir.join("site (2)").exists());
        assert!(projects.list(&projects_dir).unwrap().is_empty());
        // A second call is a sentence, not a panic.
        let again = execute(&env, "delete_project", &json!({ "project": "site (2)" }));
        assert!(again.contains("does not exist"), "{again}");

        // Work in the folder is the user's, so it goes to the trash whole — and
        // says where it went, because an agent has to be able to tell them.
        let real = projects.create(&projects_dir, "real", "").unwrap();
        std::fs::write(std::path::Path::new(&real.path).join("index.html"), "hi").unwrap();
        let trashed = execute(&env, "delete_project", &json!({ "project": "real" }));
        assert!(trashed.contains("\"deleted\":\"real\""), "{trashed}");
        assert!(trashed.contains("trash"), "{trashed}");
        assert!(!std::path::Path::new(&real.path).exists());

        // And the listing an agent asks for next tells it what can come back.
        let listed = execute(&env, "restore_project", &json!({}));
        assert!(listed.contains("\"real\""), "{listed}");
        let back = execute(&env, "restore_project", &json!({ "project": "real" }));
        assert!(back.contains("\"restored\":\"real\""), "{back}");
        assert!(std::path::Path::new(&real.path).join("index.html").exists());
    }

    #[test]
    fn this_computer_reads_pages_wherever_hook_browser_is_answering() {
        let row = |id: &str, browser_online: bool| -> hook_engine::machines::DeviceView {
            serde_json::from_value(json!({
                "id": id,
                "name": "BMO",
                "kind": "desktop",
                "online": true,
                "canHost": true,
                "hostOnline": true,
                "browserOnline": browser_online,
                "role": "host",
                "remoteAllowed": true,
            }))
            .unwrap()
        };
        // The browser's own host reads locally: nothing to look up.
        assert!(self_can_read_pages(true, &[], "dev_bmo"));
        // The chat app on the same computer: no browser of its own, but Hook
        // Browser's host is on the relay under the same device id.
        let devices = vec![row("dev_bmo", true), row("dev_other", true)];
        assert!(self_can_read_pages(false, &devices, "dev_bmo"));
        // Another machine's browser, or a row for this computer with no browser
        // answering, must not make this computer look readable.
        assert!(!self_can_read_pages(false, &devices, "dev_ghost"));
        let quiet = vec![row("dev_bmo", false)];
        assert!(!self_can_read_pages(false, &quiet, "dev_bmo"));
        // Signed out: no relay row and no self id to match.
        assert!(!self_can_read_pages(false, &[], ""));
    }
}
