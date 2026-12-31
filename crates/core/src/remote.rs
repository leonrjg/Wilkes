//! Another Wilkes instance, reached over its HTTP API.
//!
//! What every task that can run on another instance shares: how the host is
//! addressed and authenticated, what its failures are, how its event streams
//! are read, and how a cancellation reaches a request already sent. What is
//! asked of the host belongs to the task:
//! [`crate::embed::engines::remote`] embeds there,
//! [`crate::generate::engines::remote`] generates there and
//! [`crate::read::engines::remote`] reads there.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use crate::worker::fault::{is_worker_gone, WorkerFault};

/// Reaching the host, not the answer: a host that is off is known in this
/// long, which keeps a cancelled or doomed task inside its deadline.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);

/// How long a stream may carry nothing at all. The host sends a keep-alive
/// every few seconds however long a model takes to load or to answer,
/// so this bounds a host that vanished and not one that is busy.
pub(crate) const SILENCE_TIMEOUT: Duration = Duration::from_secs(60);

/// Cancellation for one task's requests to a remote host, owned by the context
/// that seals its workers.
///
/// Sealed, every request in flight returns at once and every new one fails
/// before it is sent; unsealed, requests go out again. A request takes the
/// token current when it starts, so an unseal never revives a cancelled one.
#[derive(Debug, Default)]
pub struct RemoteSeal {
    current: Mutex<CancellationToken>,
}

impl RemoteSeal {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn seal(&self) {
        self.current
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .cancel();
    }

    pub fn unseal(&self) {
        let mut current = self
            .current
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if current.is_cancelled() {
            *current = CancellationToken::new();
        }
    }

    /// Drop every request in flight and admit new ones straight away: the
    /// counterpart of killing a worker without sealing it.
    pub fn interrupt(&self) {
        let mut current = self
            .current
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        std::mem::take(&mut *current).cancel();
    }

    /// The token a request starting now is cancelled by.
    pub fn token(&self) -> CancellationToken {
        self.current
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }
}

pub(crate) fn cancelled() -> anyhow::Error {
    WorkerFault::gone("the request to the other Wilkes was cancelled")
}

/// A failure on the host, and whether it was the host's worker ending. That
/// distinction has to cross: a caller with a list to work through goes on
/// after one failed item, but stops when the next one would start a worker.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct HostFailure {
    pub message: String,
    pub worker_gone: bool,
}

impl HostFailure {
    pub fn of(error: &anyhow::Error) -> Self {
        Self {
            message: format!("{error:#}"),
            worker_gone: is_worker_gone(error),
        }
    }

    pub(crate) fn into_error(self, host: &RemoteHost) -> anyhow::Error {
        let message = format!("Wilkes host {}: {}", host.base_url(), self.message);
        if self.worker_gone {
            WorkerFault::gone(message)
        } else {
            anyhow::anyhow!(message)
        }
    }
}

/// A Wilkes instance's HTTP API.
#[derive(Clone, Debug)]
pub struct RemoteHost {
    base_url: String,
    token: Option<String>,
    client: reqwest::Client,
}

impl RemoteHost {
    /// `address` is the host's base URL; a bare `host:port` is read as HTTP.
    pub fn new(address: &str, token: Option<String>) -> anyhow::Result<Self> {
        let base_url = normalize_address(address)?;
        let client = reqwest::Client::builder()
            // A host on the LAN or a tailnet is not reachable through a
            // system proxy.
            .no_proxy()
            .connect_timeout(CONNECT_TIMEOUT)
            .build()?;
        Ok(Self {
            base_url,
            token,
            client,
        })
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub(crate) fn request(&self, method: reqwest::Method, path: &str) -> reqwest::RequestBuilder {
        let builder = self
            .client
            .request(method, format!("{}{path}", self.base_url));
        match &self.token {
            Some(token) => builder.bearer_auth(token),
            None => builder,
        }
    }

    /// Send a request and turn every way it can fail into a fault: an
    /// unreachable host is gone, and any refusal it answers with is reported.
    pub(crate) async fn send(
        &self,
        request: reqwest::RequestBuilder,
    ) -> anyhow::Result<reqwest::Response> {
        let response = request.send().await.map_err(|error| {
            WorkerFault::gone(format!(
                "Wilkes host {} is unreachable: {error}",
                self.base_url
            ))
        })?;
        let status = response.status();
        if status.is_success() {
            return Ok(response);
        }
        if status == reqwest::StatusCode::UNAUTHORIZED {
            return Err(WorkerFault::reported(format!(
                "Wilkes host {} refused the token",
                self.base_url
            )));
        }
        let body = response.text().await.unwrap_or_default();
        let detail = serde_json::from_str::<serde_json::Value>(&body)
            .ok()
            .and_then(|value| {
                value
                    .get("error")
                    .and_then(|e| e.as_str())
                    .map(str::to_string)
            })
            .unwrap_or(body);
        Err(WorkerFault::reported(format!(
            "Wilkes host {} answered {status}: {detail}",
            self.base_url
        )))
    }

    /// Send a request the host answers with an event stream.
    ///
    /// With `silence`, a host that sends nothing for that long — not even a
    /// keep-alive — is gone. Only for streams the host keeps alive.
    pub(crate) async fn open_stream(
        &self,
        request: reqwest::RequestBuilder,
        silence: Option<Duration>,
    ) -> anyhow::Result<HostStream> {
        Ok(HostStream {
            base_url: self.base_url.clone(),
            response: self.send(request).await?,
            buffer: SseBuffer::default(),
            ready: VecDeque::new(),
            silence,
        })
    }
}

/// `http://host:port` with no trailing slash. A bare `host:port` is HTTP; any
/// scheme but HTTP or HTTPS is refused.
pub fn normalize_address(address: &str) -> anyhow::Result<String> {
    let trimmed = address.trim().trim_end_matches('/');
    anyhow::ensure!(!trimmed.is_empty(), "The other Wilkes has no address");
    let with_scheme = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    };
    let url = reqwest::Url::parse(&with_scheme)
        .map_err(|error| anyhow::anyhow!("'{address}' is not an address: {error}"))?;
    anyhow::ensure!(
        matches!(url.scheme(), "http" | "https"),
        "The other Wilkes must be reached over HTTP or HTTPS, not {}",
        url.scheme()
    );
    anyhow::ensure!(url.host_str().is_some(), "'{address}' names no host");
    anyhow::ensure!(
        url.path() == "/" || url.path().is_empty(),
        "The other Wilkes's address is its base URL, with no path"
    );
    Ok(with_scheme)
}

/// One server-sent event: its name, and its data as sent.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostEvent {
    pub name: String,
    pub data: String,
}

impl HostEvent {
    /// The wire form of `event`, whose type is tagged `event` with its content
    /// in `data`. JSON, so that text with line breaks in it survives a format
    /// that is made of lines.
    pub fn encode<T: Serialize>(event: &T) -> anyhow::Result<Self> {
        let value = serde_json::to_value(event)?;
        let name = value
            .get("event")
            .and_then(|name| name.as_str())
            .ok_or_else(|| anyhow::anyhow!("an event without a name cannot be sent"))?
            .to_string();
        let data = value.get("data").unwrap_or(&serde_json::Value::Null);
        Ok(Self {
            name,
            data: data.to_string(),
        })
    }

    /// The inverse of [`Self::encode`].
    pub fn decode<T: DeserializeOwned>(&self) -> anyhow::Result<T> {
        let data: serde_json::Value = serde_json::from_str(&self.data)?;
        Ok(serde_json::from_value(
            serde_json::json!({ "event": self.name, "data": data }),
        )?)
    }
}

/// The events of one reply, read as they arrive. Dropping it closes the
/// connection, which is how the host learns its caller has gone.
pub(crate) struct HostStream {
    base_url: String,
    response: reqwest::Response,
    buffer: SseBuffer,
    ready: VecDeque<HostEvent>,
    silence: Option<Duration>,
}

impl HostStream {
    /// The next event. A stream is over when the caller has read the event
    /// that ends it, so one that merely stops is the host having gone.
    pub(crate) async fn next(&mut self) -> anyhow::Result<HostEvent> {
        loop {
            if let Some(event) = self.ready.pop_front() {
                return Ok(event);
            }
            let chunk = match self.silence {
                Some(silence) => tokio::time::timeout(silence, self.response.chunk())
                    .await
                    .map_err(|_| {
                        WorkerFault::gone(format!(
                            "Wilkes host {} sent nothing for {} seconds",
                            self.base_url,
                            silence.as_secs()
                        ))
                    })?,
                None => self.response.chunk().await,
            };
            let chunk = chunk.map_err(|error| {
                WorkerFault::gone(format!(
                    "Wilkes host {} stopped answering: {error}",
                    self.base_url
                ))
            })?;
            let Some(chunk) = chunk else {
                return Err(WorkerFault::gone(format!(
                    "Wilkes host {} ended its answer without finishing it",
                    self.base_url
                )));
            };
            self.ready.extend(self.buffer.push(&chunk));
        }
    }
}

/// Server-sent events, split out of a byte stream that may cut one anywhere.
#[derive(Default)]
struct SseBuffer {
    pending: Vec<u8>,
}

impl SseBuffer {
    fn push(&mut self, bytes: &[u8]) -> Vec<HostEvent> {
        self.pending.extend_from_slice(bytes);
        let mut events = Vec::new();
        while let Some(end) = find_event_end(&self.pending) {
            let raw: Vec<u8> = self.pending.drain(..end.0 + end.1).collect();
            let text = String::from_utf8_lossy(&raw[..end.0]).into_owned();
            events.extend(split_event(&text));
        }
        events
    }
}

/// Where the first complete event ends: its length and the separator's.
fn find_event_end(bytes: &[u8]) -> Option<(usize, usize)> {
    let lf = bytes.windows(2).position(|w| w == b"\n\n").map(|i| (i, 2));
    let crlf = bytes
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map(|i| (i, 4));
    match (lf, crlf) {
        (Some(a), Some(b)) => Some(if a.0 <= b.0 { a } else { b }),
        (a, b) => a.or(b),
    }
}

/// `None` for a comment-only event, which is a keep-alive.
fn split_event(text: &str) -> Option<HostEvent> {
    let mut name = None;
    let mut data = String::new();
    for line in text.lines() {
        if let Some(value) = line.strip_prefix("event:") {
            name = Some(value.trim().to_string());
        } else if let Some(value) = line.strip_prefix("data:") {
            if !data.is_empty() {
                data.push('\n');
            }
            data.push_str(value.strip_prefix(' ').unwrap_or(value));
        }
    }
    name.map(|name| HostEvent { name, data })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_are_base_urls() {
        assert_eq!(
            normalize_address("mini.local:2020").unwrap(),
            "http://mini.local:2020"
        );
        assert_eq!(
            normalize_address(" https://mini.example/ ").unwrap(),
            "https://mini.example"
        );
        assert!(normalize_address("").is_err());
        assert!(normalize_address("ftp://mini:21").is_err());
        assert!(normalize_address("http://mini:2020/api").is_err());
    }

    #[test]
    fn events_survive_arbitrary_cuts() {
        let stream = "event: token\ndata: \"é\\n\"\n\n:\n\nevent: done\ndata: \n\n";
        let mut buffer = SseBuffer::default();
        let mut events = Vec::new();
        for byte in stream.as_bytes() {
            events.extend(buffer.push(&[*byte]));
        }
        assert_eq!(
            events,
            [
                HostEvent {
                    name: "token".to_string(),
                    data: "\"é\\n\"".to_string()
                },
                HostEvent {
                    name: "done".to_string(),
                    data: String::new()
                },
            ]
        );
    }

    #[test]
    fn an_interrupt_drops_what_is_in_flight_and_admits_what_follows() {
        let seal = RemoteSeal::new();
        let in_flight = seal.token();
        seal.interrupt();
        assert!(in_flight.is_cancelled());
        assert!(!seal.token().is_cancelled());
    }
}
