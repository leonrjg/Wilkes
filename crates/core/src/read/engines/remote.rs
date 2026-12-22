//! Reading on another Wilkes instance.
//!
//! The host is a Wilkes reached over its HTTP API. It reads with the model
//! this instance names, in its own worker, and answers with what the read
//! found. Only what is read crosses, and the answer: drafts, and everything
//! measured against the reader, stay here. The host stores none of
//! it, and its worker's log has the size of each request but not its text.
//!
//! Attaching is one call, [`RemoteHost::prepare_reader`]: the host downloads
//! and measures the model if it has to, and answers with its report.
//! [`RemoteReader`] then is the [`Reader`]. Every read names the reader it was
//! prepared as, so that a host whose model has since changed refuses it
//! rather than judge one set of weights by what was measured on another.
//!
//! A read withdrawn here closes its connection, which withdraws it there. A
//! [`RemoteSeal`] ends all of them at once, in place of the kill a local
//! worker gets.

use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use crate::models::progress::{EmbedProgress, ProgressTx};
use crate::read::{
    ReadCancelled, ReadOperation, ReadResult, Reader, ReaderCatalogue, ReaderEngine,
    ReaderIdentity, ReaderReport,
};
use crate::remote::{cancelled, HostFailure, RemoteHost, RemoteSeal, SILENCE_TIMEOUT};
use crate::worker::fault::WorkerFault;

/// The host's catalogue, which it answers from its own disk.
const CATALOGUE_TIMEOUT: Duration = Duration::from_secs(10);

/// What names a reader on the host. Not its device, which is the host's own.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReaderAddress {
    pub engine: ReaderEngine,
    pub model: String,
}

/// One event of the host's preparation of a reader.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "event", content = "data", rename_all = "snake_case")]
pub enum PrepareReaderEvent {
    Progress(EmbedProgress),
    Ready(ReaderReport),
    Error(HostFailure),
}

/// One event of a read on the host.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "event", content = "data", rename_all = "snake_case")]
pub enum ReadEvent {
    /// Of a download, for the reads that are one.
    Progress(EmbedProgress),
    Answer(ReadResult),
    Error(HostFailure),
}

/// The body of a read. The answer is a stream of [`ReadEvent`].
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HostRead {
    pub reader: ReaderAddress,
    /// [`ReaderIdentity::id`] of the reader this is meant for.
    pub identity: String,
    pub operation: ReadOperation,
}

impl RemoteHost {
    /// What the host can read with.
    pub async fn reader_catalogue(&self) -> anyhow::Result<ReaderCatalogue> {
        let response = self
            .send(
                self.request(reqwest::Method::GET, "/api/reader/capabilities")
                    .timeout(CATALOGUE_TIMEOUT),
            )
            .await?;
        response.json().await.map_err(|error| {
            WorkerFault::reported(format!(
                "Wilkes host {} sent an unreadable reader catalogue; it may need a newer \
                 Wilkes: {error}",
                self.base_url()
            ))
        })
    }

    /// Have the host make `address` ready, passing a download's progress on to
    /// `tx`, and return what the model turned out to be there.
    pub async fn prepare_reader(
        &self,
        address: &ReaderAddress,
        tx: &ProgressTx,
    ) -> anyhow::Result<ReaderReport> {
        let mut stream = self
            .open_stream(
                self.request(reqwest::Method::POST, "/api/reader/prepare")
                    .json(address),
                Some(SILENCE_TIMEOUT),
            )
            .await?;
        loop {
            match stream.next().await?.decode::<PrepareReaderEvent>()? {
                PrepareReaderEvent::Progress(progress) => {
                    // The listener may have gone; the preparation goes on
                    // regardless, and the result is what decides.
                    let _ = tx.send(progress).await;
                }
                PrepareReaderEvent::Ready(report) => return Ok(report),
                PrepareReaderEvent::Error(failure) => return Err(failure.into_error(self)),
            }
        }
    }
}

/// A [`Reader`] whose model runs on another Wilkes.
pub struct RemoteReader {
    host: Arc<RemoteHost>,
    seal: Arc<RemoteSeal>,
    address: ReaderAddress,
    report: ReaderReport,
    /// Captured when attached, which is always in an async context, so the
    /// reader can be driven from blocking threads.
    tokio_handle: tokio::runtime::Handle,
}

impl RemoteReader {
    /// Prepare `address` on the host and return the reader for it.
    pub async fn attach(
        host: Arc<RemoteHost>,
        seal: Arc<RemoteSeal>,
        address: ReaderAddress,
        progress: ProgressTx,
    ) -> anyhow::Result<Self> {
        let token = seal.token();
        let report = tokio::select! {
            biased;
            () = token.cancelled() => return Err(cancelled()),
            prepared = host.prepare_reader(&address, &progress) => prepared?,
        };
        Ok(Self {
            host,
            seal,
            address,
            report,
            tokio_handle: tokio::runtime::Handle::current(),
        })
    }

    async fn read(
        &self,
        operation: ReadOperation,
        progress: Option<&ProgressTx>,
    ) -> anyhow::Result<ReadResult> {
        let body = HostRead {
            reader: self.address.clone(),
            identity: self.identity().id(),
            operation,
        };
        let mut stream = self
            .host
            .open_stream(
                self.host
                    .request(reqwest::Method::POST, "/api/reader/read")
                    .json(&body),
                Some(SILENCE_TIMEOUT),
            )
            .await?;
        loop {
            match stream.next().await?.decode::<ReadEvent>()? {
                ReadEvent::Progress(step) => {
                    if let Some(progress) = progress {
                        // A notification the next one supersedes.
                        if let Err(error) = progress.try_send(step) {
                            tracing::trace!("dropping reader progress: {error}");
                        }
                    }
                }
                ReadEvent::Answer(result) => return Ok(result),
                ReadEvent::Error(failure) => return Err(failure.into_error(&self.host)),
            }
        }
    }
}

impl Reader for RemoteReader {
    fn perform_reporting(
        &self,
        operation: ReadOperation,
        progress: Option<&ProgressTx>,
        cancel: &CancellationToken,
    ) -> anyhow::Result<ReadResult> {
        self.ensure_provides(&operation)?;
        let sealed = self.seal.token();
        self.tokio_handle.block_on(async {
            // Leaving early drops the request, and the closed connection is
            // what withdraws the read on the host.
            tokio::select! {
                biased;
                () = cancel.cancelled() => Err(ReadCancelled.into()),
                () = sealed.cancelled() => Err(cancelled()),
                found = self.read(operation, progress) => found,
            }
        })
    }

    fn model_id(&self) -> &str {
        &self.address.model
    }

    fn report(&self) -> &ReaderReport {
        &self.report
    }

    fn identity(&self) -> ReaderIdentity {
        ReaderIdentity::of(self.address.engine, &self.address.model, &self.report)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::read::{is_cancelled, ContinuationItem, ReaderOperation, TokenLogprob, TokenLogprobs};
    use crate::remote::HostEvent;
    use crate::worker::fault::{fault_of, Fault};

    fn address() -> ReaderAddress {
        ReaderAddress {
            engine: ReaderEngine::Mlx,
            model: "org/reader".to_string(),
        }
    }

    fn report() -> ReaderReport {
        ReaderReport {
            operations: vec![ReaderOperation::TokenLogprobs],
            layers: 2,
            context_length: 2048,
            precision: "4-bit".into(),
            revision: "c0ffee".into(),
            tokenizer: "T".into(),
            device: "gpu".into(),
            resident_bytes: 1,
            bytes_per_token: 1,
            available_bytes: 1 << 30,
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

    fn download() -> EmbedProgress {
        EmbedProgress::Download(crate::models::progress::DownloadProgress {
            bytes_received: 1,
            total_bytes: 2,
            done: false,
        })
    }

    fn answer() -> ReadResult {
        ReadResult::TokenLogprobs(TokenLogprobs {
            tokens: vec![TokenLogprob {
                start: 0,
                end: 2,
                logprob: -0.1,
                entropy: None,
                alternatives: Vec::new(),
            }],
            expected: None,
        })
    }

    async fn host(read: String) -> mockito::ServerGuard {
        let mut server = mockito::Server::new_async().await;
        server
            .mock("POST", "/api/reader/prepare")
            .match_header("authorization", "Bearer secret")
            .match_body(mockito::Matcher::Json(serde_json::json!({
                "engine": "mlx", "model": "org/reader"
            })))
            .with_body(wire(&[
                PrepareReaderEvent::Progress(download()),
                PrepareReaderEvent::Ready(report()),
            ]))
            .create_async()
            .await;
        let identity = ReaderIdentity::of(ReaderEngine::Mlx, "org/reader", &report()).id();
        server
            .mock("POST", "/api/reader/read")
            .match_header("authorization", "Bearer secret")
            .match_body(mockito::Matcher::PartialJson(serde_json::json!({
                "reader": { "engine": "mlx", "model": "org/reader" },
                "identity": identity,
                "operation": { "op": "token_logprobs", "text": "né" }
            })))
            .with_body(read)
            .create_async()
            .await;
        server
    }

    async fn attach(url: &str, seal: &Arc<RemoteSeal>) -> anyhow::Result<RemoteReader> {
        let (tx, mut rx) = tokio::sync::mpsc::channel(8);
        let reader = RemoteReader::attach(
            Arc::new(RemoteHost::new(url, Some("secret".to_string()))?),
            Arc::clone(seal),
            address(),
            tx,
        )
        .await?;
        assert!(matches!(rx.recv().await, Some(EmbedProgress::Download(_))));
        Ok(reader)
    }

    async fn read(
        reader: RemoteReader,
        cancel: CancellationToken,
    ) -> anyhow::Result<TokenLogprobs> {
        tokio::task::spawn_blocking(move || {
            reader.token_logprobs("", "né", 1, 0, Some("draft"), &cancel)
        })
        .await
        .unwrap()
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_read_answers_as_the_reader_the_host_prepared() {
        let server = host(wire(&[
            ReadEvent::Progress(download()),
            ReadEvent::Answer(answer()),
        ]))
        .await;
        let reader = attach(&server.url(), &RemoteSeal::new()).await.unwrap();
        assert_eq!(reader.model_id(), "org/reader");
        assert_eq!(reader.report(), &report());
        let found = read(reader, CancellationToken::new()).await.unwrap();
        assert_eq!(ReadResult::TokenLogprobs(found), answer());
    }

    /// Nothing is sent: the mock host would not know the request.
    #[tokio::test(flavor = "multi_thread")]
    async fn an_operation_the_model_lacks_is_refused_here() {
        let server = host(String::new()).await;
        let reader = attach(&server.url(), &RemoteSeal::new()).await.unwrap();
        let error = tokio::task::spawn_blocking(move || {
            let items = vec![ContinuationItem {
                context: "a".into(),
                candidates: vec![" b".into()],
            }];
            reader.continuations(items, &CancellationToken::new())
        })
        .await
        .unwrap()
        .unwrap_err();
        assert!(error.to_string().contains("continuation scoring"), "{error}");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_failure_on_the_host_keeps_its_kind() {
        for (worker_gone, expected) in [(false, None), (true, Some(Fault::Gone))] {
            let server = host(wire(&[ReadEvent::Error(HostFailure {
                message: "no".to_string(),
                worker_gone,
            })]))
            .await;
            let reader = attach(&server.url(), &RemoteSeal::new()).await.unwrap();
            let error = read(reader, CancellationToken::new()).await.unwrap_err();
            assert_eq!(fault_of(&error), expected);
            assert!(!is_cancelled(&error));
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_answer_cut_short_is_a_failure() {
        let server = host(String::new()).await;
        let reader = attach(&server.url(), &RemoteSeal::new()).await.unwrap();
        let error = read(reader, CancellationToken::new()).await.unwrap_err();
        assert_eq!(fault_of(&error), Some(Fault::Gone));
    }

    /// The two ways out of a read the host never answers: its caller
    /// withdrawing it, which is no failure, and the reader being detached.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_stalled_read_is_left_inside_the_deadline() {
        let stalled = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", stalled.local_addr().unwrap());
        for withdrawn in [true, false] {
            let seal = RemoteSeal::new();
            let reader = RemoteReader {
                host: Arc::new(RemoteHost::new(&url, None).unwrap()),
                seal: Arc::clone(&seal),
                address: address(),
                report: report(),
                tokio_handle: tokio::runtime::Handle::current(),
            };
            let cancel = CancellationToken::new();
            let reading = tokio::spawn(read(reader, cancel.clone()));
            let (_socket, _) = stalled.accept().await.unwrap();
            let started = std::time::Instant::now();
            if withdrawn {
                cancel.cancel();
            } else {
                seal.interrupt();
            }
            let error = reading.await.unwrap().unwrap_err();
            assert!(started.elapsed() < Duration::from_secs(3));
            assert_eq!(is_cancelled(&error), withdrawn);
        }
    }
}
