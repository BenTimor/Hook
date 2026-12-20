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
    let mut doc_hits: Vec<&Function> = Vec::new();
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
            doc_hits.push(function);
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
    for function in doc_hits {
        if matches.len() >= limit {
            break;
        }
        matches.push(json!({
            "path": function.path,
            "kind": "core",
            "summary": function.summary,
        }));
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
    let returns = return_notes(&function.description);
    let usage = if function.path.contains('.') {
        format!("Inside execute_code: const result = await {}({{ ... }});", function.path)
    } else {
        format!("Inside execute_code: const result = await {}();", function.path)
    };
    json!({
        "kind": "core",
        "path": function.path,
        "summary": function.summary,
        "description": function.description,
        "declaration": function_declaration(&function.path).unwrap_or_default(),
        "parameters": function.parameters,
        "returns": returns,
        "usage": usage,
        "related": related,
    })
}

fn return_notes(description: &str) -> Vec<String> {
    description
        .split(". ")
        .filter(|sentence| {
            let lower = sentence.to_ascii_lowercase();
            lower.contains("return") || lower.contains("answers with") || lower.contains("returns")
        })
        .map(|sentence| sentence.trim().trim_start_matches("Returns ").trim_end_matches('.').to_string())
        .filter(|sentence| !sentence.is_empty())
        .take(4)
        .collect()
}

fn haystack(function: &Function) -> String {
    format!(
        "{}
{}
{}",
        function.path,
        function.description,
        serde_json::to_string(&function.parameters).unwrap_or_default()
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
    fn read_gives_the_signature_and_return_notes() {
        let doc = read("fs.read").unwrap();
        assert_eq!(doc["kind"], "core");
        assert!(doc["declaration"].as_str().unwrap().contains("function read(args:"));
        assert!(doc["description"].as_str().unwrap().contains("Read a text file"));
        assert!(!doc["returns"].as_array().unwrap().is_empty(), "{doc}");
        assert!(doc["related"].as_array().unwrap().iter().any(|v| v == "fs.edit"));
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