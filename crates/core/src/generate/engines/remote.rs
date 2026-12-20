//! Generation on another Wilkes instance.
//!
//! The host is a Wilkes reached over its HTTP API. It generates with the model
//! this instance names — in its own worker, or with its own Ollama — and
//! streams the text back. Only the request and the text cross: the library and
//! everything a prompt is built from stay here. The host stores none of it; its
//! worker's log shows the requests it served, as it does its own.
//!
//! Attaching is one call, [`RemoteHost::prepare_generator`]: the host downloads
//! the model if it lacks it, and answers with the context window it will run
//! with. [`RemoteGenerator`] then is the [`Generator`], and a
//! [`RemoteSeal`] is what a cancellation does to it, in place of the kill a
//! local worker gets.

use std::ops::ControlFlow;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::generate::{
    Generated, GenerationEngine, GenerationRequest, GenerationRuntime, GenerationTimings,
    Generator, StopReason,
};
use crate::models::progress::{EmbedProgress, ProgressTx};
use crate::remote::{cancelled, RemoteHost, RemoteSeal};
use crate::types::{GeneratorDescriptor, GeneratorModel};
use crate::worker::fault::{is_worker_gone, WorkerFault};

/// The host's model list. Longer than the host gives its own Ollama to answer,
/// so that what went wrong there is what is reported here.
const CATALOG_TIMEOUT: Duration = Duration::from_secs(40);
/// How long a stream may carry nothing at all. The host sends a keep-alive
/// every few seconds however long a model takes to load or to read its prompt,
/// so this bounds a host that vanished and not one that is busy.
const SILENCE_TIMEOUT: Duration = Duration::from_secs(60);

/// What names a generator on the host: an engine, that engine's model id, and
/// the context window to run it with.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GeneratorAddress {
    pub engine: GenerationEngine,
    pub model: GeneratorModel,
    /// An explicit Ollama context window; `None` is the model's maximum. Part
    /// of the address because it is chosen for the model, unlike the device
    /// and the Ollama server, which are the host's own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_tokens: Option<usize>,
}

/// One event of the host's preparation of a generator.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "event", content = "data", rename_all = "snake_case")]
pub enum PrepareEvent {
    Progress(EmbedProgress),
    Ready { context_tokens: usize },
    Error(HostFailure),
}

/// One event of a generation on the host.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "event", content = "data", rename_all = "snake_case")]
pub enum GenerateEvent {
    Token(String),
    Done {
        tokens: usize,
        stop: StopReason,
        #[serde(default)]
        timings: Option<GenerationTimings>,
        #[serde(default)]
        runtime: Option<GenerationRuntime>,
    },
    Error(HostFailure),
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

    fn into_error(self, host: &RemoteHost) -> anyhow::Error {
        let message = format!("Wilkes host {}: {}", host.base_url(), self.message);
        if self.worker_gone {
            WorkerFault::gone(message)
        } else {
            anyhow::anyhow!(message)
        }
    }
}

impl RemoteHost {
    /// The models `engine` can generate with on the host.
    pub async fn generator_capabilities(
        &self,
        engine: GenerationEngine,
    ) -> anyhow::Result<Vec<GeneratorDescriptor>> {
        let response = self
            .send(
                self.request(reqwest::Method::GET, "/api/generation/capabilities")
                    .query(&[("engine", engine.as_str())])
                    .timeout(CATALOG_TIMEOUT),
            )
            .await?;
        response.json().await.map_err(|error| {
            WorkerFault::reported(format!(
                "Wilkes host {} sent an unreadable generation model list; it may need a newer \
                 Wilkes: {error}",
                self.base_url()
            ))
        })
    }

    /// Have the host make `address` ready, passing a download's progress on to
    /// `tx`, and return the context window it will generate with.
    pub async fn prepare_generator(
        &self,
        address: &GeneratorAddress,
        tx: &ProgressTx,
    ) -> anyhow::Result<usize> {
        let mut stream = self
            .open_stream(
                self.request(reqwest::Method::POST, "/api/generation/prepare")
                    .json(address),
                Some(SILENCE_TIMEOUT),
            )
            .await?;
        loop {
            match stream.next().await?.decode::<PrepareEvent>()? {
                PrepareEvent::Progress(progress) => {
                    // The listener may have gone; the preparation goes on
                    // regardless, and the result is what decides.
                    let _ = tx.send(progress).await;
                }
                PrepareEvent::Ready { context_tokens } => return Ok(context_tokens),
                PrepareEvent::Error(failure) => return Err(failure.into_error(self)),
            }
        }
    }
}

/// A [`Generator`] whose model runs on another Wilkes.
pub struct RemoteGenerator {
    host: Arc<RemoteHost>,
    seal: Arc<RemoteSeal>,
    address: GeneratorAddress,
    context_tokens: usize,
    /// Captured when attached, which is always in an async context, so the
    /// generator can be driven from blocking threads.
    tokio_handle: tokio::runtime::Handle,
    runtime: Mutex<Option<GenerationRuntime>>,
    timings: Mutex<Option<GenerationTimings>>,
}

impl RemoteGenerator {
    /// Prepare `address` on the host and return the generator for it.
    pub async fn attach(
        host: Arc<RemoteHost>,
        seal: Arc<RemoteSeal>,
        address: GeneratorAddress,
        progress: ProgressTx,
    ) -> anyhow::Result<Self> {
        let token = seal.token();
        let context_tokens = tokio::select! {
            biased;
            _ = token.cancelled() => return Err(cancelled()),
            prepared = host.prepare_generator(&address, &progress) => prepared?,
        };
        Ok(Self {
            host,
            seal,
            address,
            context_tokens,
            tokio_handle: tokio::runtime::Handle::current(),
            runtime: Mutex::new(None),
            timings: Mutex::new(None),
        })
    }

    async fn stream(
        &self,
        request: &GenerationRequest,
        sink: &mut dyn FnMut(&str) -> ControlFlow<()>,
    ) -> anyhow::Result<Generated> {
        let body = serde_json::json!({ "generator": self.address, "request": request });
        let mut stream = self
            .host
            .open_stream(
                self.host
                    .request(reqwest::Method::POST, "/api/generation/generate")
                    .json(&body),
                Some(SILENCE_TIMEOUT),
            )
            .await?;
        let mut text = String::new();
        let mut received = 0;
        loop {
            match stream.next().await?.decode::<GenerateEvent>()? {
                GenerateEvent::Token(token) => {
                    text.push_str(&token);
                    received += 1;
                    if sink(&token).is_break() {
                        // Returning drops the stream, and the closed
                        // connection is what stops the host decoding.
                        return Ok(Generated {
                            text,
                            tokens: received,
                            stop: StopReason::Cancelled,
                        });
                    }
                }
                GenerateEvent::Done {
                    tokens,
                    stop,
                    timings,
                    runtime,
                } => {
                    *self
                        .timings
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner()) = timings;
                    *self
                        .runtime
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner()) = runtime;
                    return Ok(Generated { text, tokens, stop });
                }
                // Tokens may already have been shown. Returning them would be
                // indistinguishable from success.
                GenerateEvent::Error(failure) => return Err(failure.into_error(&self.host)),
            }
        }
    }
}

impl Generator for RemoteGenerator {
    fn generate_stream(
        &self,
        req: GenerationRequest,
        sink: &mut dyn FnMut(&str) -> ControlFlow<()>,
    ) -> anyhow::Result<Generated> {
        *self
            .timings
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
        let token = self.seal.token();
        self.tokio_handle.block_on(async {
            tokio::select! {
                biased;
                _ = token.cancelled() => Err(cancelled()),
                generated = self.stream(&req, sink) => generated,
            }
        })
    }

    fn model_id(&self) -> &str {
        self.address.model.model_id()
    }

    fn context_tokens(&self) -> usize {
        self.context_tokens
    }

    fn runtime(&self) -> Option<GenerationRuntime> {
        self.runtime
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    fn last_timings(&self) -> Option<GenerationTimings> {
        self.timings
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::generate::{Constraint, Sampling};
    use crate::remote::HostEvent;
    use crate::worker::fault::{fault_of, Fault};

    fn address() -> GeneratorAddress {
        GeneratorAddress {
            engine: GenerationEngine::Candle,
            model: GeneratorModel("org/model".to_string()),
            context_tokens: None,
        }
    }

    fn request() -> GenerationRequest {
        GenerationRequest {
            system: None,
            prompt: "hi".to_string(),
            max_tokens: Some(8),
            constraint: Constraint::Text { stop: Vec::new() },
            sampling: Sampling::default(),
        }
    }

    fn wire<T: Serialize>(events: &[T]) -> String {
        events
            .iter()
            .map(|event| {
                let event = HostEvent::encode(event).unwrap();
                // A keep-alive between events, as the host sends them.
                format!("event: {}\ndata: {}\n\n:\n\n", event.name, event.data)
            })
            .collect()
    }

    fn ready() -> String {
        wire(&[PrepareEvent::Ready {
            context_tokens: 4096,
        }])
    }

    fn done(tokens: usize) -> GenerateEvent {
        GenerateEvent::Done {
            tokens,
            stop: StopReason::Eos,
            timings: Some(GenerationTimings {
                prompt_micros: 1,
                decode_micros: 2,
                constraint_micros: 3,
            }),
            runtime: None,
        }
    }

    async fn attach(url: &str, seal: &Arc<RemoteSeal>) -> anyhow::Result<RemoteGenerator> {
        let (tx, _rx) = tokio::sync::mpsc::channel(8);
        RemoteGenerator::attach(
            Arc::new(RemoteHost::new(url, Some("secret".to_string()))?),
            Arc::clone(seal),
            address(),
            tx,
        )
        .await
    }

    async fn host(prepare: String, generate: String) -> mockito::ServerGuard {
        let mut server = mockito::Server::new_async().await;
        server
            .mock("POST", "/api/generation/prepare")
            .match_header("authorization", "Bearer secret")
            .match_body(mockito::Matcher::Json(serde_json::json!({
                "engine": "candle", "model": "org/model"
            })))
            .with_body(prepare)
            .create_async()
            .await;
        server
            .mock("POST", "/api/generation/generate")
            .match_header("authorization", "Bearer secret")
            .match_body(mockito::Matcher::PartialJson(serde_json::json!({
                "generator": {"engine": "candle", "model": "org/model"},
                "request": {"prompt": "hi", "max_tokens": 8}
            })))
            .with_body(generate)
            .create_async()
            .await;
        server
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn tokens_stream_in_order_with_their_line_breaks() {
        let server = host(
            ready(),
            wire(&[
                GenerateEvent::Token("one\n\n".to_string()),
                GenerateEvent::Token(" dós\r".to_string()),
                done(2),
            ]),
        )
        .await;
        let generator = attach(&server.url(), &RemoteSeal::new()).await.unwrap();
        assert_eq!(generator.context_tokens(), 4096);
        assert_eq!(generator.model_id(), "org/model");

        let (generated, streamed, timings) = tokio::task::spawn_blocking(move || {
            let mut streamed = Vec::new();
            let generated = generator
                .generate_stream(request(), &mut |token| {
                    streamed.push(token.to_string());
                    ControlFlow::Continue(())
                })
                .unwrap();
            (generated, streamed, generator.last_timings())
        })
        .await
        .unwrap();
        assert_eq!(streamed, ["one\n\n", " dós\r"]);
        assert_eq!(generated.text, "one\n\n dós\r");
        assert_eq!(generated.tokens, 2);
        assert_eq!(generated.stop, StopReason::Eos);
        assert_eq!(timings.unwrap().decode_micros, 2);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_download_on_the_host_reports_its_progress() {
        let progress = PrepareEvent::Progress(EmbedProgress::Download(
            crate::models::progress::DownloadProgress {
                bytes_received: 1,
                total_bytes: 2,
                done: false,
            },
        ));
        let prepare = wire(&[
            progress,
            PrepareEvent::Ready {
                context_tokens: 512,
            },
        ]);
        let server = host(prepare, String::new()).await;
        let (tx, mut rx) = tokio::sync::mpsc::channel(8);
        let generator = RemoteGenerator::attach(
            Arc::new(RemoteHost::new(&server.url(), Some("secret".to_string())).unwrap()),
            RemoteSeal::new(),
            address(),
            tx,
        )
        .await
        .unwrap();
        assert_eq!(generator.context_tokens(), 512);
        assert!(matches!(rx.recv().await, Some(EmbedProgress::Download(_))));
    }

    /// One bad item and a dead worker are told apart here as they are locally,
    /// and text already shown never turns a failure into a success.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_failure_on_the_host_keeps_its_kind() {
        for (worker_gone, expected) in [(false, None), (true, Some(Fault::Gone))] {
            let server = host(
                ready(),
                wire(&[
                    GenerateEvent::Token("half a sen".to_string()),
                    GenerateEvent::Error(HostFailure {
                        message: "no".to_string(),
                        worker_gone,
                    }),
                ]),
            )
            .await;
            let generator = attach(&server.url(), &RemoteSeal::new()).await.unwrap();
            let error = tokio::task::spawn_blocking(move || generator.generate(request()))
                .await
                .unwrap()
                .unwrap_err();
            assert_eq!(fault_of(&error), expected);
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_stream_cut_short_is_a_failure_and_not_the_text_so_far() {
        let server = host(ready(), wire(&[GenerateEvent::Token("half".to_string())])).await;
        let generator = attach(&server.url(), &RemoteSeal::new()).await.unwrap();
        let error = tokio::task::spawn_blocking(move || generator.generate(request()))
            .await
            .unwrap()
            .unwrap_err();
        assert_eq!(fault_of(&error), Some(Fault::Gone));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_caller_that_stops_gets_what_it_had_read() {
        let server = host(
            ready(),
            wire(&[
                GenerateEvent::Token("one ".to_string()),
                GenerateEvent::Token("two ".to_string()),
                done(2),
            ]),
        )
        .await;
        let generator = attach(&server.url(), &RemoteSeal::new()).await.unwrap();
        let generated = tokio::task::spawn_blocking(move || {
            generator.generate_stream(request(), &mut |_| ControlFlow::Break(()))
        })
        .await
        .unwrap()
        .unwrap();
        assert_eq!(generated.text, "one ");
        assert_eq!(generated.stop, StopReason::Cancelled);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_interrupt_drops_a_stalled_generation_inside_the_deadline() {
        // A host that accepts the request and never answers it.
        let stalled = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", stalled.local_addr().unwrap());
        let (accepted_tx, accepted_rx) = tokio::sync::oneshot::channel();
        let accept = tokio::spawn(async move {
            let (socket, _) = stalled.accept().await.unwrap();
            accepted_tx.send(()).unwrap();
            std::future::pending::<()>().await;
            drop(socket);
        });
        let seal = RemoteSeal::new();
        let generator = RemoteGenerator {
            host: Arc::new(RemoteHost::new(&url, None).unwrap()),
            seal: Arc::clone(&seal),
            address: address(),
            context_tokens: 4096,
            tokio_handle: tokio::runtime::Handle::current(),
            runtime: Mutex::new(None),
            timings: Mutex::new(None),
        };
        let call = tokio::task::spawn_blocking(move || generator.generate(request()));
        accepted_rx.await.unwrap();
        let started = std::time::Instant::now();
        seal.interrupt();
        let error = call.await.unwrap().unwrap_err();
        assert!(started.elapsed() < Duration::from_secs(3));
        assert_eq!(fault_of(&error), Some(Fault::Gone));
        accept.abort();
    }

    #[tokio::test]
    async fn an_absent_host_is_gone() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);
        let error = attach(&format!("http://{address}"), &RemoteSeal::new())
            .await
            .err()
            .unwrap();
        assert_eq!(fault_of(&error), Some(Fault::Gone));
    }
}
