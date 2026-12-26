use super::*;
use tokio_util::sync::CancellationToken;
use wilkes_core::read::decide::Decider;
use wilkes_core::read::{
    ReadOperation, ReadResult, Reader, ReaderEngine, ReaderIdentity, ReaderReport,
};

const DECIDER: &str = "PelaAI/KnowLine-4B-Gen5.5";

type Recorded = Arc<Mutex<Vec<(String, Value)>>>;

/// Would study the group with the "basics" first, and never answers while held.
struct BasicsFirst {
    report: ReaderReport,
    asked: Arc<AtomicUsize>,
    held: bool,
}

impl BasicsFirst {
    fn decider(asked: &Arc<AtomicUsize>, held: bool) -> Decider {
        Decider::of(Arc::new(Self {
            report: ReaderReport {
                operations: vec![],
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
            asked: Arc::clone(asked),
            held,
        }))
        .unwrap()
    }
}

impl Reader for BasicsFirst {
    fn perform_reporting(
        &self,
        operation: ReadOperation,
        _progress: Option<&wilkes_core::models::progress::ProgressTx>,
        cancel: &CancellationToken,
    ) -> anyhow::Result<ReadResult> {
        let ReadOperation::Judgements { items, .. } = operation else {
            anyhow::bail!("only decides");
        };
        self.asked.fetch_add(items.len(), Ordering::SeqCst);
        if self.held {
            while !cancel.is_cancelled() {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            return Err(wilkes_core::read::ReadCancelled.into());
        }
        let items = items
            .iter()
            .map(|item| {
                let (first, _) = item.text.split_once("Second group of documents").unwrap();
                let first_is_basic = first.contains("basics");
                let first_label = item.text.contains("A. The first group");
                let chance: f64 = if first_is_basic == first_label { 0.9 } else { 0.1 };
                vec![vec![chance.ln(), (1.0 - chance).ln()]]
            })
            .collect();
        Ok(ReadResult::Judgements { items })
    }

    fn model_id(&self) -> &str {
        DECIDER
    }

    fn report(&self) -> &ReaderReport {
        &self.report
    }

    fn identity(&self) -> ReaderIdentity {
        ReaderIdentity::of(ReaderEngine::Mlx, DECIDER, &self.report)
    }
}

fn prepared(path: PathBuf, vector: Vec<f32>) -> wilkes_core::embed::index::db::PreparedFile {
    wilkes_core::embed::index::db::PreparedFile {
        retained: Default::default(),
        full_text: String::new(),
        path: path.clone(),
        chunks: vec![(
            wilkes_core::embed::index::chunk::Chunk {
                file_path: path,
                text: "text".into(),
                byte_range: ByteRange { start: 0, end: 4 },
                origin: SourceOrigin::TextFile { line: 1, col: 1 },
            },
            vector,
        )],
    }
}

/// A folder with three documents on one subject, two on another and one that
/// is not indexed. No embedding model is loaded.
async fn library(dir: &Path, root: &Path, events: &Recorded) -> Arc<AppContext> {
    let data_dir = dir.join("data");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(root.join("inner")).unwrap();
    let (ctx, _rx, _loop) = AppContext::new(
        data_dir.clone(),
        dir.join("settings.json"),
        WorkerPaths::resolve(&data_dir),
        Arc::new(MockEmitter {
            events: Arc::clone(events),
        }),
    );
    let mut index =
        SemanticIndex::create(&data_dir, "stored", 2, EmbeddingEngine::Candle, Some(root)).unwrap();
    for (name, vector) in [
        ("proofs-1.txt", Some(vec![1.0, 0.0])),
        ("inner/proofs-2.txt", Some(vec![1.0, 0.05])),
        ("proofs-3.txt", Some(vec![1.0, 0.1])),
        ("basics-1.txt", Some(vec![0.0, 1.0])),
        ("inner/basics-2.txt", Some(vec![0.05, 1.0])),
        ("unread.txt", None),
    ] {
        let path = root.join(name);
        std::fs::write(&path, "text").unwrap();
        let Some(vector) = vector else { continue };
        index.write_file(prepared(path, vector)).unwrap();
    }
    *ctx.index.lock() = Arc::new(Mutex::new(Some(index)));
    update_settings(&ctx.settings_path, serde_json::json!({ "last_directory": root }))
        .await
        .unwrap();
    ctx
}

async fn choose_decider(ctx: &AppContext) {
    let chosen = serde_json::json!({
        "lovm": { "enabled": true, "decider": { "engine": "mlx", "model": DECIDER } }
    });
    update_settings(&ctx.settings_path, chosen).await.unwrap();
}

async fn cluster(ctx: &Arc<AppContext>, root: &Path) -> DocumentClusters {
    let query = DocumentClustersQuery { root: root.to_path_buf() };
    Arc::clone(ctx).cluster_documents(query).await.unwrap()
}

/// The last thing said about the order that is not progress.
async fn settled(events: &Recorded) -> DocumentClusterSortEvent {
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let last = events
                .lock()
                .unwrap()
                .iter()
                .filter(|(name, _)| name == "document-clusters-sort")
                .map(|(_, event)| serde_json::from_value(event.clone()).unwrap())
                .rfind(|event: &DocumentClusterSortEvent| {
                    !matches!(event.sort, DocumentClusterSort::Running { .. })
                });
            if let Some(event) = last {
                return event;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the order never came")
}

#[tokio::test]
async fn a_folder_is_clustered_by_stored_vectors_and_sorted_by_the_decider() {
    let dir = tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap().join("library");
    let events: Recorded = Default::default();
    let ctx = library(dir.path(), &root, &events).await;

    let found = cluster(&ctx, &root).await;
    assert_eq!(found.sort, DocumentClusterSort::Off);
    let paths: Vec<Vec<PathBuf>> = found.clusters.iter().map(|c| c.paths.clone()).collect();
    let under = |names: &[&str]| -> Vec<PathBuf> { names.iter().map(|n| root.join(n)).collect() };
    assert_eq!(
        paths,
        [
            under(&["inner/proofs-2.txt", "proofs-1.txt", "proofs-3.txt"]),
            under(&["basics-1.txt", "inner/basics-2.txt"]),
        ]
    );
    assert_eq!(found.clusters[0].representative, root.join("inner/proofs-2.txt"));
    assert_eq!((found.unclustered, found.not_indexed), (vec![], under(&["unread.txt"])));

    // A folder inside it is clustered for itself.
    let inner = cluster(&ctx, &root.join("inner")).await;
    assert!(inner.clusters.is_empty());
    assert_eq!(inner.unclustered, under(&["inner/basics-2.txt", "inner/proofs-2.txt"]));

    // One indexed again is read again.
    {
        let index = ctx.index.lock().clone();
        let mut index = index.lock().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(5));
        let path = root.join("proofs-3.txt");
        index.as_mut().unwrap().write_file(prepared(path, vec![0.0, 1.0])).unwrap();
    }
    let moved = cluster(&ctx, &root).await;
    assert!(moved.clusters[0].paths.contains(&root.join("basics-1.txt")));
    assert!(moved.clusters[0].paths.contains(&root.join("proofs-3.txt")));
    {
        let index = ctx.index.lock().clone();
        let mut index = index.lock().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(5));
        let path = root.join("proofs-3.txt");
        index.as_mut().unwrap().write_file(prepared(path, vec![1.0, 0.1])).unwrap();
    }

    choose_decider(&ctx).await;
    assert_eq!(cluster(&ctx, &root).await.sort, DocumentClusterSort::Waiting);

    let asked = Arc::new(AtomicUsize::new(0));
    ctx.decider.set(Some(BasicsFirst::decider(&asked, false)));
    let started = cluster(&ctx, &root).await;
    assert_eq!(started.sort, DocumentClusterSort::Running { done: 0, total: 1 });
    let order = DocumentClusterSort::Done {
        order: [1, 0].map(|at: usize| found.clusters[at].cluster_key.clone()).to_vec(),
    };
    let event = settled(&events).await;
    assert_eq!((event.partition, event.sort), (started.partition, order.clone()));

    // What was answered is kept.
    let before = asked.load(Ordering::SeqCst);
    assert_eq!(cluster(&ctx, &root).await.sort, order);
    assert_eq!(asked.load(Ordering::SeqCst), before);
}

/// While Wilkes starts, and for good when the embedding model cannot be loaded,
/// the index is on disk and nothing has opened it.
#[tokio::test]
async fn an_index_that_is_not_open_yet_is_not_a_missing_one() {
    let dir = tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap().join("library");
    let ctx = library(dir.path(), &root, &Default::default()).await;
    *ctx.index.lock() = Arc::new(Mutex::new(None));
    let choose = |model: &str| {
        serde_json::json!({ "semantic": {
            "enabled": true,
            "selected": { "engine": "Candle", "model": model, "dimension": 2 },
        }})
    };
    ctx.update_settings(choose("stored")).await.unwrap();
    assert!(ctx.embedder.lock().is_none());
    assert_eq!(cluster(&ctx, &root).await.clusters.len(), 2);

    // One of another model is named, and none at all is called that.
    *ctx.index.lock() = Arc::new(Mutex::new(None));
    ctx.update_settings(choose("another")).await.unwrap();
    let failed = |ctx: &Arc<AppContext>| {
        let query = DocumentClustersQuery { root: root.clone() };
        Arc::clone(ctx).cluster_documents(query)
    };
    let error = failed(&ctx).await.unwrap_err();
    assert!(error.contains("stored") && error.contains("another"), "{error}");
    let bare = tempdir().unwrap();
    let (ctx, _rx, _loop) = AppContext::new(
        bare.path().join("data"),
        dir.path().join("settings.json"),
        WorkerPaths::resolve(bare.path()),
        Arc::new(MockEmitter { events: Default::default() }),
    );
    let error = failed(&ctx).await.unwrap_err();
    assert!(error.contains("No semantic index found"), "{error}");
}

#[tokio::test]
async fn sorting_stops_at_once_when_the_models_are_let_go_of() {
    let dir = tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap().join("library");
    let events: Recorded = Default::default();
    let ctx = library(dir.path(), &root, &events).await;
    choose_decider(&ctx).await;
    let asked = Arc::new(AtomicUsize::new(0));
    ctx.decider.set(Some(BasicsFirst::decider(&asked, true)));
    let running = DocumentClusterSort::Running { done: 0, total: 1 };
    assert_eq!(cluster(&ctx, &root).await.sort, running);
    // Asked for again, it is the same run.
    assert_eq!(cluster(&ctx, &root).await.sort, running);
    while asked.load(Ordering::SeqCst) == 0 {
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    let began = std::time::Instant::now();
    ctx.unload_reader();
    assert_eq!(settled(&events).await.sort, DocumentClusterSort::Waiting);
    assert!(began.elapsed() < std::time::Duration::from_secs(3));
    assert_eq!(asked.load(Ordering::SeqCst), 2, "one comparison, put twice");
}
