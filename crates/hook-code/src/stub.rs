use std::sync::Arc;

use crate::types::{CodeRuntime, Execution, Host, RunRequest};

/// The browser's runtime is a Worker, which lands with the browser work. Until
/// then the crate still has to compile for `wasm32`, so this is the honest
/// answer: no interpreter in this build.
#[derive(Clone, Debug, Default)]
pub struct QuickJsRuntime;

#[async_trait::async_trait]
impl CodeRuntime for QuickJsRuntime {
    async fn run(&self, _request: RunRequest, _host: Arc<dyn Host>) -> Execution {
        Execution::internal("the code runtime is not available in this build")
    }
}
