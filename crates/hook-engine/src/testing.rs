//! A model that answers from a script, for tests.
//!
//! It records every request, so a test can assert that the prefix grew by
//! appending and nothing else.

use std::collections::VecDeque;
use std::sync::Mutex;

use hook_code::Cancellation;

use crate::events::{EngineEvent, EventSink};
use crate::model::{Completion, Model, ModelError, Request};

#[derive(Default)]
pub struct ScriptedModel {
    steps: Mutex<VecDeque<Completion>>,
    requests: Mutex<Vec<Request>>,
}

impl ScriptedModel {
    pub fn new(steps: Vec<Completion>) -> Self {
        Self {
            steps: Mutex::new(steps.into()),
            requests: Mutex::new(Vec::new()),
        }
    }

    pub fn requests(&self) -> Vec<Request> {
        self.requests.lock().expect("scripted model poisoned").clone()
    }
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
impl Model for ScriptedModel {
    async fn complete(
        &self,
        request: &Request,
        events: &dyn EventSink,
        cancel: &Cancellation,
    ) -> Result<Completion, ModelError> {
        if cancel.is_cancelled() {
            return Err(ModelError::Cancelled);
        }

        self.requests
            .lock()
            .expect("scripted model poisoned")
            .push(request.clone());

        let completion = self
            .steps
            .lock()
            .expect("scripted model poisoned")
            .pop_front()
            .ok_or_else(|| ModelError::Failed("the scripted model ran out of steps".into()))?;

        if completion.message.tool_calls.is_empty() && !completion.message.content.is_empty() {
            events.event(EngineEvent::TextDelta(completion.message.content.clone()));
        }

        Ok(completion)
    }
}
