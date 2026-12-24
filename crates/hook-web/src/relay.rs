//! The account's relay, as a tab holds it.
//!
//! The rules about machines are shared (`hook_engine::machines`); what a tab
//! adds is the transport. Its socket is the page's WebSocket, held by
//! `apps/web/src/lib/relay.ts` because a WebSocket is a browser object, and the
//! page answers two questions for Rust: which machines the account has right
//! now, and one RPC to one of them.
//!
//! That makes Hook Web a *controller* — the same one a phone and a Workspace
//! window are — with one machine of its own: the tab, `Hook Web`, whose runtime
//! is the Worker in this page and which has no folder, no shell and no browser
//! of its own.

use std::sync::Arc;
use std::time::Duration;

use hook_engine::machines::{self, DeviceView, Relay, RelayFailure};
use serde_json::{json, Value};

use crate::host::Backend;

/// The page's relay connection, behind the shared machine layer.
pub struct BackendRelay(pub Arc<dyn Backend>);

#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
impl Relay for BackendRelay {
    async fn rpc(
        &self,
        host_id: &str,
        method: &str,
        params: Value,
        wait: Duration,
    ) -> Result<Value, RelayFailure> {
        let wait_ms = wait.as_millis().min(u64::MAX as u128) as u64;
        let envelope = self
            .0
            .relay_rpc(host_id, method, params, wait_ms)
            .await
            .map_err(|message| RelayFailure {
                code: "offline".into(),
                message,
            })?;
        if envelope.get("ok").and_then(Value::as_bool).unwrap_or(false) {
            return Ok(envelope.get("result").cloned().unwrap_or(Value::Null));
        }
        let error = envelope.get("error");
        let text = |key: &str, fallback: &str| {
            error
                .and_then(|error| error.get(key))
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| fallback.to_string())
        };
        Err(RelayFailure {
            code: text("code", "failed"),
            message: text("message", "The machine could not complete that."),
        })
    }
}

/// What the page last heard from the relay: its state and the account's
/// machines, as `GET /api/devices` would give them.
#[derive(Clone, Debug)]
pub struct RelayState {
    /// `signedOut`, `connecting`, `online`, `offline` or `refused`.
    pub state: String,
    pub message: Option<String>,
    pub self_id: String,
    pub self_name: String,
    pub devices: Vec<DeviceView>,
}

impl Default for RelayState {
    fn default() -> Self {
        Self {
            state: "signedOut".into(),
            message: None,
            self_id: String::new(),
            self_name: String::new(),
            devices: Vec::new(),
        }
    }
}

impl RelayState {
    pub fn signed_out(&self) -> bool {
        self.state == "signedOut"
    }

    fn parsed(value: Value) -> Self {
        let text = |key: &str| {
            value
                .get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(str::to_string)
        };
        let devices = value
            .get("devices")
            .cloned()
            .and_then(|devices| serde_json::from_value::<Vec<DeviceView>>(devices).ok())
            .unwrap_or_default();
        Self {
            state: text("state").unwrap_or_else(|| "signedOut".into()),
            message: text("message"),
            self_id: text("selfId").unwrap_or_default(),
            self_name: text("selfName").unwrap_or_default(),
            devices,
        }
    }
}

/// The account's machines as the page knows them. A page with no relay
/// connection at all answers "signed out", which is a tab with only itself on
/// the list.
pub async fn state(backend: &Arc<dyn Backend>) -> RelayState {
    match backend.relay_view().await {
        Ok(value) => RelayState::parsed(value),
        Err(_) => RelayState::default(),
    }
}

/// The tab's own row: a machine with a runtime and no folder.
pub fn self_row(machine: &str, id: &str) -> Value {
    json!({
        "machine": machine,
        "id": if id.trim().is_empty() { "hook-web" } else { id.trim() },
        "kind": "web",
        "platform": "web",
        "online": true,
        "can_run_agents": false,
        "can_run_code": true,
        "this_computer": true,
        "remote_allowed": false,
        "projects": Value::Null,
        "can_read_pages": false,
    })
}

/// `machines.list` in a tab: the account's devices as the relay reports them,
/// with the tab itself first-class — on the account when signed in, and always
/// on the list, because a tab runs its own scripts either way.
pub async fn machines_list(backend: &Arc<dyn Backend>, machine: &str) -> Value {
    let view = state(backend).await;
    let mut rows: Vec<Value> = view
        .devices
        .iter()
        .map(|device| machines::device_row(device, &view.self_id))
        .collect();
    let listed = !view.self_id.is_empty() && view.devices.iter().any(|device| device.id == view.self_id);
    if !listed {
        rows.insert(0, self_row(machine, &view.self_id));
    }
    let signed_out = view.signed_out();
    let connected = signed_out || view.state == "online";
    let message = if signed_out { None } else { view.message.clone() };
    machines::machines_view(rows, connected, message)
}

/// The call a forwarded tool becomes on the relay: the method, its parameters
/// and how long to wait. `None` for a function that stays in the tab.
///
/// The shapes are the desktop's (`hook-core`'s `run_machine`), because the
/// machine on the other end is the same Hook.
pub fn forward_request(name: &str, args: &Value) -> Result<Option<(String, Value, u64)>, String> {
    let arg = |key: &str| -> Result<String, String> {
        args.get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .ok_or_else(|| format!("Missing \"{key}\"."))
    };
    let request = match name {
        "projects.list" => ("projects.list".to_string(), json!({}), 20_000),
        "projects.create" => (
            "projects.create".to_string(),
            json!({
                "name": arg("name")?,
                "description": arg("description")?,
            }),
            30_000,
        ),
        "projects.delete" => (
            "projects.delete".to_string(),
            json!({ "project": arg("project")? }),
            30_000,
        ),
        "projects.restore" => {
            // No project is a question, not a request: what is in the trash.
            let project = args
                .get("project")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if project.is_empty() {
                ("projects.trash".to_string(), json!({}), 20_000)
            } else {
                (
                    "projects.restore".to_string(),
                    json!({ "project": project }),
                    30_000,
                )
            }
        }
        "folders.list" => (
            "folders.browse".to_string(),
            json!({
                "path": args
                    .get("path")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|path| !path.is_empty()),
            }),
            20_000,
        ),
        other if other.starts_with("browser.") => {
            // Everything the tool was given but the machine, which is the
            // call's addressing and not the browser's business.
            let mut params = serde_json::Map::new();
            for (key, value) in args.as_object().into_iter().flatten() {
                if key == "machine" {
                    continue;
                }
                params.insert(key.clone(), value.clone());
            }
            (other.to_string(), Value::Object(params), 45_000)
        }
        _ => return Ok(None),
    };
    Ok(Some(request))
}

/// Whether a function is addressed to a machine: its `machine` argument names
/// the computer that answers it.
pub fn machine_scoped(name: &str) -> bool {
    matches!(
        name,
        "projects.list"
            | "projects.create"
            | "projects.delete"
            | "projects.restore"
            | "projects.update_description"
            | "projects.remember"
            | "folders.list"
    ) || name.starts_with("browser.")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_forwarded_call_is_the_desktop_shape() {
        let (method, params, wait) =
            forward_request("projects.create", &json!({ "machine": "BMO", "name": "Site", "description": "x" }))
                .unwrap()
                .expect("forwarded");
        assert_eq!(method, "projects.create");
        assert_eq!(params, json!({ "name": "Site", "description": "x" }));
        assert_eq!(wait, 30_000);
        // No project is a question about the trash, not a restore.
        let (method, params, _) =
            forward_request("projects.restore", &json!({ "machine": "BMO", "project": "" }))
                .unwrap()
                .expect("forwarded");
        assert_eq!(method, "projects.trash");
        assert_eq!(params, json!({}));
        // Folders travel as one browse, with the path it was given.
        let (method, params, _) =
            forward_request("folders.list", &json!({ "machine": "BMO", "path": "C:\\Hook" }))
                .unwrap()
                .expect("forwarded");
        assert_eq!(method, "folders.browse");
        assert_eq!(params["path"], "C:\\Hook");
        // A browser call keeps its arguments and drops the machine.
        let (method, params, _) = forward_request(
            "browser.read",
            &json!({ "machine": "BMO", "tab": "t2", "offset": 0 }),
        )
        .unwrap()
        .expect("forwarded");
        assert_eq!(method, "browser.read");
        assert_eq!(params, json!({ "tab": "t2", "offset": 0 }));
        // A call that stays here is not forwarded.
        assert!(forward_request("memory.remember", &json!({})).unwrap().is_none());
    }

    #[test]
    fn the_tab_is_a_machine_with_a_runtime_and_no_folder() {
        let row = self_row("Hook Web", "tab-0123456789");
        assert_eq!(row["machine"], "Hook Web");
        assert_eq!(row["this_computer"], true);
        assert_eq!(row["can_run_code"], true);
        assert_eq!(row["can_run_agents"], false);
        assert_eq!(row["kind"], "web");
        assert_eq!(row["can_read_pages"], false);
        assert!(row["projects"].is_null());
    }
}
