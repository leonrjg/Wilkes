//! Event streams that belong to one caller: the progress of something it asked
//! for, or the answer itself.

use std::convert::Infallible;

use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::IntoResponse;
use serde::Serialize;
use tokio::task::JoinHandle;
use tokio_stream::wrappers::ReceiverStream;
use tokio_stream::{Stream, StreamExt};
use wilkes_core::remote::HostEvent;

/// Send `events` to the caller until they end or the caller leaves.
///
/// A caller that leaves is noticed at once, not at the next event: `events` is
/// dropped, which is how what produces them learns of it, and `task` — what
/// produces them, when it can be stopped from outside — is aborted. A step of
/// it that cannot be interrupted completes on its own.
pub(crate) fn stream_to_caller<T: Send + 'static>(
    events: impl Stream<Item = T> + Send + Unpin + 'static,
    task: Option<JoinHandle<()>>,
    encode: impl Fn(T) -> Event + Send + 'static,
) -> impl IntoResponse {
    let (stream_tx, stream_rx) = tokio::sync::mpsc::channel::<Result<Event, Infallible>>(64);
    tokio::spawn(async move {
        let mut events = events;
        loop {
            let event = tokio::select! {
                event = events.next() => event,
                _ = stream_tx.closed() => None,
            };
            let Some(event) = event else { break };
            if stream_tx.send(Ok(encode(event))).await.is_err() {
                break;
            }
        }
        if let Some(task) = task.filter(|_| stream_tx.is_closed()) {
            task.abort();
        }
    });
    Sse::new(ReceiverStream::new(stream_rx)).keep_alive(KeepAlive::default())
}

/// An event in the form another Wilkes reads it.
pub(crate) fn host_sse_event<T: Serialize>(event: T) -> Event {
    match HostEvent::encode(&event) {
        Ok(event) => Event::default().event(event.name).data(event.data),
        // Nothing the caller knows, so it ends the request as a failure rather
        // than going on without what was lost.
        Err(error) => {
            tracing::error!("an event did not serialize: {error:#}");
            Event::default().event("unserializable").data("null")
        }
    }
}
