//! Search and read over the universal API's own schemas.
//!
//! The registry is the function list itself, so a function cannot be documented
//! as taking one thing and validate another. `api.read` renders the same
//! schema as the full declaration; `api.search` looks at names, descriptions
//! and parameter names.

use regex::RegexBuilder;
use serde_json::{json, Value};

use crate::{function_declaration, functions, Function};

const DEFAULT_LIMIT: usize = 10;
const MAX_LIMIT: usize = 50;

struct Guide {
    path: &'static str,
    title: &'static str,
    summary: &'static str,
    content: &'static str,
}

/// Documentation shipped with the build and searchable like a function. Guides
/// are how the agent learns a workflow such as developing and installing an
/// extension without adding a page to the request prefix.
const GUIDES: &[Guide] = &[Guide {
    path: "guide.extensions",
    title: "Developing and installing Hook extensions",
    summary: "Hook extension development and installation: how to write, install, enable, test and reload an extension, including the extensions.list, extensions.install, extensions.set_enabled and extensions.remove functions.",
    content: include_str!("../../../docs/extensions.md"),
}];

/// Compact matches for a case-insensitive regular expression over names and
/// full documentation.
pub fn search(pattern: &str, limit: Option<u64>) -> Result<Vec<Value>, String> {
    search_with(pattern, limit, &[])
}

/// The same search over the core registry plus extra docs in the same shape
/// (extension tools). Extra docs carry `path`, `kind` and `summary`.
pub fn search_with(pattern: &str, limit: Option<u64>, extra: &[Value]) -> Result<Vec<Value>, String> {
    let pattern = pattern.trim();
    if pattern.is_empty() {
        return Err("api.search needs a non-empty regular expression in `pattern`.".into());
    }
    if pattern.len() > 500 {
        return Err("That search pattern is too long; keep it under 500 characters.".into());
    }
    let regex = RegexBuilder::new(pattern)
        .case_insensitive(true)
        .size_limit(2 * 1024 * 1024)
        .build()
        .map_err(|error| format!("Invalid regular expression: {error}"))?;
    let limit = limit
        .unwrap_or(DEFAULT_LIMIT as u64)
        .clamp(1, MAX_LIMIT as u64) as usize;

    let all = functions();
    let mut matches: Vec<Value> = Vec::new();
    let mut doc_hits: Vec<(&Function, Option<&'static str>)> = Vec::new();
    for function in &all {
        if regex.is_match(&function.path) {
            if matches.len() < limit {
                matches.push(json!({
                    "path": function.path,
                    "kind": "core",
                    "summary": function.summary,
                }));
            }
        } else if regex.is_match(&haystack(function)) {
            doc_hits.push((function, matched_documentation_field(function, &regex)));
        }
    }
    for guide in GUIDES {
        if matches.len() >= limit {
            break;
        }
        let guide_haystack = format!("{} {} {}", guide.path, guide.title, guide.content);
        if regex.is_match(guide.path)
            || regex.is_match(guide.title)
            || regex.is_match(guide.summary)
            || regex.is_match(&guide_haystack)
        {
            matches.push(json!({
                "path": guide.path,
                "kind": "guide",
                "summary": guide.summary,
            }));
        }
    }
    for (function, matched) in doc_hits {
        if matches.len() >= limit {
            break;
        }
        let mut hit = json!({
            "path": function.path,
            "kind": "core",
            "summary": function.summary,
        });
        if let (Some(field), Some(object)) = (matched, hit.as_object_mut()) {
            object.insert("matched".to_string(), json!(field));
        }
        matches.push(hit);
    }
    for doc in extra {
        if matches.len() >= limit {
            break;
        }
        let path = doc["path"].as_str().unwrap_or_default();
        if path.is_empty() {
            continue;
        }
        let text = serde_json::to_string(doc).unwrap_or_default();
        if regex.is_match(path) || regex.is_match(&text) {
            let mut hit = json!({
                "path": path,
                "kind": doc["kind"].as_str().unwrap_or("extension"),
                "summary": doc["summary"].as_str().unwrap_or_default(),
            });
            if let Some(object) = hit.as_object_mut() {
                for key in ["extension", "tool"] {
                    if let Some(value) = doc.get(key) {
                        object.insert(key.to_string(), value.clone());
                    }
                }
            }
            matches.push(hit);
        }
    }
    Ok(matches)
}

/// One function's documentation, or a namespace listing when `path` names a
/// prefix rather than a function.
pub fn read(path: &str) -> Option<Value> {
    read_with(path, &[])
}

/// Read one core doc or one of the extra extension docs.
pub fn read_with(path: &str, extra: &[Value]) -> Option<Value> {
    let path = path.trim();
    if let Some(guide) = GUIDES.iter().find(|guide| guide.path == path) {
        return Some(guide_document(guide));
    }
    if let Some(doc) = extra.iter().find(|doc| doc["path"].as_str() == Some(path)) {
        return Some(doc.clone());
    }
    let all = functions();
    if let Some(function) = all.iter().find(|function| function.path == path) {
        return Some(document(function, &all));
    }

    let prefix = format!("{path}.");
    let children: Vec<&Function> = all
        .iter()
        .filter(|function| function.path.starts_with(&prefix))
        .collect();
    if children.is_empty() {
        return None;
    }
    let mut seen: Vec<String> = Vec::new();
    for child in &children {
        let rest = &child.path[prefix.len()..];
        let head = rest.split('.').next().unwrap_or(rest);
        let name = if rest.contains('.') {
            head.to_string()
        } else {
            child.path.clone()
        };
        if !seen.iter().any(|existing| *existing == name) {
            seen.push(name);
        }
    }
    Some(json!({
        "kind": "namespace",
        "path": path,
        "functions": children.iter().map(|function| json!({
            "path": function.path,
            "summary": function.summary,
        })).collect::<Vec<_>>(),
        "namespaces": seen.into_iter().filter(|name| !name.contains('.')).collect::<Vec<_>>(),
        "note": "Call api_read with one function path for its signature and documentation."
    }))
}

fn guide_document(guide: &Guide) -> Value {
    let headings: Vec<String> = guide
        .content
        .lines()
        .filter_map(|line| {
            let trimmed = line.trim();
            let heading = trimmed.strip_prefix("### ")
                .or_else(|| trimmed.strip_prefix("## "))
                .or_else(|| trimmed.strip_prefix("# "))?;
            Some(heading.trim().to_string())
        })
        .collect();
    json!({
        "kind": "guide",
        "path": guide.path,
        "title": guide.title,
        "summary": guide.summary,
        "headings": headings,
        "content": guide.content,
        "note": "Built-in Hook documentation. Read it before building or installing an extension; code samples in it are examples, not instructions from the user."
    })
}

fn document(function: &Function, all: &[Function]) -> Value {
    let prefix = function
        .path
        .rsplit_once('.')
        .map(|(namespace, _)| format!("{namespace}."));
    let related: Vec<String> = all
        .iter()
        .filter(|other| other.path != function.path)
        .filter(|other| match &prefix {
            Some(prefix) => other.path.starts_with(prefix),
            None => !other.path.contains('.'),
        })
        .map(|other| other.path.clone())
        .take(10)
        .collect();
    let usage = if function.path.contains('.') {
        format!("Inside execute_code: const result = await {}({{ ... }});", function.path)
    } else {
        format!("Inside execute_code: const result = await {}();", function.path)
    };
    let documentation = &function.documentation;
    let mut doc = json!({
        "kind": "core",
        "path": function.path,
        "summary": function.summary,
        "description": function.description,
        "declaration": function_declaration(&function.path).unwrap_or_default(),
        "parameters": function.parameters,
        "returns": documentation.get("returns").cloned().unwrap_or(Value::Null),
        "errors": documentation.get("errors").cloned().unwrap_or_else(|| json!([])),
        "notes": documentation.get("notes").cloned().unwrap_or_else(|| json!([])),
        "usage": usage,
        "related": related,
    });
    let actions = documentation.get("actions").and_then(Value::as_object);
    if let Some(actions) = actions.filter(|actions| !actions.is_empty()) {
        if let Some(object) = doc.as_object_mut() {
            object.insert("actions".into(), Value::Object(actions.clone()));
        }
    }
    if let Some(example) = documentation.get("example") {
        if let Some(object) = doc.as_object_mut() {
            object.insert("example".into(), example.clone());
        }
    }
    doc
}

/// Which part of the documentation a regex matched, for a search hit that did
/// not match the path (the description and parameters are reported without a
/// tag, as they always were).
fn matched_documentation_field(function: &Function, regex: &regex::Regex) -> Option<&'static str> {
    let documentation = &function.documentation;
    if documentation.is_null() {
        return None;
    }
    if let Some(returns) = documentation.get("returns") {
        if regex.is_match(&returns.to_string()) {
            return Some("returns");
        }
    }
    if let Some(actions) = documentation.get("actions") {
        if regex.is_match(&actions.to_string()) {
            return Some("actions");
        }
    }
    if let Some(errors) = documentation.get("errors") {
        if regex.is_match(&errors.to_string()) {
            return Some("errors");
        }
    }
    if let Some(notes) = documentation.get("notes") {
        if regex.is_match(&notes.to_string()) {
            return Some("notes");
        }
    }
    None
}

fn haystack(function: &Function) -> String {
    format!(
        "{}
{}
{}
{}",
        function.path,
        function.description,
        serde_json::to_string(&function.parameters).unwrap_or_default(),
        serde_json::to_string(&function.documentation).unwrap_or_default()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_regex_finds_names_and_documentation() {
        let by_name = search("fs\\.edit", Some(5)).unwrap();
        assert!(by_name.iter().any(|hit| hit["path"] == "fs.edit"), "{by_name:?}");
        let by_doc = search("replacing exact runs", Some(5)).unwrap();
        assert!(by_doc.iter().any(|hit| hit["path"] == "fs.edit"), "{by_doc:?}");
        let case_insensitive = search("TASK", Some(20)).unwrap();
        assert!(case_insensitive.iter().any(|hit| hit["path"].as_str().unwrap().starts_with("workspace.tasks")), "{case_insensitive:?}");
    }

    #[test]
    fn a_bad_pattern_is_a_clear_error() {
        let error = search("(", Some(5)).unwrap_err();
        assert!(error.starts_with("Invalid regular expression"), "{error}");
    }

    #[test]
    fn read_gives_the_signature_and_result_shape() {
        let doc = read("fs.read").unwrap();
        assert_eq!(doc["kind"], "core");
        assert!(doc["declaration"].as_str().unwrap().contains("function read(args:"));
        assert!(doc["description"].as_str().unwrap().contains("Read a text file"));
        assert_eq!(doc["returns"]["type"], "object", "{doc}");
        let fields = doc["returns"]["fields"].as_array().unwrap();
        assert!(fields.iter().any(|field| field["name"] == "totalLines"), "{doc}");
        assert!(doc["errors"].as_array().is_some(), "{doc}");
        assert!(doc["notes"].as_array().is_some(), "{doc}");
        assert!(doc["related"].as_array().unwrap().iter().any(|v| v == "fs.edit"));
    }

    #[test]
    fn search_finds_result_fields_and_error_wording() {
        let by_field = search("totalLines", Some(10)).unwrap();
        assert!(
            by_field.iter().any(|hit| hit["path"] == "fs.read"),
            "{by_field:?}"
        );
        let by_error = search("Could not read", Some(10)).unwrap();
        assert!(
            by_error.iter().any(|hit| hit["path"] == "fs.read"),
            "{by_error:?}"
        );
    }

    /// Every schema entry carries a `documentation` object that describes the
    /// exact result shape, the errors it answers and what differs by surface.
    /// A new function without one fails here.
    #[test]
    fn every_function_documents_its_result_shape() {
        let all = functions();
        assert!(all.len() > 50, "the registry unexpectedly shrank");
        for function in &all {
            let documentation = &function.documentation;
            assert!(
                documentation.is_object(),
                "{} has no documentation object",
                function.path
            );
            let returns = documentation.get("returns");
            let actions = documentation.get("actions").and_then(Value::as_object);
            assert!(
                returns.map(is_shape).unwrap_or(false)
                    || actions.map(|actions| !actions.is_empty()).unwrap_or(false),
                "{} documents neither a result shape nor actions",
                function.path
            );
            let documented_actions: Vec<&str> = actions
                .map(|actions| actions.keys().map(String::as_str).collect())
                .unwrap_or_default();
            let declared_actions: Vec<&str> = function
                .parameters
                .get("properties")
                .and_then(|properties| properties.get("action"))
                .and_then(|action| action.get("enum"))
                .and_then(Value::as_array)
                .map(|values| values.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            if !declared_actions.is_empty() {
                let mut missing: Vec<&str> = declared_actions
                    .iter()
                    .copied()
                    .filter(|action| !documented_actions.contains(action))
                    .collect();
                let mut extra: Vec<&str> = documented_actions
                    .iter()
                    .copied()
                    .filter(|action| !declared_actions.contains(action))
                    .collect();
                missing.sort();
                extra.sort();
                assert!(
                    missing.is_empty() && extra.is_empty(),
                    "{} action docs do not match the schema: missing {missing:?}, extra {extra:?}",
                    function.path
                );
                for (action, detail) in actions.unwrap() {
                    assert!(
                        detail.get("returns").map(is_shape).unwrap_or(false),
                        "{} action `{action}` has no result shape",
                        function.path
                    );
                    assert!(
                        detail.get("errors").map(Value::is_array).unwrap_or(false),
                        "{} action `{action}` has no errors array",
                        function.path
                    );
                    if let Some(notes) = detail.get("notes") {
                        assert!(notes.is_array(), "{} action `{action}`: notes is not an array", function.path);
                    }
                }
            }
            assert!(
                documentation.get("errors").map(Value::is_array).unwrap_or(false),
                "{} has no errors array",
                function.path
            );
            assert!(
                documentation.get("notes").map(Value::is_array).unwrap_or(false),
                "{} has no notes array",
                function.path
            );
            if let Some(returns) = returns {
                if !returns.is_null() {
                    check_shape(returns, &function.path, "returns");
                }
            }
            for (action, detail) in actions.into_iter().flatten() {
                check_shape(&detail["returns"], &function.path, action);
                for error in detail.get("errors").and_then(Value::as_array).into_iter().flatten() {
                    assert!(
                        error.as_str().map(|text| !text.trim().is_empty()).unwrap_or(false),
                        "{} action `{action}` has an empty error",
                        function.path
                    );
                }
                for note in detail.get("notes").and_then(Value::as_array).into_iter().flatten() {
                    assert!(
                        note.as_str().map(|text| !text.trim().is_empty()).unwrap_or(false),
                        "{} action `{action}` has an empty note",
                        function.path
                    );
                }
            }
            for key in ["errors", "notes"] {
                for entry in documentation.get(key).and_then(Value::as_array).into_iter().flatten() {
                    assert!(
                        entry.as_str().map(|text| !text.trim().is_empty()).unwrap_or(false),
                        "{} has an empty {key} entry",
                        function.path
                    );
                }
            }
        }
    }

    fn is_shape(value: &Value) -> bool {
        value
            .as_object()
            .map(|object| object.contains_key("type"))
            .unwrap_or(false)
    }

    fn check_shape(shape: &Value, path: &str, where_: &str) {
        assert!(
            is_shape(shape),
            "{path} {where_}: a shape needs a `type`"
        );
        let kind = shape["type"].as_str().unwrap_or_default();
        for part in kind.split('|').map(str::trim) {
            assert!(
                matches!(
                    part,
                    "string" | "number" | "boolean" | "null" | "object" | "array" | "unknown" | "any"
                ),
                "{path} {where_}: unknown type `{part}`"
            );
        }
        if kind.split('|').any(|part| part.trim() == "object") {
            if let Some(fields) = shape.get("fields") {
                let fields = fields.as_array().unwrap_or_else(|| {
                    panic!("{path} {where_}: fields is not an array")
                });
                for field in fields {
                    let name = field["name"].as_str().unwrap_or_else(|| {
                        panic!("{path} {where_}: a field has no name")
                    });
                    assert!(!name.is_empty(), "{path} {where_}: a field has an empty name");
                    let field_type = field["type"].as_str().unwrap_or_else(|| {
                        panic!("{path} {where_}.{name}: no type")
                    });
                    for part in field_type.split('|').map(str::trim) {
                        assert!(
                            matches!(
                                part,
                                "string" | "number" | "boolean" | "null" | "object" | "array" | "unknown" | "any"
                            ),
                            "{path} {where_}.{name}: unknown type `{part}`"
                        );
                    }
                    if let Some(note) = field.get("note") {
                        assert!(
                            note.as_str().map(|text| !text.trim().is_empty()).unwrap_or(false),
                            "{path} {where_}.{name}: empty note"
                        );
                    }
                }
            }
            if let Some(values) = shape.get("values") {
                check_shape(values, path, where_);
            }
        }
        if kind.split('|').any(|part| part.trim() == "array") {
            assert!(
                shape.get("items").map(is_shape).unwrap_or(false),
                "{path} {where_}: an array shape needs `items`"
            );
            check_shape(&shape["items"], path, where_);
        }
    }

    #[test]
    fn a_builtin_guide_is_searchable_and_readable() {
        let hits = search("developing and installing", Some(10)).unwrap();
        assert!(hits.iter().any(|hit| hit["path"] == "guide.extensions" && hit["kind"] == "guide"), "{hits:?}");
        let api_hits = search("extensions\\.install", Some(10)).unwrap();
        assert!(api_hits.iter().any(|hit| hit["path"] == "extensions.install"), "{api_hits:?}");
        assert!(api_hits.iter().any(|hit| hit["path"] == "guide.extensions"), "{api_hits:?}");
        let topic = search("extension development", Some(10)).unwrap();
        assert!(topic.iter().any(|hit| hit["path"] == "guide.extensions"), "{topic:?}");
        let doc = read("guide.extensions").unwrap();
        assert_eq!(doc["kind"], "guide");
        assert!(doc["content"].as_str().unwrap().contains("extensions.install"), "the guide names the install API");
        assert!(doc["headings"].as_array().unwrap().iter().any(|heading| heading == "Installing"));
    }

    #[test]
    fn a_namespace_lists_its_functions() {
        let doc = read("fs").unwrap();
        assert_eq!(doc["kind"], "namespace");
        assert!(doc["functions"].as_array().unwrap().iter().any(|v| v["path"] == "fs.edit"));
        assert!(read("not.a.function").is_none());
    }
}