//! Installed extensions: manifests, sandboxed runtimes, tools, hooks and storage.
//!
//! Extensions are ordinary code and therefore a security decision: installing
//! one is trusting it. They still run in Hook's own QuickJS sandbox with no
//! ambient filesystem, network or process access. Every host call crosses one
//! bridge and is checked against the permissions the manifest declared. "full"
//! grants everything, including shell; Settings says so plainly.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rquickjs::{CaughtError, Context, Ctx, Function, Promise, Runtime, Value as JsValue};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::state::AppState;

const MANIFEST: &str = "hook-extension.json";
const STATE_FILE: &str = "extensions.json";
const TOOL_TIMEOUT: Duration = Duration::from_secs(600);
const HOOK_TIMEOUT: Duration = Duration::from_secs(15);
const START_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_entry")]
    pub entry: String,
    #[serde(default)]
    pub settings: Option<Value>,
    #[serde(default)]
    pub permissions: Vec<String>,
    #[serde(default)]
    pub hook: Option<String>,
}

fn default_entry() -> String {
    "index.js".into()
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct ToolRegistration {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub input: Value,
    #[serde(default)]
    pub docs: String,
    #[serde(default)]
    pub returns: String,
    #[serde(default)]
    pub examples: Value,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct CommandRegistration {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub usage: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct Registration {
    #[serde(default)]
    pub tools: Vec<ToolRegistration>,
    #[serde(default)]
    pub commands: Vec<CommandRegistration>,
    #[serde(default)]
    pub hooks: Vec<String>,
    #[serde(default)]
    pub settings_schema: Option<Value>,
    #[serde(default)]
    pub status: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
struct Persisted {
    #[serde(default)]
    enabled: BTreeMap<String, bool>,
    #[serde(default)]
    settings: BTreeMap<String, BTreeMap<String, Value>>,
    #[serde(default)]
    storage: BTreeMap<String, BTreeMap<String, Value>>,
    #[serde(default)]
    status: BTreeMap<String, String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionView {
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    pub enabled: bool,
    pub permissions: Vec<String>,
    pub tools: Vec<Value>,
    pub commands: Vec<Value>,
    pub hooks: Vec<String>,
    pub settings_schema: Option<Value>,
    pub settings: Value,
    pub status: Option<String>,
    pub error: Option<String>,
    pub warnings: Vec<String>,
    /// Where Hook keeps the installed copy on this computer.
    pub directory: String,
}

struct Inner {
    installed: BTreeMap<String, Manifest>,
    runtimes: HashMap<String, Arc<Loaded>>,
    errors: HashMap<String, String>,
}

struct Loaded {
    manifest: Manifest,
    handle: RuntimeHandle,
    registration: Registration,
}

struct RuntimeHandle {
    tx: Sender<Command>,
    context: Arc<Mutex<CallContext>>,
}

impl Drop for RuntimeHandle {
    fn drop(&mut self) {
        let _ = self.tx.send(Command::Shutdown);
    }
}

enum Command {
    Invoke {
        kind: String,
        name: String,
        payload: String,
        timeout_ms: u64,
        reply: Sender<Result<Value, String>>,
    },
    Shutdown,
}

#[derive(Clone, Default)]
struct CallContext {
    chat_id: String,
    user_initiated: bool,
}

struct Bridge {
    state: Arc<Mutex<Option<Weak<AppState>>>>,
    persisted: Arc<Mutex<Persisted>>,
    state_path: PathBuf,
    extension_id: String,
    permissions: Vec<String>,
    context: Arc<Mutex<CallContext>>,
}

pub struct ExtensionManager {
    data_dir: PathBuf,
    state_path: PathBuf,
    persisted: Arc<Mutex<Persisted>>,
    inner: Mutex<Inner>,
    state: Arc<Mutex<Option<Weak<AppState>>>>,
}

pub(crate) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn extensions_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("extensions")
}

impl ExtensionManager {
    pub fn new(data_dir: &Path) -> Self {
        let root = extensions_dir(data_dir);
        let _ = fs::create_dir_all(&root);
        let state_path = data_dir.join(STATE_FILE);
        let persisted = fs::read(&state_path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Persisted>(&bytes).ok())
            .unwrap_or_default();
        let mut installed = BTreeMap::new();
        if let Ok(entries) = fs::read_dir(&root) {
            for entry in entries.flatten() {
                let path = entry.path();
                if !path.is_dir() {
                    continue;
                }
                if path.file_name().and_then(|name| name.to_str()).is_some_and(|name| name.starts_with('.')) {
                    continue;
                }
                match read_manifest(&path) {
                    Ok(manifest) => {
                        installed.insert(manifest.id.clone(), manifest);
                    }
                    Err(error) => eprintln!("hook: skipped extension folder {}: {error}", path.display()),
                }
            }
        }
        Self {
            data_dir: data_dir.to_path_buf(),
            state_path,
            persisted: Arc::new(Mutex::new(persisted)),
            inner: Mutex::new(Inner {
                installed,
                runtimes: HashMap::new(),
                errors: HashMap::new(),
            }),
            state: Arc::new(Mutex::new(None)),
        }
    }

    pub fn attach(&self, state: Arc<AppState>) {
        *lock(&self.state) = Some(Arc::downgrade(&state));
    }

    fn is_enabled(&self, id: &str) -> bool {
        lock(&self.persisted).enabled.get(id).copied().unwrap_or(false)
    }

    fn save(&self) {
        let persisted = lock(&self.persisted).clone();
        if let Ok(bytes) = serde_json::to_vec_pretty(&persisted) {
            let _ = write_atomic(&self.state_path, &bytes);
        }
    }

    pub fn reload_enabled(&self) {
        {
            let mut inner = lock(&self.inner);
            inner.runtimes.clear();
            inner.errors.clear();
        }
        let installed: Vec<Manifest> = lock(&self.inner).installed.values().cloned().collect();
        for manifest in installed {
            if self.is_enabled(&manifest.id) {
                self.start_one(&manifest);
            }
        }
    }

    fn start_one(&self, manifest: &Manifest) {
        let loaded = self.build_loaded(manifest);
        let mut inner = lock(&self.inner);
        match loaded {
            Ok(loaded) => {
                inner.errors.remove(&manifest.id);
                inner.runtimes.insert(manifest.id.clone(), Arc::new(loaded));
            }
            Err(error) => {
                inner.errors.insert(manifest.id.clone(), error);
            }
        }
    }

    fn build_loaded(&self, manifest: &Manifest) -> Result<Loaded, String> {
        let dir = extensions_dir(&self.data_dir).join(&manifest.id);
        let bridge = Arc::new(Bridge {
            state: self.state.clone(),
            persisted: self.persisted.clone(),
            state_path: self.state_path.clone(),
            extension_id: manifest.id.clone(),
            permissions: manifest.permissions.clone(),
            context: Arc::new(Mutex::new(CallContext::default())),
        });
        let source = load_source(&dir, manifest)?;
        let (handle, registration) = start_thread(manifest.clone(), source, bridge)?;
        Ok(Loaded {
            manifest: manifest.clone(),
            handle,
            registration,
        })
    }

    pub fn docs(&self) -> Vec<Value> {
        let inner = lock(&self.inner);
        let mut docs = Vec::new();
        for (id, loaded) in &inner.runtimes {
            if !self.is_enabled(id) {
                continue;
            }
            for tool in &loaded.registration.tools {
                let path = format!("extensions.{id}.{}", tool.name);
                let mut description = tool.description.clone();
                if !tool.docs.trim().is_empty() {
                    if !description.is_empty() {
                        description.push_str("\n\n");
                    }
                    description.push_str(tool.docs.trim());
                }
                if !tool.returns.trim().is_empty() {
                    description.push_str("\n\nReturns: ");
                    description.push_str(tool.returns.trim());
                }
                let summary = if description.is_empty() {
                    format!("{} extension tool {}", loaded.manifest.name, tool.name)
                } else {
                    description.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(140).collect()
                };
                docs.push(json!({
                    "kind": "extension",
                    "path": path,
                    "extension": id,
                    "tool": tool.name,
                    "summary": summary,
                    "description": description,
                    "parameters": if tool.input.is_null() { json!({"type":"object"}) } else { tool.input.clone() },
                    "returns": tool.returns,
                    "examples": tool.examples,
                    "declaration": format!("extensions.call({{ extension: {:?}, tool: {:?}, input: {{ ... }} }})", id, tool.name),
                    "usage": format!("Inside execute_code: const result = await extensions.call({{ extension: {:?}, tool: {:?}, input: {{ ... }} }});", id, tool.name),
                    "extension_name": loaded.manifest.name,
                    "extension_version": loaded.manifest.version,
                }));
            }
        }
        docs
    }

    pub fn list(&self) -> Vec<ExtensionView> {
        let inner = lock(&self.inner);
        let persisted = lock(&self.persisted).clone();
        inner
            .installed
            .values()
            .map(|manifest| {
                let loaded = inner.runtimes.get(&manifest.id);
                let registration = loaded.map(|loaded| &loaded.registration);
                let tools = registration
                    .map(|registration| {
                        registration
                            .tools
                            .iter()
                            .map(|tool| {
                                json!({
                                    "name": tool.name,
                                    "label": tool.label,
                                    "description": tool.description,
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let commands = registration
                    .map(|registration| {
                        registration
                            .commands
                            .iter()
                            .map(|command| json!({
                                "name": command.name,
                                "description": command.description,
                                "usage": command.usage,
                            }))
                            .collect()
                    })
                    .unwrap_or_default();
                let hooks = registration.map(|registration| registration.hooks.clone()).unwrap_or_default();
                let settings_schema = registration
                    .and_then(|registration| registration.settings_schema.clone())
                    .or_else(|| manifest.settings.clone());
                let settings = persisted
                    .settings
                    .get(&manifest.id)
                    .map(|values| serde_json::to_value(values).unwrap_or_else(|_| json!({})))
                    .unwrap_or_else(|| json!({}));
                let mut warnings = Vec::new();
                if manifest.permissions.iter().any(|permission| permission == "full" || permission == "*") {
                    warnings.push("Full access: this extension may run shell commands and use every host function with your permissions. Installed code is a security risk; only install extensions you trust.".to_string());
                } else if manifest.permissions.iter().any(|permission| permission == "shell" || permission == "shell.run") {
                    warnings.push("Shell access: this extension may run commands on this computer with your user permissions.".to_string());
                }
                ExtensionView {
                    id: manifest.id.clone(),
                    name: if manifest.name.trim().is_empty() { manifest.id.clone() } else { manifest.name.clone() },
                    version: manifest.version.clone(),
                    description: manifest.description.clone(),
                    enabled: persisted.enabled.get(&manifest.id).copied().unwrap_or(false),
                    permissions: manifest.permissions.clone(),
                    tools,
                    commands,
                    hooks,
                    settings_schema,
                    settings,
                    status: persisted
                        .status
                        .get(&manifest.id)
                        .cloned()
                        .or_else(|| registration.and_then(|r| r.status.last().cloned())),
                    error: inner.errors.get(&manifest.id).cloned(),
                    warnings,
                    directory: extensions_dir(&self.data_dir)
                        .join(&manifest.id)
                        .to_string_lossy()
                        .to_string(),
                }
            })
            .collect()
    }

    pub fn install(&self, path: &str) -> Result<ExtensionView, String> {
        let source = PathBuf::from(path.trim());
        if path.trim().is_empty() || !source.exists() {
            return Err("That extension path does not exist.".into());
        }
        let staging_root = extensions_dir(&self.data_dir).join(format!(".install-{}", std::process::id()));
        let _ = fs::remove_dir_all(&staging_root);
        let root = if source.is_dir() {
            source.clone()
        } else if source.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("zip")) {
            fs::create_dir_all(&staging_root).map_err(|e| format!("Could not prepare the extension folder: {e}"))?;
            extract_zip(&source, &staging_root)?;
            find_manifest_root(&staging_root)?
        } else {
            return Err("Install an extension from a folder or a .zip file.".into());
        };
        let manifest = read_manifest(&root)?;
        let entry = root.join(&manifest.entry);
        if !entry.is_file() {
            return Err(format!("The extension entry {} was not found.", manifest.entry));
        }
        let destination = extensions_dir(&self.data_dir).join(&manifest.id);
        if destination.exists() {
            let _ = fs::remove_dir_all(&staging_root);
            return Err(format!("Extension {} is already installed. Remove it first to replace it.", manifest.id));
        }
        if let Err(error) = copy_dir(&root, &destination) {
            let _ = fs::remove_dir_all(&destination);
            let _ = fs::remove_dir_all(&staging_root);
            return Err(error);
        }
        let _ = fs::remove_dir_all(&staging_root);
        {
            let mut inner = lock(&self.inner);
            inner.installed.insert(manifest.id.clone(), manifest.clone());
        }
        {
            let mut persisted = lock(&self.persisted);
            persisted.enabled.insert(manifest.id.clone(), false);
        }
        self.save();
        self
            .list()
            .into_iter()
            .find(|view| view.id == manifest.id)
            .ok_or_else(|| "The extension was installed but could not be listed.".to_string())
    }

    pub fn set_enabled(&self, id: &str, enabled: bool) -> Result<(), String> {
        let manifest = {
            let mut inner = lock(&self.inner);
            let Some(manifest) = inner.installed.get(id).cloned() else {
                return Err(format!("Extension {id} is not installed."));
            };
            inner.runtimes.remove(id);
            inner.errors.remove(id);
            manifest
        };
        {
            let mut persisted = lock(&self.persisted);
            persisted.enabled.insert(id.to_string(), enabled);
        }
        self.save();
        if enabled {
            self.start_one(&manifest);
            let error = lock(&self.inner).errors.get(id).cloned();
            if let Some(error) = error {
                return Err(error);
            }
        }
        Ok(())
    }

    pub fn remove(&self, id: &str) -> Result<(), String> {
        {
            let mut inner = lock(&self.inner);
            if inner.installed.remove(id).is_none() {
                return Err(format!("Extension {id} is not installed."));
            }
            inner.runtimes.remove(id);
            inner.errors.remove(id);
        }
        let dir = extensions_dir(&self.data_dir).join(id);
        let _ = fs::remove_dir_all(&dir);
        {
            let mut persisted = lock(&self.persisted);
            persisted.enabled.remove(id);
            persisted.settings.remove(id);
            persisted.storage.remove(id);
            persisted.status.remove(id);
        }
        self.save();
        Ok(())
    }

    pub fn set_setting(&self, id: &str, key: &str, value: Value) -> Result<(), String> {
        if !lock(&self.inner).installed.contains_key(id) {
            return Err(format!("Extension {id} is not installed."));
        }
        {
            let mut persisted = lock(&self.persisted);
            persisted
                .settings
                .entry(id.to_string())
                .or_default()
                .insert(key.to_string(), value);
        }
        self.save();
        Ok(())
    }

    pub fn commands(&self) -> Vec<(String, CommandRegistration)> {
        let inner = lock(&self.inner);
        let mut out = Vec::new();
        for (id, loaded) in &inner.runtimes {
            if !self.is_enabled(id) {
                continue;
            }
            for command in &loaded.registration.commands {
                out.push((id.clone(), command.clone()));
            }
        }
        out
    }

    pub fn run_command(&self, extension: &str, name: &str, args: &str, chat_id: &str) -> Result<Value, String> {
        let loaded = self.loaded(extension)?;
        if !loaded.registration.commands.iter().any(|command| command.name == name) {
            return Err(format!("Extension {extension} has no command {name}."));
        }
        loaded.handle.set_context(chat_id, true);
        loaded.handle.invoke(
            "command",
            name,
            json!({ "args": args, "chatId": chat_id }),
            Duration::from_secs(120),
        )
    }

    fn loaded(&self, id: &str) -> Result<Arc<Loaded>, String> {
        if !self.is_enabled(id) {
            return Err(format!("Extension {id} is not enabled."));
        }
        lock(&self.inner)
            .runtimes
            .get(id)
            .cloned()
            .ok_or_else(|| {
                lock(&self.inner)
                    .errors
                    .get(id)
                    .cloned()
                    .unwrap_or_else(|| format!("Extension {id} is not running."))
            })
    }

    pub fn call_tool(
        &self,
        extension: &str,
        tool: &str,
        input: &Value,
        chat_id: &str,
        user_initiated: bool,
    ) -> Result<Value, String> {
        let loaded = self.loaded(extension)?;
        if !loaded.registration.tools.iter().any(|registered| registered.name == tool) {
            return Err(format!(
                "Extension {extension} has no tool {tool}. Search the API with api.search for available tools."
            ));
        }
        loaded.handle.set_context(chat_id, user_initiated);
        loaded.handle.invoke(
            "tool",
            tool,
            json!({ "input": if input.is_null() { json!({}) } else { input.clone() }, "chatId": chat_id }),
            TOOL_TIMEOUT,
        )
    }

    pub fn run_tool_before(&self, path: &str, args: &Value, chat_id: &str, user_initiated: bool) -> Result<Value, String> {
        let loaded: Vec<Arc<Loaded>> = {
            let inner = lock(&self.inner);
            inner
                .runtimes
                .iter()
                .filter(|(id, loaded)| self.is_enabled(id) && loaded.registration.hooks.iter().any(|h| h == "tool.before"))
                .map(|(_, loaded)| loaded.clone())
                .collect()
        };
        let mut current = args.clone();
        for extension in loaded {
            extension.handle.set_context(chat_id, user_initiated);
            let event = json!({ "tool": path, "args": current, "chatId": chat_id });
            match extension.handle.invoke("hook", "tool.before", event, HOOK_TIMEOUT) {
                Ok(value) => {
                    if value.get("block").and_then(Value::as_bool) == Some(true) {
                        let reason = value
                            .get("reason")
                            .and_then(Value::as_str)
                            .unwrap_or("Blocked by an extension");
                        return Err(reason.to_string());
                    }
                    if let Some(next) = value.get("args").or_else(|| value.get("input")) {
                        if next.is_object() {
                            current = next.clone();
                        }
                    }
                }
                Err(error) => {
                    eprintln!("hook: extension {} tool.before failed: {error}", extension.manifest.id);
                }
            }
        }
        Ok(current)
    }

    pub fn run_tool_after(
        &self,
        path: &str,
        args: &Value,
        result: Result<Value, String>,
        chat_id: &str,
        user_initiated: bool,
    ) -> Result<Value, String> {
        let loaded: Vec<Arc<Loaded>> = {
            let inner = lock(&self.inner);
            inner
                .runtimes
                .iter()
                .filter(|(id, loaded)| self.is_enabled(id) && loaded.registration.hooks.iter().any(|h| h == "tool.after"))
                .map(|(_, loaded)| loaded.clone())
                .collect()
        };
        let mut current = result;
        for extension in loaded {
            extension.handle.set_context(chat_id, user_initiated);
            let (result_json, error_json) = match &current {
                Ok(value) => (value.clone(), Value::Null),
                Err(error) => (Value::Null, Value::String(error.clone())),
            };
            let event = json!({
                "tool": path,
                "args": args,
                "result": result_json,
                "error": error_json,
                "chatId": chat_id,
            });
            match extension.handle.invoke("hook", "tool.after", event, HOOK_TIMEOUT) {
                Ok(value) => {
                    if let Some(next) = value.get("result") {
                        if !next.is_null() {
                            current = Ok(next.clone());
                        }
                    }
                    if let Some(error) = value.get("error").and_then(Value::as_str) {
                        if !error.is_empty() {
                            current = Err(error.to_string());
                        }
                    }
                }
                Err(error) => {
                    eprintln!("hook: extension {} tool.after failed: {error}", extension.manifest.id);
                }
            }
        }
        current
    }

    pub fn emit(&self, event_name: &str, payload: Value, chat_id: &str) {
        let loaded: Vec<Arc<Loaded>> = {
            let inner = lock(&self.inner);
            inner
                .runtimes
                .iter()
                .filter(|(id, loaded)| self.is_enabled(id) && loaded.registration.hooks.iter().any(|h| h == event_name))
                .map(|(_, loaded)| loaded.clone())
                .collect()
        };
        for extension in loaded {
            extension.handle.set_context(chat_id, true);
            if let Err(error) = extension.handle.invoke("hook", event_name, payload.clone(), HOOK_TIMEOUT) {
                eprintln!("hook: extension {} {event_name} failed: {error}", extension.manifest.id);
            }
        }
    }
}

impl RuntimeHandle {
    fn set_context(&self, chat_id: &str, user_initiated: bool) {
        let mut context = lock(&self.context);
        context.chat_id = chat_id.to_string();
        context.user_initiated = user_initiated;
    }

    fn invoke(&self, kind: &str, name: &str, payload: Value, timeout: Duration) -> Result<Value, String> {
        let (reply, response) = mpsc::channel();
        self.tx
            .send(Command::Invoke {
                kind: kind.to_string(),
                name: name.to_string(),
                payload: payload.to_string(),
                timeout_ms: timeout.as_millis().min(u64::MAX as u128) as u64,
                reply,
            })
            .map_err(|_| "The extension runtime is not running.".to_string())?;
        response
            .recv_timeout(timeout + Duration::from_secs(5))
            .map_err(|_| "The extension did not answer in time.".to_string())?
    }
}

impl Bridge {
    fn call(&self, path: &str, args: &Value) -> Result<Value, String> {
        if path.starts_with("extension.") {
            return self.internal(path, args);
        }
        if !permission_allowed(&self.permissions, path) {
            return Err(format!(
                "Permission denied: extension {} did not declare access to {path}. Add it to the manifest permissions (or full) and reload.",
                self.extension_id
            ));
        }
        if path == "api.search" || path == "api.read" {
            let state = self.current_state()?;
            return if path == "api.search" {
                api_search(&state, args)
            } else {
                api_read(&state, args)
            };
        }
        if path == "extensions.call" {
            let state = self.current_state()?;
            let extension = args.get("extension").and_then(Value::as_str).unwrap_or_default();
            let tool = args.get("tool").and_then(Value::as_str).unwrap_or_default();
            let input = args.get("input").cloned().unwrap_or_else(|| json!({}));
            let context = lock(&self.context);
            return state.extensions.call_tool(extension, tool, &input, &context.chat_id, context.user_initiated);
        }
        let state = self.current_state()?;
        let context = lock(&self.context);
        host_call(&state, &context.chat_id, context.user_initiated, path, args)
    }

    fn current_state(&self) -> Result<Arc<AppState>, String> {
        self.state
            .lock()
            .ok()
            .and_then(|slot| slot.as_ref().and_then(Weak::upgrade))
            .ok_or_else(|| "Hook is not ready yet.".to_string())
    }

    fn internal(&self, path: &str, args: &Value) -> Result<Value, String> {
        let id = &self.extension_id;
        match path {
            "extension.storage.get" => {
                let key = args.get("key").and_then(Value::as_str).unwrap_or_default();
                Ok(lock(&self.persisted)
                    .storage
                    .get(id)
                    .and_then(|values| values.get(key))
                    .cloned()
                    .unwrap_or(Value::Null))
            }
            "extension.storage.set" => {
                let key = args.get("key").and_then(Value::as_str).unwrap_or_default().to_string();
                if key.is_empty() {
                    return Err("storage.set needs a key.".into());
                }
                let value = args.get("value").cloned().unwrap_or(Value::Null);
                lock(&self.persisted)
                    .storage
                    .entry(id.clone())
                    .or_default()
                    .insert(key, value);
                save_persisted(&self.state_path, &self.persisted);
                Ok(json!(true))
            }
            "extension.storage.delete" => {
                let key = args.get("key").and_then(Value::as_str).unwrap_or_default();
                let existed = lock(&self.persisted)
                    .storage
                    .get_mut(id)
                    .and_then(|values| values.remove(key))
                    .is_some();
                save_persisted(&self.state_path, &self.persisted);
                Ok(json!(existed))
            }
            "extension.storage.list" => {
                let values = lock(&self.persisted).storage.get(id).cloned().unwrap_or_default();
                Ok(serde_json::to_value(values).unwrap_or_else(|_| json!({})))
            }
            "extension.settings.get" => {
                let key = args.get("key").and_then(Value::as_str).unwrap_or_default();
                Ok(lock(&self.persisted)
                    .settings
                    .get(id)
                    .and_then(|values| values.get(key))
                    .cloned()
                    .unwrap_or(Value::Null))
            }
            "extension.settings.all" => {
                let values = lock(&self.persisted).settings.get(id).cloned().unwrap_or_default();
                Ok(serde_json::to_value(values).unwrap_or_else(|_| json!({})))
            }
            "extension.settings.set" => {
                let key = args.get("key").and_then(Value::as_str).unwrap_or_default().to_string();
                let value = args.get("value").cloned().unwrap_or(Value::Null);
                lock(&self.persisted)
                    .settings
                    .entry(id.clone())
                    .or_default()
                    .insert(key, value);
                save_persisted(&self.state_path, &self.persisted);
                Ok(json!(true))
            }
            "extension.status.set" => {
                let text = args.get("text").and_then(Value::as_str).unwrap_or_default().trim();
                if !text.is_empty() {
                    lock(&self.persisted).status.insert(id.clone(), text.chars().take(160).collect());
                    save_persisted(&self.state_path, &self.persisted);
                }
                Ok(json!(true))
            }
            other => Err(format!("{other} is not an extension host function.")),
        }
    }
}

fn save_persisted(path: &Path, persisted: &Arc<Mutex<Persisted>>) {
    let copy = lock(persisted).clone();
    if let Ok(bytes) = serde_json::to_vec_pretty(&copy) {
        let _ = write_atomic(path, &bytes);
    }
}

fn permission_allowed(permissions: &[String], path: &str) -> bool {
    if permissions.iter().any(|permission| permission == "full" || permission == "*") {
        return true;
    }
    if path.starts_with("api.") {
        return true;
    }
    let namespace = path.split('.').next().unwrap_or(path);
    if permissions.iter().any(|permission| permission == path || permission == namespace) {
        return true;
    }
    let has = |permission: &str| permissions.iter().any(|item| item == permission);
    if path.starts_with("fs.") {
        if ["fs", "filesystem", "files"].iter().any(|alias| has(alias)) {
            return true;
        }
        let read_only = matches!(path, "fs.read" | "fs.list" | "fs.stat" | "fs.search");
        let writes = matches!(path, "fs.write" | "fs.edit" | "fs.mkdir" | "fs.remove" | "fs.rename");
        return (read_only && has("fs.read")) || (writes && has("fs.write"));
    }
    if path == "cwd.get" && (has("fs") || has("fs.read") || has("filesystem")) {
        return true;
    }
    if path == "cwd.set" && (has("fs") || has("fs.write") || has("filesystem")) {
        return true;
    }
    if path == "shell.run" {
        return has("shell") || has("shell.run");
    }
    false
}

fn host_call(
    state: &Arc<AppState>,
    chat_id: &str,
    user_initiated: bool,
    path: &str,
    args: &Value,
) -> Result<Value, String> {
    if crate::local_tools::handles(path) {
        if !state.capabilities.projects {
            return Err("This machine has no project folder. Run this script on a computer.".into());
        }
        let cancel = hook_code::Cancellation::new();
        return crate::local_tools::execute(state, chat_id, path, args, &cancel, None);
    }
    if path == "progress.note" {
        let text = args.get("text").and_then(Value::as_str).unwrap_or_default().trim();
        if text.is_empty() {
            return Err("progress.note needs text.".into());
        }
        crate::turn::emit(
            state,
            chat_id,
            crate::turn::StreamEvent::Note {
                text: Some(text.chars().take(160).collect()),
            },
        );
        return Ok(json!({ "note": text }));
    }
    if path == "context.compact"
        || path == "set_title"
        || path == "ask"
        || path == "extensions.list"
        || path == "extensions.install"
        || path == "extensions.set_enabled"
        || path == "extensions.remove"
    {
        return Err(format!(
            "{path} is a model-level function and is not available inside extension host calls."
        ));
    }
    let Some(tool) = crate::api::tool_for_path(path) else {
        return Err(format!("{path} is not part of this build's API."));
    };
    let record = crate::store::ToolCallRecord {
        id: "extension".into(),
        name: tool,
        arguments: serde_json::to_string(args).unwrap_or_else(|_| "{}".into()),
    };
    let cancel = crate::provider::CancelToken::new();
    let state_for_call = state.clone();
    let chat_id = chat_id.to_string();
    let outcome = crate::rt::handle().block_on(async move {
        crate::turn::run_tool(&state_for_call, &chat_id, &record, user_initiated, &cancel, None).await
    });
    let value = serde_json::from_str::<Value>(&outcome.text).unwrap_or_else(|_| Value::String(outcome.text));
    if let Some(error) = value.get("error").and_then(Value::as_str) {
        return Err(error.to_string());
    }
    Ok(value)
}

pub fn api_search(state: &AppState, args: &Value) -> Result<Value, String> {
    let pattern = args.get("pattern").and_then(Value::as_str).unwrap_or_default();
    let limit = args.get("limit").and_then(Value::as_u64);
    let extra = state.extensions.docs();
    let matches = crate::api::docs::search_with(pattern, limit, &extra)?;
    Ok(json!({
        "pattern": pattern,
        "matches": matches,
        "note": if matches.is_empty() {
            "No function matched. Try a broader regular expression, or api.read on a namespace such as fs."
        } else {
            "Call api.read with one match's path for its signature and full documentation before using it."
        }
    }))
}

pub fn api_read(state: &AppState, args: &Value) -> Result<Value, String> {
    let path = args.get("path").and_then(Value::as_str).unwrap_or_default().trim();
    if path.is_empty() {
        return Err("api.read needs a path, for example fs.edit.".into());
    }
    let extra = state.extensions.docs();
    if let Some(doc) = crate::api::docs::read_with(path, &extra) {
        return Ok(doc);
    }
    let mut namespaces: Vec<String> = extra
        .iter()
        .filter_map(|doc| doc["path"].as_str())
        .filter(|candidate| candidate.starts_with(&format!("{path}.")))
        .map(str::to_string)
        .collect();
    namespaces.truncate(50);
    if !namespaces.is_empty() {
        return Ok(json!({
            "kind": "namespace",
            "path": path,
            "functions": namespaces,
            "note": "Call api_read with one function path for its signature and documentation."
        }));
    }
    Err(format!(
        "No function or namespace named {path} exists. Call api.search with a regular expression to find the right path."
    ))
}

fn read_manifest(dir: &Path) -> Result<Manifest, String> {
    let path = dir.join(MANIFEST);
    let bytes = fs::read(&path).map_err(|e| format!("Could not read {}: {e}", path.display()))?;
    let manifest: Manifest = serde_json::from_slice(&bytes).map_err(|e| format!("The extension manifest is not valid JSON: {e}"))?;
    let id = manifest.id.trim();
    if id.is_empty() || id.len() > 100 || id == "." || id == ".." || !id.chars().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_')) {
        return Err("The extension manifest needs an id of letters, digits, dots, dashes or underscores (at most 100 characters).".into());
    }
    if id.starts_with('.') || id.contains("..") {
        return Err("The extension id may not start with a dot or contain ..".into());
    }
    let entry = manifest.entry.trim();
    if entry.is_empty() || Path::new(entry).is_absolute() || entry.split(['/', '\\']).any(|part| part == "..") {
        return Err("The extension entry must be a relative path inside the extension folder.".into());
    }
    Ok(manifest)
}

fn find_manifest_root(dir: &Path) -> Result<PathBuf, String> {
    if dir.join(MANIFEST).is_file() {
        return Ok(dir.to_path_buf());
    }
    let mut found = None;
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() && path.join(MANIFEST).is_file() {
                if found.is_some() {
                    return Err("The archive contains more than one extension manifest.".into());
                }
                found = Some(path);
            }
        }
    }
    found.ok_or_else(|| format!("No {MANIFEST} found in the folder or archive."))
}

fn load_source(dir: &Path, manifest: &Manifest) -> Result<String, String> {
    let path = dir.join(&manifest.entry);
    let bytes = fs::read(&path).map_err(|e| format!("Could not read {}: {e}", path.display()))?;
    String::from_utf8(bytes).map_err(|_| format!("{} is not UTF-8 JavaScript.", path.display()))
}

fn extract_zip(path: &Path, destination: &Path) -> Result<(), String> {
    let file = fs::File::open(path).map_err(|e| format!("Could not open the archive: {e}"))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("That is not a readable .zip archive: {e}"))?;
    for index in 0..archive.len() {
        let mut item = archive.by_index(index).map_err(|e| format!("Could not read the archive: {e}"))?;
        let Some(name) = item.enclosed_name().map(|path| path.to_path_buf()) else {
            return Err("The archive contains a path that tries to leave the extension folder.".into());
        };
        let target = destination.join(name);
        if item.is_dir() {
            fs::create_dir_all(&target).map_err(|e| format!("Could not create {}: {e}", target.display()))?;
        } else {
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|e| format!("Could not create {}: {e}", parent.display()))?;
            }
            let mut out = fs::File::create(&target).map_err(|e| format!("Could not write {}: {e}", target.display()))?;
            std::io::copy(&mut item, &mut out).map_err(|e| format!("Could not extract the archive: {e}"))?;
        }
    }
    Ok(())
}

fn copy_dir(from: &Path, to: &Path) -> Result<(), String> {
    fs::create_dir_all(to).map_err(|e| format!("Could not create {}: {e}", to.display()))?;
    let entries = fs::read_dir(from).map_err(|e| format!("Could not read {}: {e}", from.display()))?;
    for entry in entries.flatten() {
        let source = entry.path();
        let target = to.join(entry.file_name());
        let kind = entry.file_type().map_err(|e| format!("Could not inspect {}: {e}", source.display()))?;
        if kind.is_symlink() {
            continue;
        }
        if kind.is_dir() {
            copy_dir(&source, &target)?;
        } else if kind.is_file() {
            fs::copy(&source, &target).map_err(|e| format!("Could not copy {}: {e}", source.display()))?;
        }
    }
    Ok(())
}

fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let temp = path.with_extension(format!("tmp-{}", std::process::id()));
    let mut file = fs::File::create(&temp)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    fs::rename(&temp, path)
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn start_thread(
    manifest: Manifest,
    source: String,
    bridge: Arc<Bridge>,
) -> Result<(RuntimeHandle, Registration), String> {
    let (ready_tx, ready_rx) = mpsc::channel::<Result<Registration, String>>();
    let (tx, rx) = mpsc::channel::<Command>();
    let context = bridge.context.clone();
    let label = format!("hook-ext-{}", manifest.id);
    std::thread::Builder::new()
        .name(label)
        .spawn(move || {
            run_thread(manifest, source, bridge, rx, ready_tx);
        })
        .map_err(|e| format!("Could not start the extension runtime: {e}"))?;
    let registration = match ready_rx.recv_timeout(START_TIMEOUT) {
        Ok(Ok(registration)) => registration,
        Ok(Err(error)) => return Err(error),
        Err(_) => return Err("The extension did not finish loading in time.".into()),
    };
    Ok((RuntimeHandle { tx, context }, registration))
}

fn run_thread(
    manifest: Manifest,
    source: String,
    bridge: Arc<Bridge>,
    rx: Receiver<Command>,
    ready_tx: Sender<Result<Registration, String>>,
) {
    let deadline = Arc::new(AtomicU64::new(now_millis().saturating_add(START_TIMEOUT.as_millis() as u64)));
    let runtime = match Runtime::new() {
        Ok(runtime) => runtime,
        Err(error) => {
            let _ = ready_tx.send(Err(format!("Could not create the extension runtime: {error}")));
            return;
        }
    };
    runtime.set_memory_limit(64 * 1024 * 1024);
    runtime.set_max_stack_size(1024 * 1024);
    let interrupt_deadline = deadline.clone();
    runtime.set_interrupt_handler(Some(Box::new(move || now_millis() >= interrupt_deadline.load(Ordering::Relaxed))));
    let context = match Context::full(&runtime) {
        Ok(context) => context,
        Err(error) => {
            let _ = ready_tx.send(Err(format!("Could not create the extension context: {error}")));
            return;
        }
    };
    let loaded = context.with(|ctx| -> Result<Registration, String> {
        let call_bridge = bridge.clone();
        let host_call = Function::new(ctx.clone(), move |args_json: String| -> String {
            let request: Value = serde_json::from_str(&args_json).unwrap_or(Value::Null);
            let path = request.get("path").and_then(Value::as_str).unwrap_or_default();
            let args = request.get("args").cloned().unwrap_or_else(|| json!({}));
            match call_bridge.call(path, &args) {
                Ok(value) => json!({ "ok": true, "value": value }).to_string(),
                Err(error) => json!({ "ok": false, "error": error }).to_string(),
            }
        })
        .map_err(|e| format!("Could not install the extension host call: {e}"))?;
        ctx.globals().set("__hook_call", host_call).map_err(|e| e.to_string())?;
        let log = Function::new(ctx.clone(), move |text: String| {
            eprintln!("hook[extension]: {text}");
        })
        .map_err(|e| e.to_string())?;
        ctx.globals().set("__hook_log", log).map_err(|e| e.to_string())?;
        let meta = json!({
            "id": manifest.id,
            "name": manifest.name,
            "version": manifest.version,
            "permissions": manifest.permissions,
        });
        ctx.globals().set("__hook_meta_json", serde_json::to_string(&meta).unwrap_or_else(|_| "{}".into())).map_err(|e| e.to_string())?;
        let paths = serde_json::to_string(&crate::api::paths()).unwrap_or_else(|_| "[]".into());
        ctx.globals().set("__hook_paths_json", paths).map_err(|e| e.to_string())?;
        ctx.eval::<JsValue, _>(PRELUDE).map_err(|e| describe_js_error(&ctx, e))?;
        let wrapped = format!(
            "(function(){{ const module={{exports:{{}}}}; const exports=module.exports; {source}\n; globalThis.__hook_export__ = (module.exports && module.exports.__esModule && module.exports.default) ? module.exports.default : module.exports; }})();"
        );
        ctx.eval::<JsValue, _>(wrapped).map_err(|e| describe_js_error(&ctx, e))?;
        let start: Function = ctx.globals().get("__hook_start").map_err(|e| describe_js_error(&ctx, e))?;
        let promise: Promise = start.call::<_, Promise>(()).map_err(|e| describe_js_error(&ctx, e))?;
        let output: String = promise.finish().map_err(|e| describe_js_error(&ctx, e))?;
        let envelope: Value = serde_json::from_str(&output).map_err(|e| format!("The extension returned an unreadable result: {e}"))?;
        if envelope.get("ok").and_then(Value::as_bool) != Some(true) {
            return Err(envelope.get("error").and_then(Value::as_str).unwrap_or("The extension failed to load.").to_string());
        }
        serde_json::from_value::<Registration>(envelope.get("value").cloned().unwrap_or_else(|| json!({})))
            .map_err(|e| format!("The extension registered invalid contributions: {e}"))
    });
    let registration = match loaded {
        Ok(registration) => {
            deadline.store(u64::MAX, Ordering::Relaxed);
            registration
        }
        Err(error) => {
            let _ = ready_tx.send(Err(error));
            return;
        }
    };
    let _ = ready_tx.send(Ok(registration));
    while let Ok(command) = rx.recv() {
        match command {
            Command::Shutdown => break,
            Command::Invoke { kind, name, payload, timeout_ms, reply } => {
                deadline.store(now_millis().saturating_add(timeout_ms), Ordering::Relaxed);
                let started = Instant::now();
                let result = context.with(|ctx| -> Result<Value, String> {
                    let invoke: Function = ctx.globals().get("__hook_invoke").map_err(|e| describe_js_error(&ctx, e))?;
                    let promise: Promise = invoke.call::<_, Promise>((kind.clone(), name.clone(), payload)).map_err(|e| describe_js_error(&ctx, e))?;
                    let output: String = promise.finish().map_err(|e| describe_js_error(&ctx, e))?;
                    let envelope: Value = serde_json::from_str(&output).map_err(|e| format!("The extension returned an unreadable result: {e}"))?;
                    if envelope.get("ok").and_then(Value::as_bool) == Some(true) {
                        Ok(envelope.get("value").cloned().unwrap_or(Value::Null))
                    } else {
                        Err(envelope.get("error").and_then(Value::as_str).unwrap_or("The extension failed.").to_string())
                    }
                });
                let result = match result {
                    Ok(value) => Ok(value),
                    Err(_error) if started.elapsed() >= Duration::from_millis(timeout_ms) => Err(format!("The extension timed out after {:.0} seconds.", timeout_ms as f64 / 1000.0)),
                    Err(error) => Err(error),
                };
                deadline.store(u64::MAX, Ordering::Relaxed);
                let _ = reply.send(result);
            }
        }
    }
}

fn describe_js_error(ctx: &Ctx<'_>, error: rquickjs::Error) -> String {
    match CaughtError::from_error(ctx, error) {
        CaughtError::Exception(exception) => {
            let message = exception.message().unwrap_or_else(|| "JavaScript exception".into());
            match exception.stack() {
                Some(stack) => format!("{message}\n{stack}"),
                None => message,
            }
        }
        CaughtError::Value(value) => format!("{value:?}"),
        CaughtError::Error(error) => error.to_string(),
    }
}

const PRELUDE: &str = r#"
(function(){
  const __handlers = new Map();
  const __hookEntries = [];
  const __hooks = { tools: [], commands: [], hooks: [], settings_schema: null, status: [] };
  const __parse = (text) => {
    const env = JSON.parse(text);
    if (!env || !env.ok) {
      const error = new Error((env && env.error) || 'host call failed');
      error.hook = env;
      throw error;
    }
    return env.value;
  };
  const __hook = {};
  __hook.extension = JSON.parse(globalThis.__hook_meta_json || '{}');
  __hook.call = (path, args) => __parse(__hook_call(JSON.stringify({ path: String(path), args: args === undefined ? {} : args })));
  const __api = {};
  for (const path of JSON.parse(globalThis.__hook_paths_json || '[]')) {
    const parts = String(path).split('.');
    let node = __api;
    for (let i = 0; i < parts.length - 1; i++) {
      node[parts[i]] = node[parts[i]] || {};
      node = node[parts[i]];
    }
    const leaf = parts[parts.length - 1];
    node[leaf] = (args) => __hook.call(path, args);
  }
  __hook.api = __api;
  __hook.storage = {
    get: (key) => __hook.call('extension.storage.get', { key: String(key) }),
    set: (key, value) => __hook.call('extension.storage.set', { key: String(key), value: value === undefined ? null : value }),
    delete: (key) => __hook.call('extension.storage.delete', { key: String(key) }),
    list: () => __hook.call('extension.storage.list', {})
  };
  __hook.settings = {
    get: (key) => __hook.call('extension.settings.get', { key: String(key) }),
    all: () => __hook.call('extension.settings.all', {}),
    set: (key, value) => __hook.call('extension.settings.set', { key: String(key), value: value === undefined ? null : value })
  };
  __hook.status = (text) => __hook.call('extension.status.set', { text: String(text) });
  __hook.registerTool = function(def) {
    if (!def || typeof def.name !== 'string' || !def.name.trim()) throw new Error('registerTool needs an object with a name');
    const name = def.name.trim();
    const fn = def.run || def.execute || def.handler || def.call;
    if (typeof fn !== 'function') throw new Error('tool ' + name + ' needs a run, execute or handler function');
    __handlers.set('tool:' + name, fn);
    __hooks.tools.push({
      name,
      label: String(def.label || name),
      description: String(def.description || ''),
      input: def.input || def.parameters || { type: 'object', properties: {} },
      docs: String(def.docs || ''),
      returns: String(def.returns || ''),
      examples: def.examples || []
    });
  };
  __hook.registerCommand = function(name, def) {
    if (typeof name !== 'string' || !name.trim()) throw new Error('registerCommand needs a name');
    name = name.trim();
    def = def || {};
    const fn = typeof def === 'function' ? def : (def.run || def.execute || def.handler);
    if (typeof fn !== 'function') throw new Error('command ' + name + ' needs a run or handler function');
    __handlers.set('command:' + name, fn);
    __hooks.commands.push({
      name,
      description: String(def.description || ''),
      usage: String(def.usage || ('/' + name))
    });
  };
  __hook.on = function(event, fn, options) {
    if (typeof event !== 'string' || !event.trim() || typeof fn !== 'function') throw new Error('on(event, fn) needs an event name and a function');
    event = event.trim();
    __hookEntries.push({ event, fn, priority: Number((options && options.priority) || 0) });
    if (!__hooks.hooks.includes(event)) __hooks.hooks.push(event);
  };
  __hook.settingsSchema = function(schema) {
    __hooks.settings_schema = schema || null;
  };
  globalThis.__hook_start = async function() {
    try {
      let exported = globalThis.__hook_export__;
      if (exported && typeof exported !== 'function' && exported.default && typeof exported.default === 'function') exported = exported.default;
      if (typeof exported === 'function') {
        await exported(__hook);
      } else if (exported && typeof exported === 'object') {
        for (const def of (exported.tools || [])) __hook.registerTool(def);
        for (const name of Object.keys(exported.commands || {})) __hook.registerCommand(name, exported.commands[name]);
        for (const entry of (exported.hooks || [])) __hook.on(entry.event || entry[0], entry.fn || entry[1], entry.options);
        if (exported.settings || exported.settingsSchema) __hook.settingsSchema(exported.settings || exported.settingsSchema);
      } else {
        throw new Error('The extension must export a function (module.exports = function (hook) { ... }) or an object of contributions.');
      }
      return JSON.stringify({ ok: true, value: __hooks });
    } catch (error) {
      return JSON.stringify({ ok: false, error: (error && error.message) ? error.message : String(error), stack: error && error.stack });
    }
  };
  globalThis.__hook_invoke = async function(kind, name, payloadJson) {
    try {
      const payload = JSON.parse(payloadJson || '{}');
      const ctx = {
        extension: __hook.extension,
        chatId: payload.chatId || null,
        call: __hook.call,
        api: __hook.api,
        storage: __hook.storage,
        settings: __hook.settings,
        status: __hook.status
      };
      if (kind === 'tool') {
        const fn = __handlers.get('tool:' + name);
        if (typeof fn !== 'function') throw new Error('Unknown tool: ' + name);
        const value = await fn(payload.input === undefined ? {} : payload.input, ctx);
        return JSON.stringify({ ok: true, value: value === undefined ? null : value });
      }
      if (kind === 'command') {
        const fn = __handlers.get('command:' + name);
        if (typeof fn !== 'function') throw new Error('Unknown command: ' + name);
        const value = await fn(payload.args || '', ctx);
        return JSON.stringify({ ok: true, value: value === undefined ? null : value });
      }
      if (kind === 'hook') {
        const entries = __hookEntries.filter((entry) => entry.event === name).sort((a, b) => b.priority - a.priority);
        let last = null;
        for (const entry of entries) {
          const value = await entry.fn(payload.event || payload, ctx);
          if (value !== undefined) last = value;
        }
        return JSON.stringify({ ok: true, value: last });
      }
      throw new Error('Unknown callback kind: ' + kind);
    } catch (error) {
      return JSON.stringify({ ok: false, error: (error && error.message) ? error.message : String(error), stack: error && error.stack });
    }
  };
})();
"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permissions_are_explicit_until_full_is_granted() {
        assert!(!permission_allowed(&[], "shell.run"));
        assert!(permission_allowed(&["shell".into()], "shell.run"));
        assert!(permission_allowed(&["fs.read".into()], "fs.read"));
        assert!(!permission_allowed(&["fs.read".into()], "fs.write"));
        assert!(permission_allowed(&["fs.write".into()], "fs.write"));
        assert!(permission_allowed(&["full".into()], "shell.run"));
        assert!(permission_allowed(&[], "api.search"));
    }

    #[test]
    fn an_installed_extension_registers_runs_and_persists_its_own_storage() {
        let root = std::env::temp_dir().join(format!("hook-ext-runtime-{}", std::process::id()));
        let source = root.join("source");
        let data = root.join("data");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&source).unwrap();
        fs::create_dir_all(&data).unwrap();
        fs::write(source.join(MANIFEST), r#"{
            "id": "com.test.echo",
            "name": "Echo Test",
            "version": "1.0.0",
            "description": "Test extension",
            "entry": "index.js",
            "permissions": []
        }"#).unwrap();
        fs::write(source.join("index.js"), r#"
module.exports = function (hook) {
  hook.settingsSchema({ type: "object", properties: { greeting: { type: "string", default: "hi" } } });
  hook.status("ready");
  hook.registerTool({
    name: "echo",
    description: "Echo some text",
    input: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    docs: "Returns the text and how many times the tool has run.",
    returns: "{ text, count }",
    examples: [{ input: { text: "hello" }, output: { text: "hello", count: 1 } }],
    async run(input, ctx) {
      const previous = (await ctx.storage.get("count")) || 0;
      const count = previous + 1;
      await ctx.storage.set("count", count);
      return { text: input.text, count };
    }
  });
  hook.registerTool({
    name: "tryShell",
    description: "Try a shell call without permission",
    input: { type: "object" },
    async run() { return await hook.call("shell.run", { command: "echo nope" }); }
  });
  hook.registerCommand("hello", {
    description: "Say hello",
    usage: "/hello [name]",
    async run(args) { return "Hello " + (args || "world"); }
  });
  hook.on("tool.before", async (event) => {
    if (event.tool === "shell.run") return { block: true, reason: "shell blocked by test extension" };
  });
};
"#).unwrap();

        let manager = ExtensionManager::new(&data);
        let installed = manager.install(source.to_string_lossy().as_ref()).unwrap();
        assert_eq!(installed.id, "com.test.echo");
        assert!(!installed.enabled, "an installed extension starts disabled");
        manager.set_enabled("com.test.echo", true).unwrap();
        let listed = manager.list();
        assert!(listed[0].error.is_none(), "load error: {:?}", listed[0].error);
        assert_eq!(listed[0].tools.len(), 2);
        assert_eq!(listed[0].commands.len(), 1);
        assert!(listed[0].hooks.contains(&"tool.before".to_string()));

        let first = manager.call_tool("com.test.echo", "echo", &json!({"text": "hello"}), "chat", true).unwrap();
        assert_eq!(first, json!({"text": "hello", "count": 1}));
        let second = manager.call_tool("com.test.echo", "echo", &json!({"text": "again"}), "chat", true).unwrap();
        assert_eq!(second["count"], 2);
        assert_eq!(manager.run_command("com.test.echo", "hello", "Ben", "chat").unwrap(), json!("Hello Ben"));
        let denied = manager.call_tool("com.test.echo", "tryShell", &json!({}), "chat", true);
        assert!(denied.unwrap_err().contains("Permission denied"), "permission was not enforced");
        let blocked = manager.run_tool_before("shell.run", &json!({"command": "rm -rf /"}), "chat", true);
        assert!(blocked.unwrap_err().contains("shell blocked"));
        assert!(manager.run_tool_before("fs.read", &json!({"path": "x"}), "chat", true).is_ok());

        let docs = manager.docs();
        assert!(docs.iter().any(|doc| doc["path"] == "extensions.com.test.echo.echo"));
        assert!(docs[0]["description"].as_str().unwrap().contains("how many times"));
        assert_eq!(manager.list()[0].status.as_deref(), Some("ready"));

        manager.set_enabled("com.test.echo", false).unwrap();
        assert!(manager.call_tool("com.test.echo", "echo", &json!({"text": "x"}), "chat", true).is_err());
        manager.remove("com.test.echo").unwrap();
        assert!(manager.list().is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn the_shipped_example_extension_loads_and_calls_its_tool() {
        let data = std::env::temp_dir().join(format!("hook-ext-example-{}", std::process::id()));
        let _ = fs::remove_dir_all(&data);
        fs::create_dir_all(&data).unwrap();
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/extensions/hello");
        let manager = ExtensionManager::new(&data);
        let installed = manager.install(source.to_string_lossy().as_ref()).unwrap();
        assert_eq!(installed.id, "com.hook.example.hello");
        manager.set_enabled("com.hook.example.hello", true).unwrap();
        let answer = manager
            .call_tool("com.hook.example.hello", "greet", &json!({"name": "Ben"}), "chat", true)
            .unwrap();
        assert_eq!(answer["greeting"], "Hello Ben");
        assert_eq!(answer["count"], 1);
        let docs = manager.docs();
        assert!(docs.iter().any(|doc| doc["path"] == "extensions.com.hook.example.hello.greet"));
        manager.remove("com.hook.example.hello").unwrap();
        let _ = fs::remove_dir_all(&data);
    }

    #[test]
    fn a_manifest_id_and_entry_cannot_escape_the_extension_folder() {
        let root = std::env::temp_dir().join(format!("hook-ext-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join(MANIFEST), r#"{"id":"com.test.ok","entry":"../evil.js"}"#).unwrap();
        assert!(read_manifest(&root).unwrap_err().contains("entry"));
        fs::write(root.join(MANIFEST), r#"{"id":"../bad","entry":"index.js"}"#).unwrap();
        assert!(read_manifest(&root).unwrap_err().contains("id"));
        let _ = fs::remove_dir_all(&root);
    }
}