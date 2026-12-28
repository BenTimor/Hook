//! Turn leases: which of the account's own machines is running a chat's turn.
//!
//! The account service only referees (see `server/leases.mjs`): this module asks
//! it to claim, renew and release a chat's lease over the relay, and the relay
//! answers from its lease table. Nothing here runs a turn on another machine.
//!
//! A local turn claims its chat's lease before the first model call and renews
//! it while it runs. A claim held by another live machine means that machine is
//! answering this conversation right now: this one must not start a second
//! engine on the same chat. A renewal refused because the lease moved on means
//! this machine lost the turn mid-way — the turn is cancelled rather than
//! allowed to write stale rounds over the machine that took over.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::provider::CancelToken;
use crate::state::AppState;

/// How long a claim lasts before another machine may take the chat over.
pub const TTL: Duration = Duration::from_secs(15);
/// The owner renews well inside one TTL: a few missed renewals (a busy
/// runtime, a slow relay) must not hand the chat away while the turn is alive.
pub const RENEW_EVERY: Duration = Duration::from_secs(5);

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Lease {
    pub chat_id: String,
    pub owner_device: String,
    /// The owner process's instance id (see `AppState::instance_id`). `None`
    /// (or empty) is a lease written by an older client, which falls back to
    /// the device alone: the whole computer is the owner.
    #[serde(default)]
    pub owner_instance: Option<String>,
    pub epoch: i64,
    pub expires_at: i64,
    #[serde(default)]
    pub live: bool,
}

impl Lease {
    /// True when this process is the lease's owner: the lease is held on this
    /// computer, and either it names this process or it predates instances
    /// (no `ownerInstance`), in which case the device id alone decides.
    ///
    /// Another process on this same computer (Hook in the tray and the
    /// browser's host share a device id) must read as *not* owned here, so a
    /// window shows the turn as running elsewhere and a Stop is sent to that
    /// process instead of being answered locally.
    pub fn owned_here(&self, state: &AppState) -> bool {
        holder_is_here(state, &self.owner_device, self.owner_instance.as_deref())
    }
}

/// The same rule as [`Lease::owned_here`] for a holder named by fields: the
/// relay's `turn` frame carries `ownerDevice` and `ownerInstance` without a
/// chat id, and both are checked the same way.
pub fn holder_is_here(state: &AppState, owner_device: &str, owner_instance: Option<&str>) -> bool {
    if owner_device != crate::devices::local_id(state) {
        return false;
    }
    match owner_instance {
        None => true,
        Some(instance) => instance.is_empty() || instance == state.instance_id,
    }
}

/// What claiming a chat's turn got this machine.
#[derive(Clone, Debug)]
pub enum Ownership {
    /// This machine holds the lease: run the turn and renew it while it runs.
    Granted(Lease),
    /// Another of the account's machines holds a live lease: do not run here.
    Held(Lease),
    /// There is no lease to be had — signed out, an account with sync off, or
    /// the relay is not connected. The turn runs local only, as before.
    Local,
}

fn device_name(state: &AppState, device_id: &str) -> String {
    state
        .relay
        .view()
        .devices
        .into_iter()
        .find(|device| device.id == device_id)
        .map(|device| device.name)
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| "another of your machines".to_string())
}

pub fn owner_name(state: &AppState, lease: &Lease) -> String {
    device_name(state, &lease.owner_device)
}

/// Remember that this process is running a chat's turn under a lease the relay
/// granted it. What the turn writes is then mirrored to the relay, so the other
/// devices watching the chat see the thinking and the reply as they happen —
/// whichever product this is; a phone that runs the turn of a message written
/// on it publishes it exactly as a desktop does.
pub fn mark_leased(state: &AppState, chat_id: &str) {
    if let Ok(mut chats) = state.leased_chats.lock() {
        chats.insert(chat_id.to_string());
    }
}

/// The turn is over (finished, stopped, or lost to another machine): the chat's
/// stream is this process's to publish no longer.
pub fn clear_leased(state: &AppState, chat_id: &str) {
    if let Ok(mut chats) = state.leased_chats.lock() {
        chats.remove(chat_id);
    }
}

pub fn is_leased(state: &AppState, chat_id: &str) -> bool {
    state
        .leased_chats
        .lock()
        .map(|chats| chats.contains(chat_id))
        .unwrap_or(false)
}

/// The lease the relay holds for a chat right now, or `None` when nobody holds
/// one — or this build has no relay to ask. A Stop pressed on any device reads
/// it to learn which machine's engine has to be told.
pub async fn current(state: &Arc<AppState>, chat_id: &str) -> Option<Lease> {
    if !state.auth.required() || state.auth.token().is_none() {
        return None;
    }
    if state.relay.view().state != "online" {
        return None;
    }
    let to = state.relay.device_id();
    if to.is_empty() {
        return None;
    }
    let answer = state
        .relay
        .rpc(
            &to,
            "turn.lease",
            json!({ "chatId": chat_id }),
            Duration::from_secs(8),
        )
        .await;
    match answer {
        Ok(value) => value.get("lease").and_then(lease_from),
        Err(_) => None,
    }
}

fn lease_from(value: &serde_json::Value) -> Option<Lease> {
    serde_json::from_value::<Lease>(value.clone()).ok()
}

/// Claim the right to run this chat's turn, if there is a lease to be had.
pub async fn claim(state: &Arc<AppState>, chat_id: &str) -> Ownership {
    if !state.auth.required() || state.auth.token().is_none() {
        return Ownership::Local;
    }
    if state.relay.view().state != "online" {
        return Ownership::Local;
    }
    let to = state.relay.device_id();
    if to.is_empty() {
        return Ownership::Local;
    }
    let answer = state
        .relay
        .rpc(
            &to,
            "turn.claim",
            json!({ "chatId": chat_id, "ttlMs": TTL.as_millis() as u64 }),
            Duration::from_secs(8),
        )
        .await;
    match answer {
        Ok(value) => match value.get("lease").and_then(lease_from) {
            Some(lease) => Ownership::Granted(lease),
            None => Ownership::Local,
        },
        Err(failure) if failure.code == "lease_held" => match failure.lease.as_ref().and_then(lease_from) {
            Some(lease) => Ownership::Held(lease),
            None => Ownership::Local,
        },
        // An older service that does not know the method, or a relay that went
        // away between the check and the call: no lease, run local.
        Err(_) => Ownership::Local,
    }
}

/// A lease this machine holds for one running turn. Dropping it stops the
/// renewals; `release` at the end of the turn gives the lease up politely.
pub struct LeaseHold {
    state: Arc<AppState>,
    chat_id: String,
    epoch: i64,
    lost: Arc<AtomicBool>,
    task: tokio::task::JoinHandle<()>,
}

impl LeaseHold {
    /// Start renewing a granted lease while the turn runs. A renewal refused
    /// with `lease_lost` means another machine has taken the chat over: the
    /// turn's own cancel token is pulled, so it stops instead of writing stale
    /// rounds over the machine that owns the chat now.
    pub fn start(state: Arc<AppState>, lease: &Lease, cancel: CancelToken) -> Self {
        let lost = Arc::new(AtomicBool::new(false));
        let chat_id = lease.chat_id.clone();
        let epoch = lease.epoch;
        let task = {
            let state = state.clone();
            let chat_id = chat_id.clone();
            let lost = lost.clone();
            crate::rt::spawn(async move {
                let mut ticker = tokio::time::interval(RENEW_EVERY);
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                // The first tick completes at once; the claim has just been
                // granted, so skip it and renew on the next period.
                ticker.tick().await;
                loop {
                    ticker.tick().await;
                    if cancel.is_cancelled() {
                        return;
                    }
                    let to = state.relay.device_id();
                    if to.is_empty() {
                        return;
                    }
                    let answer = state
                        .relay
                        .rpc(
                            &to,
                            "turn.renew",
                            json!({
                                "chatId": chat_id,
                                "epoch": epoch,
                                "ttlMs": TTL.as_millis() as u64,
                            }),
                            Duration::from_secs(8),
                        )
                        .await;
                    match answer {
                        Ok(_) => {}
                        Err(failure) if failure.code == "lease_lost" => {
                            lost.store(true, Ordering::SeqCst);
                            cancel.cancel();
                            return;
                        }
                        // A dropped connection or a timeout is not a lost
                        // lease: the next tick tries again while the TTL runs.
                        Err(_) => {}
                    }
                }
            })
        };
        Self {
            state,
            chat_id,
            epoch,
            lost,
            task,
        }
    }

    /// True once the lease was lost to another machine mid-turn.
    pub fn lost(&self) -> bool {
        self.lost.load(Ordering::SeqCst)
    }

    /// The turn is over: stop renewing and give the lease up, unless it was
    /// already lost to another machine (which owns it now).
    pub async fn release(self) {
        self.task.abort();
        if self.lost.load(Ordering::SeqCst) {
            return;
        }
        let to = self.state.relay.device_id();
        if to.is_empty() {
            return;
        }
        let _ = self
            .state
            .relay
            .rpc(
                &to,
                "turn.release",
                json!({ "chatId": self.chat_id, "epoch": self.epoch }),
                Duration::from_secs(5),
            )
            .await;
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_lease_reads_the_relays_answer() {
        let lease: Lease = serde_json::from_str(
            r#"{"chatId":"c1","ownerDevice":"device-phone","epoch":2,"expiresAt":123,"live":true}"#,
        )
        .unwrap();
        assert_eq!(lease.chat_id, "c1");
        assert_eq!(lease.owner_device, "device-phone");
        assert_eq!(lease.epoch, 2);
        assert!(lease.live);
        let gone: Lease = serde_json::from_str(
            r#"{"chatId":"c1","ownerDevice":"device-phone","epoch":2,"expiresAt":123,"live":false}"#,
        )
        .unwrap();
        assert!(!gone.live);
    }

    fn state_with(instance: &str) -> Arc<AppState> {
        let mut state = crate::state::test_state("lease");
        Arc::get_mut(&mut state)
            .expect("sole owner")
            .instance_id = instance.to_string();
        state
    }

    #[test]
    fn a_lease_is_owned_here_by_device_and_instance() {
        let state = state_with("instance-a");
        let here = crate::devices::local_id(&state);
        assert!(!here.is_empty(), "the test state has a device id");
        let lease = |device: &str, instance: Option<&str>| Lease {
            chat_id: "c1".into(),
            owner_device: device.into(),
            owner_instance: instance.map(str::to_string),
            epoch: 1,
            expires_at: 0,
            live: true,
        };
        assert!(lease(&here, Some("instance-a")).owned_here(&state));
        // Another process of this same computer (same device id) is not me.
        assert!(!lease(&here, Some("instance-b")).owned_here(&state));
        // Another computer is not me whatever it says.
        assert!(!lease("device-other", Some("instance-a")).owned_here(&state));
        assert!(!lease("device-other", None).owned_here(&state));
        // A lease from an older client has no instance: the device decides.
        assert!(lease(&here, None).owned_here(&state));
        assert!(lease(&here, Some("")).owned_here(&state));
    }

    #[test]
    fn another_process_on_this_computer_reads_as_not_mine() {
        let state = state_with("instance-a");
        let mine = crate::devices::local_id(&state);
        assert!(holder_is_here(&state, &mine, Some("instance-a")));
        assert!(!holder_is_here(&state, &mine, Some("instance-b")));
        assert!(holder_is_here(&state, &mine, None));
        assert!(holder_is_here(&state, &mine, Some("")));
    }

    #[test]
    fn an_rpc_failure_carries_the_lease_that_refused_it() {
        let failure: crate::relay::RpcFailure = serde_json::from_str(
            r#"{"code":"lease_held","message":"Another of your machines is running this conversation.","lease":{"chatId":"c1","ownerDevice":"device-host","epoch":4,"expiresAt":99,"live":true}}"#,
        )
        .unwrap();
        assert_eq!(failure.code, "lease_held");
        let lease: Lease = serde_json::from_value(failure.lease.expect("a lease")).unwrap();
        assert_eq!(lease.owner_device, "device-host");
        assert_eq!(lease.epoch, 4);
        // A failure with no lease field still reads, for every ordinary RPC.
        let plain: crate::relay::RpcFailure =
            serde_json::from_str(r#"{"code":"failed","message":"no"}"#).unwrap();
        assert!(plain.lease.is_none());
    }
}
