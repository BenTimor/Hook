//! The universal API and the universal prompt.
//!
//! Everything in this crate is a **pure function of the build**: the list of
//! functions, the `.d.ts` that describes them, and the instructions above it.
//! That is the whole reason it is a crate of its own rather than part of
//! `hook-core`: a product that cannot link `hook-core` — a browser tab running
//! the engine in wasm — still has to produce the *same* system message, because
//! the request prefix is what providers cache and what makes a conversation
//! portable between machines.
//!
//! What is here is only the description. The code that runs a function, the
//! policy that can refuse it and the machine that answers it all stay in
//! `hook-core`, next to the data they touch.

// The universal API.
//
// Every function Hook can offer, as one list. The list is the same on every
// host and in every product: a function a machine cannot serve returns a clear
// error, and the prompt never changes shape with the device. The `.d.ts` this
// module generates is the part of the system message that tells the model what
// it may call inside `execute_code`.
//
// The schemas live in `schemas`, as data, because they are part of a message
// every product must produce identically. This module only renames them into
// namespaced paths (`list_machines` -> `machines.list`) and prints them.

pub mod docs;
pub mod schemas;

mod prompt;

pub use prompt::{system_prompt, DEFAULT_SYSTEM_PROMPT};


use std::collections::{BTreeMap, BTreeSet, HashSet};

use serde_json::Value;
#[cfg(test)]
use serde_json::json;

#[derive(Clone, Debug)]
pub struct Function {
    /// The path the model calls, e.g. `machines.list` or `set_title`.
    pub path: String,
    /// The tool the host still dispatches to.
    #[allow(dead_code)]
    pub tool: String,
    pub summary: String,
    /// The complete description from the schema; `api.read` serves it.
    pub description: String,
    /// The JSON Schema the tool already declares.
    pub parameters: Value,
    /// Structured documentation of what the function returns, the errors it
    /// can answer and what differs on another machine or surface. It is the
    /// `documentation` object of the schema entry, served by `api.read` and
    /// searched by `api.search`; static data, so every product builds the same.
    pub documentation: Value,
}

/// The few functions every turn can call without a lookup. Everything else is
/// found through `api.search` and read with `api.read`: the request prefix
/// stays small and stable while extensions and the long tail come and go.
pub const HOT: &[&str] = &[
    "api.search",
    "api.read",
    "extensions.call",
    "fs.read",
    "fs.write",
    "fs.edit",
    "fs.list",
    "shell.run",
    "machines.list",
    "ask",
    "set_title",
    "progress.note",
    "context.compact",
    "jobs.list",
    "jobs.wait",
    "cleanup.add",
    "cleanup.list",
    "cleanup.remove",
];

/// The tools whose names do not map mechanically. Everything else is a
/// `workspace.*` or `memory.*` namespace.
const FIXED: &[(&str, &str)] = &[
    ("set_title", "set_title"),
    ("api_search", "api.search"),
    ("api_read", "api.read"),
    ("extensions_call", "extensions.call"),
    ("extensions_list", "extensions.list"),
    ("extensions_install", "extensions.install"),
    ("extensions_set_enabled", "extensions.set_enabled"),
    ("extensions_remove", "extensions.remove"),
    ("progress_note", "progress.note"),
    ("ask_user_question", "ask"),
    ("no_update", "no_update"),
    ("web_search", "web.search"),
    ("list_machines", "machines.list"),
    ("list_folders", "folders.list"),
    ("list_projects", "projects.list"),
    ("create_project", "projects.create"),
    ("delete_project", "projects.delete"),
    ("restore_project", "projects.restore"),
    ("update_project_description", "projects.update_description"),
    ("remember_in_project", "projects.remember"),
    ("look_at_picture", "pictures.look"),
    ("generate_image", "pictures.generate"),
    ("attach_image", "pictures.attach"),
    // The single `pictures` tool is a small manager with an `action`. It cannot
    // be `pictures` itself: that would be both a function and a namespace.
    ("pictures", "pictures.manage"),
    ("agents_spawn", "agents.spawn"),
    ("agents_list", "agents.list"),
    ("agents_send", "agents.send"),
    ("agents_wait", "agents.wait"),
    ("agents_stop", "agents.stop"),
    ("jobs_list", "jobs.list"),
    ("jobs_get", "jobs.get"),
    ("jobs_wait", "jobs.wait"),
    ("jobs_stop", "jobs.stop"),
    ("cleanup_add", "cleanup.add"),
    ("cleanup_list", "cleanup.list"),
    ("cleanup_remove", "cleanup.remove"),
    ("list_coding_sessions", "sessions.list"),
    ("list_tabs", "browser.tabs"),
    ("read_page", "browser.read"),
    ("find_in_page", "browser.find"),
    ("open_tab", "browser.open"),
    ("show_tab", "browser.show"),
    ("switch_tab", "browser.switch"),
    ("close_tab", "browser.close"),
    ("navigate", "browser.navigate"),
    ("run_js", "browser.run"),
    ("browser_fill", "browser.fill"),
    ("browser_type", "browser.type"),
    ("browser_upload", "browser.upload"),
    ("wait_for_text", "browser.waitForText"),
    ("browser_cdp", "browser.cdp"),
    ("screenshot_tab", "browser.screenshot"),
    ("document_markdown", "workspace.document_markdown"),
    ("remember", "memory.remember"),
    ("forget", "memory.forget"),
];

pub fn path_for_tool(tool: &str) -> Option<String> {
    if schemas::local::handles(tool) {
        return Some(tool.to_string());
    }
    // `chats.*` and `context.compact` are the conversation's own, not a
    // machine's: a phone and a desktop answer them the same way, so their path
    // is their name.
    if schemas::history::handles(tool) {
        return Some(tool.to_string());
    }
    if let Some((_, path)) = FIXED.iter().find(|(name, _)| *name == tool) {
        return Some((*path).to_string());
    }
    if let Some(rest) = tool.strip_prefix("workspace_") {
        return Some(format!("workspace.{rest}"));
    }
    if let Some(rest) = tool.strip_prefix("memory_") {
        return Some(format!("memory.{rest}"));
    }
    None
}

pub fn tool_for_path(path: &str) -> Option<String> {
    if schemas::local::handles(path) {
        return Some(path.to_string());
    }
    if schemas::history::handles(path) {
        return Some(path.to_string());
    }
    if let Some((tool, _)) = FIXED.iter().find(|(_, candidate)| *candidate == path) {
        return Some((*tool).to_string());
    }
    if let Some(rest) = path.strip_prefix("workspace.") {
        return Some(format!("workspace_{rest}"));
    }
    if let Some(rest) = path.strip_prefix("memory.") {
        return Some(format!("memory_{rest}"));
    }
    None
}

/// Every tool Hook has, without the per-product filtering. A phone gets the
/// same list as a desktop; the difference is what a machine answers.
pub fn functions() -> Vec<Function> {
    let mut out: Vec<Function> = Vec::new();
    let mut seen: BTreeSet<String> = BTreeSet::new();

    for value in schemas::docs::definitions() {
        add(&mut out, &mut seen, &value);
    }
    for value in schemas::local::definitions() {
        add(&mut out, &mut seen, &value);
    }
    for value in schemas::history::definitions() {
        add(&mut out, &mut seen, &value);
    }
    for value in schemas::subagents::definitions() {
        add(&mut out, &mut seen, &value);
    }
    for value in schemas::jobs::definitions() {
        add(&mut out, &mut seen, &value);
    }
    for value in schemas::cleanup::definitions() {
        add(&mut out, &mut seen, &value);
    }
    if let Some(list) = schemas::tools::definitions().as_array() {
        for value in list {
            add(&mut out, &mut seen, value);
        }
    }
    for value in schemas::tools::browser_definitions() {
        add(&mut out, &mut seen, &value);
    }
    for value in schemas::memory::definitions() {
        add(&mut out, &mut seen, &value);
    }
    for value in schemas::workspace::definitions() {
        add(&mut out, &mut seen, &value);
    }
    for value in schemas::pictures::definitions() {
        add(&mut out, &mut seen, &value);
    }

    out
}

pub fn paths() -> Vec<String> {
    functions().into_iter().map(|function| function.path).collect()
}

fn add(out: &mut Vec<Function>, seen: &mut BTreeSet<String>, value: &Value) {
    let function = &value["function"];
    let Some(tool) = function["name"].as_str() else {
        return;
    };
    let Some(path) = path_for_tool(tool) else {
        return;
    };
    if !seen.insert(path.clone()) {
        return;
    }
    // The machine is named once, on `execute_code`, for the whole script. A
    // per-function `machine` would be a second, competing answer; remove it from
    // the schema the model sees. The host runs on the machine the script named,
    // so a tool that needs a machine already knows which one.
    let mut parameters = function["parameters"].clone();
    if let Some(object) = parameters.as_object_mut() {
        if let Some(properties) = object.get_mut("properties").and_then(Value::as_object_mut) {
            properties.remove("machine");
        }
        let empty_required = if let Some(required) = object
            .get_mut("required")
            .and_then(Value::as_array_mut)
        {
            required.retain(|value| value.as_str() != Some("machine"));
            required.is_empty()
        } else {
            false
        };
        if empty_required {
            object.remove("required");
        }
    }
    let description = collapsed(function["description"].as_str().unwrap_or_default());
    out.push(Function {
        path,
        summary: summary(&description),
        description,
        tool: tool.to_string(),
        parameters,
        documentation: value
            .get("documentation")
            .cloned()
            .unwrap_or(Value::Null),
    });
}

fn collapsed(description: &str) -> String {
    description.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn summary(description: &str) -> String {
    let collapsed = collapsed(description);
    let mut text: String = collapsed.chars().take(140).collect();
    if collapsed.chars().count() > 140 {
        text.push('…');
    }
    text.replace("*/", "* /")
}

/// The small API section in the system message: the hot functions plus the
/// discovery functions. The rest of the declaration is served by `api.read`.
pub fn bootstrap_declaration() -> String {
    declaration_for(HOT)
}

/// One function's declaration, rendered as if it were alone in the API.
pub fn function_declaration(path: &str) -> Option<String> {
    function_declaration_for(path, functions())
}

/// The system message's full API section. Kept for documentation and tests.
pub fn declaration() -> String {
    let functions = functions();
    declaration_from(&functions, functions.iter().map(|function| function.path.as_str()))
}

/// The declaration for a selected set of paths.
pub fn declaration_for(paths: &[&str]) -> String {
    let functions = functions();
    declaration_from(&functions, paths.iter().copied())
}

fn declaration_from<'a>(functions: &[Function], paths: impl Iterator<Item = &'a str>) -> String {
    let all = functions;
    let selected: Vec<Function> = paths
        .filter_map(|path| all.iter().find(|function| function.path == path).cloned())
        .collect();
    if selected.is_empty() {
        return String::new();
    }

    let mut root = Node::default();
    for (index, function) in selected.iter().enumerate() {
        root.insert(&function.path, index);
    }

    let mut out = String::from(
        "// Every function below is available inside execute_code as a global.\n\
         // They return promises; await them. Arguments are one object.\n\
         // This is the hot set. Search the full API with api.search and read a\n\
         // function with api.read before calling anything not listed here.\n\n",
    );
    root.render(&mut out, &selected, 0, true);
    out
}

fn function_declaration_for(path: &str, functions: Vec<Function>) -> Option<String> {
    let function = functions.into_iter().find(|function| function.path == path)?;
    let selected = vec![function];
    let mut root = Node::default();
    root.insert(&selected[0].path, 0);
    let mut out = String::new();
    root.render(&mut out, &selected, 0, true);
    Some(out)
}

#[derive(Default)]
struct Node {
    function: Option<usize>,
    children: BTreeMap<String, Node>,
}

impl Node {
    fn insert(&mut self, path: &str, index: usize) {
        let mut node = self;
        for segment in path.split('.') {
            node = node.children.entry(segment.to_string()).or_default();
        }
        node.function = Some(index);
    }

    fn render(&self, out: &mut String, functions: &[Function], indent: usize, top: bool) {
        for (name, child) in &self.children {
            if let Some(index) = child.function {
                if child.children.is_empty() {
                    render_function(out, name, &functions[index], indent, top);
                    continue;
                }
                // A path that is both a function and a namespace would be a
                // broken binding. `path_for_tool` is built not to produce one;
                // the test checks it. Prefer the namespace here rather than
                // printing a name twice.
            }

            out.push_str(&format!(
                "{}declare namespace {} {{\n",
                pad(indent),
                name
            ));
            child.render(out, functions, indent + 2, false);
            out.push_str(&format!("{}}}\n\n", pad(indent)));
        }
    }
}

fn render_function(out: &mut String, name: &str, function: &Function, indent: usize, top: bool) {
    out.push_str(&format!("{}/** {} */\n", pad(indent), function.summary));
    let (arguments, optional) = arguments(&function.parameters, indent);
    out.push_str(&format!(
        "{}{}function {}(args{}: {}): Promise<unknown>;\n\n",
        pad(indent),
        if top { "declare " } else { "" },
        name,
        if optional { "?" } else { "" },
        arguments
    ));
}

fn arguments(schema: &Value, indent: usize) -> (String, bool) {
    let required = schema
        .get("required")
        .and_then(Value::as_array)
        .map(|list| list.len())
        .unwrap_or(0);
    if schema.get("type").and_then(Value::as_str) != Some("object") {
        return (type_of(schema, indent), false);
    }
    (object_type(schema, indent), required == 0)
}

fn type_of(schema: &Value, indent: usize) -> String {
    if let Some(values) = schema.get("enum").and_then(Value::as_array) {
        let mut out: Vec<String> = Vec::new();
        for value in values {
            push_unique(&mut out, literal(value));
        }
        return if out.is_empty() {
            "unknown".into()
        } else {
            out.join(" | ")
        };
    }

    if let Some(value) = schema.get("const") {
        return literal(value);
    }

    if let Some(types) = schema.get("type").and_then(Value::as_array) {
        let mut out: Vec<String> = Vec::new();
        for kind in types.iter().filter_map(Value::as_str) {
            push_unique(&mut out, primitive(kind, schema, indent));
        }
        return if out.is_empty() {
            "unknown".into()
        } else {
            out.join(" | ")
        };
    }

    if let Some(list) = schema
        .get("oneOf")
        .or_else(|| schema.get("anyOf"))
        .and_then(Value::as_array)
    {
        let mut out: Vec<String> = Vec::new();
        for candidate in list {
            push_unique(&mut out, type_of(candidate, indent));
        }
        return if out.is_empty() {
            "unknown".into()
        } else {
            out.join(" | ")
        };
    }

    match schema.get("type").and_then(Value::as_str) {
        Some(kind) => primitive(kind, schema, indent),
        None => object_type(schema, indent),
    }
}

fn primitive(kind: &str, schema: &Value, indent: usize) -> String {
    match kind {
        "string" => "string".into(),
        "number" | "integer" => "number".into(),
        "boolean" => "boolean".into(),
        "null" => "null".into(),
        "array" => {
            let items = schema
                .get("items")
                .map(|items| type_of(items, indent))
                .unwrap_or_else(|| "unknown".into());
            format!("Array<{items}>")
        }
        "object" => object_type(schema, indent),
        other => other.into(),
    }
}

fn object_type(schema: &Value, indent: usize) -> String {
    let properties = schema.get("properties").and_then(Value::as_object);
    let required: HashSet<&str> = schema
        .get("required")
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();

    if let Some(properties) = properties {
        if properties.is_empty() {
            return "Record<string, unknown>".into();
        }
        let mut fields = Vec::new();
        for (name, property) in properties {
            let optional = if required.contains(name.as_str()) {
                ""
            } else {
                "?"
            };
            fields.push(format!(
                "{}{}{}: {}",
                pad(indent + 2),
                property_name(name),
                optional,
                type_of(property, indent + 2)
            ));
        }
        return format!(
            "{{\n{}\n{}}}",
            fields.join(",\n"),
            pad(indent)
        );
    }

    match schema.get("additionalProperties") {
        Some(Value::Bool(true)) => "{ [key: string]: unknown }".into(),
        Some(Value::Object(_)) => format!(
            "{{ [key: string]: {} }}",
            type_of(&schema["additionalProperties"], indent)
        ),
        _ => "Record<string, unknown>".into(),
    }
}

fn property_name(name: &str) -> String {
    if is_identifier(name) {
        name.to_string()
    } else {
        serde_json::to_string(name).unwrap_or_else(|_| "\"\"".into())
    }
}

fn is_identifier(value: &str) -> bool {
    let mut chars = value.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphabetic() || first == '_' || first == '$' => {}
        _ => return false,
    }
    chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '$')
}

fn literal(value: &Value) -> String {
    match value {
        Value::String(text) => serde_json::to_string(text).unwrap_or_else(|_| "\"\"".into()),
        Value::Number(number) => number.to_string(),
        Value::Bool(boolean) => boolean.to_string(),
        Value::Null => "null".into(),
        other => serde_json::to_string(other).unwrap_or_else(|_| "unknown".into()),
    }
}

fn push_unique(out: &mut Vec<String>, candidate: String) {
    if !out.iter().any(|existing| *existing == candidate) {
        out.push(candidate);
    }
}

fn pad(indent: usize) -> String {
    " ".repeat(indent)
}

/// A small schema used by the tests.
#[cfg(test)]
pub fn example() -> Value {
    json!({
        "type": "object",
        "properties": {
            "path": { "type": "string" },
            "encoding": { "type": "string", "enum": ["utf8", "base64"] }
        },
        "required": ["path"],
        "additionalProperties": false
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn all_definitions() -> Vec<Value> {
        let mut out = schemas::docs::definitions();
        out.extend(schemas::local::definitions());
        out.extend(schemas::history::definitions());
        out.extend(schemas::subagents::definitions());
        out.extend(schemas::cleanup::definitions());
        if let Some(list) = schemas::tools::definitions().as_array() {
            out.extend(list.iter().cloned());
        }
        out.extend(schemas::tools::browser_definitions());
        out.extend(schemas::memory::definitions());
        out.extend(schemas::workspace::definitions());
        out.extend(schemas::pictures::definitions());
        out
    }

    #[test]
    fn every_tool_has_a_path_and_the_path_maps_back() {
        for value in all_definitions() {
            let name = value["function"]["name"].as_str().unwrap();
            let path = path_for_tool(name).unwrap_or_else(|| panic!("{name} has no API path"));
            assert_eq!(
                tool_for_path(&path).as_deref(),
                Some(name),
                "{name} -> {path} did not map back"
            );
        }
    }

    #[test]
    fn each_function_keeps_the_tool_it_dispatches_to() {
        for function in functions() {
            assert_eq!(
                path_for_tool(&function.tool).as_deref(),
                Some(function.path.as_str())
            );
        }
    }

    #[test]
    fn no_path_is_both_a_function_and_a_namespace() {
        let paths = paths();
        for path in &paths {
            for other in &paths {
                assert!(
                    !other.starts_with(&format!("{path}.")),
                    "`{path}` is a function and the namespace of `{other}`"
                );
            }
        }
    }

    #[test]
    fn no_function_asks_for_a_machine_of_its_own() {
        for function in functions() {
            let properties = &function.parameters["properties"];
            assert!(
                properties.get("machine").is_none(),
                "{} still asks for a machine",
                function.path
            );
            let required = function.parameters["required"].as_array();
            assert!(
                !required
                    .map(|list| list.iter().any(|value| value == "machine"))
                    .unwrap_or(false),
                "{} still requires a machine",
                function.path
            );
        }
    }

    #[test]
    fn the_declaration_has_the_expected_shape() {
        let text = declaration();
        assert!(text.contains("declare function set_title(args:"), "{text}");
        assert!(text.contains("declare namespace progress"), "{text}");
        assert!(text.contains("function note(args"), "{text}");
        assert!(text.contains("declare namespace agents"), "{text}");
        assert!(text.contains("declare namespace chats"), "{text}");
        assert!(text.contains("declare namespace context"), "{text}");
        assert!(text.contains("declare namespace machines"), "{text}");
        assert!(text.contains("declare namespace fs"), "{text}");
        assert!(text.contains("declare namespace shell"), "{text}");
        assert!(text.contains("declare namespace cwd"), "{text}");
        assert!(text.contains("function list(args"), "{text}");
        assert!(text.contains("declare namespace browser"), "{text}");
        assert!(
            text.contains("Promise<unknown>;"),
            "everything returns a promise"
        );
        assert!(!text.contains("undefined"), "{text}");
    }

    #[test]
    fn the_declaration_is_stable_and_not_enormous() {
        let first = declaration();
        let second = declaration();
        assert_eq!(first, second);
        assert!(first.len() < 60_000, "the API is {} bytes", first.len());
    }

    #[test]
    fn an_enum_becomes_a_union_and_required_fields_lose_the_question_mark() {
        let text = type_of(&example(), 0);
        assert!(text.contains("path: string"), "{text}");
        assert!(text.contains("encoding?: \"utf8\" | \"base64\""), "{text}");
    }

    #[test]
    fn a_nested_object_indents_its_fields() {
        let schema = json!({
            "type": "object",
            "properties": {
                "questions": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": { "text": { "type": "string" } },
                        "required": ["text"]
                    }
                }
            },
            "required": ["questions"]
        });
        let text = type_of(&schema, 0);
        assert!(text.contains("questions: Array<{"), "{text}");
        assert!(text.contains("    text: string"), "{text}");
    }

    #[test]
    fn a_summary_never_closes_the_comment() {
        assert!(!summary("a */ b").contains("*/"));
    }
}


#[cfg(test)]
mod stability {
    /// A digest of the declaration, and through it of the API.
    ///
    /// This is a wire format in the only sense that matters: a model reads it in
    /// the request prefix, providers cache the request against it, and a browser
    /// instance has to produce the same bytes as a desktop or the cache is lost
    /// and the two products disagree about what exists. A deliberate change
    /// updates the number; an accidental one fails here first.
    #[test]
    fn the_declaration_does_not_change_by_accident() {
        let text = super::declaration();
        let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
        for byte in text.as_bytes() {
            hash ^= *byte as u64;
            hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
        assert_eq!(
            (text.len(), format!("{hash:016x}")),
            (25441, String::from("d08dd198b193593b")),
            "the declaration changed; if that is intended, update this digest"
        );
    }
}