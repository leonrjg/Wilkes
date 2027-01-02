use super::*;
use crate::context::{TermPlace, Undecided};
use tokio_util::sync::CancellationToken;
use wilkes_core::definitions::store::Entry;
use wilkes_core::definitions::{store_path, Choice, DefinitionWriter};
use wilkes_core::read::decide::Decider;
use wilkes_core::read::{ReadOperation, ReadResult, Reader, ReaderIdentity, ReaderReport};

const DECIDER: &str = "PelaAI/KnowLine-4B-Gen5.5";

/// Takes the first answer for a text about search engines and the last, which
/// is none of them, for any other. Never answers while held.
struct BySubject {
    held: bool,
}

impl Reader for BySubject {
    fn perform_reporting(
        &self,
        operation: ReadOperation,
        _: Option<&wilkes_core::models::progress::ProgressTx>,
        cancel: &CancellationToken,
    ) -> anyhow::Result<ReadResult> {
        let ReadOperation::Judgements { items, answers } = operation else {
            anyhow::bail!("only decides");
        };
        while self.held {
            if cancel.is_cancelled() {
                return Err(wilkes_core::read::ReadCancelled.into());
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        let items = items
            .iter()
            .map(|item| {
                let wanted = match item.text.contains("search engine") {
                    _ if item.text.contains("Is this what") => "Yes",
                    true => "information retrieval",
                    false => "None of these",
                };
                let label = item
                    .text
                    .lines()
                    .find(|line| line.contains(wanted) && line.chars().nth(1) == Some('.'))
                    .and_then(|line| line.chars().next())
                    .unwrap();
                let chance = |answer: &String| match answer.trim().starts_with(label) {
                    true => 0.9f64.ln(),
                    false => 0.01f64.ln(),
                };
                vec![answers.iter().map(chance).collect()]
            })
            .collect();
        Ok(ReadResult::Judgements { items })
    }

    fn model_id(&self) -> &str {
        DECIDER
    }

    fn report(&self) -> &ReaderReport {
        unreachable!("a lookup does not go by the report")
    }

    fn identity(&self) -> ReaderIdentity {
        unreachable!("a lookup is not kept")
    }
}

fn hold_recall(ctx: &AppContext) {
    let dir = ctx.shared_data_dir.join("definitions");
    std::fs::create_dir_all(&dir).unwrap();
    let cancel = CancellationToken::new();
    let mut writer = DefinitionWriter::create(&store_path(&dir, "wikipedia")).unwrap();
    let entry = |id, title: &str, description: &str| Entry {
        id,
        version: 1,
        title: title.into(),
        description: Some(description.into()),
        text: format!("{title} is…"),
        lists_others: false,
    };
    let entries = vec![
        entry(1, "Recall (memory)", "Retrieval of past events"),
        entry(
            2,
            "Precision and recall",
            "Metrics in information retrieval",
        ),
    ];
    writer.add(entries, &cancel).unwrap();
    writer.index_titles(&cancel).unwrap();
    let other = (
        "Recall (metric)".into(),
        "Precision and recall".into(),
        None,
    );
    writer.add_names(&[other], &cancel).unwrap();
    writer.finish(&cancel).unwrap();
}

fn met(dir: &Path, text: &str) -> TermPlace {
    let path = dir.join("note.txt");
    std::fs::write(&path, text).unwrap();
    TermPlace::Document {
        path,
        origin: SourceOrigin::TextFile { line: 1, col: 1 },
        text_range: None,
    }
}

async fn choose_decider(ctx: &AppContext, held: bool) {
    let chosen = serde_json::json!({
        "lovm": { "enabled": true, "decider": { "engine": "mlx", "model": DECIDER } }
    });
    update_settings(&ctx.settings_path, chosen).await.unwrap();
    ctx.decider
        .set(Some(Decider::of(Arc::new(BySubject { held })).unwrap()));
}

#[tokio::test]
async fn a_term_means_what_the_words_around_it_say() {
    let (dir, ctx) = test_ctx();
    let here = met(dir.path(), "The search engine had a recall of 0.8.");
    let nothing = ctx.define("recall".into(), here.clone()).await.unwrap();
    assert!(!nothing.held && nothing.senses.is_empty());

    hold_recall(&ctx);
    let undecided = ctx.define("recall".into(), here.clone()).await.unwrap();
    assert!(undecided.held);
    assert_eq!(undecided.senses.len(), 2);
    assert_eq!(undecided.choice, None);
    assert_eq!(undecided.undecided, Some(Undecided::NoModel));

    choose_decider(&ctx, false).await;
    let defined = ctx.define("Recall".into(), here).await.unwrap();
    let Some(Choice::Sense { index, .. }) = defined.choice else {
        panic!("a sense was picked: {defined:?}");
    };
    assert_eq!(defined.senses[index].title, "Precision and recall");

    let elsewhere = met(dir.path(), "The recall of the cars cost millions.");
    let defined = ctx.define("recall".into(), elsewhere).await.unwrap();
    assert!(matches!(defined.choice, Some(Choice::Neither { .. })));

    // The senses are still there to choose from when the text cannot be read.
    let gone = TermPlace::Document {
        path: dir.path().join("gone.txt"),
        origin: SourceOrigin::TextFile { line: 1, col: 1 },
        text_range: None,
    };
    let defined = ctx.define("recall".into(), gone).await.unwrap();
    assert_eq!(defined.senses.len(), 2);
    assert!(matches!(defined.undecided, Some(Undecided::Failed { .. })));
}

#[tokio::test]
async fn a_lookup_put_away_stops_the_model() {
    let (dir, ctx) = test_ctx();
    hold_recall(&ctx);
    choose_decider(&ctx, true).await;
    let here = met(dir.path(), "A recall.");
    let at = Arc::clone(&ctx);
    let looking = tokio::spawn(async move { at.define("recall".into(), here).await });
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    ctx.define_cancel();
    let ended = tokio::time::timeout(std::time::Duration::from_secs(3), looking).await;
    assert!(ended.expect("it stops in time").unwrap().is_err());
}

#[tokio::test]
async fn what_is_held_is_listed_and_removed() {
    let (_dir, ctx) = test_ctx();
    let listed = ctx.definitions_status().await.unwrap();
    assert!(listed
        .iter()
        .all(|one| one.status.held.is_none() && !one.fetching));
    hold_recall(&ctx);
    let held = ctx.definitions_status().await.unwrap()[0]
        .status
        .held
        .clone()
        .unwrap();
    assert_eq!((held.entries, held.names), (2, 3));
    ctx.definitions_remove("wikipedia".into()).await.unwrap();
    assert!(ctx.definitions_status().await.unwrap()[0]
        .status
        .held
        .is_none());
    assert!(ctx.definitions_remove("../settings".into()).await.is_err());
    assert!(ctx.definitions_fetch("nothing".into()).is_err());
}
