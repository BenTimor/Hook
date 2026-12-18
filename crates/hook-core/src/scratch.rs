//! A conversation's own scratch: values that outlive one script, and a folder
//! for the files one script leaves for the next.
//!
//! It is device-local and never synced, like `cwd`. A value may be a path on
//! this machine or a piece of working data too big to repeat in the
//! conversation, and neither belongs on the account: the account carries the
//! conversation, not what an agent scribbled beside it. A sub-agent is an
//! ordinary conversation, so it gets its own scratch and inherits nothing —
//! anything shared is passed in the spawn task, or through a file both sides
//! chose to read.
//!
//! The layout is `scratch/<chat id>/values.json` and `scratch/<chat id>/files/`,
//! under the product's own data folder. [`chat_dir`] is the one place that path
//! is spelled out, so the chat's own deletion (`Store::delete`) and this module
//! cannot disagree about where a conversation's scratch is.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

/// The most one value may take, serialized.
pub const MAX_VALUE_BYTES: usize = 64 * 1024;
/// The most all of a conversation's values may take together.
pub const MAX_TOTAL_BYTES: usize = 1024 * 1024;
/// The most keys one conversation may hold.
pub const MAX_KEYS: usize = 200;
/// A key is a name, not a paragraph.
const MAX_KEY_CHARS: usize = 128;

/// The folder a conversation's scratch lives in.
pub(crate) fn chat_dir(root: &Path, chat_id: &str) -> PathBuf {
    root.join("scratch").join(chat_id)
}

/// Where a conversation's working files go.
pub(crate) fn files_dir(root: &Path, chat_id: &str) -> PathBuf {
    chat_dir(root, chat_id).join("files")
}

pub struct ScratchStore {
    root: PathBuf,
    /// One lock per conversation: two scripts in one turn must not lose each
    /// other's write. Not the chat's own lock — scratch has nothing to do with
    /// the chat document and should not wait behind a sync merge.
    locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

impl ScratchStore {
    /// `root` is the product's data folder, the same one the chat store uses.
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            locks: Mutex::new(HashMap::new()),
        }
    }

    fn lock(&self, chat_id: &str) -> Arc<Mutex<()>> {
        let mut locks = self
            .locks
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        locks.entry(chat_id.to_string()).or_default().clone()
    }

    /// The conversation's own folder for working files, created on first use.
    pub fn files(&self, chat_id: &str) -> Result<PathBuf, String> {
        let dir = files_dir(&self.root, chat_id);
        std::fs::create_dir_all(&dir)
            .map_err(|error| format!("Could not create the working folder: {error}"))?;
        Ok(dir)
    }

    fn values_path(&self, chat_id: &str) -> PathBuf {
        chat_dir(&self.root, chat_id).join("values.json")
    }

    fn load(&self, chat_id: &str) -> Result<BTreeMap<String, Value>, String> {
        let path = self.values_path(chat_id);
        let raw = match std::fs::read(&path) {
            Ok(raw) => raw,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(BTreeMap::new())
            }
            Err(error) => {
                return Err(format!(
                    "Could not read this conversation's scratch: {error}"
                ))
            }
        };
        let doc: Value = serde_json::from_slice(&raw).map_err(|error| {
            format!("This conversation's scratch is not valid JSON: {error}")
        })?;
        let mut values = BTreeMap::new();
        if let Some(entries) = doc.get("values").and_then(Value::as_object) {
            for (key, value) in entries {
                values.insert(key.clone(), value.clone());
            }
        }
        Ok(values)
    }

    fn save(&self, chat_id: &str, values: &BTreeMap<String, Value>) -> Result<(), String> {
        std::fs::create_dir_all(chat_dir(&self.root, chat_id)).map_err(|error| {
            format!("Could not create this conversation's scratch: {error}")
        })?;
        let document = json!({ "values": values, "updatedAt": crate::store::now_ms() });
        let bytes = serde_json::to_vec(&document)
            .map_err(|error| format!("Could not serialize this scratch: {error}"))?;
        crate::store::write_atomic(&self.values_path(chat_id), &bytes)
            .map_err(|error| format!("Could not write this conversation's scratch: {error}"))
    }

    fn set(&self, chat_id: &str, key: &str, value: &Value) -> Result<Value, String> {
        let slot = self.lock(chat_id);
        let _held = slot.lock().unwrap_or_else(|error| error.into_inner());
        let mut values = self.load(chat_id)?;
        let bytes = value_bytes(value);
        if bytes > MAX_VALUE_BYTES {
            return Err(format!(
                "One scratch value is at most {MAX_VALUE_BYTES} bytes; that one is {bytes}. Keep large working data in the working folder (`scratch.dir()`)."
            ));
        }
        let replaced = values.get(key).map(value_bytes).unwrap_or(0);
        let total = total_bytes(&values) - replaced + bytes;
        if total > MAX_TOTAL_BYTES {
            return Err(format!(
                "This conversation's scratch is full: {MAX_TOTAL_BYTES} bytes at most, and this would make it {total}. Delete a key, or keep large working data in the working folder (`scratch.dir()`)."
            ));
        }
        if !values.contains_key(key) && values.len() >= MAX_KEYS {
            return Err(format!(
                "This conversation already holds {MAX_KEYS} scratch values, which is the most it may. Delete one to make room."
            ));
        }
        values.insert(key.to_string(), value.clone());
        self.save(chat_id, &values)?;
        Ok(json!({
            "key": key,
            "bytes": bytes,
            "keys": values.len(),
            "totalBytes": total,
            "maxTotalBytes": MAX_TOTAL_BYTES,
        }))
    }

    fn get(&self, chat_id: &str, key: &str) -> Result<Value, String> {
        let slot = self.lock(chat_id);
        let _held = slot.lock().unwrap_or_else(|error| error.into_inner());
        let values = self.load(chat_id)?;
        Ok(match values.get(key) {
            Some(value) => json!({
                "key": key,
                "found": true,
                "value": value,
                "bytes": value_bytes(value),
            }),
            None => json!({ "key": key, "found": false }),
        })
    }

    fn list(&self, chat_id: &str) -> Result<Value, String> {
        let slot = self.lock(chat_id);
        let _held = slot.lock().unwrap_or_else(|error| error.into_inner());
        let values = self.load(chat_id)?;
        let entries: Vec<Value> = values
            .iter()
            .map(|(key, value)| {
                json!({
                    "key": key,
                    "type": kind_of(value),
                    "bytes": value_bytes(value),
                })
            })
            .collect();
        Ok(json!({
            "entries": entries,
            "count": entries.len(),
            "totalBytes": total_bytes(&values),
            "dir": display(&files_dir(&self.root, chat_id)),
            "limits": {
                "maxValueBytes": MAX_VALUE_BYTES,
                "maxTotalBytes": MAX_TOTAL_BYTES,
                "maxKeys": MAX_KEYS,
            },
        }))
    }

    fn delete(&self, chat_id: &str, key: &str) -> Result<Value, String> {
        let slot = self.lock(chat_id);
        let _held = slot.lock().unwrap_or_else(|error| error.into_inner());
        let mut values = self.load(chat_id)?;
        let existed = values.remove(key).is_some();
        if existed {
            self.save(chat_id, &values)?;
        }
        Ok(json!({
            "key": key,
            "existed": existed,
            "totalBytes": total_bytes(&values),
        }))
    }

    fn clear(&self, chat_id: &str) -> Result<Value, String> {
        let slot = self.lock(chat_id);
        let _held = slot.lock().unwrap_or_else(|error| error.into_inner());
        let values = self.load(chat_id)?;
        let dir = chat_dir(&self.root, chat_id);
        if dir.exists() {
            std::fs::remove_dir_all(&dir).map_err(|error| {
                format!("Could not clear this conversation's scratch: {error}")
            })?;
        }
        Ok(json!({
            "cleared": values.len(),
            "dir": display(&files_dir(&self.root, chat_id)),
        }))
    }

    fn dir(&self, chat_id: &str) -> Result<Value, String> {
        let path = self.files(chat_id)?;
        Ok(json!({ "path": display(&path) }))
    }
}

/// One `scratch.*` call. Everything here is per conversation and on this
/// machine; nothing reaches the account.
pub fn execute(
    store: &ScratchStore,
    chat_id: &str,
    path: &str,
    args: &Value,
) -> Result<Value, String> {
    if !crate::store::is_safe_id(chat_id) {
        return Err("Invalid chat id".into());
    }
    match path {
        "scratch.set" => {
            let key = key_arg(args)?;
            let Some(value) = args.get("value") else {
                return Err("`value` is required: any JSON value to keep.".into());
            };
            store.set(chat_id, &key, value)
        }
        "scratch.get" => {
            let key = key_arg(args)?;
            store.get(chat_id, &key)
        }
        "scratch.list" => store.list(chat_id),
        "scratch.delete" => {
            let key = key_arg(args)?;
            store.delete(chat_id, &key)
        }
        "scratch.clear" => store.clear(chat_id),
        "scratch.dir" => store.dir(chat_id),
        other => Err(format!("`{other}` is not a scratch function.")),
    }
}

fn key_arg(args: &Value) -> Result<String, String> {
    let key = args
        .get("key")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim();
    if key.is_empty() {
        return Err("`key` is required: the name to store the value under.".into());
    }
    if key.chars().count() > MAX_KEY_CHARS {
        return Err(format!("A key is at most {MAX_KEY_CHARS} characters."));
    }
    if key.chars().any(char::is_control) {
        return Err("A key cannot contain control characters.".into());
    }
    Ok(key.to_string())
}

fn value_bytes(value: &Value) -> usize {
    serde_json::to_vec(value)
        .map(|bytes| bytes.len())
        .unwrap_or_default()
}

fn total_bytes(values: &BTreeMap<String, Value>) -> usize {
    values.values().map(value_bytes).sum()
}

fn kind_of(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn display(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> (TempDir, ScratchStore) {
        let dir = TempDir::new();
        let store = ScratchStore::new(dir.0.clone());
        (dir, store)
    }

    /// A folder that cleans up after itself, named after the test that made it.
    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "hook-scratch-test-{}",
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&path).expect("a temp folder");
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn a_value_survives_a_store_that_was_never_asked_for_it() {
        let (dir, store) = store();
        let answer = store
            .set("chat-1", "tasks", &json!([{ "id": 1 }, { "id": 2 }]))
            .expect("a value");
        assert_eq!(answer["keys"], 1);

        // A second store over the same folder is what a restart looks like.
        let reopened = ScratchStore::new(dir.0.clone());
        let read = reopened.get("chat-1", "tasks").expect("a read");
        assert_eq!(read["found"], true);
        assert_eq!(read["value"][1]["id"], 2);
    }

    #[test]
    fn a_missing_key_is_an_answer_not_an_error() {
        let (_dir, store) = store();
        let read = store.get("chat-1", "nothing").expect("a read");
        assert_eq!(read["found"], false);
        assert!(read.get("value").is_none());
        assert_eq!(
            store.delete("chat-1", "nothing").expect("a delete")["existed"],
            false
        );
    }

    #[test]
    fn two_conversations_do_not_see_each_other() {
        let (_dir, store) = store();
        store.set("chat-1", "key", &json!("one")).unwrap();
        store.set("chat-2", "key", &json!("two")).unwrap();
        assert_eq!(store.get("chat-1", "key").unwrap()["value"], "one");
        assert_eq!(store.get("chat-2", "key").unwrap()["value"], "two");
    }

    #[test]
    fn a_value_that_is_too_big_is_refused_before_anything_is_written() {
        let (_dir, store) = store();
        let big = "x".repeat(MAX_VALUE_BYTES);
        let error = store.set("chat-1", "big", &json!(big)).unwrap_err();
        assert!(error.contains("at most"), "{error}");
        assert_eq!(store.get("chat-1", "big").unwrap()["found"], false);
    }

    #[test]
    fn the_total_and_the_key_count_are_capped() {
        let (_dir, store) = store();
        let chunk = "x".repeat(MAX_VALUE_BYTES - 8);
        let mut written = 0;
        let error = loop {
            match store.set("chat-1", &format!("key{written}"), &json!(chunk)) {
                Ok(_) => written += 1,
                Err(error) => break error,
            }
        };
        assert!(
            error.contains("full") || error.contains("most it may"),
            "{error}"
        );
        assert!(written > 1);
        // What was accepted is still readable, so a refusal never lost data.
        assert_eq!(store.get("chat-1", "key0").unwrap()["found"], true);
    }

    #[test]
    fn clearing_empties_the_values_and_the_working_folder() {
        let (_dir, store) = store();
        store.set("chat-1", "a", &json!(1)).unwrap();
        store.set("chat-1", "b", &json!(2)).unwrap();
        let dir = store.files("chat-1").expect("a folder");
        std::fs::write(dir.join("notes.md"), "working").unwrap();

        let answer = store.clear("chat-1").expect("a clear");
        assert_eq!(answer["cleared"], 2);
        assert!(!dir.exists(), "the working folder is gone too");
        assert_eq!(store.list("chat-1").unwrap()["count"], 0);
    }

    #[test]
    fn the_working_folder_is_created_on_first_use() {
        let (_dir, store) = store();
        let answer = store.dir("chat-1").expect("a folder");
        let path = PathBuf::from(answer["path"].as_str().unwrap());
        assert!(path.is_dir());
        assert!(path.ends_with("files"));
    }

    #[test]
    fn a_key_has_to_be_a_name() {
        let (_dir, store) = store();
        let error = execute(
            &store,
            "chat-1",
            "scratch.set",
            &json!({ "key": "  ", "value": 1 }),
        )
        .unwrap_err();
        assert!(error.contains("`key` is required"), "{error}");
        let error = execute(&store, "chat-1", "scratch.set", &json!({ "key": "a" }))
            .unwrap_err();
        assert!(error.contains("`value` is required"), "{error}");
    }

    #[test]
    fn a_chat_id_that_is_not_one_is_refused() {
        let (_dir, store) = store();
        let error = execute(&store, "../escape", "scratch.list", &json!({})).unwrap_err();
        assert!(error.contains("Invalid chat id"), "{error}");
    }
}
