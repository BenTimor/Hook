use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use crate::types::{CodeRuntime, Execution, Host, RunRequest};

/// A runtime that answers from a script.
///
/// The engine's tests use it to check the loop, the timeout rule and provenance
/// without a JavaScript engine in the way.
#[derive(Default)]
pub struct MockRuntime {
    responses: Mutex<VecDeque<Execution>>,
    requests: Mutex<Vec<RunRequest>>,
}

impl MockRuntime {
    pub fn new(responses: Vec<Execution>) -> Self {
        Self {
            responses: Mutex::new(responses.into()),
            requests: Mutex::new(Vec::new()),
        }
    }

    pub fn requests(&self) -> Vec<RunRequest> {
        self.requests.lock().expect("mock runtime poisoned").clone()
    }
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
impl CodeRuntime for MockRuntime {
    async fn run(&self, request: RunRequest, _host: Arc<dyn Host>) -> Execution {
        self.requests
            .lock()
            .expect("mock runtime poisoned")
            .push(request.clone());
        self.responses
            .lock()
            .expect("mock runtime poisoned")
            .pop_front()
            .unwrap_or_else(|| Execution::ok(None, String::new(), String::new()))
    }
}
