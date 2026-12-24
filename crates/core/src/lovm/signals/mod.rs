//! The signal registry: the one place a signal is defined.
//!
//! An entry says what it claims, what it needs, when it runs, how to compute it
//! and how it is put to the test. Everything else — what is available on a
//! configuration, how far it is trusted, which event it supports, what the
//! settings list — is read from here.

mod embedding;
mod generating;
mod judging;
mod reading;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use super::decisions::Decision;
use super::segment::{content_key, extracts, Document};
use super::events::{Calibration, Calibrations};
use super::types::{Brief, Cadence, EventKind, LensAvailability, SignalUnit, Span, Tier};
use super::windows::{budget_characters, local_windows};
use crate::embed::Embedder;
use crate::generate::Generator;
use crate::read::decide::Decider;
use crate::read::explain::{StepInText, StepReview};
use crate::read::verify::Verifier;
use crate::read::{ReadCancelled, Reader, ReaderOperation, TokenLogprob};

pub use super::types::Source;
pub(super) use judging::corrections;
pub use judging::why;

/// How expected each sentence is, which also says how surprising.
pub const PREDICTABLE: &str = "predictability.run";

/// What a signal cannot be computed without.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Need {
    Embedder,
    StyleEmbedder,
    Generator,
    /// A model that judges a text step by step.
    Verifier,
    Reader(ReaderOperation),
    Thesis,
    Notes,
}

impl Need {
    /// Whether it depends on the document rather than on the configuration.
    /// A signal that only lacks one of these is available, just not here.
    pub fn is_from_the_writer(&self) -> bool {
        matches!(self, Need::Thesis | Need::Notes)
    }

    fn describe(&self) -> String {
        match self {
            Need::Embedder => "an embedding model".into(),
            Need::StyleEmbedder => "a style embedding model".into(),
            Need::Generator => "a generation model".into(),
            Need::Verifier => "a reasoning checker".into(),
            Need::Reader(operation) => format!("a reader that provides {}", operation.describe()),
            Need::Thesis => "the thesis in the brief".into(),
            Need::Notes => "notes in the brief".into(),
        }
    }
}

/// A passage of the writer's library, or an extract of one.
#[derive(Clone, Debug, PartialEq)]
pub struct Near {
    pub similarity: f32,
    pub text: String,
    /// The document it is in, and the page where that has pages.
    pub path: PathBuf,
    pub page: Option<u32>,
}

/// What the writer's library holds. Implemented by the host, which is what has
/// the index open.
pub trait Library: Send + Sync {
    /// For each vector, the `count` passages nearest to it, nearest first. None
    /// when the library holds nothing to compare with.
    fn nearest(&self, vectors: &[Vec<f32>], count: usize) -> anyhow::Result<Vec<Vec<Near>>>;
}

/// Passages of the library that extracts are taken from.
const PASSAGES: usize = 10;

/// Extracts of them a sentence is put beside.
const EXTRACTS: usize = 3;

/// What a text is embedded as: models can tell what is looked for from what it
/// is looked for in.
#[derive(Clone, Copy)]
enum Embedded {
    Passage,
    Query,
}

/// The models and stores a pass runs with. Any may be missing, and a signal
/// that needs one is then unavailable.
#[derive(Clone, Default)]
pub struct Dependencies {
    pub embedder: Option<Arc<dyn Embedder>>,
    pub style: Option<Arc<dyn Embedder>>,
    pub reader: Option<Arc<dyn Reader>>,
    pub generator: Option<Arc<dyn Generator>>,
    pub verifier: Option<Verifier>,
    pub decider: Option<Decider>,
    /// What the decider is asked: only those in use.
    pub decisions: Vec<Decision>,
    pub library: Option<Arc<dyn Library>>,
}

impl Dependencies {
    /// How far the signals are trusted that are not put to the test here, by
    /// signal id: at what their model came with, and never on their own word.
    pub fn given(&self) -> Calibrations {
        let Some(verifier) = &self.verifier else {
            return Calibrations::new();
        };
        registry()
            .filter(|signal| signal.trial == Trial::Given)
            .map(|signal| {
                let calibration = Calibration {
                    tier: Tier::Tentative,
                    threshold: verifier.doubted_above(),
                    baseline: None,
                };
                (signal.id.to_string(), calibration)
            })
            .collect()
    }

    fn has(&self, need: &Need) -> bool {
        match need {
            Need::Embedder => self.embedder.is_some(),
            Need::StyleEmbedder => self.style.is_some(),
            Need::Generator => self.generator.is_some(),
            Need::Verifier => self.verifier.is_some(),
            Need::Reader(operation) => self
                .reader
                .as_ref()
                .is_some_and(|reader| reader.supports(*operation)),
            Need::Thesis | Need::Notes => true,
        }
    }
}

/// What a score is about, by position in the document it was computed on.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub enum Unit {
    Sentence(usize),
    Paragraph(usize),
    /// A note of the brief.
    Note(usize),
    /// A point of the brief's outline.
    Outline(usize),
    /// A term the brief lists.
    Term(usize),
    Document,
}

/// One measurement. A higher score is always more of what the signal claims.
#[derive(Clone, Debug, PartialEq)]
pub struct Scored {
    pub unit: Unit,
    pub score: f64,
    /// The words it is about, when that is less than the whole unit.
    pub span: Option<Span>,
    pub related: Option<Span>,
    pub detail: Option<String>,
}

impl Scored {
    pub fn new(unit: Unit, score: f64) -> Self {
        Self {
            unit,
            score,
            span: None,
            related: None,
            detail: None,
        }
    }

    pub fn at(mut self, span: Span) -> Self {
        self.span = Some(span);
        self
    }

    pub fn related(mut self, span: Span) -> Self {
        self.related = Some(span);
        self
    }

    pub fn detail(mut self, detail: impl Into<String>) -> Self {
        self.detail = Some(detail.into());
        self
    }
}

/// Results kept across passes, keyed by exactly what they were computed from:
/// the text, its context and the model.
#[derive(Default)]
pub struct Cache {
    vectors: Mutex<HashMap<String, Vec<f32>>>,
    tokens: Mutex<HashMap<String, Arc<Vec<TokenLogprob>>>>,
    numbers: Mutex<HashMap<String, f64>>,
    texts: Mutex<HashMap<String, String>>,
    choices: Mutex<HashMap<String, Vec<f64>>>,
    reviews: Mutex<HashMap<String, StepReview>>,
}

/// Entries a kind of result may hold before it is emptied. A draft is some
/// hundreds of units, so this is many revisions of several of them.
const MAX_CACHED: usize = 20_000;

fn remember<T>(map: &mut HashMap<String, T>, key: String, value: T) {
    if map.len() >= MAX_CACHED {
        map.clear();
    }
    map.insert(key, value);
}

/// One pass over one document: what a signal's computation is given.
pub struct Pass<'a> {
    pub document: &'a Document,
    pub brief: &'a Brief,
    pub dependencies: &'a Dependencies,
    pub cache: &'a Cache,
    pub cancel: &'a CancellationToken,
    /// Names the document from one pass to the next, whose tokens the reader
    /// then records only once.
    pub reading: Option<&'a str>,
}

impl Pass<'_> {
    pub(super) fn check(&self) -> anyhow::Result<()> {
        if self.cancel.is_cancelled() {
            return Err(ReadCancelled.into());
        }
        Ok(())
    }

    pub(super) fn reader(&self) -> anyhow::Result<&dyn Reader> {
        self.dependencies
            .reader
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("No reader is attached"))
    }

    pub(super) fn verifier(&self) -> anyhow::Result<&Verifier> {
        self.dependencies
            .verifier
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("No verifier is attached"))
    }

    fn budget(&self) -> anyhow::Result<usize> {
        Ok(budget_characters(self.reader()?.report()))
    }

    /// One vector per text, computing only those not seen before.
    fn embed(&self, embedder: &dyn Embedder, texts: &[&str]) -> anyhow::Result<Vec<Vec<f32>>> {
        self.embed_as(Embedded::Passage, embedder, texts)
    }

    fn embed_as(
        &self,
        what: Embedded,
        embedder: &dyn Embedder,
        texts: &[&str],
    ) -> anyhow::Result<Vec<Vec<f32>>> {
        self.check()?;
        let mut space = embedder.embedding_space_identity().id().0;
        if let Embedded::Query = what {
            space.push_str(":query");
        }
        let keys: Vec<String> = texts
            .iter()
            .map(|text| format!("{space}:{}", content_key(text)))
            .collect();
        let missing: Vec<usize> = {
            let known = self.cache.vectors.lock().unwrap_or_else(|p| p.into_inner());
            let mut asked = std::collections::HashSet::new();
            (0..texts.len())
                .filter(|&i| !known.contains_key(&keys[i]) && asked.insert(&keys[i]))
                .collect()
        };
        let mut fresh = HashMap::new();
        // In the embedder's own batches, so that a withdrawn pass stops at the
        // next one rather than after the whole draft.
        let batch = embedder
            .preferred_batch_size()
            .unwrap_or(missing.len())
            .max(1);
        for chunk in missing.chunks(batch) {
            self.check()?;
            let inputs: Vec<&str> = chunk.iter().map(|&i| texts[i]).collect();
            let vectors = match what {
                Embedded::Passage => embedder.embed_passages(&inputs)?,
                Embedded::Query => embedder.embed_query(&inputs)?,
            };
            anyhow::ensure!(
                vectors.len() == inputs.len(),
                "The embedder returned {} vectors for {} texts",
                vectors.len(),
                inputs.len()
            );
            for (&index, vector) in chunk.iter().zip(vectors) {
                fresh.insert(keys[index].clone(), vector);
            }
        }
        let mut known = self.cache.vectors.lock().unwrap_or_else(|p| p.into_inner());
        let found = keys
            .iter()
            .map(|key| {
                fresh
                    .get(key)
                    .or_else(|| known.get(key))
                    .cloned()
                    .ok_or_else(|| anyhow::anyhow!("An embedding was not kept"))
            })
            .collect::<anyhow::Result<Vec<_>>>()?;
        for (key, vector) in fresh {
            remember(&mut known, key, vector);
        }
        Ok(found)
    }

    fn main_embedder(&self) -> anyhow::Result<&dyn Embedder> {
        self.dependencies
            .embedder
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("No embedder is attached"))
    }

    fn embed_with_main(&self, texts: &[&str]) -> anyhow::Result<Vec<Vec<f32>>> {
        self.embed(self.main_embedder()?, texts)
    }

    /// The extracts of the library nearest to each text, nearest first: of the
    /// passages nearest to it, the sentences that are. A whole passage says
    /// much besides what the text is about. No two share a sentence.
    pub(super) fn library_extracts(&self, texts: &[&str]) -> anyhow::Result<Vec<Vec<Near>>> {
        let embedder = self.main_embedder()?;
        let wanted = self.embed_as(Embedded::Query, embedder, texts)?;
        let passages = self
            .dependencies
            .library
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("No library is attached"))?
            .nearest(&wanted, PASSAGES)?;
        anyhow::ensure!(
            passages.len() == texts.len(),
            "The library did not answer for every sentence"
        );
        wanted
            .iter()
            .zip(passages)
            .map(|(wanted, passages)| {
                let parts: Vec<(&Near, [String; 2])> = passages
                    .iter()
                    .flat_map(|near| extracts(&near.text).into_iter().map(move |part| (near, part)))
                    .collect();
                let read: Vec<String> = parts
                    .iter()
                    .map(|(_, part)| part.join(" ").trim().to_string())
                    .collect();
                let vectors =
                    self.embed(embedder, &read.iter().map(String::as_str).collect::<Vec<_>>())?;
                let mut ranked: Vec<(f64, usize)> = vectors
                    .iter()
                    .map(|vector| embedding::cosine(wanted, vector))
                    .zip(0..)
                    .collect();
                ranked.sort_by(|a, b| b.0.total_cmp(&a.0));
                let mut taken: Vec<usize> = Vec::new();
                let mut near = Vec::new();
                for (similarity, i) in ranked {
                    let (from, part) = &parts[i];
                    let said = |other: &usize| {
                        let other = &parts[*other].1;
                        part.iter().any(|s| !s.is_empty() && other.contains(s))
                    };
                    if taken.iter().any(said) {
                        continue;
                    }
                    taken.push(i);
                    near.push(Near {
                        similarity: similarity as f32,
                        text: read[i].clone(),
                        path: from.path.clone(),
                        page: from.page,
                    });
                    if near.len() == EXTRACTS {
                        break;
                    }
                }
                Ok(near)
            })
            .collect()
    }

    /// The log-probability of every token of the draft, placed in it. Read in
    /// windows when it is longer than the reader holds.
    ///
    /// Without the token the draft opens with: nothing comes before it, so how
    /// unexpected it was says nothing of the draft, and it is always very.
    pub fn tokens(&self) -> anyhow::Result<Arc<Vec<TokenLogprob>>> {
        let reader = self.reader()?;
        let model = reader.identity().id();
        let windows = local_windows(self.document, self.brief, self.budget()?);
        let single = windows.len() == 1;
        let mut all = Vec::new();
        for window in windows {
            self.check()?;
            let text = self.document.slice(window.span);
            let key = format!(
                "{model}:{}:{}",
                content_key(&window.context),
                content_key(text)
            );
            let known = self
                .cache
                .tokens
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .get(&key)
                .cloned();
            let tokens = match known {
                Some(tokens) => tokens,
                None => {
                    let read = reader.token_logprobs(
                        &window.context,
                        text,
                        ALTERNATIVES,
                        0,
                        // Only a draft read from its start grows by extension.
                        self.reading.filter(|_| single),
                        self.cancel,
                    )?;
                    let tokens = Arc::new(read.tokens);
                    remember(
                        &mut self.cache.tokens.lock().unwrap_or_else(|p| p.into_inner()),
                        key,
                        Arc::clone(&tokens),
                    );
                    tokens
                }
            };
            let from = self.document.paragraphs[window.scored.start].span.start;
            all.extend(
                tokens
                    .iter()
                    .skip(usize::from(window.context.is_empty()))
                    .map(|token| TokenLogprob {
                        start: token.start + window.span.start,
                        end: token.end + window.span.start,
                        ..token.clone()
                    })
                    .filter(|token| token.end > from),
            );
        }
        Ok(Arc::new(all))
    }

    /// A number that depends only on `key`, computed once.
    fn number(
        &self,
        key: String,
        compute: impl FnOnce() -> anyhow::Result<f64>,
    ) -> anyhow::Result<f64> {
        Ok(self.numbers(&[key], |_| Ok(vec![compute()?]))?[0])
    }

    /// Numbers that each depend only on their key. `compute` is given the
    /// places of those not known yet, and answers for all of them at once.
    fn numbers(
        &self,
        keys: &[String],
        compute: impl FnOnce(&[usize]) -> anyhow::Result<Vec<f64>>,
    ) -> anyhow::Result<Vec<f64>> {
        self.once(&self.cache.numbers, keys, compute)
    }

    /// As [`Self::numbers`], of the chances of a question's answers.
    pub(super) fn choices(
        &self,
        keys: &[String],
        compute: impl FnOnce(&[usize]) -> anyhow::Result<Vec<Vec<f64>>>,
    ) -> anyhow::Result<Vec<Vec<f64>>> {
        self.once(&self.cache.choices, keys, compute)
    }

    /// A text that depends only on `key`, written once. `compute` answers
    /// `None` when there is nothing to write, which is kept as an empty one.
    fn text(
        &self,
        key: String,
        compute: impl FnOnce() -> anyhow::Result<Option<String>>,
    ) -> anyhow::Result<Option<String>> {
        Ok(self.texts(&[key], |_| Ok(vec![compute()?]))?.remove(0))
    }

    /// As [`Self::numbers`], of texts.
    fn texts(
        &self,
        keys: &[String],
        compute: impl FnOnce(&[usize]) -> anyhow::Result<Vec<Option<String>>>,
    ) -> anyhow::Result<Vec<Option<String>>> {
        let found = self.once(&self.cache.texts, keys, |missing| {
            let written = compute(missing)?;
            Ok(written.into_iter().map(Option::unwrap_or_default).collect())
        })?;
        Ok(found
            .into_iter()
            .map(|text| (!text.is_empty()).then_some(text))
            .collect())
    }

    /// What the verifier has to say of one sentence, written once. `show` is
    /// given it as it comes, or at once when it is known.
    pub(super) fn review(
        &self,
        text: &StepInText,
        show: &mut dyn FnMut(&str),
    ) -> anyhow::Result<StepReview> {
        let verifier = self.verifier()?;
        let key = format!(
            "review:{}:{}:{}:{}",
            verifier.identity().id(),
            text.skipped,
            text.index,
            content_key(&text.steps.join("\n"))
        );
        let mut known = true;
        let review = self
            .once(&self.cache.reviews, &[key], |_| {
                known = false;
                Ok(vec![verifier.explain(text, show, self.cancel)?])
            })?
            .remove(0);
        if known {
            show(&review.explanation);
        }
        Ok(review)
    }

    fn once<T: Clone>(
        &self,
        cache: &Mutex<HashMap<String, T>>,
        keys: &[String],
        compute: impl FnOnce(&[usize]) -> anyhow::Result<Vec<T>>,
    ) -> anyhow::Result<Vec<T>> {
        let held = || cache.lock().unwrap_or_else(|p| p.into_inner());
        let mut found: Vec<Option<T>> = {
            let held = held();
            keys.iter().map(|key| held.get(key).cloned()).collect()
        };
        // Repeated passages can ask the same question twice within one batch.
        let mut first = HashMap::new();
        let mut missing = Vec::new();
        let mut repeats = Vec::new();
        for (i, key) in keys.iter().enumerate() {
            if found[i].is_none() {
                let at = *first.entry(key).or_insert(i);
                if at == i {
                    missing.push(i);
                } else {
                    repeats.push((i, at));
                }
            }
        }
        if !missing.is_empty() {
            self.check()?;
            let fresh = compute(&missing)?;
            anyhow::ensure!(
                fresh.len() == missing.len(),
                "{} results for {} questions",
                fresh.len(),
                missing.len()
            );
            let mut held = held();
            for (&i, value) in missing.iter().zip(fresh) {
                remember(&mut held, keys[i].clone(), value.clone());
                found[i] = Some(value);
            }
        }
        for (i, at) in repeats {
            found[i] = found[at].clone();
        }
        found
            .into_iter()
            .map(|value| value.ok_or_else(|| anyhow::anyhow!("A question was left unanswered")))
            .collect()
    }
}

/// Alternatives kept beside each token: what a stumble's explanation shows.
const ALTERNATIVES: usize = 3;

/// No floor of its own. See [`Signal::floor`].
const ALWAYS: f64 = f64::MIN;

/// What puts a signal to the test. See [`super::planters`] and
/// [`super::reference`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Trial {
    /// Host texts with one planted flaw; the score is how well the signal
    /// ranks the planted unit within its document.
    Planted(&'static [super::planters::Plant]),
    /// Hosts as written against the same with the flaw planted, for a signal
    /// with one score to give per document.
    Contrast(super::planters::Plant),
    /// Labelled items, scored by how well the signal separates the classes.
    Labelled(super::reference::LabelledSet),
    /// None here: the model that judges comes with the score to doubt at, and
    /// what it marks is tentative. See [`Dependencies::given`].
    Given,
}

type Compute = fn(&Pass<'_>) -> anyhow::Result<Vec<Scored>>;

#[derive(Clone, Copy)]
pub struct Signal {
    pub id: &'static str,
    pub claim: &'static str,
    pub unit: SignalUnit,
    pub cadence: Cadence,
    pub needs: &'static [Need],
    pub source: Source,
    /// The event it raises or supports. `None` for what only feeds the reader
    /// state or a lens.
    pub event: Option<EventKind>,
    /// A score must also exceed this, whatever sound text scores: a chance of
    /// one in three is not news, however rare. [`ALWAYS`] when only the
    /// comparison with sound text counts.
    pub floor: f64,
    pub trial: Trial,
    pub compute: Compute,
}

impl Signal {
    /// Whether measuring the signals puts this one to the test.
    pub fn is_tried(&self) -> bool {
        self.trial != Trial::Given
    }

    /// What this configuration lacks for the signal, worded for a person.
    pub fn missing(&self, dependencies: &Dependencies) -> Vec<String> {
        self.needs
            .iter()
            .filter(|need| !need.is_from_the_writer() && !dependencies.has(need))
            .map(Need::describe)
            .collect()
    }

    /// What a lens that shows it can do on this configuration.
    pub fn availability(&self, dependencies: &Dependencies) -> LensAvailability {
        if self.missing(dependencies).is_empty() {
            LensAvailability::Ready
        } else {
            LensAvailability::Unsupported
        }
    }

    /// Whether it can be computed for this document on this configuration.
    pub fn applies(&self, dependencies: &Dependencies, brief: &Brief) -> bool {
        self.needs.iter().all(|need| match need {
            Need::Thesis => !brief.thesis.trim().is_empty(),
            Need::Notes => brief.notes.iter().any(|note| !note.trim().is_empty()),
            other => dependencies.has(other),
        })
    }
}

/// Every signal, in the order the settings list them.
pub fn registry() -> impl Iterator<Item = &'static Signal> {
    judging::SIGNALS
        .iter()
        .chain(reading::SIGNALS)
        .chain(generating::SIGNALS)
        .chain(embedding::SIGNALS)
}

pub fn signal(id: &str) -> Option<&'static Signal> {
    registry().find(|signal| signal.id == id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_signal_has_its_own_id_and_lists_what_it_lacks() {
        let ids: std::collections::HashSet<&str> = registry().map(|s| s.id).collect();
        assert_eq!(ids.len(), registry().count());
        let nothing = Dependencies::default();
        for signal in registry() {
            assert!(!signal.missing(&nothing).is_empty(), "{}", signal.id);
            assert!(
                !signal.applies(&nothing, &Brief::default()),
                "{}",
                signal.id
            );
        }
        assert!(signal(PREDICTABLE).is_some());
    }
}
