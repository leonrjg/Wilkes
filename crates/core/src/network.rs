use crate::http_history::LoggedRequest;
use std::error::Error as StdError;
use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use reqwest::header::{CONTENT_LENGTH, CONTENT_RANGE, ETAG, LOCATION, RETRY_AFTER};
use reqwest::StatusCode;
use serde::de::DeserializeOwned;

/// How long a single provider request may take, end to end.
///
/// Explicit because `reqwest`'s default is no timeout at all: a provider that
/// accepts a connection and then never answers would otherwise hold the
/// request — and, for a search the user is waiting on, the UI — forever.
pub(crate) const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// Cap on a single provider response body.
///
/// Enforced twice, like the configured library download limit: against the advertised
/// `Content-Length` before reading, and against the bytes actually received,
/// because a server may under-report the header or omit it entirely. A
/// provider answer is metadata about at most a few hundred records; anything
/// past this is a misconfigured URL pointed at a bulk dump, and reading it
/// into memory is the failure, not the symptom of one.
pub(crate) const MAX_RESPONSE_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Clone, Debug)]
pub struct RetryPolicy {
    pub max_attempts: usize,
    pub base_delay: Duration,
    pub max_delay: Duration,
}

impl RetryPolicy {
    pub fn conservative() -> Self {
        Self {
            max_attempts: 3,
            base_delay: Duration::from_millis(750),
            max_delay: Duration::from_secs(8),
        }
    }
}

#[derive(Clone)]
pub struct ProviderHttpClient {
    /// Owned rather than `&'static str` because a custom integration's name
    /// comes from a manifest the user wrote at runtime. Built-in providers
    /// still pass a literal and pay one allocation per client.
    provider: Arc<str>,
    /// An initialization failure is retained and returned on use. Falling
    /// back to `Client::new()` here would silently switch back to native-tls,
    /// recreating the exact protocol failure this client explicitly avoids.
    http: Result<reqwest::Client, Arc<str>>,
    retry: RetryPolicy,
}

/// What a large download is asked for as. Wikimedia refuses those that do not
/// say what program they come from.
const CLIENT: &str = concat!("Wilkes/", env!("CARGO_PKG_VERSION"));

/// A file that is read in parts; see [`ProviderHttpClient::locate`].
#[derive(Clone, Debug)]
pub struct RemoteFile {
    url: String,
    pub length: u64,
    version: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ProviderHttpErrorKind {
    NotFound,
    RateLimited,
    Temporary,
    Http,
    Request,
    Decode,
    /// The body exceeded [`MAX_RESPONSE_BYTES`]. Not `Decode`: nothing was
    /// wrong with the bytes, there were simply too many of them, and retrying
    /// would fetch the same too-many again.
    TooLarge,
}

#[derive(Debug)]
pub struct ProviderHttpError {
    pub provider: Arc<str>,
    pub kind: ProviderHttpErrorKind,
    pub status: Option<StatusCode>,
    pub message: String,
    pub retry_after: Option<Duration>,
}

impl fmt::Display for ProviderHttpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.status {
            Some(status) => write!(
                f,
                "{} request failed with HTTP {status}: {}",
                self.provider, self.message
            ),
            None => write!(f, "{} request failed: {}", self.provider, self.message),
        }
    }
}

impl std::error::Error for ProviderHttpError {}

impl ProviderHttpClient {
    pub fn new(provider: impl Into<Arc<str>>) -> Self {
        Self::build(provider.into(), false)
    }

    /// Build a client whose redirects cannot leave the origin of the initial
    /// request. Custom manifests use this because their declared origins are
    /// part of the import-time security decision; compiled providers retain
    /// reqwest's ordinary bounded redirect behavior.
    pub fn new_origin_pinned(provider: impl Into<Arc<str>>) -> Self {
        Self::build(provider.into(), true)
    }

    fn build(provider: Arc<str>, origin_pinned: bool) -> Self {
        let builder = reqwest::Client::builder()
            // Reqwest's default backend is native-tls when any dependency
            // enables `default-tls`. On macOS that backend can reject
            // TLS-1.3-only services with OSStatus -9836 ("bad protocol
            // version"). Select rustls explicitly; Cargo features are
            // additive, so enabling rustls alone does not select it.
            .use_rustls_tls();
        let builder = if origin_pinned {
            builder.redirect(reqwest::redirect::Policy::custom(|attempt| {
                if attempt.previous().len() > 10 {
                    return attempt.error("too many redirects");
                }
                if attempt
                    .previous()
                    .first()
                    .is_some_and(|initial| initial.origin() != attempt.url().origin())
                {
                    return attempt.stop();
                }
                attempt.follow()
            }))
        } else {
            builder
        };
        let http = builder.timeout(REQUEST_TIMEOUT).build().map_err(|error| {
            let message = format!(
                "provider HTTP client could not initialize rustls: {}",
                request_error_message(&error)
            );
            tracing::error!(provider = %provider, "{message}");
            Arc::<str>::from(message)
        });
        Self {
            provider,
            http,
            retry: RetryPolicy::conservative(),
        }
    }

    #[cfg(test)]
    pub fn with_retry_policy(mut self, retry: RetryPolicy) -> Self {
        self.retry = retry;
        self
    }

    pub async fn get_status(
        &self,
        url: String,
        headers: &[(&str, String)],
    ) -> Result<StatusCode, ProviderHttpError> {
        let response = self.send_with_retry(url, headers).await?;
        Ok(response.status())
    }

    pub async fn get_json<T: DeserializeOwned>(
        &self,
        url: String,
        headers: &[(&str, String)],
    ) -> Result<T, ProviderHttpError> {
        let body = self.get_bytes(url, headers).await?;
        serde_json::from_slice::<T>(&body).map_err(|e| ProviderHttpError {
            provider: self.provider.clone(),
            kind: ProviderHttpErrorKind::Decode,
            status: None,
            message: e.to_string(),
            retry_after: None,
        })
    }

    /// The raw response body, bounded by [`MAX_RESPONSE_BYTES`].
    ///
    /// Public because a custom integration's probe shows the user the bytes a
    /// service actually returned next to what Wilkes made of them; that is the
    /// whole point of the probe, and it cannot be done from a decoded `T`.
    pub async fn get_bytes(
        &self,
        url: String,
        headers: &[(&str, String)],
    ) -> Result<Vec<u8>, ProviderHttpError> {
        let response = self.send_with_retry(url, headers).await?;
        self.read_bounded(response).await
    }

    /// Finds where a large file is really kept, and how long it is, so that
    /// parts of it can be read with [`Self::read_part`].
    ///
    /// The address a host hands out often only redirects to its storage, and
    /// is what it counts requests against: a file read in a hundred parts
    /// through it is a hundred of those, and refused halfway.
    pub async fn locate(&self, url: String) -> Result<RemoteFile, ProviderHttpError> {
        let response = self
            .send_with_retry(
                url,
                &[
                    ("Range", "bytes=0-0".to_string()),
                    ("User-Agent", CLIENT.to_string()),
                ],
            )
            .await?;
        let header = |name| {
            response
                .headers()
                .get(name)
                .and_then(|value| value.to_str().ok())
        };
        // `bytes 0-0/188724931`
        let length = header(CONTENT_RANGE)
            .and_then(|range| range.rsplit_once('/'))
            .and_then(|(_, length)| length.trim().parse::<u64>().ok())
            .ok_or_else(|| self.not_in_parts("it does not say how long the file is"))?;
        Ok(RemoteFile {
            url: response.url().to_string(),
            length,
            version: header(ETAG)
                // A weak tag does not promise the same bytes, and a server may
                // not go by it for a part.
                .filter(|tag| !tag.starts_with("W/"))
                .map(str::to_string),
        })
    }

    /// `length` bytes of `file` from `start`. An error if the file is no
    /// longer the one that was located.
    pub async fn read_part(
        &self,
        file: &RemoteFile,
        start: u64,
        length: u64,
    ) -> Result<Vec<u8>, ProviderHttpError> {
        let range = format!("bytes={start}-{}", start + length.saturating_sub(1));
        let mut headers = vec![("Range", range), ("User-Agent", CLIENT.to_string())];
        if let Some(version) = &file.version {
            headers.push(("If-Range", version.clone()));
        }
        let response = self.send_with_retry(file.url.clone(), &headers).await?;
        if response.status() != StatusCode::PARTIAL_CONTENT {
            return Err(self.not_in_parts("the file changed while it was being read"));
        }
        let body = self.read_bounded(response).await?;
        if body.len() as u64 != length {
            return Err(self.not_in_parts("a part came back with the wrong length"));
        }
        Ok(body)
    }

    fn not_in_parts(&self, why: &str) -> ProviderHttpError {
        ProviderHttpError {
            provider: self.provider.clone(),
            kind: ProviderHttpErrorKind::Request,
            status: None,
            message: format!("the file cannot be read in parts: {why}"),
            retry_after: None,
        }
    }

    /// Read a body, refusing one that is — or claims to be — over the cap.
    ///
    /// Streamed rather than `bytes()` so an over-long body is abandoned at the
    /// chunk that crosses the line. Reading it whole and then measuring it
    /// would have already done the damage the cap exists to prevent.
    async fn read_bounded(
        &self,
        response: reqwest::Response,
    ) -> Result<Vec<u8>, ProviderHttpError> {
        if let Some(advertised) = response
            .headers()
            .get(CONTENT_LENGTH)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.trim().parse::<u64>().ok())
        {
            if advertised > MAX_RESPONSE_BYTES {
                return Err(self.too_large(advertised));
            }
        }

        let mut response = response;
        let mut body: Vec<u8> = Vec::new();
        loop {
            let chunk = response.chunk().await.map_err(|e| ProviderHttpError {
                provider: self.provider.clone(),
                kind: ProviderHttpErrorKind::Request,
                status: None,
                message: request_error_message(&e),
                retry_after: None,
            })?;
            let Some(chunk) = chunk else { break };
            if body.len() as u64 + chunk.len() as u64 > MAX_RESPONSE_BYTES {
                return Err(self.too_large(body.len() as u64 + chunk.len() as u64));
            }
            body.extend_from_slice(&chunk);
        }
        Ok(body)
    }

    fn too_large(&self, bytes: u64) -> ProviderHttpError {
        tracing::warn!(
            provider = %self.provider,
            bytes,
            limit = MAX_RESPONSE_BYTES,
            "provider response exceeds the size cap"
        );
        ProviderHttpError {
            provider: self.provider.clone(),
            kind: ProviderHttpErrorKind::TooLarge,
            status: None,
            message: format!(
                "response of {bytes} bytes exceeds the {MAX_RESPONSE_BYTES} byte limit"
            ),
            retry_after: None,
        }
    }

    async fn send_with_retry(
        &self,
        url: String,
        headers: &[(&str, String)],
    ) -> Result<reqwest::Response, ProviderHttpError> {
        let http = self.http.as_ref().map_err(|message| ProviderHttpError {
            provider: self.provider.clone(),
            kind: ProviderHttpErrorKind::Request,
            status: None,
            message: message.to_string(),
            retry_after: None,
        })?;
        let attempts = self.retry.max_attempts.max(1);
        let mut attempt = 0usize;

        loop {
            attempt += 1;
            let response = self.send_once(http, &url, headers).await;
            match response {
                Ok(response) if should_retry_status(response.status()) => {
                    let status = response.status();
                    let retry_after = retry_after(response.headers());
                    let body = response.text().await.unwrap_or_default();
                    // The policy owns how long a request may wait. A server
                    // asking for longer than that (an exhausted daily quota
                    // answers with hours) has said no retry here can succeed.
                    let outlasts_policy =
                        retry_after.is_some_and(|delay| delay > self.retry.max_delay);
                    if attempt >= attempts || outlasts_policy {
                        return Err(self.status_error(status, body, retry_after));
                    }
                    self.sleep_before_retry(attempt, retry_after).await;
                }
                Ok(response) if response.status().is_success() => return Ok(response),
                Ok(response) => {
                    let status = response.status();
                    let retry_after = retry_after(response.headers());
                    let redirect_problem = cross_origin_redirect_problem(&response);
                    let body = match redirect_problem {
                        Some(problem) => problem,
                        None => response.text().await.unwrap_or_default(),
                    };
                    return Err(self.status_error(status, body, retry_after));
                }
                Err(error) => {
                    if attempt >= attempts {
                        return Err(ProviderHttpError {
                            provider: self.provider.clone(),
                            kind: ProviderHttpErrorKind::Request,
                            status: None,
                            message: request_error_message(&error),
                            retry_after: None,
                        });
                    }
                    self.sleep_before_retry(attempt, None).await;
                }
            }
        }
    }

    async fn send_once(
        &self,
        http: &reqwest::Client,
        url: &str,
        headers: &[(&str, String)],
    ) -> Result<reqwest::Response, reqwest::Error> {
        let mut request = http.get(url);
        for (name, value) in headers {
            request = request.header(*name, value);
        }
        request.logged_send(&self.provider).await
    }

    async fn sleep_before_retry(&self, attempt: usize, retry_after: Option<Duration>) {
        let delay = retry_after.unwrap_or_else(|| self.backoff_delay(attempt));
        tracing::debug!(
            provider = %self.provider,
            attempt,
            delay_ms = delay.as_millis(),
            "retrying provider request"
        );
        tokio::time::sleep(delay).await;
    }

    fn backoff_delay(&self, attempt: usize) -> Duration {
        let shift = attempt.saturating_sub(1).min(10) as u32;
        let multiplier = 1_u32 << shift;
        let delay = self.retry.base_delay.saturating_mul(multiplier);
        delay.min(self.retry.max_delay)
    }

    fn status_error(
        &self,
        status: StatusCode,
        body: String,
        retry_after: Option<Duration>,
    ) -> ProviderHttpError {
        let kind = match status {
            StatusCode::NOT_FOUND => ProviderHttpErrorKind::NotFound,
            StatusCode::TOO_MANY_REQUESTS => ProviderHttpErrorKind::RateLimited,
            s if s.is_server_error() => ProviderHttpErrorKind::Temporary,
            _ => ProviderHttpErrorKind::Http,
        };
        ProviderHttpError {
            provider: self.provider.clone(),
            kind,
            status: Some(status),
            message: body,
            retry_after,
        }
    }
}

/// Render every causal layer before `reqwest::Error` is reduced to the
/// provider-neutral error type. Reqwest deliberately keeps transport details
/// such as DNS and TLS failures in `source()`; its top-level Display is often
/// only "error sending request", which is not enough to repair a manifest or
/// diagnose the machine's network configuration.
///
/// The actual URL is omitted here. Callers already carry a separately
/// redacted URL, and a request URL may contain a custom integration's secret
/// query parameter.
pub(crate) fn request_error_message(error: &reqwest::Error) -> String {
    error_chain_message(error, error.url().map(reqwest::Url::as_str))
}

pub(crate) fn error_chain_message(
    error: &(dyn StdError + 'static),
    hidden_url: Option<&str>,
) -> String {
    let mut messages = Vec::new();
    let mut current = Some(error);
    while let Some(cause) = current {
        let mut message = cause.to_string();
        if let Some(url) = hidden_url {
            message = message.replace(url, "<request URL>");
        }
        if !message.is_empty() && messages.last() != Some(&message) {
            messages.push(message);
        }
        current = cause.source();
    }
    messages.join("\nCaused by: ")
}

fn should_retry_status(status: StatusCode) -> bool {
    status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error()
}

fn cross_origin_redirect_problem(response: &reqwest::Response) -> Option<String> {
    if !response.status().is_redirection() {
        return None;
    }
    let location = response.headers().get(LOCATION)?.to_str().ok()?;
    let target = response.url().join(location).ok()?;
    (target.origin() != response.url().origin())
        .then(|| "cross-origin provider redirect is not allowed".to_string())
}

fn retry_after(headers: &reqwest::header::HeaderMap) -> Option<Duration> {
    headers
        .get(RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse::<u64>().ok())
        .map(Duration::from_secs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug)]
    struct NestedError {
        message: &'static str,
        source: Option<Box<NestedError>>,
    }

    impl fmt::Display for NestedError {
        fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
            formatter.write_str(self.message)
        }
    }

    impl StdError for NestedError {
        fn source(&self) -> Option<&(dyn StdError + 'static)> {
            self.source
                .as_deref()
                .map(|source| source as &(dyn StdError + 'static))
        }
    }

    #[test]
    fn causal_request_details_are_preserved_and_the_actual_url_is_hidden() {
        let error = NestedError {
            message: "error sending request for url (https://secret.test/path)",
            source: Some(Box::new(NestedError {
                message: "dns error",
                source: Some(Box::new(NestedError {
                    message: "host not found",
                    source: None,
                })),
            })),
        };

        let rendered = error_chain_message(&error, Some("https://secret.test/path"));

        assert_eq!(
            rendered,
            "error sending request for url (<request URL>)\nCaused by: dns error\nCaused by: host not found"
        );
        assert!(!rendered.contains("secret.test"));
    }

    #[tokio::test]
    async fn a_real_transport_failure_keeps_its_reqwest_cause_chain() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);
        let url = format!("http://{address}/unreachable");
        let client = ProviderHttpClient::new("test").with_retry_policy(RetryPolicy {
            max_attempts: 1,
            base_delay: Duration::ZERO,
            max_delay: Duration::ZERO,
        });

        let error = client.get_status(url.clone(), &[]).await.unwrap_err();

        assert!(error.message.contains("<request URL>"), "{}", error.message);
        assert!(error.message.contains("Caused by:"), "{}", error.message);
        assert!(!error.message.contains(&url), "{}", error.message);
    }

    #[tokio::test]
    async fn retries_rate_limited_request_then_succeeds() {
        let mut server = mockito::Server::new_async().await;
        let first = server
            .mock("GET", "/resource")
            .with_status(429)
            .with_header("Retry-After", "0")
            .expect(1)
            .create_async()
            .await;
        let second = server
            .mock("GET", "/resource")
            .with_status(200)
            .with_body(r#"{"ok":true}"#)
            .expect(1)
            .create_async()
            .await;

        let client = ProviderHttpClient::new("test").with_retry_policy(RetryPolicy {
            max_attempts: 2,
            base_delay: Duration::from_millis(0),
            max_delay: Duration::from_millis(0),
        });
        let value = client
            .get_json::<serde_json::Value>(format!("{}/resource", server.url()), &[])
            .await
            .unwrap();

        assert_eq!(value["ok"], true);
        first.assert_async().await;
        second.assert_async().await;
    }

    #[tokio::test]
    async fn a_retry_after_beyond_the_policy_surfaces_the_rate_limit_at_once() {
        let mut server = mockito::Server::new_async().await;
        let mock = server
            .mock("GET", "/resource")
            .with_status(429)
            .with_header("Retry-After", "72931")
            .expect(1)
            .create_async()
            .await;

        let client = ProviderHttpClient::new("test").with_retry_policy(RetryPolicy {
            max_attempts: 3,
            base_delay: Duration::from_millis(0),
            max_delay: Duration::from_secs(8),
        });
        let error = tokio::time::timeout(
            Duration::from_secs(5),
            client.get_status(format!("{}/resource", server.url()), &[]),
        )
        .await
        .expect("a rate limit the policy cannot wait out must not be slept on")
        .unwrap_err();

        assert_eq!(error.kind, ProviderHttpErrorKind::RateLimited);
        assert_eq!(error.retry_after, Some(Duration::from_secs(72931)));
        mock.assert_async().await;
    }

    #[tokio::test]
    async fn classifies_not_found_without_retry() {
        let mut server = mockito::Server::new_async().await;
        let mock = server
            .mock("GET", "/missing")
            .with_status(404)
            .expect(1)
            .create_async()
            .await;

        let client = ProviderHttpClient::new("test").with_retry_policy(RetryPolicy {
            max_attempts: 3,
            base_delay: Duration::from_millis(0),
            max_delay: Duration::from_millis(0),
        });
        let error = client
            .get_status(format!("{}/missing", server.url()), &[])
            .await
            .unwrap_err();

        assert_eq!(error.kind, ProviderHttpErrorKind::NotFound);
        mock.assert_async().await;
    }

    #[tokio::test]
    async fn origin_pinned_client_follows_same_origin_redirects() {
        let mut server = mockito::Server::new_async().await;
        let redirect = server
            .mock("GET", "/start")
            .with_status(302)
            .with_header("location", "/finish")
            .create_async()
            .await;
        let finish = server
            .mock("GET", "/finish")
            .with_status(200)
            .create_async()
            .await;

        let status = ProviderHttpClient::new_origin_pinned("test")
            .get_status(format!("{}/start", server.url()), &[])
            .await
            .unwrap();

        assert_eq!(status, StatusCode::OK);
        redirect.assert_async().await;
        finish.assert_async().await;
    }

    #[tokio::test]
    async fn origin_pinned_client_refuses_cross_origin_redirects() {
        let mut source = mockito::Server::new_async().await;
        let mut target = mockito::Server::new_async().await;
        let redirect = source
            .mock("GET", "/start")
            .with_status(302)
            .with_header("location", &format!("{}/finish", target.url()))
            .create_async()
            .await;
        let finish = target
            .mock("GET", "/finish")
            .expect(0)
            .with_status(200)
            .create_async()
            .await;

        let error = ProviderHttpClient::new_origin_pinned("test")
            .get_status(format!("{}/start", source.url()), &[])
            .await
            .unwrap_err();

        assert_eq!(error.kind, ProviderHttpErrorKind::Http);
        assert!(
            error
                .message
                .contains("cross-origin provider redirect is not allowed"),
            "{}",
            error.message
        );
        redirect.assert_async().await;
        finish.assert_async().await;
    }
}
