//! Reading with a language model: the third model role beside
//! [`Embedder`](crate::embed::Embedder) and
//! [`Generator`](crate::generate::Generator).
//!
//! A reader is asked what happens to it while it reads a text — how expected
//! each token is, what it would say next — and never to write one. See `docs/lovm.md`, section 3.1.

pub mod decide;
pub mod engines;
pub mod explain;
pub(crate) mod store;
pub mod verify;
pub mod worker;

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

use crate::models::progress::ProgressTx;

pub use engines::dispatch;

/// What runs a reader.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReaderEngine {
    /// The Python worker, through Hugging Face Transformers.
    #[default]
    Transformers,
    /// The Python worker, through MLX: quantised models on Apple silicon, in a
    /// fraction of the memory.
    Mlx,
}

impl ReaderEngine {
    pub fn as_str(&self) -> &'static str {
        match self {
            ReaderEngine::Transformers => "transformers",
            ReaderEngine::Mlx => "mlx",
        }
    }

    /// The engines this machine can read with.
    pub fn supported() -> Vec<Self> {
        let mut engines = vec![ReaderEngine::Transformers];
        if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
            engines.push(ReaderEngine::Mlx);
        }
        engines
    }
}

/// One thing a reader can be asked. Which of them a model answers depends on
/// its engine and its architecture.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReaderOperation {
    TokenLogprobs,
    Continuations,
    PrefixReuse,
}

impl ReaderOperation {
    /// How a person would name it, for saying what a signal is missing.
    pub fn describe(&self) -> &'static str {
        match self {
            ReaderOperation::TokenLogprobs => "token probabilities",
            ReaderOperation::Continuations => "continuation scoring",
            ReaderOperation::PrefixReuse => "prefix reuse",
        }
    }
}

/// The operations that are known here. One that is not was recorded, or is
/// offered by a host, of another version of Wilkes, and nothing here asks for it.
fn known_operations<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<ReaderOperation>, D::Error> {
    let named = Vec::<serde_json::Value>::deserialize(deserializer)?;
    Ok(named
        .into_iter()
        .filter_map(|name| match ReaderOperation::deserialize(&name) {
            Ok(operation) => Some(operation),
            Err(error) => {
                tracing::debug!("a reader's operation is left out: {error}");
                None
            }
        })
        .collect())
}

/// What a model on an engine provides, known without loading it: the reading
/// counterpart of [`EmbedderCapability`](crate::types::EmbedderCapability).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ReaderCapability {
    pub engine: ReaderEngine,
    pub model_id: String,
    pub display_name: String,
    pub description: String,
    #[serde(deserialize_with = "known_operations")]
    pub operations: Vec<ReaderOperation>,
    pub layers: usize,
    pub context_length: usize,
    pub is_cached: bool,
    pub is_default: bool,
    pub is_recommended: bool,
    pub size_bytes: Option<u64>,
    /// Memory the weights occupy once loaded, at their stored precision: as
    /// measured when the model was installed, and the size of its weight files
    /// before that.
    pub resident_bytes: Option<u64>,
}

/// What a machine can read with: the one that reads, which is not always this
/// one.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ReaderCatalogue {
    /// The engines that run there.
    pub engines: Vec<ReaderEngine>,
    /// The memory it has, to show a model's size beside.
    pub memory_bytes: u64,
    /// The models of every one of those engines.
    pub models: Vec<ReaderCapability>,
    /// The models that judge a text step by step, see [`verify`]. None from a
    /// host whose Wilkes is older than they are.
    #[serde(default)]
    pub verifiers: Vec<ReaderCapability>,
    /// The models that say why a step does not hold, see [`explain`]. As the
    /// verifiers, there may be none.
    #[serde(default)]
    pub explainers: Vec<ReaderCapability>,
    /// The models that pick an answer to a question about a text, see
    /// [`decide`]. As the verifiers, there may be none.
    #[serde(default)]
    pub deciders: Vec<ReaderCapability>,
}

/// What an installed reader turned out to be, measured by loading it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ReaderReport {
    #[serde(deserialize_with = "known_operations")]
    pub operations: Vec<ReaderOperation>,
    pub layers: usize,
    pub context_length: usize,
    /// The precision the weights are in, such as `bfloat16`.
    pub precision: String,
    /// The commit of the artifacts that were loaded.
    pub revision: String,
    pub tokenizer: String,
    /// Where it ran, which is not always what was asked for.
    pub device: String,
    /// Memory the weights occupy.
    pub resident_bytes: u64,
    /// Memory one more token of context takes.
    pub bytes_per_token: u64,
    /// Memory the device had left beside the model.
    pub available_bytes: u64,
}

/// Most of the free memory a window may take: the rest is the embedder's, the
/// generator's and the system's.
const WINDOW_MEMORY_SHARE: u64 = 4;

/// A window never shorter than this, however little memory was measured: below
/// it there is no context left to read a paragraph in.
const MIN_WINDOW_TOKENS: usize = 512;

/// Longer is slower at every keystroke and no better informed.
const MAX_WINDOW_TOKENS: usize = 4096;

impl ReaderReport {
    /// How much text one request may hold, from the memory a token takes.
    pub fn window_tokens(&self) -> usize {
        let affordable = self.available_bytes / WINDOW_MEMORY_SHARE / self.bytes_per_token.max(1);
        usize::try_from(affordable)
            .unwrap_or(usize::MAX)
            .clamp(MIN_WINDOW_TOKENS, MAX_WINDOW_TOKENS)
            .min(self.context_length)
    }
}

/// Exactly which reader something was measured on. Everything measured
/// against a reader is stored under [`Self::id`], as an embedding index is
/// under its space.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReaderIdentity {
    pub engine: ReaderEngine,
    pub model_id: String,
    pub revision: String,
    pub precision: String,
    pub tokenizer: String,
}

impl ReaderIdentity {
    pub fn of(engine: ReaderEngine, model_id: &str, report: &ReaderReport) -> Self {
        Self {
            engine,
            model_id: model_id.to_string(),
            revision: report.revision.clone(),
            precision: report.precision.clone(),
            tokenizer: report.tokenizer.clone(),
        }
    }

    /// Unlike an embedding space's id this covers the artifacts: a
    /// tier earned with one set of weights says nothing of another.
    pub fn id(&self) -> String {
        let canonical = serde_json::to_vec(self).expect("a reader identity serializes");
        let digest = Sha256::digest(&canonical);
        let hex: String = digest.iter().take(16).map(|b| format!("{b:02x}")).collect();
        format!("reader-{hex}")
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ContinuationItem {
    pub context: String,
    pub candidates: Vec<String>,
}

/// A text, and the places in it where an answer is read off: each a number of
/// code points, between two tokens, in order.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct JudgedText {
    pub text: String,
    pub places: Vec<usize>,
    /// How far other texts to be judged start with the same words, where that
    /// is known. What is read up to such a point is kept there, and they are
    /// read on from it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub shared: Vec<usize>,
}

/// What is asked of a reader. Mirrored by `read_handlers.OPERATIONS` in the
/// Python worker.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum ReadOperation {
    /// Load the model and say what it is. An install ends in one.
    Capability,
    TokenLogprobs {
        /// Read first and not reported on.
        context: String,
        text: String,
        alternatives: usize,
        /// Tokens of the likeliest continuation to return.
        expect: usize,
        /// Names the text, so that the next request under this name is answered
        /// from what was recorded of it as far as the two are the same.
        reading: Option<String>,
    },
    Continuations {
        items: Vec<ContinuationItem>,
    },
    /// How likely each answer is, among them all, at each place of each text.
    /// The texts are read as they stand, in the model's own format.
    Judgements {
        items: Vec<JudgedText>,
        answers: Vec<String>,
    },
    /// The likeliest continuation of each context, up to `tokens` of them or
    /// the end of a line.
    Expectations {
        contexts: Vec<String>,
        tokens: usize,
    },
}

impl ReadOperation {
    /// The model ability this needs, where it needs one a model may lack.
    pub fn requires(&self) -> Option<ReaderOperation> {
        match self {
            ReadOperation::Capability => None,
            ReadOperation::TokenLogprobs { .. }
            | ReadOperation::Expectations { .. }
            | ReadOperation::Judgements { .. } => Some(ReaderOperation::TokenLogprobs),
            ReadOperation::Continuations { .. } => Some(ReaderOperation::Continuations),
        }
    }
}

/// One read as it crosses to a worker.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ReadRequest {
    pub id: u64,
    /// Bits to take the weights down to as they are loaded, for a model that
    /// is not published at the precision it is read at here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quantise: Option<u8>,
    #[serde(flatten)]
    pub operation: ReadOperation,
}

impl ReadRequest {
    /// Ids are never reused within a process: a cancel names one, and may
    /// arrive after the read it names.
    pub fn new(operation: ReadOperation) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        Self {
            id: NEXT.fetch_add(1, Ordering::Relaxed),
            quantise: None,
            operation,
        }
    }

    /// The operation and how much it carries, without the draft itself.
    pub fn redacted_for_log(&self) -> Self {
        let sized = |text: &str| format!("<{} characters>", text.chars().count());
        let operation = match &self.operation {
            ReadOperation::TokenLogprobs {
                context,
                text,
                alternatives,
                expect,
                reading,
            } => ReadOperation::TokenLogprobs {
                context: sized(context),
                text: sized(text),
                alternatives: *alternatives,
                expect: *expect,
                reading: reading.clone(),
            },
            ReadOperation::Continuations { items } => ReadOperation::Continuations {
                items: vec![ContinuationItem {
                    context: format!("<{} context(s)>", items.len()),
                    candidates: Vec::new(),
                }],
            },
            ReadOperation::Judgements { items, answers } => ReadOperation::Judgements {
                items: vec![JudgedText {
                    text: format!("<{} text(s)>", items.len()),
                    places: Vec::new(),
                    shared: Vec::new(),
                }],
                answers: answers.clone(),
            },
            ReadOperation::Expectations { contexts, tokens } => ReadOperation::Expectations {
                contexts: vec![format!("<{} context(s)>", contexts.len())],
                tokens: *tokens,
            },
            ReadOperation::Capability => ReadOperation::Capability,
        };
        Self {
            id: self.id,
            quantise: self.quantise,
            operation,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Alternative {
    pub text: String,
    pub logprob: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TokenLogprob {
    pub start: usize,
    pub end: usize,
    pub logprob: f64,
    #[serde(default)]
    pub entropy: Option<f64>,
    pub alternatives: Vec<Alternative>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ExpectedText {
    pub text: String,
    pub logprob: f64,
    pub tokens: usize,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TokenLogprobs {
    pub tokens: Vec<TokenLogprob>,
    pub expected: Option<ExpectedText>,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct ScoredContinuation {
    pub logprob: f64,
    pub tokens: usize,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ReadResult {
    Capability(ReaderReport),
    TokenLogprobs(TokenLogprobs),
    /// Per item, per candidate.
    Continuations {
        items: Vec<Vec<ScoredContinuation>>,
    },
    /// Per text, per place, per answer: the log of its chance among them.
    Judgements {
        items: Vec<Vec<Vec<f64>>>,
    },
    /// Per context: nothing for one the reader would rather end there.
    Expectations {
        items: Vec<Option<ExpectedText>>,
    },
}

/// A read its caller withdrew. Typed so that a stale analysis can be told from
/// a failed one.
#[derive(Debug, thiserror::Error)]
#[error("the reading was withdrawn")]
pub struct ReadCancelled;

pub fn is_cancelled(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| cause.is::<ReadCancelled>())
}

/// A model asked to read.
///
/// [`Self::perform_reporting`] is the primitive, and each operation below is optional:
/// one the model lacks is refused before anything is sent.
pub trait Reader: Send + Sync {
    /// Blocks until answered or until `cancel` is raised, which it answers with
    /// [`ReadCancelled`]. `progress` hears of a download, where there is one.
    fn perform_reporting(
        &self,
        operation: ReadOperation,
        progress: Option<&ProgressTx>,
        cancel: &CancellationToken,
    ) -> anyhow::Result<ReadResult>;

    fn perform(
        &self,
        operation: ReadOperation,
        cancel: &CancellationToken,
    ) -> anyhow::Result<ReadResult> {
        self.perform_reporting(operation, None, cancel)
    }

    fn model_id(&self) -> &str;
    fn report(&self) -> &ReaderReport;
    fn identity(&self) -> ReaderIdentity;

    fn supports(&self, operation: ReaderOperation) -> bool {
        self.report().operations.contains(&operation)
    }

    /// Refuse what the model lacks, before anything is sent to it.
    fn ensure_provides(&self, operation: &ReadOperation) -> anyhow::Result<()> {
        if let Some(needed) = operation.requires() {
            anyhow::ensure!(
                self.supports(needed),
                "'{}' does not provide {}",
                self.model_id(),
                needed.describe()
            );
        }
        Ok(())
    }

    fn token_logprobs(
        &self,
        context: &str,
        text: &str,
        alternatives: usize,
        expect: usize,
        reading: Option<&str>,
        cancel: &CancellationToken,
    ) -> anyhow::Result<TokenLogprobs> {
        match self.perform(
            ReadOperation::TokenLogprobs {
                context: context.to_string(),
                text: text.to_string(),
                alternatives,
                expect,
                reading: reading.map(str::to_string),
            },
            cancel,
        )? {
            ReadResult::TokenLogprobs(found) => Ok(found),
            other => Err(unexpected(&other)),
        }
    }

    fn continuations(
        &self,
        items: Vec<ContinuationItem>,
        cancel: &CancellationToken,
    ) -> anyhow::Result<Vec<Vec<ScoredContinuation>>> {
        if items.is_empty() {
            return Ok(Vec::new());
        }
        let expected: Vec<usize> = items.iter().map(|item| item.candidates.len()).collect();
        match self.perform(ReadOperation::Continuations { items }, cancel)? {
            ReadResult::Continuations { items } => {
                anyhow::ensure!(
                    items.iter().map(Vec::len).eq(expected.iter().copied()),
                    "The reader did not score every continuation"
                );
                Ok(items)
            }
            other => Err(unexpected(&other)),
        }
    }

    /// Per text and place: the log of each answer's chance among `answers`.
    fn judgements(
        &self,
        items: Vec<JudgedText>,
        answers: Vec<String>,
        cancel: &CancellationToken,
    ) -> anyhow::Result<Vec<Vec<Vec<f64>>>> {
        if items.is_empty() {
            return Ok(Vec::new());
        }
        let expected: Vec<usize> = items.iter().map(|item| item.places.len()).collect();
        let each = answers.len();
        match self.perform(ReadOperation::Judgements { items, answers }, cancel)? {
            ReadResult::Judgements { items } => {
                anyhow::ensure!(
                    items.iter().map(Vec::len).eq(expected.iter().copied()),
                    "The reader did not judge every place"
                );
                anyhow::ensure!(
                    items.iter().flatten().all(|place| place.len() == each),
                    "The reader did not weigh every answer"
                );
                Ok(items)
            }
            other => Err(unexpected(&other)),
        }
    }

    /// As [`Self::judgements`] between two answers: how much likelier the first
    /// is than the second, in log-odds.
    fn odds(
        &self,
        items: Vec<JudgedText>,
        first: &str,
        second: &str,
        cancel: &CancellationToken,
    ) -> anyhow::Result<Vec<Vec<f64>>> {
        let answers = vec![first.to_string(), second.to_string()];
        let judged = self.judgements(items, answers, cancel)?;
        Ok(judged
            .into_iter()
            .map(|places| places.iter().map(|chances| chances[0] - chances[1]).collect())
            .collect())
    }

    fn expectations(
        &self,
        contexts: Vec<String>,
        tokens: usize,
        cancel: &CancellationToken,
    ) -> anyhow::Result<Vec<Option<ExpectedText>>> {
        if contexts.is_empty() {
            return Ok(Vec::new());
        }
        let expected = contexts.len();
        match self.perform(ReadOperation::Expectations { contexts, tokens }, cancel)? {
            ReadResult::Expectations { items } => {
                anyhow::ensure!(
                    items.len() == expected,
                    "The reader did not go on with every text"
                );
                Ok(items)
            }
            other => Err(unexpected(&other)),
        }
    }

}

pub(crate) fn unexpected(result: &ReadResult) -> anyhow::Error {
    let kind = serde_json::to_value(result)
        .ok()
        .and_then(|value| value.get("kind").and_then(|k| k.as_str().map(str::to_string)));
    anyhow::anyhow!("The reader answered with {kind:?}, which is not what was asked")
}

/// Held as `Mutex<Option<Arc<dyn Reader>>>` in app state. One is live at a
/// time, as with the other roles.
pub type ActiveReader = std::sync::Mutex<Option<Arc<dyn Reader>>>;

#[cfg(test)]
mod tests {
    use super::*;

    fn report() -> ReaderReport {
        ReaderReport {
            operations: vec![ReaderOperation::TokenLogprobs],
            layers: 4,
            context_length: 2048,
            precision: "bfloat16".into(),
            revision: "abc".into(),
            tokenizer: "T".into(),
            device: "cpu".into(),
            resident_bytes: 1 << 30,
            bytes_per_token: 1 << 20,
            available_bytes: 8 << 30,
        }
    }

    #[test]
    fn a_window_follows_memory_within_what_the_model_can_hold() {
        let plenty = report();
        assert_eq!(plenty.window_tokens(), 2048);
        let tight = ReaderReport {
            available_bytes: 4 << 30,
            context_length: 1 << 18,
            ..report()
        };
        assert_eq!(tight.window_tokens(), 1024);
        let starved = ReaderReport {
            available_bytes: 1,
            ..report()
        };
        assert_eq!(starved.window_tokens(), MIN_WINDOW_TOKENS);
    }

    /// A record made, or a host running, before one was taken out of Wilkes.
    #[test]
    fn an_operation_that_is_not_known_here_is_left_out() {
        let mut json = serde_json::to_value(report()).unwrap();
        json["operations"] = serde_json::json!(["token_logprobs", "hidden_states"]);
        json["hidden_size"] = 32.into();
        assert_eq!(serde_json::from_value::<ReaderReport>(json).unwrap(), report());
    }

    #[test]
    fn an_identity_changes_with_the_artifacts_and_not_with_the_device() {
        let base = ReaderIdentity::of(ReaderEngine::Transformers, "org/m", &report());
        let elsewhere = ReaderReport {
            device: "mps".into(),
            available_bytes: 1,
            ..report()
        };
        assert_eq!(
            base.id(),
            ReaderIdentity::of(ReaderEngine::Transformers, "org/m", &elsewhere).id()
        );
        let other = ReaderReport {
            revision: "def".into(),
            ..report()
        };
        assert_ne!(
            base.id(),
            ReaderIdentity::of(ReaderEngine::Transformers, "org/m", &other).id()
        );
    }

    /// The shapes `crates/worker/wilkes_python_worker/read_handlers.py` reads.
    #[test]
    fn requests_cross_as_the_worker_reads_them() {
        let request = ReadRequest {
            id: 7,
            quantise: None,
            operation: ReadOperation::Continuations {
                items: vec![ContinuationItem {
                    context: "the".into(),
                    candidates: vec![" ice".into()],
                }],
            },
        };
        let json = serde_json::to_value(&request).unwrap();
        assert_eq!(json["id"], 7);
        assert_eq!(json["op"], "continuations");
        assert_eq!(
            json["items"],
            serde_json::json!([{ "context": "the", "candidates": [" ice"] }])
        );
        assert!(json.get("quantise").is_none());
        assert_eq!(serde_json::from_value::<ReadRequest>(json).unwrap(), request);

        let judged = ReadRequest {
            id: 8,
            quantise: Some(8),
            operation: ReadOperation::Judgements {
                items: vec![JudgedText {
                    text: "the ice".into(),
                    places: vec![3, 7],
                    shared: vec![4],
                }],
                answers: vec!["no".into(), "yes".into()],
            },
        };
        let json = serde_json::to_value(&judged).unwrap();
        assert_eq!((&json["op"], &json["quantise"]), (&"judgements".into(), &8.into()));
        assert_eq!(json["items"][0]["places"], serde_json::json!([3, 7]));
        assert_eq!(json["items"][0]["shared"], serde_json::json!([4]));
        assert_eq!(json["answers"], serde_json::json!(["no", "yes"]));
    }

    #[test]
    fn a_logged_read_does_not_hold_the_draft() {
        let request = ReadRequest::new(ReadOperation::TokenLogprobs {
            context: "private opening".into(),
            text: "private draft".into(),
            alternatives: 3,
            expect: 4,
            reading: Some("doc".into()),
        });
        let logged = serde_json::to_string(&request.redacted_for_log()).unwrap();
        assert!(!logged.contains("private"), "{logged}");
        assert!(logged.contains("13 characters"), "{logged}");

        let request = ReadRequest::new(ReadOperation::Expectations {
            contexts: vec!["private draft".into(); 2],
            tokens: 40,
        });
        let logged = serde_json::to_string(&request.redacted_for_log()).unwrap();
        assert!(!logged.contains("private") && logged.contains("2 context(s)"), "{logged}");
    }
}
