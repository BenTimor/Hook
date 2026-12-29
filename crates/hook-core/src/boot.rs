//! Starting the backend, with or without a window.
//!
//! A product's `setup()` used to be the only way in, which meant the backend
//! could not exist in a process without Tauri. It can: the stores, the account,
//! the sync engine, the sub-agent manager, the relay, the preview server
//! and the browser channel are all just work. What differs between a Hook window
//! and the browser's host is the *window*, and that is what `lib.rs` keeps.
//!
//! So there is one `start`: it takes where the data lives, what the product is,
//! and where its events go, and returns the state everything else is driven
//! through. `lib.rs::setup` calls it and then builds a window; `hook-host` calls
//! it and then waits for a signal. Neither can drift from the other, because
//! there is nothing to drift from.
//!
//! Startup order matters in a few places and is commented where it does:
//! `version::set` first (so anything that logs names the product's version), the
//! relay and the channel before anything can call into them, and `subagents::recover`
//! / `compact::recover` before the first turn.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use crate::events::{EmitExt, EventSink};
use crate::state::AppState;
use crate::{Capabilities, Product};

/// What a process has to name before the backend can answer.
pub struct StartOptions {
    /// This product's own folder: its chats, its settings, its agent home. The
    /// caller resolves it (`lib.rs::resolve_data_dir` for a window,
    /// `crate::product_data_dir` for the host).
    pub data_dir: PathBuf,
    /// Where bundled resources live — MinGit on Windows. `None` for a product
    /// that ships none, and for a binary run out of a build tree.
    pub resource_dir: Option<PathBuf>,
    pub product: Product,
    pub capabilities: Capabilities,
    /// Where this process says what happened. A window draws them; the host
    /// drops them and serves the same facts over the channel instead.
    pub events: Arc<dyn EventSink>,
    /// This build's version, reported to the account service and shown by the
    /// update check. It belongs to the product, never to this crate
    /// (`version.rs`).
    pub version: &'static str,
}

/// Build the backend for `options` and start its background work.
///
/// Returns the state the caller keeps; nothing here needs a window, and nothing
/// here is allowed to look for one.
pub fn start(options: StartOptions) -> Result<Arc<AppState>, Box<dyn std::error::Error>> {
    // First, so anything that logs or reports "this build" during startup names
    // the product's version rather than hook-core's.
    crate::version::set(options.version);
    let data_dir = options.data_dir;
    let product = options.product;
    let capabilities = options.capabilities;
    let events = options.events;
    // Before the panic log hook below, so Sentry's panic integration wraps it
    // and a panic is both written to `panic.log` and reported.
    crate::observability::init(product, options.version);
    std::fs::create_dir_all(&data_dir)?;
    install_panic_log(&data_dir);

    let store = Arc::new(crate::store::Store::new(data_dir.clone()).map_err(std::io::Error::other)?);
    // Every local write that changes a chat's rows, order or meta is announced
    // as hook://chat-rows, so an open window applies the changed rows and never
    // reloads a conversation.
    {
        let events = events.clone();
        store.on_change(Arc::new(move |event, payload| events.emit_value(event, payload)));
    }
    // A conversation's scratch sits beside its chat document in the same data
    // folder, and is removed with it.
    let scratch = Arc::new(crate::scratch::ScratchStore::new(data_dir.clone()));
    let settings = Arc::new(crate::settings::SettingsStore::new(&data_dir));
    let extensions = Arc::new(crate::extensions::ExtensionManager::new(&data_dir));
    let projects = Arc::new(crate::projects::ProjectsStore::new(&data_dir));
    let cfg = Arc::new(crate::config::get().map_err(std::io::Error::other)?.clone());
    // The account, the memory and the browser channel are one folder shared by
    // every product on this computer, and it is deliberately not inside this
    // product's data folder: a Store package's `AppData` writes are redirected
    // into a private per-package folder, which would give each product its own
    // copy of the account (`lib.rs::shared_dir`).
    let shared = crate::shared_dir();
    // Memory lives beside the account file, not beside the chats: both products
    // read the same store, and a different account reads a different file.
    let memory = Arc::new(crate::memory::MemoryStore::new(
        &data_dir,
        shared.clone(),
        cfg.memory.clone(),
    ));
    let auth = Arc::new(crate::auth::AuthStore::new(
        &data_dir,
        shared.clone(),
        &cfg.auth.base_url,
        cfg.auth.required,
        &cfg.provider.api_key,
    ));
    // This computer's own answer from a previous launch: someone who chose
    // "Continue without an account" is not sent back to the login screen, and
    // one who signed in is not quietly local because a settings.json from before
    // the pivot says so.
    auth.set_local(settings.local_only());
    // Error reports carry the signed-in account's subject, or this install's
    // anonymous analytics id when signed out — never an email or a name.
    crate::observability::set_user(Some(
        auth.subject()
            .unwrap_or_else(|| settings.analytics_id()),
    ));
    // Mint the git-only token at launch so the first agent that needs git does
    // not have to wait for a sync cycle. A product without a project folder
    // never needs it, and a phone should not hold a credential it cannot use.
    if capabilities.coding_agents {
        let auth = auth.clone();
        crate::rt::spawn(async move {
            // Repositories are account data: an account with the switch off
            // does not sync them either. No sync, no git credential to mint.
            // The account service hosts no project repositories at all while
            // `git::ACCOUNT_SYNC` is off.
            if !crate::git::ACCOUNT_SYNC
                || auth.cloud_sync() == Some(false)
            {
                return;
            }
            let _ = auth.ensure_git_token().await;
        });
    }
    // Whether each model can see pictures. Written from the provider's card
    // before it is needed, never guessed here: the endpoint says what a model
    // can do, and one that cannot answer simply records nothing.
    let cards = Arc::new(crate::provider::ModelCards::default());
    // Git is still what a project push is made of, even though account
    // repositories are switched off (`git::ACCOUNT_SYNC`). A product with no
    // projects (the phone, the browser's host) skips the lookup, so it never
    // reports a missing git it was never going to use.
    let resource_dir = options.resource_dir.as_deref();
    let git_runtime = if capabilities.projects {
        crate::git::resolve(resource_dir, &data_dir)
    } else {
        None
    };
    if capabilities.projects {
        match &git_runtime {
            Some(git) => eprintln!("hook: git at {}", git.program.display()),
            None => eprintln!("hook: git is missing; project sync is unavailable"),
        }
    }

    // The live account surface: presence, remote commands and chat fan-out.
    // The relay is a transport only; `remote.rs` decides what a command means.
    let relay_emit: crate::relay::Emitter = {
        let events = events.clone();
        Arc::new(move |event, payload| events.emit(event, payload))
    };
    let relay = Arc::new(crate::relay::RelayClient::new(relay_emit));

    let preview_emit: crate::preview::Emitter = {
        let events = events.clone();
        let relay = relay.clone();
        Arc::new(move |event| {
            events.emit("hook://preview", &event);
            // The same panel event goes to a controller watching this chat.
            // The URL is the host's loopback address; the viewer replaces it
            // with a ticket URL minted by the account service.
            let Ok(mut payload) = serde_json::to_value(&event) else {
                return;
            };
            if payload.get("active").and_then(serde_json::Value::as_bool) == Some(false) {
                if let Some(chat_id) = payload.get("chatId").and_then(serde_json::Value::as_str) {
                    let _ = relay.publish(
                        chat_id,
                        serde_json::json!({ "type": "previewClosed", "chatId": chat_id }),
                    );
                }
                return;
            }
            let Some(chat_id) = payload
                .get("chatId")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string)
            else {
                return;
            };
            if let Some(object) = payload.as_object_mut() {
                object.insert(
                    "deviceId".into(),
                    serde_json::Value::String(relay.device_id()),
                );
                object.insert(
                    "deviceName".into(),
                    serde_json::Value::String(relay.view().self_name),
                );
            }
            let _ = relay.publish(
                &chat_id,
                serde_json::json!({ "type": "preview", "preview": payload }),
            );
        })
    };

    let sync_emit: crate::sync::Emitter = {
        let events = events.clone();
        Arc::new(move |event, payload| events.emit(event, payload))
    };
    let sync = Arc::new(crate::sync::SyncEngine::new(
        sync_emit,
        &data_dir,
        auth.clone(),
        store.clone(),
        projects.clone(),
        settings.clone(),
        memory.clone(),
        git_runtime,
    ));
    // An endpoint saved on another device just became the one this app talks to.
    // The model card has to be asked again; the window hears about it through
    // the `hook://sync` event the engine emits. The state does not exist yet —
    // the engine is built before it — so the signal is answered through a cell
    // that is filled the moment it does.
    let state_cell: Arc<OnceLock<Arc<AppState>>> = Arc::new(OnceLock::new());
    sync.on_settings_changed({
        let state_cell = state_cell.clone();
        Arc::new(move || {
            if let Some(state) = state_cell.get() {
                let state = state.clone();
                crate::rt::spawn(async move {
                    crate::provider::refresh_capabilities(&state).await;
                });
            }
        })
    });

    let workspace = Arc::new(crate::workspace::WorkspaceClient::new(&cfg, auth.clone()));

    memory.bind(auth.subject().as_deref());
    // Conversations written while a separate coding engine existed become
    // ordinary chats: their folder is the working directory and their next
    // message runs on the engine. Remote caches are dropped, never tombstoned.
    crate::store::migrate_legacy_coding(&store, &settings);
    let state = Arc::new(AppState {
        events,
        store,
        scratch,
        settings,
        extensions,
        projects,
        memory,
        subagents: Arc::new(crate::subagents::SubAgentManager::default()),
        jobs: Arc::new(crate::jobs::JobBoard::default()),
        cleanup: Arc::new(crate::cleanup::CleanupBoard::new(&data_dir)),
        steers: Arc::new(Mutex::new(HashMap::new())),
        preview: Arc::new(crate::preview::PreviewManager::new(preview_emit)),
        streams: Arc::new(Mutex::new(HashMap::new())),
        turns: crate::turn::TurnState::default(),
        questions: Arc::new(crate::question::QuestionDesk::new()),
        cfg: cfg.clone(),
        auth: auth.clone(),
        sync: sync.clone(),
        channel: Arc::new(crate::channel::Channel::new()),
        relay: relay.clone(),
        remote_chats: Arc::new(Mutex::new(HashSet::new())),
        leased_chats: Arc::new(Mutex::new(HashSet::new())),
        mirror: Default::default(),
        cards: cards.clone(),
        context_role_off: Arc::new(Default::default()),
        app_opened_reported: Default::default(),
        app_opened_at: Mutex::new(None),
        imports: Arc::new(crate::import::Importer::new()),
        workspace,
        context: Arc::new(Mutex::new(None)),
        turn_context: Default::default(),
        continues: Default::default(),
        browser: Arc::new(crate::browser::BrowserTasks::new()),
        product,
        capabilities,
        // One random id per process launch: the device id names the computer,
        // this names the process (see `AppState::instance_id`).
        instance_id: uuid::Uuid::new_v4().to_string(),
    });
    state.extensions.attach(state.clone());
    state.extensions.reload_enabled();
    let _ = state_cell.set(state.clone());

    // Hook Browser reads this: a loopback channel in the shared folder, with the
    // same store and the same turn the window uses. Off with HOOK_CHANNEL=0.
    state.channel.serve(
        Arc::new(crate::channel::LiveBackend {
            state: state.clone(),
            rows_watch: Default::default(),
        }),
        shared.as_deref(),
    );
    // One connection per running product: a host for Hook, a controller for the
    // phone and Workspace. It waits for a session and reconnects on its own.
    relay.serve(state.clone());
    // A sub-agent whose engine died with the last window would otherwise stay
    // "running" in the tree forever. Its transcript is kept; its state is not.
    crate::subagents::recover(&state);
    // The same for a summary that was being written when the window closed: its
    // marker never carried text and must not hold the chat out of sync.
    crate::compact::recover(&state.store);
    // A reply that was still streaming when the last process ended: its stream
    // is gone, so the row stops claiming to be live and becomes one a Continue
    // picks up from the last round it checkpointed.
    crate::turn::recover_streams(&state.store);
    // Cleanup a process that quit before its turn ended left on disk: run it
    // now, or say in its conversation that it could not be run.
    crate::cleanup::recover(&state);
    sync.spawn();

    // One request tells us what the model can see. If the card says images, the
    // chat may send them and the engine is told so before any agent starts.
    // Re-run after sign-in and on window reload.
    {
        let state = state.clone();
        crate::rt::spawn(async move {
            crate::provider::refresh_capabilities(&state).await;
        });
    }

    // One event per product launch: a signed-in account reports it to
    // `client_events`, a local-only computer to `anonymous_events`, and a launch
    // that began on the login screen reports it when someone signs in there (see
    // `commands::auth_login`, `auth_google`, `auth_use_locally`). A launch that
    // stays signed out and a build without an account service send nothing.
    crate::analytics::app_opened(&state);

    Ok(state)
}


/// A panic inside a spawned task is otherwise invisible: the window keeps
/// waiting for an event that will never arrive, and the only trace is a line in
/// a terminal someone has to be watching. Keep the last ones on disk.
fn install_panic_log(data_dir: &std::path::Path) {
    use std::io::Write;

    let path = data_dir.join("panic.log");
    std::panic::set_hook(Box::new(move |info| {
        let thread = std::thread::current();
        let name = thread.name().unwrap_or("unnamed");
        let location = info
            .location()
            .map(|at| format!("{}:{}", at.file(), at.line()))
            .unwrap_or_else(|| "unknown".to_string());
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let text = format!("{stamp} [{name}] {location}: {info}\n");
        eprintln!("hook: panic {text}");
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
        {
            let _ = file.write_all(text.as_bytes());
        }
    }));
}
