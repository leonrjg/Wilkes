//! Clustering a folder's documents by their stored vectors, and having the
//! decision model put the clusters in order.

use super::*;
use super::reading::DECIDER;
use wilkes_core::read::decide::{Asked, Decider};
use wilkes_core::read::foundations;

/// Clustering compares every two documents, in memory.
const MAX_CLUSTERED_DOCUMENTS: usize = 2000;

/// Every two clusters are compared, at close to a second each.
const MAX_SORTED_CLUSTERS: usize = 20;

/// Comparisons put to the model in one request: drafts are read in between.
const COMPARED_AT_ONCE: usize = 4;

#[derive(Default)]
pub(super) struct DocumentClustersState {
    /// At most one labelling run, as for bookmark clusters.
    pub(super) labelling: PLMutex<Option<JoinHandle<()>>>,
    /// The sorting under way for each folder. A grouping of the same folder
    /// that has changed takes the place of the one before.
    sorting: PLMutex<HashMap<PathBuf, SortRun>>,
    vectors: PLMutex<KeptVectors>,
}

/// The vectors of the documents clustered so far. One is the mean of all its
/// document's passages, and reading those takes seconds for a shelf of books.
#[derive(Default)]
struct KeptVectors {
    /// The embedding model they are of.
    model: String,
    /// With when the document was indexed.
    by_path: HashMap<PathBuf, (i64, Vec<f32>)>,
}

struct SortRun {
    partition: String,
    cancel: CancellationToken,
    done: usize,
    total: usize,
}

impl DocumentClustersState {
    pub(super) fn stop_sorting(&self) {
        for (_, run) in self.sorting.lock().drain() {
            run.cancel.cancel();
        }
    }
}

/// What a cluster is named and compared by.
struct Described {
    key: String,
    /// The representative's title first.
    titles: Vec<String>,
}

/// A comparison with the key its answer is kept under.
type Keyed = (foundations::Comparison, String);

impl AppContext {
    /// The documents of one library folder in groups, by the vectors the
    /// semantic index holds for their passages. What the whole folder has in
    /// common is taken out first, and there are as many groups as separate best,
    /// up to a size of one: those documents are in none. Embeds nothing, so it needs the
    /// index and not the embedding model.
    ///
    /// Labels, and the order of the clusters when a decision model is chosen,
    /// can come later: as `document-cluster-labelled` and
    /// `document-clusters-sort` events.
    pub async fn cluster_documents(
        self: Arc<Self>,
        query: DocumentClustersQuery,
    ) -> Result<DocumentClusters, String> {
        self.ensure_no_active_embed_task(
            "Semantic index is currently being built. Please wait before clustering documents.",
        )?;
        let settings = self.settings().await;
        let (library_roots, _) = library_roots(&settings);
        let asked = query.root;
        let root = Self::canonicalize_search_root(&asked)?;
        Self::ensure_path_in_library(&root, &library_roots, "Folder to cluster")?;
        let mut files = self
            .list_files(root.clone())
            .await
            .map_err(|e| e.to_string())?
            .files;
        if files.len() > MAX_CLUSTERED_DOCUMENTS {
            return Err(format!(
                "This folder has {} documents, and at most {MAX_CLUSTERED_DOCUMENTS} can be clustered. \
                 Open a folder inside it.",
                files.len()
            ));
        }
        files.sort_by(|a, b| a.path.cmp(&b.path));

        // While Wilkes starts it is opened after the embedding model has loaded,
        // which is not waited for here.
        self.activate_index_from_disk().await;
        if !self.is_index_loaded() {
            return Err(self.why_no_index(&settings).await);
        }
        let index = self.index.lock().clone();
        let wanted: Vec<PathBuf> = files.iter().map(|entry| entry.path.clone()).collect();
        let ctx = Arc::clone(&self);
        let (held, found) = tokio::task::spawn_blocking(move || {
            let mut vectors = {
                let guard = index.lock().unwrap_or_else(|p| p.into_inner());
                let index = guard
                    .as_ref()
                    .ok_or_else(|| "The semantic index was removed meanwhile.".to_string())?;
                ctx.kept_document_vectors(index, &wanted).map_err(|e| format!("{e:#}"))?
            };
            let (held, vectors): (Vec<usize>, Vec<Vec<f32>>) = wanted
                .iter()
                .enumerate()
                .filter_map(|(at, path)| vectors.remove(path).map(|vector| (at, vector)))
                .unzip();
            wilkes_core::embed::cluster::cluster_by_difference(&vectors)
                .map(|found| (held, found))
                .map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("Document clustering task panicked: {e}"))??;

        // Named the way a listing of the folder as asked for names them.
        let path_of = |at: usize| match files[at].path.strip_prefix(&root) {
            Ok(below) => asked.join(below),
            Err(_) => files[at].path.clone(),
        };
        let mut groups = found.clusters;
        groups.sort_by_key(|group| std::cmp::Reverse(group.item_indices.len()));
        let mut described = Vec::with_capacity(groups.len());
        let mut clusters = Vec::with_capacity(groups.len());
        for group in groups {
            let representative = held[group.representative_index];
            let members: Vec<usize> = group.item_indices.iter().map(|&i| held[i]).collect();
            let identities: Vec<(String, String)> = members
                .iter()
                .map(|&at| {
                    let path = files[at].path.to_string_lossy().into_owned();
                    (path, document_name(&files[at]))
                })
                .collect();
            let key = cluster_key(&identities);
            described.push(Described {
                key: key.clone(),
                titles: std::iter::once(representative)
                    .chain(members.iter().copied().filter(|&at| at != representative))
                    .map(|at| document_name(&files[at]))
                    .collect(),
            });
            clusters.push(DocumentCluster {
                cluster_key: key,
                paths: members.iter().map(|&at| path_of(at)).collect(),
                representative: path_of(representative),
                cohesion: group.cohesion,
                label: None,
            });
        }

        let shown = wilkes_core::generate::tasks::cluster_label::MAX_MEMBERS;
        let named = described
            .iter()
            .map(|c| (c.key.clone(), c.titles.iter().take(shown).cloned().collect()))
            .collect();
        let labels = self
            .label_clusters(
                &self.document_clusters.labelling,
                "document-cluster-labelled",
                named,
            )
            .await;
        for cluster in &mut clusters {
            cluster.label = labels.get(&cluster.cluster_key).cloned();
        }

        let keys: Vec<&str> = described.iter().map(|c| c.key.as_str()).collect();
        let partition = format!("{:x}", Sha256::digest(keys.join("\n").as_bytes()));
        let sort = self.sort_clusters(&settings, root.clone(), &partition, described);
        let unclustered = found.unclustered_indices.iter().map(|&i| path_of(held[i])).collect();
        let held: HashSet<usize> = held.into_iter().collect();
        let not_indexed = (0..files.len())
            .filter(|at| !held.contains(at))
            .map(path_of)
            .collect();
        Ok(DocumentClusters {
            partition,
            clusters,
            unclustered,
            not_indexed,
            sort,
            root: asked.clone(),
        })
    }

    /// Why no index is open: only one that does not exist is called missing.
    async fn why_no_index(&self, settings: &Settings) -> String {
        let selected = settings.semantic.selected.model.model_id();
        match self.get_index_status(None).await {
            Ok(None) => "No semantic index found. Build the index first.".to_string(),
            Ok(Some(status)) if status.model_id != selected => format!(
                "The semantic index was built with {}, and {selected} is the model selected now. \
                 Select that one again, or build the index with this one.",
                status.model_id
            ),
            Ok(Some(_)) => "The semantic index could not be opened. The log says why.".to_string(),
            Err(error) => format!("The semantic index cannot be read: {error:#}"),
        }
    }

    /// [`SemanticIndex::document_vectors`], reading only the passages of what
    /// was indexed since.
    fn kept_document_vectors(
        &self,
        index: &SemanticIndex,
        paths: &[PathBuf],
    ) -> anyhow::Result<HashMap<PathBuf, Vec<f32>>> {
        let model = index.status().model_id;
        let indexed_at = index.indexed_at(paths)?;
        let mut kept = self.document_clusters.vectors.lock();
        if kept.model != model {
            *kept = KeptVectors { model, ..Default::default() };
        }
        for path in paths {
            let stands = kept.by_path.get(path).map(|(at, _)| at) == indexed_at.get(path);
            if !stands {
                kept.by_path.remove(path);
            }
        }
        let missing: Vec<PathBuf> = indexed_at
            .keys()
            .filter(|path| !kept.by_path.contains_key(*path))
            .cloned()
            .collect();
        for (path, vector) in index.document_vectors(&missing)? {
            let at = indexed_at[&path];
            kept.by_path.insert(path, (at, vector));
        }
        Ok(paths
            .iter()
            .filter_map(|path| {
                let (_, vector) = kept.by_path.get(path)?;
                Some((path.clone(), vector.clone()))
            })
            .collect())
    }

    /// Where the order of these clusters stands: known from answers that were
    /// kept, or worked out from here on.
    fn sort_clusters(
        self: &Arc<Self>,
        settings: &Settings,
        root: PathBuf,
        partition: &str,
        described: Vec<Described>,
    ) -> DocumentClusterSort {
        if DECIDER.chosen(settings).is_none() {
            return DocumentClusterSort::Off;
        }
        let Some(decider) = self.decider.get() else {
            return DocumentClusterSort::Waiting;
        };
        if described.len() > MAX_SORTED_CLUSTERS {
            return DocumentClusterSort::TooMany;
        }
        let titles: Vec<Vec<String>> = described.iter().map(|c| c.titles.clone()).collect();
        let keys: Vec<String> = described.into_iter().map(|c| c.key).collect();
        let compared: Vec<Keyed> = foundations::comparisons(&titles)
            .into_iter()
            .map(|comparison| {
                let asked = &comparison.asked;
                let key = Sha256::digest(format!("{}\n{}", asked.text, asked.question).as_bytes());
                (comparison, format!("{key:x}"))
            })
            .collect();
        let model = decider.identity().id();
        let wanted: Vec<String> = compared.iter().map(|(_, key)| key.clone()).collect();
        let known = self.research_store().and_then(|store| {
            store
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .cluster_comparisons(&wanted, &model)
        });
        let known = match known {
            Ok(known) => known,
            Err(error) => return failed_sort(&error),
        };
        let total = compared.len();
        if known.len() == total {
            return sorted(&keys, compared, &known);
        }

        let cancel = CancellationToken::new();
        let done = known.len();
        {
            let mut sorting = self.document_clusters.sorting.lock();
            if let Some(run) = sorting.get(&root) {
                if run.partition == partition {
                    return DocumentClusterSort::Running { done: run.done, total: run.total };
                }
                run.cancel.cancel();
            }
            let run = SortRun {
                partition: partition.to_string(),
                cancel: cancel.clone(),
                done,
                total,
            };
            sorting.insert(root.clone(), run);
        }
        let ctx = Arc::clone(self);
        let partition = partition.to_string();
        tokio::spawn(async move {
            let (at, folder, of, token) =
                (Arc::clone(&ctx), root.clone(), partition.clone(), cancel.clone());
            let compared = tokio::task::spawn_blocking(move || {
                at.compare_clusters(&decider, &folder, &of, compared, known, &token)
                    .map(|(compared, known)| sorted(&keys, compared, &known))
            })
            .await
            .unwrap_or_else(|error| Err(anyhow::anyhow!("Sorting clusters panicked: {error}")));
            let stopped = {
                let mut sorting = ctx.document_clusters.sorting.lock();
                let stopped = cancel.is_cancelled();
                if !stopped {
                    sorting.remove(&root);
                }
                stopped
            };
            let sort = match compared {
                Ok(sort) => sort,
                // The models were let go of, or the folder's clusters changed.
                Err(error) if stopped => {
                    info!("Sorting document clusters stopped: {error:#}");
                    match DECIDER.chosen(&ctx.settings().await) {
                        Some(_) => DocumentClusterSort::Waiting,
                        None => DocumentClusterSort::Off,
                    }
                }
                Err(error) => failed_sort(&error),
            };
            ctx.emit_cluster_sort(partition, sort);
        });
        DocumentClusterSort::Running { done, total }
    }

    /// Ask what is not known yet. The first failure ends it: asking on would
    /// start a worker that is gone again.
    fn compare_clusters(
        &self,
        decider: &Decider,
        root: &Path,
        partition: &str,
        compared: Vec<Keyed>,
        mut known: HashMap<String, f64>,
        cancel: &CancellationToken,
    ) -> anyhow::Result<(Vec<Keyed>, HashMap<String, f64>)> {
        let model = decider.identity().id();
        let answers = foundations::answers();
        let missing: Vec<&Keyed> = compared
            .iter()
            .filter(|(_, key)| !known.contains_key(key))
            .collect();
        for asked in missing.chunks(COMPARED_AT_ONCE) {
            anyhow::ensure!(!cancel.is_cancelled(), "Sorting was cancelled");
            let questions: Vec<Asked> = asked.iter().map(|(c, _)| c.asked.clone()).collect();
            let chances = decider.decide(&questions, &answers, cancel)?;
            anyhow::ensure!(chances.len() == asked.len(), "A comparison was not answered");
            let answered: Vec<(String, f64)> = asked
                .iter()
                .zip(chances)
                .map(|((_, key), chances)| (key.clone(), chances[0]))
                .collect();
            self.research_store()?
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .keep_cluster_comparisons(&answered, &model)?;
            known.extend(answered);
            let (done, total) = (known.len(), compared.len());
            if let Some(run) = self.document_clusters.sorting.lock().get_mut(root) {
                if run.partition == partition {
                    run.done = done;
                }
            }
            if done < total {
                let running = DocumentClusterSort::Running { done, total };
                self.emit_cluster_sort(partition.to_string(), running);
            }
        }
        Ok((compared, known))
    }

    fn emit_cluster_sort(&self, partition: String, sort: DocumentClusterSort) {
        match serde_json::to_value(DocumentClusterSortEvent { partition, sort }) {
            Ok(event) => self.events.emit("document-clusters-sort", event),
            Err(error) => error!("The order of document clusters does not serialize: {error}"),
        }
    }
}

fn failed_sort(error: &anyhow::Error) -> DocumentClusterSort {
    error!("Could not sort document clusters: {error:#}");
    DocumentClusterSort::Failed {
        message: format!("{error:#}"),
    }
}

/// `known` holds the answer to every one of `compared`.
fn sorted(
    keys: &[String],
    compared: Vec<Keyed>,
    known: &HashMap<String, f64>,
) -> DocumentClusterSort {
    let compared = compared.into_iter().map(|(comparison, key)| (comparison, known[&key]));
    DocumentClusterSort::Done {
        order: foundations::order(keys.len(), compared)
            .into_iter()
            .map(|at| keys[at].clone())
            .collect(),
    }
}

/// A document as a person would name it: its title, or its file name when it
/// has none.
fn document_name(entry: &FileEntry) -> String {
    match entry.title.as_deref().map(str::trim) {
        Some(title) if !title.is_empty() => title.to_string(),
        _ => entry
            .path
            .file_stem()
            .unwrap_or(entry.path.as_os_str())
            .to_string_lossy()
            .into_owned(),
    }
}
