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

/// Doubts every sentence with "library" in it.
struct Doubting(ReaderReport);

const VERIFIER: &str = "ryokamoi/Qwen-2.5-7B-FoVer-PRM-2026";

impl Reader for Doubting {
    fn perform_reporting(
        &self,
        operation: ReadOperation,
        _progress: Option<&wilkes_core::models::progress::ProgressTx>,
        _cancel: &CancellationToken,
    ) -> anyhow::Result<ReadResult> {
        let ReadOperation::Judgements { items, .. } = operation else {
            anyhow::bail!("only judges");
        };
        let judge = |item: &wilkes_core::read::JudgedText| {
            let mut from = 0;
            let mut scores = Vec::new();
            for &place in &item.places {
                let step: String = item.text.chars().skip(from).take(place - from).collect();
                scores.push(if step.contains("library") { 3.0 } else { -3.0 });
                from = place;
            }
            scores
        };
        Ok(ReadResult::Judgements {
            items: items.iter().map(judge).collect(),
        })
    }

    fn model_id(&self) -> &str {
        VERIFIER
    }

    fn report(&self) -> &ReaderReport {
        &self.0
    }

    fn identity(&self) -> ReaderIdentity {
        ReaderIdentity::of(ReaderEngine::Transformers, VERIFIER, &self.0)
    }
}

/// What judges the draft needs no measuring, and changes nothing about what
/// was measured of the reader.
#[tokio::test]
async fn a_doubted_sentence_is_marked_while_a_verifier_is_attached() {
    use wilkes_core::lovm::types::{EventKind, Tier};
    use wilkes_core::read::verify::Verifier;
    let (dir, library) = (tempdir().unwrap(), tempdir().unwrap());
    let path = library.path().canonicalize().unwrap().join("draft.md");
    std::fs::write(&path, TEXT).unwrap();
    let events: Recorded = Default::default();
    let (ctx, asked) = reading_ctx(dir.path(), path.parent().unwrap(), &events).await;
    let before = ctx.lovm_signals().await.unwrap();
    let tier = |report: &wilkes_core::lovm::types::SignalReport| {
        let found = report.signals.iter().find(|s| s.id == "step.unsound");
        found.map(|s| (s.available, s.tier, s.score)).unwrap()
    };
    assert_eq!(tier(&before), (false, None, None));

    let report = FlatReader::new(asked).report;
    *ctx.verifier.lock() = Some(Verifier::of(Arc::new(Doubting(report))).unwrap());
    let after = ctx.lovm_signals().await.unwrap();
    assert_eq!(tier(&after), (true, Some(Tier::Tentative), None));
    assert_eq!(after.configuration, before.configuration);
    assert!(ctx.lovm_status().await.unwrap().verifier);

    ctx.lovm_open(path.clone(), TEXT.into()).await.unwrap();
    ctx.lovm_run_idle(path.clone()).unwrap();
    let marked = wait_for(&events, |a| !a.verdicts.is_empty()).await;
    assert_eq!(marked.verdicts.len(), 1);
    let verdict = &marked.verdicts[0];
    assert_eq!((verdict.badge, verdict.tentative), (Badge::Unsound, true));
    assert_eq!(verdict.sentence, marked.sentences[2].id);
    assert_eq!(marked.events[0].kind, EventKind::Unsound);

    // Detached: what it said goes with it.
    *ctx.verifier.lock() = None;
    events.lock().unwrap().clear();
    ctx.lovm_run_idle(path).unwrap();
    let cleared = wait_for(&events, |a| a.running.is_empty()).await;
    assert!(cleared.verdicts.is_empty());
}

#[test]
fn a_sentence_is_explained_among_those_nearest_to_it() {
    use wilkes_core::lovm::segment::{Document, IdSource};
    use wilkes_core::lovm::types::{EventKind, ReaderEvent};
    // Wrapped, as a draft may be, and longer than what is read again.
    let text: String = (0..200)
        .map(|i| format!("Sentence {i} goes on\nfor a while about nothing in particular. "))
        .collect();
    let document = Document::parse(&text, None, &mut IdSource::default());
    let about = |index: usize| ReaderEvent {
        id: "e".into(),
        kind: EventKind::Unsound,
        span: document.sentences[index].span,
        sentence: Some(document.sentences[index].id),
        paragraph: None,
        tentative: true,
        provisional: false,
        strength: 1.0,
        support: vec![],
        related: None,
        detail: None,
    };
    for index in [0, 100, 199] {
        let found = AppContext::step_in_text(&document, &about(index)).unwrap();
        let start = format!("Sentence {index} goes on for a while");
        assert!(found.steps[found.index].starts_with(&start), "{index}");
        assert_eq!(found.skipped + found.index, index);
        let taken: usize = found.steps.iter().map(|step| step.chars().count()).sum();
        assert!((5_000..=6_000).contains(&taken), "{index}: {taken}");
    }
    let middle = AppContext::step_in_text(&document, &about(100)).unwrap();
    let after = middle.steps.len() - 1 - middle.index;
    assert!(middle.index.abs_diff(after) <= 1, "as much before it as after");

    let mut gone = about(3);
    gone.sentence = Some(u64::MAX);
    assert!(AppContext::step_in_text(&document, &gone).is_err());
}

/// A mark's "why" goes to the explainer when there is one, and to the language
/// model when there is not.
#[tokio::test]
async fn a_doubted_sentence_is_explained_by_the_explainer_chosen_for_it() {
    use wilkes_core::read::verify::Verifier;
    const EXPLAINER: &str = "skylenage-ai/GPRM-4B";
    let (dir, library) = (tempdir().unwrap(), tempdir().unwrap());
    let path = library.path().canonicalize().unwrap().join("draft.md");
    std::fs::write(&path, TEXT).unwrap();
    let events: Recorded = Default::default();
    let (ctx, asked) = reading_ctx(dir.path(), path.parent().unwrap(), &events).await;
    let report = FlatReader::new(asked).report;
    *ctx.verifier.lock() = Some(Verifier::of(Arc::new(Doubting(report))).unwrap());
    ctx.lovm_open(path.clone(), TEXT.into()).await.unwrap();
    ctx.lovm_run_idle(path.clone()).unwrap();
    let marked = wait_for(&events, |a| !a.verdicts.is_empty()).await;
    let event = marked.events[0].id.clone();
    let explain = |id: &str| Arc::clone(&ctx).lovm_explain(id.into(), path.clone(), event.clone());

    let error = explain("without").await.unwrap_err();
    assert!(error.contains("Generation is not available"), "{error}");

    let chosen = serde_json::json!({
        "lovm": { "enabled": true, "explainer": { "engine": "mlx", "model": EXPLAINER } }
    });
    update_settings(&ctx.settings_path, chosen).await.unwrap();
    // Never fetched on the way to an answer: it is gigabytes.
    let error = explain("with").await.unwrap_err();
    assert!(error.contains("GPRM-4B is not downloaded"), "{error}");
}

#[tokio::test]
async fn a_verifier_is_refused_on_another_engine_than_the_reader() {
    let (dir, library) = (tempdir().unwrap(), tempdir().unwrap());
    let events: Recorded = Default::default();
    let (ctx, _) = reading_ctx(dir.path(), library.path(), &events).await;
    assert!(!ctx.load_verifier().await.unwrap());
    let choose = |enabled: bool| {
        serde_json::json!({
            "lovm": { "enabled": enabled, "verifier": { "engine": "mlx", "model": VERIFIER } }
        })
    };
    update_settings(&ctx.settings_path, choose(true)).await.unwrap();
    let error = ctx.load_verifier().await.unwrap_err();
    assert!(error.to_string().contains("another engine"), "{error}");
    // Nor is one attached for drafts nobody reads.
    update_settings(&ctx.settings_path, choose(false)).await.unwrap();
    assert!(!ctx.load_verifier().await.unwrap());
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
