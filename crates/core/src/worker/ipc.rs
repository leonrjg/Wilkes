use std::path::PathBuf;

use crate::extract::image::dispatch::RecognitionEngine;
use crate::extract::image::ocr::ImageRecognition;
use crate::extract::image::table_structure::{TableGrid, TableStructureRequest};
use crate::extract::image::RecognitionRequest;
use crate::extract::image::{LayoutRequest, WireLayoutRegion};
use crate::generate::{
    GenerationEngine, GenerationRequest, GenerationRuntime, GenerationTimings, StopReason,
};
use crate::models::progress::EmbedProgress;
use crate::read::{ReadRequest, ReadResult, ReaderEngine};
use crate::types::EmbeddingEngine;
use crate::worker::EnvNeeds;

/// What a worker process is for. Replaces the bare `EmbeddingEngine` on the
/// request: once a non-embedding role exists, keying restart decisions on an
/// embedding engine would be a lie.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WorkerRole {
    Embed(EmbeddingEngine),
    Generate(GenerationEngine),
    Recognize(RecognitionEngine),
    /// Marking out what a page holds, which is inference like the rest and so
    /// lives out here like the rest. Its [`WorkerKind`] is `Recognize`: the
    /// detector and the recognizers are all resident in the one process that
    /// reads documents, because a document alternates between them page by
    /// page and a process per model would restart on every alternation.
    Layout(RecognitionEngine),
    /// Reading the grid of a table the page typesets. Its [`WorkerKind`] is
    /// `Recognize` for the same reason [`WorkerRole::Layout`]'s is: a document
    /// alternates between the detector, the page reader, the formula reader and
    /// this one crop by crop, and a process per model would restart on every
    /// alternation.
    Table(RecognitionEngine),
    /// Reading a text with a causal language model: how expected each token
    /// is, and what the model holds while it reads. A kind of its own because
    /// its model is neither of the others' and is asked between keystrokes,
    /// which a process shared with generation would answer late.
    Read(ReaderEngine),
}

/// What a *manager* is for, without the engine. A manager supervises one role
/// for the whole life of the process; the engine within that role is a
/// property of the request currently in flight, and is gone when the worker
/// goes idle. Keeping the two apart is what lets a status name its worker
/// while no process is running.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WorkerKind {
    Embed,
    Generate,
    Recognize,
    Read,
}

/// Which executable serves a role.
///
/// Two processes exist, and which one a request needs is not derivable from
/// its [`WorkerKind`]: SBERT embedding runs in the Python sidecar while every
/// other role runs in the Rust worker binary. A manager reuses its worker
/// across models and engines, so this is what bounds the reuse — a running
/// sidecar cannot serve a candle request, and no amount of model swapping
/// inside it would help.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WorkerProcessKind {
    /// The Python sidecar.
    Sidecar,
    /// `wilkes-rust-worker`.
    WorkerBin,
}

impl WorkerKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            WorkerKind::Embed => "embed",
            WorkerKind::Generate => "generate",
            WorkerKind::Recognize => "recognize",
            WorkerKind::Read => "read",
        }
    }
}

impl WorkerRole {
    /// The role without its engine.
    pub fn kind(&self) -> WorkerKind {
        match self {
            WorkerRole::Embed(_) => WorkerKind::Embed,
            WorkerRole::Generate(_) => WorkerKind::Generate,
            WorkerRole::Recognize(_) | WorkerRole::Layout(_) | WorkerRole::Table(_) => {
                WorkerKind::Recognize
            }
            WorkerRole::Read(_) => WorkerKind::Read,
        }
    }

    pub fn as_str(&self) -> &'static str {
        self.kind().as_str()
    }

    /// The engine name within the role, for status display.
    pub fn engine_str(&self) -> &'static str {
        match self {
            WorkerRole::Embed(engine) => engine.as_str(),
            WorkerRole::Generate(engine) => engine.as_str(),
            WorkerRole::Recognize(engine)
            | WorkerRole::Layout(engine)
            | WorkerRole::Table(engine) => engine.as_str(),
            WorkerRole::Read(engine) => engine.as_str(),
        }
    }

    /// The process that serves this role.
    ///
    /// Spelled out per engine rather than defaulted, so adding an engine —
    /// a Python recognizer served by the same sidecar, say — fails to compile
    /// here until someone decides which process it belongs in. That decision
    /// used to live only in `build_command_plan`, which is downstream of the
    /// point where the manager has already decided whether to reuse a worker.
    pub fn process_kind(&self) -> WorkerProcessKind {
        match self {
            WorkerRole::Embed(EmbeddingEngine::SBERT) => WorkerProcessKind::Sidecar,
            WorkerRole::Embed(EmbeddingEngine::Candle | EmbeddingEngine::Fastembed) => {
                WorkerProcessKind::WorkerBin
            }
            WorkerRole::Generate(_) => WorkerProcessKind::WorkerBin,
            WorkerRole::Recognize(_) | WorkerRole::Layout(_) | WorkerRole::Table(_) => {
                WorkerProcessKind::WorkerBin
            }
            WorkerRole::Read(ReaderEngine::Transformers | ReaderEngine::Mlx) => {
                WorkerProcessKind::Sidecar
            }
        }
    }

    pub fn embedding_engine(&self) -> Option<EmbeddingEngine> {
        match self {
            WorkerRole::Embed(engine) => Some(*engine),
            WorkerRole::Generate(_)
            | WorkerRole::Recognize(_)
            | WorkerRole::Layout(_)
            | WorkerRole::Table(_)
            | WorkerRole::Read(_) => None,
        }
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
enum TaggedRole {
    Embed(EmbeddingEngine),
    Generate(GenerationEngine),
    Recognize(RecognitionEngine),
    Layout(RecognitionEngine),
    Table(RecognitionEngine),
    Read(ReaderEngine),
}

/// Accepts both the tagged form this version writes and the bare engine string
/// older builds wrote, so a host and a worker binary that disagree across an
/// upgrade still speak to each other.
#[derive(serde::Deserialize)]
#[serde(untagged)]
enum RoleRepr {
    Tagged(TaggedRole),
    Legacy(EmbeddingEngine),
}

impl serde::Serialize for WorkerRole {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let tagged = match self {
            WorkerRole::Embed(engine) => TaggedRole::Embed(*engine),
            WorkerRole::Generate(engine) => TaggedRole::Generate(*engine),
            WorkerRole::Recognize(engine) => TaggedRole::Recognize(*engine),
            WorkerRole::Layout(engine) => TaggedRole::Layout(*engine),
            WorkerRole::Table(engine) => TaggedRole::Table(*engine),
            WorkerRole::Read(engine) => TaggedRole::Read(*engine),
        };
        tagged.serialize(serializer)
    }
}

impl<'de> serde::Deserialize<'de> for WorkerRole {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Ok(match RoleRepr::deserialize(deserializer)? {
            RoleRepr::Tagged(TaggedRole::Embed(engine)) => WorkerRole::Embed(engine),
            RoleRepr::Tagged(TaggedRole::Generate(engine)) => WorkerRole::Generate(engine),
            RoleRepr::Tagged(TaggedRole::Recognize(engine)) => WorkerRole::Recognize(engine),
            RoleRepr::Tagged(TaggedRole::Layout(engine)) => WorkerRole::Layout(engine),
            RoleRepr::Tagged(TaggedRole::Table(engine)) => WorkerRole::Table(engine),
            RoleRepr::Tagged(TaggedRole::Read(engine)) => WorkerRole::Read(engine),
            RoleRepr::Legacy(engine) => WorkerRole::Embed(engine),
        })
    }
}

/// Sent from the host to a worker on stdin to name the work and the model it
/// needs.
///
/// Everything here describes *inference*. A worker is handed texts or a
/// prompt, never a corpus: extraction, chunking and index writing stay in the
/// process that owns the settings, because they are what decides the
/// extraction recipe a document is read under. A field that named a root, an
/// index or a chunk size would be an invitation to move that decision back
/// out here, where the configured image analyzer does not exist.
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
pub struct WorkerRequest {
    #[serde(default = "default_mode")]
    pub mode: String, // "embed", "info" or "generate"
    /// Kept under the legacy `engine` key so a mixed-version host and worker
    /// still parse each other's requests.
    #[serde(rename = "engine")]
    pub role: WorkerRole,
    pub model: String, // HuggingFace model ID
    /// Where model artefacts are cached. One directory for the whole
    /// installation, never a workspace's own: the cache root is what the
    /// embedding-space identity is derived from, so a per-workspace copy would
    /// mint a second identity for the same model.
    ///
    /// Kept under the legacy `data_dir` key so a mixed-version host and worker
    /// still parse each other's requests.
    #[serde(rename = "data_dir")]
    pub model_dir: PathBuf,
    #[serde(default = "default_device")]
    pub device: String, // "auto", "cpu", "mps", "cuda", etc.
    pub texts: Option<Vec<String>>, // Used by "embed" mode
    /// Texts the worker may put through the model at once, for "embed" mode.
    ///
    /// Travels with the request rather than being a constant in the worker,
    /// because it is the user's resource control and the host is what holds
    /// the settings. Defaulted rather than required so that a host and worker
    /// of different versions still parse each other, exactly as `device` and
    /// `mode` are.
    #[serde(default = "default_embed_batch_size")]
    pub batch_size: usize,
    /// Load the model through the library's own implementation, not the code
    /// its repository ships. Only the Python worker runs such code. Decided by
    /// the host, whose catalogue is what knows the model; the worker has no
    /// list of its own. Defaulted as `batch_size` is.
    #[serde(default)]
    pub ignore_repo_code: bool,
    /// Used by "generate" mode.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generate: Option<GenerationRequest>,
    /// Used by "recognize" mode.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recognize: Option<RecognitionRequest>,
    /// Used by "layout" mode.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layout: Option<LayoutRequest>,
    /// Used by "table" mode.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub table: Option<TableStructureRequest>,
    /// Used by "read" mode.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read: Option<ReadRequest>,
    /// The Python environment this request has to run in, `None` being the
    /// base one. Which process serves the request, like `role`, so it is read
    /// by the host and never sent: a running worker cannot change environment.
    #[serde(skip)]
    pub python_env: Option<EnvNeeds>,
}

impl WorkerRequest {
    /// This request with its bulk payloads replaced by their size, for logging.
    ///
    /// One owner, because there are two callers and the interesting failure is
    /// a new payload field that one of them forgets: a recognition request
    /// carries a whole PNG as base64, and logging it verbatim writes megabytes
    /// per image into the log a person is reading to find out whether
    /// recognition is running at all.
    ///
    /// A size rather than nothing. Dropping the field would make a request
    /// that carries an image indistinguishable, in the log, from one that
    /// forgot to — which is a real error with its own error message.
    pub fn redacted_for_log(&self) -> Self {
        let mut redacted = self.clone();
        redacted.texts = self
            .texts
            .as_ref()
            .map(|texts| vec![format!("<{} text(s)>", texts.len())]);
        // The paths are short and naming them is what makes a log useful; it
        // is the count that a reader wants first.
        redacted.recognize = self.recognize.as_ref().map(|request| RecognitionRequest {
            image_paths: vec![std::path::PathBuf::from(format!(
                "<{} image(s)>",
                request.image_paths.len()
            ))],
        });
        // One page, and its path is short: nothing to redact, but named here
        // so a field added to `LayoutRequest` later is a change to this
        // function rather than a silent gap in it.
        redacted.layout = self.layout.clone();
        // Counted rather than dropped, exactly as the images above are: a
        // request that carries no crop is a different request and a real error,
        // and the log must not make the two look alike.
        redacted.table = self.table.as_ref().map(|request| TableStructureRequest {
            image_paths: vec![std::path::PathBuf::from(format!(
                "<{} crop(s)>",
                request.image_paths.len()
            ))],
        });
        // A draft, whole, on every keystroke: named by what is asked of it.
        redacted.read = self.read.as_ref().map(ReadRequest::redacted_for_log);
        redacted
    }
}

fn default_mode() -> String {
    "embed".to_string()
}

pub(crate) fn default_embed_batch_size() -> usize {
    crate::types::SemanticSettings::default_embed_batch_size()
}

fn default_device() -> String {
    "auto".to_string()
}

/// Out-of-band line the host writes to worker stdin to stop an in-flight
/// request. Generation and reading act on it; embed and info never poll for it,
/// so their framing is untouched.
#[derive(serde::Serialize, serde::Deserialize, Debug)]
pub struct CancelSignal {
    pub cancel: bool,
    /// The read it withdraws, absent meaning whatever is running. Reads are
    /// withdrawn by every edit, so one can land after its read has finished
    /// and must not take down the read that followed it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request: Option<u64>,
}

/// Lines emitted by the worker to stdout.
/// What a model turned out to need that its environment does not have, found
/// by trying to load it. A model's source can import anything, and whether
/// Transformers knows an architecture is only decided by Transformers.
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct UnmetNeeds {
    /// Packages its code imports, as they are imported.
    #[serde(default)]
    pub packages: Vec<String>,
    /// Transformers does not know its model type.
    #[serde(default)]
    pub architecture: bool,
    /// The failure as Python reported it.
    pub detail: String,
}

impl std::fmt::Display for UnmetNeeds {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.detail)
    }
}

impl std::error::Error for UnmetNeeds {}

#[derive(serde::Serialize, serde::Deserialize, Debug)]
pub enum WorkerEvent {
    /// Forwarded from the index build progress channel.
    Progress(EmbedProgress),
    /// Terminal event for a probe that failed for want of something another
    /// environment could give it, as opposed to one that simply failed.
    Unmet(UnmetNeeds),
    /// Embedding vectors returned by the "embed" mode.
    Embeddings(Vec<Vec<f32>>),
    /// Model metadata returned by the "info" mode.
    Info {
        dimension: usize,
        max_seq_length: usize,
    },
    /// One incremental decode step. Emitted only for "generate" mode.
    Token { text: String },
    /// Realized generation device and model-load cost. Emitted before the first
    /// token so the host never has to present a requested "auto" device as if
    /// it were the device actually in use.
    GenerationRuntime(GenerationRuntime),
    /// Timing breakdown for the completed generation, immediately before its
    /// terminal event.
    GenerationMetrics(GenerationTimings),
    /// Terminal event for a generation request, mirroring `Done` for builds.
    /// Carries no text: the text is the concatenation of the `Token` events,
    /// and a second copy would only invite the two to disagree.
    Completion { tokens: usize, stop: StopReason },
    /// The areas the detector marked out on the page of a layout request.
    /// Emitted before its terminal event.
    ///
    /// The wire form, not [`crate::extract::image::LayoutRegion`]: a region's
    /// `label` is a `&'static str` from the detector's own vocabulary, and a
    /// label arriving off a pipe has to be resolved back into that vocabulary
    /// rather than leaked in as an arbitrary string. An unrecognized label is
    /// an error on the host side, not a region with an unknown class.
    /// One group of regions per page of the request, in page order — the
    /// whole document's detection, because that is the unit that crosses.
    LayoutRegions(Vec<Vec<WireLayoutRegion>>),
    /// The grid of each table crop of a table request, one entry per crop, in
    /// the order they were asked for. Emitted before its terminal event.
    ///
    /// Geometry only — cells with a row, a column, their spans and a box in
    /// fractions of the crop. What each cell *says* is decided by the host from
    /// the page's own glyphs, because that is extraction rather than inference
    /// and the host is what holds the page. No model transcribes glyphs the
    /// page already holds; see [`crate::extract::image::table_structure`].
    TableStructures(Vec<TableGrid>),
    /// The text regions of each image of a recognition request, one entry per
    /// image, in the order they were asked for. Emitted before its terminal
    /// event.
    ///
    /// Regions only: where they land on the page, whether they clear the
    /// admission threshold and whether the document already draws them as
    /// glyphs are all decided by the host, because they are extraction rather
    /// than inference and the host is what owns the extraction recipe.
    Regions(Vec<ImageRecognition>),
    /// What a read request found. Emitted before its terminal event.
    Read(ReadResult),
    /// Terminal event of a request the host withdrew.
    Cancelled,
    /// Index build completed successfully.
    Done,
    /// Index build failed.
    Error(String),
    /// The worker process is gone: it died, or its pipes broke, under the
    /// request that was in flight.
    ///
    /// Synthesized by the host when the pipe breaks — a worker never sends
    /// this — and distinct from [`WorkerEvent::Error`] because the two mean
    /// opposite things to a caller in a loop. An `Error` is this item's
    /// failure and the next item is worth attempting. A `Gone` is the caller's
    /// worker having been killed, usually by the user cancelling, and
    /// attempting the next item is what *starts a replacement worker* — the
    /// thing that lets a cancel be outrun once per iteration. Every loop that
    /// submits treats this as terminal.
    Gone(String),
}

impl WorkerEvent {
    /// Whether this event ends a request. `send_request` relies on this to know
    /// when the pipe is back at a request boundary.
    pub fn is_terminal(&self) -> bool {
        matches!(
            self,
            WorkerEvent::Done
                | WorkerEvent::Cancelled
                | WorkerEvent::Error(_)
                | WorkerEvent::Unmet(_)
                | WorkerEvent::Gone(_)
                | WorkerEvent::Completion { .. }
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::generate::{Constraint, Sampling};
    use crate::types::EmbeddingEngine;

    fn sample_request() -> WorkerRequest {
        WorkerRequest {
            batch_size: crate::worker::ipc::default_embed_batch_size(),
            mode: "embed".to_string(),
            role: WorkerRole::Embed(EmbeddingEngine::Fastembed),
            model: "model".to_string(),
            model_dir: PathBuf::from("data"),
            device: "cpu".to_string(),
            texts: None,
            generate: None,
            recognize: None,
            layout: None,
            table: None,
            read: None,
            python_env: None,
            ignore_repo_code: false,
        }
    }

    #[test]
    fn test_worker_request_serialization() {
        let json = serde_json::to_string(&sample_request()).unwrap();
        let de: WorkerRequest = serde_json::from_str(&json).unwrap();
        assert_eq!(de.mode, "embed");
        assert_eq!(de.model, "model");
        assert_eq!(de.role, WorkerRole::Embed(EmbeddingEngine::Fastembed));
    }

    #[test]
    fn test_worker_request_defaults_on_missing_fields() {
        let mut json = serde_json::to_value(sample_request()).unwrap();
        let obj = json.as_object_mut().unwrap();
        obj.remove("mode");
        obj.remove("device");

        let de: WorkerRequest = serde_json::from_value(json).unwrap();
        assert_eq!(de.mode, "embed");
        assert_eq!(de.device, "auto");
    }

    /// A host that still sends the fields a build request used to carry must
    /// not break the worker it is paired with. Removal is the safe direction
    /// across a version skew — serde ignores what it does not know — and this
    /// is the test that says so out loud.
    #[test]
    fn a_request_carrying_the_removed_build_fields_still_parses() {
        let mut json = serde_json::to_value(sample_request()).unwrap();
        let obj = json.as_object_mut().unwrap();
        obj.insert("root".into(), serde_json::json!("/corpus"));
        obj.insert("index_dir".into(), serde_json::json!("/index"));
        obj.insert("chunk_size".into(), serde_json::json!(600));
        obj.insert("chunk_overlap".into(), serde_json::json!(128));
        obj.insert("paths".into(), serde_json::json!(["/corpus/a.pdf"]));
        obj.insert("supported_extensions".into(), serde_json::json!(["pdf"]));

        let de: WorkerRequest = serde_json::from_value(json).unwrap();
        assert_eq!(de.mode, "embed");
        assert_eq!(de.model, "model");
    }

    /// Nothing a request carries in bulk reaches the log. The image is the
    /// one that hurts: a page-width figure is megabytes of base64, and it
    /// would be written once per image into the log someone is reading to
    /// find out whether recognition is running.
    #[test]
    fn a_logged_request_carries_the_size_of_its_payloads_and_not_their_contents() {
        let mut request = sample_request();
        request.mode = "recognize".to_string();
        request.texts = Some(vec!["one".to_string(), "two".to_string()]);
        request.recognize = Some(RecognitionRequest {
            image_paths: (0..40)
                .map(|n| std::path::PathBuf::from(format!("/scratch/secret-document-{n}.png")))
                .collect(),
        });

        let logged = serde_json::to_string(&request.redacted_for_log()).unwrap();
        assert!(
            !logged.contains("secret-document"),
            "the staged paths reached the log: {logged}"
        );
        assert!(
            !logged.contains("\"one\""),
            "the texts reached the log: {logged}"
        );
        // Present, and counted: an absent payload is a different request and a
        // real error, and the log must not make the two look alike.
        assert!(logged.contains("40 image(s)"), "{logged}");
        assert!(logged.contains("2 text(s)"), "{logged}");
        assert!(logged.contains("recognize"), "{logged}");

        // What is not bulk is still there to read.
        assert!(logged.contains("model"), "{logged}");
        assert!(logged.contains("cpu"), "{logged}");
    }

    /// Redaction is for the log only. What actually goes to the worker is
    /// untouched — the two are separate values and the request is not
    /// consumed by being logged.
    #[test]
    fn redacting_for_the_log_does_not_touch_the_request_that_is_sent() {
        let mut request = sample_request();
        request.recognize = Some(RecognitionRequest {
            image_paths: vec![std::path::PathBuf::from("/scratch/0.png")],
        });
        let _ = request.redacted_for_log();
        assert_eq!(
            request.recognize.as_ref().unwrap().image_paths,
            vec![std::path::PathBuf::from("/scratch/0.png")]
        );
    }

    #[test]
    fn role_round_trips_for_both_variants() {
        for role in [
            WorkerRole::Embed(EmbeddingEngine::Candle),
            WorkerRole::Embed(EmbeddingEngine::SBERT),
            WorkerRole::Generate(GenerationEngine::Candle),
            WorkerRole::Recognize(RecognitionEngine::Onnx),
            WorkerRole::Layout(RecognitionEngine::Onnx),
            // The newest role, and the one a worker binary from before it
            // would not know: a round trip that lost it would route a table
            // crop to whatever `Legacy` decoded to.
            WorkerRole::Table(RecognitionEngine::Onnx),
        ] {
            let json = serde_json::to_string(&role).unwrap();
            let back: WorkerRole = serde_json::from_str(&json).unwrap();
            assert_eq!(role, back, "round trip failed for {json}");
        }
    }

    /// A table request crosses as its own mode with its own payload, and the
    /// grids come back as geometry. Nothing of the document's text is on either
    /// side of this hop — see `extract::image::table_structure` for why.
    #[test]
    fn table_requests_round_trip_and_their_crops_stay_out_of_the_log() {
        use crate::extract::image::table_structure::{TableCell, TableGrid, TableStructureRequest};

        let mut req = sample_request();
        req.mode = "table".to_string();
        req.role = WorkerRole::Table(RecognitionEngine::Onnx);
        req.table = Some(TableStructureRequest {
            image_paths: (0..6)
                .map(|n| PathBuf::from(format!("/scratch/secret-document-{n}.png")))
                .collect(),
        });

        let json = serde_json::to_string(&req).unwrap();
        let de: WorkerRequest = serde_json::from_str(&json).unwrap();
        assert_eq!(de.role, WorkerRole::Table(RecognitionEngine::Onnx));
        assert_eq!(de.table.unwrap().image_paths.len(), 6);

        let logged = serde_json::to_string(&req.redacted_for_log()).unwrap();
        assert!(!logged.contains("secret-document"), "{logged}");
        assert!(logged.contains("6 crop(s)"), "{logged}");

        let grids = vec![TableGrid {
            cells: vec![TableCell {
                x0: 0.0,
                y0: 0.0,
                x1: 0.5,
                y1: 1.0,
                colspan: 1,
                rowspan: 2,
                row: 0,
                col: 0,
            }],
            rows: 2,
            cols: 1,
            score: 0.5,
            truncated: false,
        }];
        let wire = serde_json::to_string(&WorkerEvent::TableStructures(grids.clone())).unwrap();
        match serde_json::from_str::<WorkerEvent>(&wire).unwrap() {
            WorkerEvent::TableStructures(back) => assert_eq!(back, grids),
            other => panic!("expected TableStructures, got {other:?}"),
        }
    }

    /// A request that predates the table field still parses: absence is what a
    /// mixed-version host and worker exchange, and it means "no crops", not a
    /// parse failure.
    #[test]
    fn a_request_without_the_table_field_parses_as_carrying_no_crops() {
        let mut json = serde_json::to_value(sample_request()).unwrap();
        json.as_object_mut().unwrap().remove("table");
        let de: WorkerRequest = serde_json::from_value(json).unwrap();
        assert!(de.table.is_none());
    }

    #[test]
    fn legacy_bare_engine_string_deserializes_as_an_embed_role() {
        // What a pre-generation build wrote for the `engine` field.
        let legacy = serde_json::json!({
            "mode": "embed",
            "root": "root",
            "engine": "Candle",
            "model": "m",
            "data_dir": "data",
            "device": "cpu",
            "paths": null,
            "texts": null,
        });
        let de: WorkerRequest = serde_json::from_value(legacy).unwrap();
        assert_eq!(de.role, WorkerRole::Embed(EmbeddingEngine::Candle));
    }

    #[test]
    fn generation_requests_round_trip_through_the_wire_format() {
        let mut req = sample_request();
        req.mode = "generate".to_string();
        req.role = WorkerRole::Generate(GenerationEngine::Candle);
        req.generate = Some(GenerationRequest {
            system: None,
            prompt: "hello".to_string(),
            max_tokens: Some(16),
            constraint: Constraint::OneOf(vec!["a".to_string()]),
            sampling: Sampling::default(),
        });

        let json = serde_json::to_string(&req).unwrap();
        let de: WorkerRequest = serde_json::from_str(&json).unwrap();
        assert_eq!(de.role, WorkerRole::Generate(GenerationEngine::Candle));
        let generate = de.generate.unwrap();
        assert_eq!(generate.prompt, "hello");
        assert_eq!(generate.max_tokens, Some(16));
    }

    #[test]
    fn unlimited_generation_requests_round_trip_without_a_token_limit() {
        let mut req = sample_request();
        req.mode = "generate".to_string();
        req.role = WorkerRole::Generate(GenerationEngine::Candle);
        req.generate = Some(GenerationRequest {
            system: None,
            prompt: "continue".to_string(),
            max_tokens: None,
            constraint: Constraint::Text {
                stop: vec!["\n".to_string()],
            },
            sampling: Sampling::default(),
        });

        let json = serde_json::to_string(&req).unwrap();
        assert!(!json.contains("max_tokens"));
        let de: WorkerRequest = serde_json::from_str(&json).unwrap();
        assert_eq!(de.generate.unwrap().max_tokens, None);
    }

    #[test]
    fn test_worker_event_serialization() {
        let events = vec![
            WorkerEvent::Done,
            WorkerEvent::Error("fail".to_string()),
            WorkerEvent::Info {
                dimension: 384,
                max_seq_length: 512,
            },
            WorkerEvent::Embeddings(vec![vec![1.0]]),
            WorkerEvent::Token {
                text: "hi".to_string(),
            },
            WorkerEvent::GenerationRuntime(GenerationRuntime {
                requested_device: "auto".to_string(),
                device: "metal".to_string(),
                fallback_reason: None,
                model_load_micros: 1_000,
            }),
            WorkerEvent::GenerationMetrics(GenerationTimings {
                prompt_micros: 100,
                decode_micros: 200,
                constraint_micros: 50,
            }),
            WorkerEvent::Completion {
                tokens: 3,
                stop: StopReason::Eos,
            },
        ];
        for e in events {
            let json = serde_json::to_string(&e).unwrap();
            let _: WorkerEvent = serde_json::from_str(&json).unwrap();
        }
    }

    #[test]
    fn completion_terminates_a_request_but_a_token_does_not() {
        assert!(WorkerEvent::Completion {
            tokens: 1,
            stop: StopReason::Eos
        }
        .is_terminal());
        assert!(WorkerEvent::Done.is_terminal());
        assert!(WorkerEvent::Error("e".into()).is_terminal());
        assert!(!WorkerEvent::Token { text: "t".into() }.is_terminal());
        assert!(!WorkerEvent::Embeddings(vec![]).is_terminal());
    }

    #[test]
    fn cancel_signal_is_a_single_line() {
        let line = serde_json::to_string(&CancelSignal {
            cancel: true,
            request: None,
        })
        .unwrap();
        assert_eq!(line, r#"{"cancel":true}"#);
        assert!(serde_json::from_str::<WorkerRequest>(&line).is_err());
    }
}
