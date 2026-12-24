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

/// With the fake reader in place. The settings are written past the context,
/// which would otherwise go and load the reader they name.
async fn reading_ctx(dir: &Path, library: &Path, events: &Recorded) -> (Arc<AppContext>, Arc<AtomicUsize>) {
    let ctx = generation_ctx(dir, Arc::clone(events));
    ctx.update_settings(serde_json::json!({ "last_directory": library }))
        .await
        .unwrap();
    let asked = Arc::new(AtomicUsize::new(0));
    *ctx.reader.lock() = Some(Arc::new(FlatReader::new(Arc::clone(&asked))));
    update_settings(
        &ctx.settings_path,
        serde_json::json!({
            "reader": { "engine": "transformers", "model": "flat" },
            "lovm": { "enabled": true },
        }),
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
        let items = match operation {
            ReadOperation::Judgements { items, .. } => items,
            ReadOperation::Expectations { contexts, .. } => {
                let text = " It opens on Mondays.".to_string();
                let said = ExpectedText { text, logprob: -1.0, tokens: 5 };
                return Ok(ReadResult::Expectations {
                    items: vec![Some(said); contexts.len()],
                });
            }
            other => anyhow::bail!("only judges and writes: {other:?}"),
        };
        let judge = |item: &wilkes_core::read::JudgedText| {
            let mut from = 0;
            let mut scores = Vec::new();
            for &place in &item.places {
                let step: String = item.text.chars().skip(from).take(place - from).collect();
                scores.push(vec![if step.contains("library") { 3.0 } else { -3.0 }, 0.0]);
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
    ctx.verifier.set(Some(Verifier::of(Arc::new(Doubting(report))).unwrap()));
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
    ctx.verifier.set(None);
    events.lock().unwrap().clear();
    ctx.lovm_run_idle(path).unwrap();
    let cleared = wait_for(&events, |a| a.running.is_empty()).await;
    assert!(cleared.verdicts.is_empty());
}

/// A mark's "why" is answered by the model that made it, with no language model
/// about.
#[tokio::test]
async fn a_doubted_sentence_is_explained_by_the_verifier_that_doubts_it() {
    use wilkes_core::read::verify::Verifier;
    let (dir, library) = (tempdir().unwrap(), tempdir().unwrap());
    let path = library.path().canonicalize().unwrap().join("draft.md");
    std::fs::write(&path, TEXT).unwrap();
    let events: Recorded = Default::default();
    let (ctx, asked) = reading_ctx(dir.path(), path.parent().unwrap(), &events).await;
    let report = FlatReader::new(asked).report;
    ctx.verifier.set(Some(Verifier::of(Arc::new(Doubting(report))).unwrap()));
    ctx.lovm_open(path.clone(), TEXT.into()).await.unwrap();
    ctx.lovm_run_idle(path.clone()).unwrap();
    let marked = wait_for(&events, |a| !a.verdicts.is_empty()).await;
    let event = marked.events[0].id.clone();
    let explain = |id: &str| Arc::clone(&ctx).lovm_explain(id.into(), path.clone(), event.clone());

    explain("why").await.unwrap();
    let streamed: Vec<Value> = events
        .lock()
        .unwrap()
        .iter()
        .filter(|(name, _)| name == "generation-stream")
        .map(|(_, payload)| payload.clone())
        .collect();
    assert!(streamed.iter().any(|e| e["delta"] == "It opens on Mondays."), "{streamed:?}");
    assert!(streamed.iter().any(|e| e["text"] == "It opens on Mondays."), "{streamed:?}");
}

#[tokio::test]
async fn a_verifier_is_refused_on_another_engine_than_the_reader() {
    let (dir, library) = (tempdir().unwrap(), tempdir().unwrap());
    let events: Recorded = Default::default();
    let (ctx, _) = reading_ctx(dir.path(), library.path(), &events).await;
    assert!(!ctx.load_beside(&crate::context::reading::VERIFIER).await.unwrap());
    let choose = |enabled: bool| {
        serde_json::json!({
            "lovm": { "enabled": enabled, "verifier": { "engine": "mlx", "model": VERIFIER } }
        })
    };
    update_settings(&ctx.settings_path, choose(true)).await.unwrap();
    let error = ctx.load_beside(&crate::context::reading::VERIFIER).await.unwrap_err();
    assert!(error.to_string().contains("another engine"), "{error}");
    // Nor is one attached for drafts nobody reads.
    update_settings(&ctx.settings_path, choose(false)).await.unwrap();
    assert!(!ctx.load_beside(&crate::context::reading::VERIFIER).await.unwrap());
}

/// Says yes of every sentence with "library" in it, after being held up when
/// it is told to be.
struct Saying(ReaderReport, bool);

const DECIDER: &str = "PelaAI/KnowLine-4B-Gen5.5";

impl Reader for Saying {
    fn perform_reporting(
        &self,
        operation: ReadOperation,
        _progress: Option<&wilkes_core::models::progress::ProgressTx>,
        cancel: &CancellationToken,
    ) -> anyhow::Result<ReadResult> {
        let ReadOperation::Judgements { items, .. } = operation else {
            anyhow::bail!("only decides");
        };
        while self.1 {
            if cancel.is_cancelled() {
                return Err(wilkes_core::read::ReadCancelled.into());
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        let say = |item: &wilkes_core::read::JudgedText| {
            let (_, question) = item.text.rsplit_once("Question: ").unwrap();
            let yes_first = question.contains("A. Yes");
            let (yes, no) = if question.contains("library") { (0.9f64, 0.1) } else { (0.1, 0.9) };
            let chances = if yes_first { [yes, no] } else { [no, yes] };
            vec![chances.map(f64::ln).to_vec()]
        };
        Ok(ReadResult::Judgements {
            items: items.iter().map(say).collect(),
        })
    }

    fn model_id(&self) -> &str {
        DECIDER
    }

    fn report(&self) -> &ReaderReport {
        &self.0
    }

    fn identity(&self) -> ReaderIdentity {
        ReaderIdentity::of(ReaderEngine::Mlx, DECIDER, &self.0)
    }
}

#[tokio::test]
async fn a_decision_marks_the_draft_and_can_be_tried_before_it_does() {
    use wilkes_core::lovm::decisions::{About, Answer, Decision, Question};
    use wilkes_core::read::decide::Decider;
    let (dir, library) = (tempdir().unwrap(), tempdir().unwrap());
    let path = library.path().canonicalize().unwrap().join("draft.md");
    std::fs::write(&path, TEXT).unwrap();
    let events: Recorded = Default::default();
    let (ctx, asked) = reading_ctx(dir.path(), path.parent().unwrap(), &events).await;
    let answer = |name: &str, marks: bool| Answer {
        name: name.into(),
        meaning: String::new(),
        marks,
    };
    let mine = Decision {
        id: "mine".into(),
        name: "Names the library".into(),
        about: About::Sentence,
        note: false,
        enabled: true,
        questions: vec![Question {
            ask: "Does it?".into(),
            answers: vec![answer("Yes", true), answer("No", false)],
        }],
    };
    ctx.lovm_open(path.clone(), TEXT.into()).await.unwrap();
    let error = ctx.lovm_try_decision(path.clone(), mine.clone()).await.unwrap_err();
    assert!(error.contains("not ready"), "{error}");

    let report = FlatReader::new(asked).report;
    ctx.decider
        .set(Some(Decider::of(Arc::new(Saying(report.clone(), false))).unwrap()));
    let status = ctx.lovm_status().await.unwrap();
    assert!(status.decider);
    assert_eq!(status.open_drafts, [path.clone()]);
    let tried = ctx.lovm_try_decision(path.clone(), mine.clone()).await.unwrap();
    assert!(tried
        .iter()
        .all(|t| t.decided.marks == t.text.as_ref().unwrap().contains("library")));
    assert_eq!(tried.iter().filter(|t| t.decided.marks).count(), 1);
    let mut unasked = mine.clone();
    unasked.about = About::Outline;
    let error = ctx.lovm_try_decision(path.clone(), unasked).await.unwrap_err();
    assert!(error.contains("outline"), "{error}");

    // Kept, it is one the draft is put to; those LOVM comes with are off here.
    let mut own: Vec<Decision> = ctx
        .lovm_decisions()
        .await
        .into_iter()
        .map(|listed| Decision { enabled: false, ..listed.decision })
        .collect();
    own.push(mine);
    let chosen = serde_json::json!({ "lovm": { "enabled": true, "decisions": own } });
    update_settings(&ctx.settings_path, chosen).await.unwrap();
    ctx.lovm_run_idle(path.clone()).unwrap();
    let marked = wait_for(&events, |a| !a.verdicts.is_empty()).await;
    let verdict = &marked.verdicts[0];
    assert_eq!((verdict.badge, verdict.decision.as_deref()), (Badge::Decision, Some("mine")));
    assert_eq!(verdict.sentence, marked.sentences[2].id);

    // One held up is withdrawn at once.
    ctx.decider
        .set(Some(Decider::of(Arc::new(Saying(report, true))).unwrap()));
    let mut other = ctx.lovm_decisions().await.pop().unwrap().decision;
    other.questions[0].ask = "Does it now?".into();
    // What the ones before left, or it would be taken for this one's.
    ctx.lovm_cancel_try();
    let (held, at) = (Arc::clone(&ctx), path.clone());
    let trying = tokio::spawn(async move { held.lovm_try_decision(at, other).await });
    while ctx.lovm.trying.lock().is_none() {
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    let began = std::time::Instant::now();
    ctx.lovm_cancel_try();
    let error = trying.await.unwrap().unwrap_err();
    assert!(error.contains("withdrawn"), "{error}");
    assert!(began.elapsed() < std::time::Duration::from_secs(3));
    ctx.lovm_close(&path);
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
async fn a_lens_shows_what_was_read_and_is_refused_without_a_reader() {
    use wilkes_core::lovm::types::{Lens, LensAvailability};
    let (dir, library) = (tempdir().unwrap(), tempdir().unwrap());
    let path = library.path().canonicalize().unwrap().join("draft.md");
    std::fs::write(&path, TEXT).unwrap();
    let events: Recorded = Default::default();
    let (ctx, asked) = reading_ctx(dir.path(), path.parent().unwrap(), &events).await;
    *ctx.reader.lock() = Some(Arc::new(FlatReader::new(asked)));
    ctx.lovm_open(path.clone(), TEXT.into()).await.unwrap();
    let analysis = wait_for(&events, |a| a.running.is_empty()).await;
    assert_eq!(analysis.lenses.predictability, LensAvailability::Ready);

    let spans = ctx.lovm_lens(path.clone(), Lens::Predictability).await.unwrap();
    assert_eq!(spans.unwrap().len(), 3);
    *ctx.reader.lock() = None;
    let refused = ctx.lovm_lens(path, Lens::Predictability).await.unwrap_err();
    assert!(refused.contains("does not provide"), "{refused}");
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
        None,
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

fn phases(events: &Recorded) -> Vec<String> {
    events
        .lock()
        .unwrap()
        .iter()
        .filter(|(name, _)| name == "lovm-validation")
        .map(|(_, payload)| payload["phase"].as_str().unwrap().to_string())
        .collect()
}

async fn wait_for_phase(events: &Recorded, phase: &str) {
    tokio::time::timeout(std::time::Duration::from_secs(60), async {
        while !phases(events).iter().any(|seen| seen == phase) {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("the measurement never came to {phase}: {:?}", phases(events)));
}

/// Nothing is marked until the models are measured, so the writer is not asked
/// to have it done, and it is done once.
#[tokio::test]
async fn new_models_are_measured_unasked_and_once() {
    let (dir, library) = (tempdir().unwrap(), tempdir().unwrap());
    let events: Recorded = Default::default();
    let (ctx, _) = reading_ctx(dir.path(), library.path(), &events).await;
    // Until the workspace has loaded what it starts with, others may follow.
    assert!(!ctx.lovm_measurement_due().await.unwrap());
    ctx.lovm_restored();
    wait_for_phase(&events, "done").await;
    assert!(ctx.lovm_signals().await.unwrap().current);
    assert!(!ctx.lovm_measurement_due().await.unwrap());
}

#[tokio::test]
async fn a_measurement_that_was_stopped_is_not_taken_up_again_unasked() {
    let (dir, library) = (tempdir().unwrap(), tempdir().unwrap());
    let events: Recorded = Default::default();
    let (ctx, _) = reading_ctx(dir.path(), library.path(), &events).await;
    ctx.lovm.restored.store(true, Ordering::Release);
    assert!(ctx.lovm_measurement_due().await.unwrap());
    ctx.lovm_validate().await.unwrap();
    ctx.lovm_cancel_validation();
    wait_for_phase(&events, "cancelled").await;
    assert!(!ctx.lovm_measurement_due().await.unwrap());
    ctx.lovm_validate().await.unwrap();
    wait_for_phase(&events, "done").await;
}

/// Measured without a model that is still loading, it would all have to be
/// measured again with it.
#[tokio::test]
async fn measuring_waits_for_the_models_that_were_asked_for() {
    let (dir, library) = (tempdir().unwrap(), tempdir().unwrap());
    let events: Recorded = Default::default();
    let (ctx, _) = reading_ctx(dir.path(), library.path(), &events).await;
    ctx.lovm.restored.store(true, Ordering::Release);
    let style = |style: Value| {
        serde_json::json!({ "lovm": { "enabled": true, "style_embedder": style } })
    };
    let chosen = serde_json::json!({ "engine": "SBERT", "model": "org/style", "dimension": 3 });
    update_settings(&ctx.settings_path, style(chosen)).await.unwrap();
    assert!(!ctx.lovm_measurement_due().await.unwrap());
    update_settings(&ctx.settings_path, style(Value::Null)).await.unwrap();
    assert!(ctx.lovm_measurement_due().await.unwrap());
}

/// Reading drafts is one switch: it brings the reader and lets go of it.
#[tokio::test]
async fn the_reader_goes_with_the_switch() {
    let (dir, library) = (tempdir().unwrap(), tempdir().unwrap());
    let events: Recorded = Default::default();
    let (ctx, _) = reading_ctx(dir.path(), library.path(), &events).await;
    assert!(ctx.is_reader_ready().await);
    ctx.update_settings(serde_json::json!({ "lovm": { "enabled": false } }))
        .await
        .unwrap();
    assert!(ctx.reader.lock().is_none());
    assert!(!ctx.is_reader_ready().await);
}
