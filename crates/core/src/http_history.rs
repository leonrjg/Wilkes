//! Session-only history of HTTP calls initiated by Wilkes. Library-internal
//! traffic is deliberately outside this boundary. Timing ends at response
//! headers, so streaming responses are never buffered or delayed for logging.
//!
//! The response body is recorded as whoever reads it reads it: a
//! [`TappedBody`] copies the first [`BODY_CAPTURE_LIMIT`] bytes of a textual
//! body aside on their way to the reader, and counts the rest. Nothing reads a
//! body for the history's sake, so a body nobody reads is recorded as unread.
use std::collections::VecDeque;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::LazyLock;
use std::task::{Context, Poll};
use std::time::Instant;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

const CAPACITY: usize = 500;
/// The most of one response body the history keeps. With [`CAPACITY`] calls
/// that bounds the bodies held at 16 MB.
pub const BODY_CAPTURE_LIMIT: usize = 32 * 1024;
static HISTORY: LazyLock<Mutex<History>> = LazyLock::new(|| Mutex::new(History::default()));
static ENABLED: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct HttpCall {
    pub id: String,
    pub started_at: String,
    pub source: String,
    pub method: String,
    pub url: String,
    pub status: Option<u16>,
    pub duration_ms: Option<u64>,
    pub error: Option<String>,
    /// What came back after the headers; `None` until headers arrive, and for
    /// a call that never got any.
    pub response: Option<HttpResponseRecord>,
}

/// A response body as far as its reader has read it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct HttpResponseRecord {
    pub content_type: Option<String>,
    /// Bytes the reader has consumed so far.
    pub bytes_read: u64,
    /// The start of the body as text. `None` for a body that is not text —
    /// a declared binary type, or bytes that are not UTF-8.
    pub body: Option<String>,
    /// More was read than `body` holds.
    pub body_truncated: bool,
    /// The reader reached the end of the body. False while it is still
    /// reading, and for a body it stopped reading early or that failed.
    pub finished: bool,
}

#[derive(Default)]
struct History {
    calls: VecDeque<HttpCall>,
}

impl History {
    fn update(&mut self, call: HttpCall, started: bool) {
        if let Some(held) = self.calls.iter_mut().find(|held| held.id == call.id) {
            *held = call;
        } else if started {
            self.calls.push_back(call);
            if self.calls.len() > CAPACITY {
                self.calls.pop_front();
            }
        }
        // A late completion must never restore a cleared or evicted call.
    }
}

// Enabled only by the host's logging initialization. Worker processes use
// init_logging_stderr and never collect or forward HTTP history.
pub fn enable() {
    ENABLED.store(true, Ordering::Relaxed);
}

fn publish(call: HttpCall, started: bool) {
    HISTORY.lock().update(call, started);
}

pub fn get_calls() -> Vec<HttpCall> {
    HISTORY.lock().calls.iter().rev().cloned().collect()
}

pub fn clear_calls() {
    HISTORY.lock().calls.clear();
}

pub struct CallGuard {
    call: Option<HttpCall>,
    started: Instant,
}

impl CallGuard {
    pub fn start(source: &str, method: &str, url: &str) -> Self {
        if !ENABLED.load(Ordering::Relaxed) {
            return Self {
                call: None,
                started: Instant::now(),
            };
        }
        let call = HttpCall {
            id: uuid::Uuid::new_v4().to_string(),
            started_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true),
            source: source.into(),
            method: method.into(),
            url: url.into(),
            status: None,
            duration_ms: None,
            error: None,
            response: None,
        };
        publish(call.clone(), true);
        Self {
            call: Some(call),
            started: Instant::now(),
        }
    }

    /// Whether this call is being recorded. A body is only worth wrapping
    /// when it is.
    pub fn is_recording(&self) -> bool {
        self.call.is_some()
    }

    /// The call ended without a body to record: a transport failure, or a
    /// response whose body is read elsewhere.
    pub fn finish(mut self, status: Option<u16>, error: Option<String>) {
        if let Some(call) = self.complete(status, error) {
            publish(call, false);
        }
    }

    /// Response headers arrived; the body is recorded by the returned tap as
    /// it is read.
    pub fn respond(mut self, status: u16, content_type: Option<&str>) -> BodyTap {
        let call = self.complete(Some(status), None).map(|mut call| {
            call.response = Some(HttpResponseRecord {
                content_type: content_type.map(str::to_string),
                ..HttpResponseRecord::default()
            });
            publish(call.clone(), false);
            call
        });
        BodyTap {
            call,
            captured: Vec::new(),
            capture: content_type.is_none_or(is_textual),
            published_at_limit: false,
        }
    }

    fn complete(&mut self, status: Option<u16>, error: Option<String>) -> Option<HttpCall> {
        let mut call = self.call.take()?;
        call.status = status;
        call.error = error;
        call.duration_ms = Some(self.started.elapsed().as_millis().min(u64::MAX as u128) as u64);
        Some(call)
    }
}

/// Whether a `Content-Type` names text worth showing. Anything else is
/// counted, not kept: a PDF's bytes say nothing in a request log.
fn is_textual(content_type: &str) -> bool {
    let essence = content_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    essence.starts_with("text/")
        || essence.ends_with("/json")
        || essence.ends_with("+json")
        || essence.ends_with("/xml")
        || essence.ends_with("+xml")
        || matches!(
            essence.as_str(),
            "application/javascript"
                | "application/x-ndjson"
                | "application/x-www-form-urlencoded"
                | "application/problem+json"
        )
}

/// Records one response body as its reader consumes it; publishes at the
/// capture limit and when the body ends, fails or is dropped.
pub struct BodyTap {
    call: Option<HttpCall>,
    captured: Vec<u8>,
    capture: bool,
    published_at_limit: bool,
}

impl BodyTap {
    /// A chunk the reader has just received.
    pub fn observe(&mut self, chunk: &[u8]) {
        let Some(response) = self.call.as_mut().and_then(|call| call.response.as_mut()) else {
            return;
        };
        response.bytes_read += chunk.len() as u64;
        if !self.capture {
            return;
        }
        let room = BODY_CAPTURE_LIMIT.saturating_sub(self.captured.len());
        self.captured
            .extend_from_slice(&chunk[..room.min(chunk.len())]);
        if chunk.len() > room && !self.published_at_limit {
            // A stream that stays open — server-sent events — would otherwise
            // show nothing of its body until it closes.
            self.published_at_limit = true;
            self.publish(false);
        }
    }

    /// The reader reached the end of the body.
    pub fn end(mut self) {
        self.publish(true);
        self.call = None;
    }

    /// The body failed partway.
    pub fn fail(mut self, error: String) {
        if let Some(call) = self.call.as_mut() {
            call.error = Some(format!("Response body failed: {error}"));
        }
        self.publish(false);
        self.call = None;
    }

    fn publish(&mut self, finished: bool) {
        let Some(call) = self.call.as_mut() else {
            return;
        };
        let Some(response) = call.response.as_mut() else {
            return;
        };
        response.finished = finished;
        response.body_truncated = self.capture && response.bytes_read > self.captured.len() as u64;
        response.body = if self.capture {
            captured_text(&self.captured, response.body_truncated)
        } else {
            None
        };
        publish(call.clone(), false);
    }
}

impl Drop for BodyTap {
    fn drop(&mut self) {
        // The reader let go before the end: what it read is what there is.
        self.publish(false);
    }
}

/// The captured bytes as text, or `None` when they are not text. A cut made
/// by the capture limit may split a character, and that tail is dropped.
fn captured_text(captured: &[u8], truncated: bool) -> Option<String> {
    match std::str::from_utf8(captured) {
        Ok(text) => Some(text.to_string()),
        Err(error) if truncated && error.error_len().is_none() => {
            Some(String::from_utf8_lossy(&captured[..error.valid_up_to()]).into_owned())
        }
        Err(_) => None,
    }
}

/// An HTTP body that passes every frame through to its reader and records
/// the data in a [`BodyTap`] on the way.
pub struct TappedBody<B> {
    inner: B,
    tap: Option<BodyTap>,
}

impl<B> TappedBody<B> {
    pub fn new(inner: B, tap: BodyTap) -> Self {
        Self {
            inner,
            tap: Some(tap),
        }
    }
}

impl<B> http_body::Body for TappedBody<B>
where
    B: http_body::Body + Unpin,
    B::Data: AsRef<[u8]>,
    B::Error: std::fmt::Display,
{
    type Data = B::Data;
    type Error = B::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<http_body::Frame<Self::Data>, Self::Error>>> {
        let this = &mut *self;
        let polled = Pin::new(&mut this.inner).poll_frame(cx);
        match &polled {
            Poll::Ready(Some(Ok(frame))) => {
                if let (Some(data), Some(tap)) = (frame.data_ref(), this.tap.as_mut()) {
                    tap.observe(data.as_ref());
                }
            }
            Poll::Ready(Some(Err(error))) => {
                if let Some(tap) = this.tap.take() {
                    tap.fail(error.to_string());
                }
            }
            Poll::Ready(None) => {
                if let Some(tap) = this.tap.take() {
                    tap.end();
                }
            }
            Poll::Pending => {}
        }
        polled
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> http_body::SizeHint {
        self.inner.size_hint()
    }
}

/// Record `response`'s body as its reader reads it. The response comes back
/// with the same status, headers, URL and extensions, and a body that streams
/// exactly as before.
fn tap_response(guard: CallGuard, response: reqwest::Response) -> reqwest::Response {
    use reqwest::ResponseBuilderExt;

    if !guard.is_recording() {
        return response;
    }
    let tap = guard.respond(response.status().as_u16(), content_type(response.headers()));
    let url = response.url().clone();
    let (mut parts, body) = http::Response::<reqwest::Body>::from(response).into_parts();
    // The conversion out of `reqwest::Response` leaves its URL behind; the
    // conversion back reads it from this extension.
    if let Ok(marker) = http::Response::builder().url(url).body(()) {
        parts.extensions.extend(marker.into_parts().0.extensions);
    }
    let body = reqwest::Body::wrap(TappedBody::new(body, tap));
    reqwest::Response::from(http::Response::from_parts(parts, body))
}

pub fn content_type(headers: &http::HeaderMap) -> Option<&str> {
    headers
        .get(http::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
}

impl Drop for CallGuard {
    fn drop(&mut self) {
        if let Some(call) = self.complete(None, Some("Cancelled before response headers".into())) {
            publish(call, false);
        }
    }
}

#[async_trait::async_trait]
pub trait LoggedRequest {
    async fn logged_send(self, source: &str) -> Result<reqwest::Response, reqwest::Error>;
}

#[async_trait::async_trait]
impl LoggedRequest for reqwest::RequestBuilder {
    async fn logged_send(self, source: &str) -> Result<reqwest::Response, reqwest::Error> {
        let (client, request) = self.build_split();
        let request = request?;
        let guard = CallGuard::start(source, request.method().as_str(), request.url().as_str());
        match client.execute(request).await {
            Ok(response) => Ok(tap_response(guard, response)),
            Err(error) => {
                guard.finish(
                    None,
                    Some(crate::network::error_chain_message(&error, None)),
                );
                Err(error)
            }
        }
    }
}

/// A blocking response cannot be rebuilt around a wrapped body the way an
/// async one is, so this reads the body whole before returning it — under the
/// request's own timeout — and hands back a response over those bytes. For
/// the small replies blocking calls read whole anyway, never a download.
pub trait LoggedBlockingRequest {
    fn logged_send(self, source: &str) -> Result<reqwest::blocking::Response, reqwest::Error>;
}

impl LoggedBlockingRequest for reqwest::blocking::RequestBuilder {
    fn logged_send(self, source: &str) -> Result<reqwest::blocking::Response, reqwest::Error> {
        use reqwest::ResponseBuilderExt;

        let (client, request) = self.build_split();
        let request = request?;
        let guard = CallGuard::start(source, request.method().as_str(), request.url().as_str());
        let response = match client.execute(request) {
            Ok(response) => response,
            Err(error) => {
                guard.finish(
                    None,
                    Some(crate::network::error_chain_message(&error, None)),
                );
                return Err(error);
            }
        };
        let mut tap = guard.respond(response.status().as_u16(), content_type(response.headers()));
        let mut rebuilt = http::Response::builder()
            .status(response.status())
            .version(response.version())
            .url(response.url().clone());
        if let Some(headers) = rebuilt.headers_mut() {
            headers.extend(
                response
                    .headers()
                    .iter()
                    .map(|(name, value)| (name.clone(), value.clone())),
            );
        }
        let body = match response.bytes() {
            Ok(body) => body,
            Err(error) => {
                tap.fail(crate::network::error_chain_message(&error, None));
                return Err(error);
            }
        };
        tap.observe(&body);
        tap.end();
        Ok(rebuilt
            .body(body)
            .map(reqwest::blocking::Response::from)
            .expect("status, version and headers copied from a response are valid"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(index: usize) -> HttpCall {
        HttpCall {
            id: index.to_string(),
            started_at: String::new(),
            source: "test".into(),
            method: "GET".into(),
            url: "https://test/".into(),
            status: None,
            duration_ms: None,
            error: None,
            response: None,
        }
    }

    #[test]
    fn retains_latest_500_starts_and_never_restores_evicted_or_cleared_calls() {
        let mut history = History::default();
        for index in 0..501 {
            history.update(call(index), true);
        }
        assert_eq!(history.calls.len(), 500);
        assert_eq!(history.calls.front().unwrap().id, "1");
        let mut completed = call(0);
        completed.status = Some(200);
        completed.duration_ms = Some(10);
        history.update(completed.clone(), false);
        assert_eq!(history.calls.len(), 500);
        completed.id = "1".into();
        history.update(completed.clone(), false);
        assert_eq!(history.calls.front().unwrap().status, Some(200));
        history.calls.clear();
        history.update(completed, false);
        assert!(history.calls.is_empty());
    }

    #[tokio::test]
    async fn captures_complete_urls_and_transport_errors() {
        enable();
        let source = uuid::Uuid::new_v4().to_string();
        let mut server = mockito::Server::new_async().await;
        let mock = server
            .mock("POST", "/request")
            .match_query(mockito::Matcher::UrlEncoded(
                "arbitrary_credential".into(),
                "secret".into(),
            ))
            .with_status(503)
            .with_body("response remains readable")
            .expect(2)
            .create_async()
            .await;
        let url = format!("{}/request?arbitrary_credential=secret", server.url());
        let response = reqwest::Client::new()
            .post(&url)
            .header("Authorization", "Bearer hidden-token")
            .body("private payload")
            .logged_send(&source)
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 503);
        assert_eq!(response.text().await.unwrap(), "response remains readable");
        let blocking_source = source.clone();
        tokio::task::spawn_blocking(move || {
            let response = reqwest::blocking::Client::new()
                .post(&url)
                .logged_send(&blocking_source)
                .unwrap();
            assert_eq!(response.status().as_u16(), 503);
        })
        .await
        .unwrap();
        drop(CallGuard::start(
            &source,
            "GET",
            "https://user:password@example.test/cancelled?key=value#fragment",
        ));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);
        let failed_url = format!("http://{address}/failure?token=private");
        assert!(reqwest::Client::new()
            .get(&failed_url)
            .logged_send(&source)
            .await
            .is_err());
        let held: Vec<_> = get_calls()
            .into_iter()
            .filter(|call| call.source == source)
            .collect();
        assert_eq!(held.len(), 4);
        assert!(held.iter().all(|call| call.duration_ms.is_some()));
        assert_eq!(
            held.iter().filter(|call| call.status == Some(503)).count(),
            2
        );
        assert!(held
            .iter()
            .any(|call| call.error.as_deref() == Some("Cancelled before response headers")));
        assert_eq!(
            held.iter()
                .filter(|call| call.url.ends_with("/request?arbitrary_credential=secret"))
                .count(),
            2
        );
        assert!(held
            .iter()
            .any(|call| call.url
                == "https://user:password@example.test/cancelled?key=value#fragment"));
        let failed = held.iter().find(|call| call.url == failed_url).unwrap();
        assert!(failed.error.as_ref().unwrap().contains(&failed_url));
        assert!(failed.response.is_none());
        mock.assert_async().await;
    }

    fn calls_from(source: &str) -> Vec<HttpCall> {
        get_calls()
            .into_iter()
            .filter(|call| call.source == source)
            .collect()
    }

    #[tokio::test]
    async fn records_the_response_body_its_reader_reads() {
        enable();
        let source = uuid::Uuid::new_v4().to_string();
        let mut server = mockito::Server::new_async().await;
        let _error = server
            .mock("GET", "/error")
            .with_status(500)
            .with_header("content-type", "application/json; charset=utf-8")
            .with_body(r#"{"error":"model is not loaded"}"#)
            .create_async()
            .await;
        let url = format!("{}/error", server.url());
        let response = reqwest::Client::new()
            .get(&url)
            .logged_send(&source)
            .await
            .unwrap();
        // The reader gets the response as it was: URL, status, body.
        assert_eq!(response.url().as_str(), url);
        assert_eq!(response.status().as_u16(), 500);
        assert_eq!(response.content_length(), Some(31));
        assert!(response.error_for_status_ref().is_err());
        assert_eq!(
            response.text().await.unwrap(),
            r#"{"error":"model is not loaded"}"#
        );

        let held = calls_from(&source);
        assert_eq!(held.len(), 1);
        assert_eq!(
            held[0].response,
            Some(HttpResponseRecord {
                content_type: Some("application/json; charset=utf-8".into()),
                bytes_read: 31,
                body: Some(r#"{"error":"model is not loaded"}"#.into()),
                body_truncated: false,
                finished: true,
            })
        );
    }

    #[tokio::test]
    async fn counts_binary_and_overlong_bodies_without_keeping_them_whole() {
        enable();
        let source = uuid::Uuid::new_v4().to_string();
        let mut server = mockito::Server::new_async().await;
        let _binary = server
            .mock("GET", "/document.pdf")
            .with_header("content-type", "application/pdf")
            .with_body(b"%PDF-1.7 \xff\xfe")
            .create_async()
            .await;
        // A multi-byte character straddles the capture limit.
        let long = format!("{}é{}", "a".repeat(BODY_CAPTURE_LIMIT - 1), "b".repeat(100));
        let _long = server
            .mock("GET", "/long")
            .with_header("content-type", "text/plain")
            .with_body(&long)
            .create_async()
            .await;
        let _unread = server
            .mock("GET", "/unread")
            .with_header("content-type", "text/plain")
            .with_body("never read")
            .create_async()
            .await;
        let client = reqwest::Client::new();
        let pdf = client
            .get(format!("{}/document.pdf", server.url()))
            .logged_send(&source)
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap();
        let text = client
            .get(format!("{}/long", server.url()))
            .logged_send(&source)
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert_eq!(text, long);
        drop(
            client
                .get(format!("{}/unread", server.url()))
                .logged_send(&source)
                .await
                .unwrap(),
        );

        let held = calls_from(&source);
        let record = |suffix: &str| {
            held.iter()
                .find(|call| call.url.ends_with(suffix))
                .and_then(|call| call.response.clone())
                .unwrap()
        };
        let binary = record("/document.pdf");
        assert_eq!(binary.bytes_read, pdf.len() as u64);
        assert_eq!(binary.body, None);
        assert!(binary.finished);

        let truncated = record("/long");
        assert_eq!(truncated.bytes_read, long.len() as u64);
        assert!(truncated.body_truncated);
        assert_eq!(truncated.body.unwrap(), "a".repeat(BODY_CAPTURE_LIMIT - 1));
        assert!(truncated.finished);

        let unread = record("/unread");
        assert_eq!(unread.bytes_read, 0);
        assert!(!unread.finished);
    }

    #[tokio::test]
    async fn a_blocking_call_records_its_body_and_still_returns_it() {
        enable();
        let source = uuid::Uuid::new_v4().to_string();
        let mut server = mockito::Server::new_async().await;
        let _tags = server
            .mock("GET", "/api/tags")
            .with_header("content-type", "application/json")
            .with_body(r#"{"models":[]}"#)
            .create_async()
            .await;
        let url = format!("{}/api/tags", server.url());
        let blocking_source = source.clone();
        let (status, content_type, read_url, body) = tokio::task::spawn_blocking(move || {
            let response = reqwest::blocking::Client::new()
                .get(&url)
                .logged_send(&blocking_source)
                .unwrap();
            (
                response.status().as_u16(),
                response.headers()[http::header::CONTENT_TYPE].clone(),
                response.url().to_string(),
                response.text().unwrap(),
            )
        })
        .await
        .unwrap();
        assert_eq!(status, 200);
        assert_eq!(content_type, "application/json");
        assert!(read_url.ends_with("/api/tags"));
        assert_eq!(body, r#"{"models":[]}"#);

        let held = calls_from(&source);
        let response = held[0].response.clone().unwrap();
        assert_eq!(response.body.as_deref(), Some(r#"{"models":[]}"#));
        assert!(response.finished);
    }

    #[test]
    fn textual_content_types() {
        for textual in [
            "text/plain",
            "text/event-stream",
            "application/json",
            "application/json; charset=utf-8",
            "application/vnd.api+json",
            "application/xml",
            "application/atom+xml",
            "application/x-ndjson",
        ] {
            assert!(is_textual(textual), "{textual}");
        }
        for binary in ["application/pdf", "image/png", "application/octet-stream"] {
            assert!(!is_textual(binary), "{binary}");
        }
    }
}
