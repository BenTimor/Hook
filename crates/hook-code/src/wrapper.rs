//! The wrapper: the prologue, the injected API and the user's code, on one line.
//!
//! This is the one place a script's source is assembled, and it is assembled the
//! same way for every runtime. A browser Worker receives the wrapped source and
//! only strips the types and evaluates it, which is why adding a function to the
//! API touches this file and nothing on the JavaScript side: the paths arrive
//! from `api::functions()` and the bindings are generated here.
//!
//! Two rules keep the source portable between QuickJS and a Worker:
//!
//! - `__hook_call` and `__hook_sleep` may return a value **or a promise**. The
//!   native runtime is synchronous and returns the envelope; a Worker cannot
//!   block, so it resolves the same envelope later. The prologue awaits both,
//!   and awaiting a plain value costs one microtask.
//! - the user's first line stays line 1, so a stack trace points at the line the
//!   model wrote. The prefix is long, so line-1 columns are shifted back by the
//!   caller — [`wrap`] returns the prefix length for exactly that.

use std::collections::BTreeMap;

use crate::types::{ScriptError, ScriptErrorKind};
use crate::RunRequest;

/// The prologue and the API tree, then `{code}` in its own block.
///
/// Returns the source and the number of bytes before the user's first line.
pub fn wrap(request: &RunRequest) -> Result<(String, usize), ScriptError> {
    let mut tree = ApiNode::default();
    for path in &request.functions {
        let segments: Vec<&str> = path.split('.').collect();
        if segments.is_empty()
            || segments.len() > 3
            || segments.iter().any(|segment| !is_identifier(segment))
        {
            return Err(ScriptError::new(
                ScriptErrorKind::Internal,
                format!("invalid API path: {path}"),
            ));
        }
        tree.insert(&segments, path);
    }

    let mut source = String::with_capacity(request.code.len() + 8 * 1024);
    source.push_str("(async()=>{");
    source.push_str(
        "const __raw=globalThis.__hook_call;delete globalThis.__hook_call;\
         const __out=globalThis.__hook_out;delete globalThis.__hook_out;\
         const __sleep=globalThis.__hook_sleep;delete globalThis.__hook_sleep;",
    );
    source.push_str(
        "const __fmt=(v)=>{if(typeof v==='string')return v;if(v instanceof Error)return v.stack||String(v);\
         if(typeof v==='undefined')return 'undefined';try{const s=JSON.stringify(v);\
         return s===undefined?String(v):s}catch(e){return String(v)}};\
         const __emit=(stream)=>(...args)=>{__out(stream,args.map(__fmt).join(' '))};\
         const console={log:__emit('stdout'),info:__emit('stdout'),debug:__emit('stdout'),\
         warn:__emit('stderr'),error:__emit('stderr')};",
    );
    // `async` throughout: the native runtime has the answer already and a Worker
    // is still waiting for it. One prologue serves both.
    source.push_str(
        "const __call=async(name,args)=>{let s;try{s=JSON.stringify(args===undefined?{}:args)}\
         catch(e){throw new TypeError('arguments must be JSON-serializable: '+e.message)}\
         const r=JSON.parse(await __raw(name,s));if(!r.ok){const e=new Error(r.error.message);\
         e.name=r.error.kind;e.code=r.error.code||'';e.lastCall=r.error.call||name;\
         e.hook=r.error;throw e}return r.value};\
         const __halt=(why)=>{const stopped=why==='cancelled';\
         const e=new Error(stopped?'the turn was stopped':'the execution deadline passed');\
         e.name=stopped?'cancelled':'failed';e.code=stopped?'':'timeout';e.lastCall='sleep';\
         e.hook={kind:e.name,message:e.message,code:e.code};return e};\
         const sleep=async(ms)=>{const why=await __sleep(Number(ms)||0);if(why)throw __halt(why)};",
    );
    tree.render(&mut source);
    // The user's code sits in its own block so a `const console` in the script
    // shadows ours instead of colliding with it.
    source.push('{');
    let prefix_len = source.len();
    source.push_str(&request.code);
    source.push_str("\n}})()");
    Ok((source, prefix_len))
}

#[derive(Default)]
struct ApiNode {
    children: BTreeMap<String, ApiNode>,
    leaf: bool,
}

impl ApiNode {
    fn insert(&mut self, segments: &[&str], full: &str) {
        let _ = full;
        match segments.split_first() {
            Some((head, rest)) if rest.is_empty() => {
                self.children.entry((*head).to_string()).or_default().leaf = true;
            }
            Some((head, rest)) => {
                self.children
                    .entry((*head).to_string())
                    .or_default()
                    .insert(rest, full);
            }
            None => {}
        }
    }

    fn render(&self, out: &mut String) {
        for (name, node) in &self.children {
            if node.leaf && node.children.is_empty() {
                out.push_str(&format!(
                    "const {name}=(a)=>__call({},a);",
                    json_string(name)
                ));
                continue;
            }

            out.push_str(&format!("const {name}={{}};"));
            for (child, child_node) in &node.children {
                render_member(out, name, child, child_node, name);
            }
        }
    }
}

fn render_member(out: &mut String, expr: &str, name: &str, node: &ApiNode, path: &str) {
    let full = format!("{path}.{name}");
    if node.leaf && node.children.is_empty() {
        if full == "cleanup.add" {
            // `cleanup.add({ name, fn })` takes a function, and a function does
            // not survive JSON: the binding sends the function's own source
            // instead, wrapped so the stored step calls it (`return await (fn)()`).
            // A `code` string passes through untouched, and the host receives
            // only `{ name, code, timeout }`.
            out.push_str(&format!(
                "{expr}[{}]=(a)=>{{const x=(a&&typeof a==='object')?Object.assign({{}},a):{{}};if(x.code===undefined&&typeof x.fn==='function'){{x.code='return await ('+Function.prototype.toString.call(x.fn)+')();'}}else if(x.code===undefined&&typeof x.fn==='string'){{x.code=x.fn}}delete x.fn;return __call({},x)}};",
                json_string(name),
                json_string(&full)
            ));
            return;
        }
        out.push_str(&format!(
            "{expr}[{}]=(a)=>__call({},a);",
            json_string(name),
            json_string(&full)
        ));
        return;
    }

    out.push_str(&format!("{expr}[{}]={{}};", json_string(name)));
    for (child, child_node) in &node.children {
        render_member(out, &format!("{expr}[{}]", json_string(name)), child, child_node, &full);
    }
}

fn json_string(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".into())
}

fn is_identifier(value: &str) -> bool {
    let mut chars = value.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphabetic() || first == '_' || first == '$' => {}
        _ => return false,
    }
    chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '$')
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{Cancellation, Limits};

    fn request(code: &str, functions: &[&str]) -> RunRequest {
        RunRequest {
            code: code.into(),
            functions: functions.iter().map(|name| name.to_string()).collect(),
            limits: Limits::default(),
            cancel: Cancellation::new(),
        }
    }

    #[test]
    fn renders_a_nested_api() {
        let mut tree = ApiNode::default();
        tree.insert(&["fs", "read"], "fs.read");
        tree.insert(&["workspace", "tasks", "list"], "workspace.tasks.list");
        tree.insert(&["set_title"], "set_title");
        let mut out = String::new();
        tree.render(&mut out);
        assert!(out.contains("const fs={}"), "{out}");
        assert!(out.contains("fs[\"read\"]"), "{out}");
        assert!(out.contains("workspace[\"tasks\"][\"list\"]"), "{out}");
        assert!(out.contains("const set_title="), "{out}");
    }

    #[test]
    fn cleanup_add_sends_a_function_as_its_source() {
        let (source, _) =
            wrap(&request("", &["cleanup.add", "cleanup.list"])).expect("a wrapper");
        assert!(source.contains("Object.assign({},a)"), "{source}");
        assert!(source.contains("Function.prototype.toString.call(x.fn)"), "{source}");
        assert!(source.contains("return await ("), "{source}");
        assert!(
            source.contains("cleanup[\"list\"]=(a)=>__call(\"cleanup.list\",a)"),
            "{source}"
        );
    }

    #[test]
    fn the_user_code_starts_on_line_one() {
        let (source, prefix_len) = wrap(&request("const a = 1;", &["fs.read"])).expect("a wrapper");
        assert_eq!(&source[prefix_len..], "const a = 1;\n}})()");
        assert_eq!(source.matches('\n').count(), 1, "{source}");
    }

    #[test]
    fn a_bad_path_is_an_internal_error_not_a_broken_script() {
        let error = wrap(&request("", &["fs.read; process.exit(1)"])).expect_err("a refusal");
        assert_eq!(error.kind, ScriptErrorKind::Internal);
    }

    #[test]
    fn every_binding_awaits_so_one_prologue_serves_both_runtimes() {
        let (source, _) = wrap(&request("", &["fs.read"])).expect("a wrapper");
        assert!(source.contains("const __call=async"), "{source}");
        assert!(source.contains("await __raw(name,s)"), "{source}");
        assert!(source.contains("const sleep=async"), "{source}");
        assert!(source.contains("await __sleep("), "{source}");
    }
}
