//! What arrives while a turn is already running.
//!
//! A turn is a chain of long awaits: a model stream, then a script, then
//! another stream. A person who types a second message while that happens must
//! not wait for the turn to end — it interrupts the step in flight and the loop
//! reads it as the newest word. A background job that finished is the same kind
//! of arrival. The host pushes both here; the engine decides when they join the
//! history, because the engine is the only place that knows the order a request
//! can be built in.
//!
//! The host also wakes the inbox with no message when the turn is stopped, so a
//! script running under a Stop is noticed at once instead of at the end of the
//! script. The engine tells the two apart by asking its own cancel flag.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex, MutexGuard};
use std::task::{Context, Poll, Waker};

use crate::message::Message;

/// The inbox one turn reads: shared with the host that fills it.
#[derive(Default)]
pub struct Steer {
    inner: Mutex<Inner>,
}

#[derive(Default)]
struct Inner {
    queue: VecDeque<Message>,
    waker: Option<Waker>,
    /// Something happened that a waiter must look at even when no message is
    /// queued: the host woke the loop.
    woken: bool,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|error| error.into_inner())
}

/// A handle to the turn's inbox.
pub type SteerHandle = Arc<Steer>;

impl Steer {
    pub fn new() -> SteerHandle {
        Arc::new(Self::default())
    }

    /// A message for the running turn: it interrupts the step in flight.
    pub fn push(&self, message: Message) {
        let waker = {
            let mut inner = lock(&self.inner);
            inner.queue.push_back(message);
            inner.woken = true;
            inner.waker.take()
        };
        if let Some(waker) = waker {
            waker.wake();
        }
    }

    /// Wake the loop with no message. A host calls this when the turn is
    /// stopped, so a step that is waiting on something long looks at its cancel
    /// flag now instead of in its own time.
    pub fn wake(&self) {
        let waker = {
            let mut inner = lock(&self.inner);
            inner.woken = true;
            inner.waker.take()
        };
        if let Some(waker) = waker {
            waker.wake();
        }
    }

    /// Every message queued so far, in the order they arrived.
    pub fn take(&self) -> Vec<Message> {
        let mut inner = lock(&self.inner);
        inner.queue.drain(..).collect()
    }

    /// Whether a message is waiting to be taken.
    pub fn has_items(&self) -> bool {
        !lock(&self.inner).queue.is_empty()
    }

    /// Resolves when a message arrived, the host woke the inbox, or the loop
    /// should look again. Cancel-safe: a wake that lands before the await is
    /// still seen.
    pub async fn ready(&self) {
        futures_util::future::poll_fn(|cx| self.poll_ready(cx)).await
    }

    fn poll_ready(&self, cx: &mut Context<'_>) -> Poll<()> {
        let mut inner = lock(&self.inner);
        if inner.woken || !inner.queue.is_empty() {
            inner.woken = false;
            return Poll::Ready(());
        }
        inner.waker = Some(cx.waker().clone());
        Poll::Pending
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_message_is_taken_once_in_order() {
        let steer = Steer::new();
        assert!(!steer.has_items());
        steer.push(Message::user("one"));
        steer.push(Message::system("two"));
        assert!(steer.has_items());
        let items = steer.take();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].content, "one");
        assert_eq!(items[1].content, "two");
        assert!(!steer.has_items());
        assert!(steer.take().is_empty());
    }

    /// Whether `ready` is pending right now, without blocking.
    fn pending(steer: &Steer) -> bool {
        use futures_util::future::{self, Either};
        let mut ready = Box::pin(steer.ready());
        matches!(
            futures::executor::block_on(future::select(ready.as_mut(), future::ready(()))),
            Either::Right(_)
        )
    }

    #[test]
    fn a_wake_without_a_message_resolves_ready_and_leaves_the_queue_empty() {
        let steer = Steer::new();
        assert!(pending(&steer));
        steer.wake();
        futures::executor::block_on(steer.ready());
        assert!(!steer.has_items());
        // The wake was consumed; the next await is pending again.
        assert!(pending(&steer));
    }

    #[test]
    fn a_push_before_the_wait_is_not_lost() {
        let steer = Steer::new();
        steer.push(Message::user("ready already"));
        assert!(!pending(&steer));
        futures::executor::block_on(steer.ready());
        assert!(steer.has_items());
    }
}
