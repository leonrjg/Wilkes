use super::*;
use tokio_util::sync::CancellationToken;
use wilkes_core::lovm::types::{Analysis, Badge, Brief, Cadence};
use wilkes_core::read::{
    ExpectedText, ReadOperation, ReadResult, Reader, ReaderEngine, ReaderIdentity,
    ReaderOperation, ReaderReport, TokenLogprob, TokenLogprobs,
};

/// A reader that finds every token equally likely, and counts what it is asked.
struct FlatReader {
    report: ReaderReport,
    asked: Arc<AtomicUsize>,
}

impl FlatReader {
    fn new(asked: Arc<AtomicUsize>) -> Self {
        Self {
            report: ReaderReport {
                operations: vec![ReaderOperation::TokenLogprobs],
                layers: 2,
                attention_layers: vec![],
                hidden_size: 4,
                context_length: 4096,
                precision: "float32".into(),
                revision: "r1".into(),
                tokenizer: "T".into(),
                device: "cpu".into(),
                resident_bytes: 1,
                bytes_per_token: 1,
                available_bytes: 1 << 30,
            },
            asked,
        }
    }
}

impl Reader for FlatReader {
    fn perform_reporting(
        &self,
        operation: ReadOperation,
        _progress: Option<&wilkes_core::models::progress::ProgressTx>,
        _cancel: &CancellationToken,
    ) -> anyhow::Result<ReadResult> {
        self.asked.fetch_add(1, Ordering::SeqCst);
        let ReadOperation::TokenLogprobs { text, expect, .. } = operation else {
            anyhow::bail!("not asked in these tests");
        };
        let tokens = text
            .chars()
            .enumerate()
            .filter(|(_, c)| !c.is_whitespace())
            .map(|(i, _)| TokenLogprob {
                start: i,
                end: i + 1,
                logprob: -1.0,
                entropy: Some(1.0),
                alternatives: Vec::new(),
            })
            .collect();
        Ok(ReadResult::TokenLogprobs(TokenLogprobs {
            tokens,
            expected: (expect > 0).then(|| ExpectedText {
                text: " and so on".into(),
                logprob: -1.0,
                tokens: 3,
            }),
        }))
    }

    fn model_id(&self) -> &str {
        "flat"
    }

    fn report(&self) -> &ReaderReport {
        &self.report
    }

    fn identity(&self) -> ReaderIdentity {
        ReaderIdentity::of(ReaderEngine::Transformers, "flat", &self.report)
    }
}

type Recorded = Arc<Mutex<Vec<(String, Value)>>>;

async fn reading_ctx(dir: &Path, library: &Path, events: &Recorded) -> (Arc<AppContext>, Arc<AtomicUsize>) {
    let ctx = generation_ctx(dir, Arc::clone(events));
    ctx.update_settings(serde_json::json!({
        "last_directory": library,
        "lovm": { "enabled": true },
    }))
    .await
    .unwrap();
    let asked = Arc::new(AtomicUsize::new(0));
    *ctx.reader.lock() = Some(Arc::new(FlatReader::new(Arc::clone(&asked))));
    update_settings(
        &ctx.settings_path,
        serde_json::json!({ "reader": { "enabled": true, "engine": "transformers", "model": "flat" } }),
    )
    .await
    .unwrap();
    (ctx, asked)
}

fn analyses(events: &Recorded) -> Vec<Analysis> {
    events
        .lock()
        .unwrap()
        .iter()
        .filter(|(name, _)| name == "lovm-analysis")
        .map(|(_, payload)| serde_json::from_value(payload.clone()).unwrap())
        .collect()
}

async fn wait_for(events: &Recorded, found: impl Fn(&Analysis) -> bool) -> Analysis {
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            if let Some(analysis) = analyses(events).into_iter().find(&found) {
                return analysis;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the analysis never came")
}

const TEXT: &str = "The ferry stops in January. Nobody minds.\n\nThe library opens on Sundays.";

#[tokio::test]
async fn a_draft_is_read_as_it_is_typed_and_an_old_edit_does_not_come_back() {
    let (dir, library) = (tempdir().unwrap(), tempdir().unwrap());
    let path = library.path().canonicalize().unwrap().join("draft.md");
    std::fs::write(&path, TEXT).unwrap();
    let events: Recorded = Default::default();
    let (ctx, _) = reading_ctx(dir.path(), path.parent().unwrap(), &events).await;

    let opened = ctx.lovm_open(path.clone(), TEXT.into()).await.unwrap();
    assert_eq!(opened.brief, Brief::default());
    let first = wait_for(&events, |a| a.revision == 0 && a.expected.is_some()).await;
    assert_eq!(first.sentences.len(), 3);
    assert_eq!(first.expected.unwrap().text, " and so on");

    let longer = format!("{TEXT} It smells of wax.");
    ctx.lovm_edit(path.clone(), longer.clone(), longer.chars().count(), 2)
        .unwrap();
    let second = wait_for(&events, |a| a.revision == 2).await;
    assert_eq!(second.sentences.len(), 4);
    assert_eq!(second.sentences[0].id, first.sentences[0].id);

    // Overtaken on its way here.
    ctx.lovm_edit(path.clone(), "Old.".into(), 4, 1).unwrap();
    assert_eq!(ctx.lovm_state_at(path.clone(), 5).await.unwrap().position, 5);
    ctx.lovm_close(&path);
    assert!(ctx.lovm_run_idle(path).is_err());
    assert!(analyses(&events).iter().all(|a| a.revision != 1));
}

/// Or the editor would show what the quick pass found as all there is.
#[tokio::test]
async fn a_slow_pass_is_announced_before_it_reads() {
    let (dir, library) = (tempdir().unwrap(), tempdir().unwrap());
    let path = library.path().canonicalize().unwrap().join("draft.md");
    std::fs::write(&path, TEXT).unwrap();
    let events: Recorded = Default::default();
    let (ctx, _) = reading_ctx(dir.path(), path.parent().unwrap(), &events).await;
    ctx.lovm_open(path.clone(), TEXT.into()).await.unwrap();
    ctx.lovm_run_idle(path).unwrap();
    for cadence in [Cadence::Pause, Cadence::Idle] {
        wait_for(&events, |a| a.running.contains(&cadence)).await;
    }
}

#[tokio::test]
async fn a_lens_the_reader_cannot_show_yet_is_refused_with_what_to_do() {
    use wilkes_core::lovm::types::{Lens, LensAvailability};
    let (dir, library) = (tempdir().unwrap(), tempdir().unwrap());
    let path = library.path().canonicalize().unwrap().join("draft.md");
    std::fs::write(&path, TEXT).unwrap();
    let events: Recorded = Default::default();
    let (ctx, asked) = reading_ctx(dir.path(), path.parent().unwrap(), &events).await;
    let mut reader = FlatReader::new(asked);
    reader.report.operations.push(ReaderOperation::HiddenStates);
    *ctx.reader.lock() = Some(Arc::new(reader));
    ctx.lovm_open(path.clone(), TEXT.into()).await.unwrap();
    let analysis = wait_for(&events, |a| a.running.is_empty()).await;
    assert_eq!(analysis.lenses.predictability, LensAvailability::Ready);
    assert_eq!(analysis.lenses.tone["warmth"], LensAvailability::Unmeasured);
    assert_eq!(analysis.lenses.dependency, LensAvailability::Unsupported);

    let spans = ctx.lovm_lens(path.clone(), Lens::Predictability).await.unwrap();
    assert_eq!(spans.unwrap().len(), 3);
    let tone = Lens::Tone { axis: "warmth".into() };
    let refused = ctx.lovm_lens(path.clone(), tone).await.unwrap_err();
    assert!(refused.contains("Measure them in Settings"), "{refused}");
    assert!(ctx
        .lovm_lens(path, Lens::Dependency { sentence: analysis.sentences[0].id })
        .await
        .is_err());
}

/// The editor drops an analysis that is not under the path it opened.
#[cfg(unix)]
#[tokio::test]
async fn an_analysis_goes_by_the_path_the_draft_was_opened_under() {
    let (dir, library) = (tempdir().unwrap(), tempdir().unwrap());
    let root = library.path().canonicalize().unwrap();
    std::fs::write(root.join("draft.md"), TEXT).unwrap();
    let link = dir.path().join("linked");
    std::os::unix::fs::symlink(&root, &link).unwrap();
    let events: Recorded = Default::default();
    let (ctx, _) = reading_ctx(dir.path(), &root, &events).await;
    let path = link.join("draft.md");
    ctx.lovm_open(path.clone(), TEXT.into()).await.unwrap();
    assert_eq!(wait_for(&events, |_| true).await.path, path);
}

#[tokio::test]
async fn the_brief_dismissals_and_drafts_are_kept_with_the_document() {
    let (dir, library) = (tempdir().unwrap(), tempdir().unwrap());
    let path = library.path().canonicalize().unwrap().join("draft.md");
    std::fs::write(&path, TEXT).unwrap();
    let events: Recorded = Default::default();
    let (ctx, _) = reading_ctx(dir.path(), path.parent().unwrap(), &events).await;
    ctx.lovm_open(path.clone(), TEXT.into()).await.unwrap();
    let analysis = wait_for(&events, |a| a.revision == 0).await;

    let brief = Brief {
        thesis: "Ferries matter.".into(),
        ..Brief::default()
    };
    ctx.lovm_set_brief(path.clone(), brief.clone()).unwrap();
    ctx.lovm_dismiss(
        path.clone(),
        analysis.sentences[1].id,
        Badge::Book,
        Some("meant".into()),
    )
    .await
    .unwrap();
    let draft = ctx
        .lovm_save_draft(path.clone(), "before the cut".into())
        .await
        .unwrap();
    ctx.lovm_close(&path);

    let again = ctx.lovm_open(path.clone(), TEXT.into()).await.unwrap();
    assert_eq!(again.brief, brief);
    assert_eq!(again.drafts, vec![draft.clone()]);
    let record = ctx.lovm_record(&path).unwrap();
    assert_eq!(record.dismissals[0].text, "Nobody minds.");
    let comparison = ctx
        .lovm_compare_draft(path.clone(), draft.id.clone())
        .await
        .unwrap();
    assert!(comparison.appeared.is_empty() && comparison.cleared.is_empty());
    ctx.lovm_delete_draft(&path, &draft.id).unwrap();
    assert!(ctx.lovm_compare_draft(path, draft.id).await.is_err());
}

#[tokio::test]
async fn nothing_is_read_while_lovm_is_off_or_the_document_is_outside_the_library() {
    let (dir, library) = (tempdir().unwrap(), tempdir().unwrap());
    let root = library.path().canonicalize().unwrap();
    let path = root.join("draft.md");
    std::fs::write(&path, TEXT).unwrap();
    let events: Recorded = Default::default();
    let (ctx, asked) = reading_ctx(dir.path(), &root, &events).await;
    update_settings(
        &ctx.settings_path,
        serde_json::json!({ "lovm": { "enabled": false } }),
    )
    .await
    .unwrap();
    ctx.lovm_open(path, TEXT.into()).await.unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert_eq!(asked.load(Ordering::SeqCst), 0);

    let outside = dir.path().join("elsewhere.md");
    std::fs::write(&outside, TEXT).unwrap();
    assert!(ctx.lovm_open(outside, TEXT.into()).await.is_err());
}

/// Cancelling an index build looks for workers it failed to kill, and seals
/// them. The reader is not one: sealed here, it would never be unsealed.
#[tokio::test]
async fn cancelling_a_build_leaves_the_reader_alone() {
    let dir = tempdir().unwrap();
    let ctx = generation_ctx(dir.path(), Default::default());
    assert_eq!(ctx.managers().len(), 4);
    let reader = ctx.read_manager.status().role;
    assert!(ctx
        .managers_a_build_stops()
        .iter()
        .all(|manager| manager.status().role != reader));
    ctx.seal_all_workers();
    assert!(!ctx.read_manager.is_sealed());
}

#[tokio::test]
async fn signals_are_listed_with_what_they_lack_and_no_tier_before_validation() {
    let (dir, library) = (tempdir().unwrap(), tempdir().unwrap());
    let events: Recorded = Default::default();
    let (ctx, _) = reading_ctx(dir.path(), library.path(), &events).await;
    let report = ctx.lovm_signals().await.unwrap();
    assert!(!report.current);
    assert!(report.signals.iter().all(|s| s.tier.is_none()));
    let flow = report.signals.iter().find(|s| s.id == "flow").unwrap();
    assert!(!flow.available);
    assert_eq!(flow.missing, ["an embedding model"]);
    assert_eq!(flow.cadence, Cadence::Pause);
}
