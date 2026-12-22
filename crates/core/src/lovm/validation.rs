//! Putting every signal to the test on one configuration, and the tier each
//! one earns there.

use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

use super::events::{Calibration, Calibrations};
use super::fitting::Evidence;
use super::planters::{brief_of, Plant, Planted, Soil, PER_HOST};
use super::reference::{Essay, LabelledSet, ReferenceSets, StatementKind};
use super::segment::{content_key, Document, IdSource};
use super::signals::{
    claim_coverage, registry, Cache, Concept, Dependencies, Need, Pass, Signal, Trial, Unit,
};
use super::statistics::{
    is_hopeless, mean_and_spread, pooled, quantile, share, tier, within_documents, Estimate,
};
use super::types::{Brief, Metric, SignalReport, SignalStatus, SignalUnit, Tier};
use crate::generate::tasks::draft_review::{check_claim, Support};
use crate::read::is_cancelled;
use crate::read::store::{read_json, write_json};

/// Share of sound units a signal may wrongly fire on.
const SOUND: f64 = 0.98;

/// What was measured: a change in any of them is another configuration.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Configuration {
    pub embedder: Option<String>,
    pub style_embedder: Option<String>,
    pub reader: Option<String>,
    pub dictionary: Option<String>,
    /// Judges the generator signals and writes the flaws that need rewriting.
    pub generator: Option<String>,
}

impl Configuration {
    pub fn of(dependencies: &Dependencies, dictionary: Option<&str>) -> Self {
        let space =
            |e: &std::sync::Arc<dyn crate::embed::Embedder>| e.embedding_space_identity().id().0;
        Self {
            embedder: dependencies.embedder.as_ref().map(space),
            style_embedder: dependencies.style.as_ref().map(space),
            reader: dependencies.reader.as_ref().map(|r| r.identity().id()),
            dictionary: dictionary.map(str::to_string),
            generator: dependencies
                .generator
                .as_ref()
                .map(|g| g.model_id().to_string()),
        }
    }

    pub fn id(&self) -> String {
        let canonical = serde_json::to_vec(self).expect("a configuration serializes");
        let hex: String = Sha256::digest(&canonical)
            .iter()
            .take(12)
            .map(|b| format!("{b:02x}"))
            .collect();
        format!("lovm-{hex}")
    }
}

/// How one signal did.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Grade {
    pub metric: Metric,
    pub score: f64,
    pub lower_bound: f64,
    /// Planted documents, or labelled items, behind the score.
    pub documents: usize,
    pub tier: Tier,
    /// The score sound text stays under, but for one unit in fifty.
    pub threshold: f64,
}

/// The tiers of one configuration.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Validation {
    pub configuration: Configuration,
    pub reference_version: u32,
    pub grades: BTreeMap<String, Grade>,
    /// Signals that could not be graded, and why.
    pub ungraded: BTreeMap<String, String>,
    /// Every available signal was attempted.
    pub complete: bool,
}

fn validation_path(dir: &Path, configuration: &Configuration) -> PathBuf {
    dir.join("validation")
        .join(format!("{}.json", configuration.id()))
}

pub fn load(dir: &Path, configuration: &Configuration) -> anyhow::Result<Option<Validation>> {
    read_json(&validation_path(dir, configuration))
}

pub fn save(dir: &Path, validation: &Validation) -> anyhow::Result<()> {
    write_json(&validation_path(dir, &validation.configuration), validation)
}

/// How often the scores of a running validation are put on disk: what a crash
/// can lose of it. A cancelled or failed run saves what it has.
const SAVE_EVERY: Duration = Duration::from_secs(10);

#[derive(Default, Serialize, Deserialize)]
struct Scores {
    reference_version: u32,
    /// By signal, text and brief: see [`Subject::key`].
    scores: BTreeMap<String, Vec<(Unit, f64)>>,
}

/// The scores of a validation that has not ended. Kept on disk, so that one
/// that was stopped goes on from there instead of starting over.
#[derive(Default)]
pub struct Measured {
    held: Scores,
    /// Signals that failed in this run, and why. Not kept: the next run tries
    /// them again.
    failed: HashMap<&'static str, String>,
    /// Signals given up on, and the hosts they were tried on until then. Not
    /// kept: the next run comes to the same from the scores.
    given_up: HashMap<&'static str, Vec<String>>,
    /// `None` keeps nothing on disk.
    path: Option<PathBuf>,
    /// When what is on disk was last brought up to date, while it is not.
    stale_since: Option<Instant>,
}

impl Measured {
    /// What an earlier run on this configuration left, if it was stopped.
    pub fn resume(dir: &Path, configuration: &Configuration, version: u32) -> anyhow::Result<Self> {
        let path = dir
            .join("validation")
            .join(format!("{}.partial.json", configuration.id()));
        let stored: Option<Scores> = read_json(&path)?;
        Ok(Self {
            held: stored
                .filter(|s| s.reference_version == version)
                .unwrap_or_else(|| Scores {
                    reference_version: version,
                    ..Scores::default()
                }),
            path: Some(path),
            ..Self::default()
        })
    }

    fn keep(&mut self, key: String, scores: Vec<(Unit, f64)>) {
        self.held.scores.insert(key, scores);
        self.stale_since.get_or_insert_with(Instant::now);
    }

    fn save(&mut self) -> anyhow::Result<()> {
        if let Some(path) = self.path.as_ref().filter(|_| self.stale_since.is_some()) {
            write_json(path, &self.held)?;
        }
        self.stale_since = None;
        Ok(())
    }

    /// The run ended and its grades are stored: the next one starts over.
    pub fn discard(self) -> anyhow::Result<()> {
        match self.path.map(std::fs::remove_file) {
            Some(Err(error)) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
            _ => Ok(()),
        }
    }
}

/// One text a signal is run on.
#[derive(Clone)]
struct Subject {
    /// Names the reading it extends: texts made of one essay share most of it.
    host: String,
    document: Document,
    brief: Brief,
}

impl Subject {
    fn of(planted: &Planted) -> Self {
        Self {
            host: planted.host.clone(),
            document: planted.document.clone(),
            brief: planted.brief.clone(),
        }
    }

    /// Everything a score depends on beside the configuration.
    fn key(&self, signal: &Signal) -> anyhow::Result<String> {
        Ok(format!(
            "{}:{}:{}",
            signal.id,
            content_key(&self.document.text),
            content_key(&serde_json::to_string(&self.brief)?)
        ))
    }
}

/// How the scores of a labelled text become items to grade by.
enum Label {
    /// The highest of them stands for the text. `silent` does for a text that
    /// was given none, which is otherwise left out.
    Text { label: bool, silent: Option<f64> },
    /// Each note's own, past the first `used` being the ones that are not.
    Notes { used: usize },
    /// Each paragraph's own, these being the ones that are it.
    Paragraphs(Vec<usize>),
}

/// The writer's usual, by signal id: mean and spread over their own documents.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Baseline {
    /// Of the documents measured and the configuration they were measured on.
    pub key: String,
    pub signals: BTreeMap<String, (f64, f64)>,
}

fn baseline_path(dir: &Path) -> PathBuf {
    dir.join("baseline.json")
}

pub fn load_baseline(dir: &Path, key: &str) -> anyhow::Result<Option<Baseline>> {
    let found: Option<Baseline> = read_json(&baseline_path(dir))?;
    Ok(found.filter(|baseline| baseline.key == key))
}

pub fn save_baseline(dir: &Path, baseline: &Baseline) -> anyhow::Result<()> {
    write_json(&baseline_path(dir), baseline)
}

/// Names what a baseline was measured from.
pub fn baseline_key(configuration: &Configuration, hosts: &[Essay]) -> String {
    let ids: Vec<&str> = hosts.iter().map(|h| h.id.as_str()).collect();
    format!("{}:{}", configuration.id(), ids.join(","))
}

/// What a pass needs of a validation: tiers, thresholds and the writer's usual.
pub fn calibrations(validation: &Validation, baseline: Option<&Baseline>) -> Calibrations {
    validation
        .grades
        .iter()
        .map(|(id, grade)| {
            (
                id.clone(),
                Calibration {
                    tier: grade.tier,
                    threshold: grade.threshold,
                    baseline: baseline.and_then(|b| b.signals.get(id).copied()),
                },
            )
        })
        .collect()
}

/// The registry against this configuration, as the settings list it. A signal
/// that is not measured has the tier its model gives it.
pub fn report(
    dependencies: &Dependencies,
    configuration: &Configuration,
    validation: Option<&Validation>,
    version: u32,
) -> SignalReport {
    let given = dependencies.given();
    let current = validation.is_some_and(|v| v.reference_version == version && v.complete);
    SignalReport {
        configuration: configuration.id(),
        reference_version: version,
        current,
        signals: registry()
            .map(|signal| {
                let grade = validation.and_then(|v| v.grades.get(signal.id));
                let mut missing = signal.missing(dependencies);
                if let Some(why) = validation.and_then(|v| v.ungraded.get(signal.id)) {
                    missing.push(why.clone());
                }
                SignalStatus {
                    id: signal.id.to_string(),
                    claim: signal.claim.to_string(),
                    unit: signal.unit,
                    cadence: signal.cadence,
                    available: signal.missing(dependencies).is_empty(),
                    missing,
                    metric: metric_of(signal),
                    score: grade.map(|g| g.score),
                    lower_bound: grade.map(|g| g.lower_bound),
                    documents: grade.map_or(0, |g| g.documents),
                    tier: grade
                        .map(|g| g.tier)
                        .or_else(|| given.get(signal.id).map(|c| c.tier)),
                }
            })
            .collect(),
    }
}

/// A signal over many units is graded by AUC; one over a few paragraphs by how
/// often it puts the planted one first.
fn metric_of(signal: &Signal) -> Metric {
    match (signal.trial, signal.unit) {
        (
            Trial::Planted(_) | Trial::Shuns(_),
            SignalUnit::Paragraph | SignalUnit::Pair | SignalUnit::Document,
        ) => Metric::RankedFirst,
        _ => Metric::Auc,
    }
}

/// What the evidence of a fitted concept is worth: the lower of how it did on
/// held-out items, of one kind if one is named, and on its control set.
fn held_out(evidence: &Evidence, kind: Option<StatementKind>) -> Option<(Estimate, usize)> {
    let scores: Vec<(f64, bool)> = evidence
        .held_out
        .iter()
        .filter(|item| kind.is_none() || item.kind == kind)
        .map(|item| (item.score, item.label))
        .collect();
    let fitted = pooled(&scores)?;
    let items = scores.len();
    match &evidence.control {
        None => Some((fitted, items)),
        Some(control) => {
            let control_estimate = pooled(control)?;
            Some(if control_estimate.lower < fitted.lower {
                (control_estimate, control.len())
            } else {
                (fitted, items)
            })
        }
    }
}

/// Evidence for the concepts, by the need that names them.
pub struct Evidences<'a> {
    pub readouts: &'a HashMap<Concept, Evidence>,
    pub bindings: &'a HashMap<Concept, Evidence>,
}

impl Evidences<'_> {
    fn of(&self, signal: &Signal, concept: Concept) -> Option<&Evidence> {
        if signal.needs.contains(&Need::Binding(concept)) {
            self.bindings.get(&concept)
        } else {
            self.readouts.get(&concept)
        }
    }
}

pub struct Validator<'a> {
    pub sets: &'a ReferenceSets,
    /// Host texts: the bundled essays, then the writer's own.
    pub hosts: &'a [Essay],
    pub dependencies: &'a Dependencies,
    pub evidences: Evidences<'a>,
    pub cache: &'a Cache,
    pub cancel: &'a CancellationToken,
    pub measured: RefCell<Measured>,
}

impl Validator<'_> {
    /// What `signal` gives each unit of `subject`, computed once in a run and
    /// in those it goes on from.
    fn scores(
        &self,
        signal: &'static Signal,
        subject: &Subject,
    ) -> anyhow::Result<Vec<(Unit, f64)>> {
        let key = subject.key(signal)?;
        if let Some(known) = self.measured.borrow().held.scores.get(&key) {
            return Ok(known.clone());
        }
        if let Some(why) = self.measured.borrow().failed.get(signal.id) {
            anyhow::bail!("{why}");
        }
        let started = Instant::now();
        let scores: Vec<(Unit, f64)> = (signal.compute)(&Pass {
            document: &subject.document,
            brief: &subject.brief,
            dependencies: self.dependencies,
            cache: self.cache,
            cancel: self.cancel,
            reading: Some(&subject.host),
        })?
        .iter()
        .map(|s| (s.unit, s.score))
        .collect();
        anyhow::ensure!(
            scores.iter().all(|(_, score)| score.is_finite()),
            "a score on {} is not a number",
            subject.host
        );
        tracing::debug!(
            signal = signal.id,
            host = %subject.host,
            chars = subject.document.text.chars().count(),
            ms = started.elapsed().as_millis() as u64,
            "measured"
        );
        self.measured.borrow_mut().keep(key, scores.clone());
        Ok(scores)
    }

    /// Whether `signal` is tried on the texts of `host`: one that was given up
    /// on is not, past those it had been tried on by then.
    fn is_tried_on(&self, signal: &Signal, host: &str) -> bool {
        self.measured
            .borrow()
            .given_up
            .get(signal.id)
            .is_none_or(|tried| tried.iter().any(|t| t == host))
    }

    /// The hosts as written, under the briefs `signal` can be run with.
    fn written(&self, signal: &Signal, with_notes: bool) -> Vec<Subject> {
        self.hosts
            .iter()
            .filter(|essay| self.is_tried_on(signal, &essay.id))
            .filter_map(|essay| {
                let mut brief = brief_of(essay);
                if with_notes {
                    let notes: Vec<String> = essay.notes.iter().map(|n| n.text.clone()).collect();
                    brief.outline = notes.clone();
                    brief.notes = notes;
                }
                signal
                    .applies(self.dependencies, &brief)
                    .then(|| Subject {
                        host: essay.id.clone(),
                        document: parse(&essay.text()),
                        brief,
                    })
            })
            .collect()
    }

    /// Every text grading `signal` will ask its scores of.
    fn subjects(
        &self,
        signal: &Signal,
        texts: &mut PlantedTexts,
    ) -> anyhow::Result<Vec<Subject>> {
        let mut planted = |plants: &[Plant]| -> anyhow::Result<Vec<Subject>> {
            let mut found = Vec::new();
            for plant in plants {
                let made = texts.of(*plant, self.hosts, self.dependencies, self.cancel)?;
                found.extend(made.iter().map(Subject::of));
            }
            Ok(found)
        };
        let mut found = match signal.trial {
            Trial::HeldOut(_) | Trial::HeldOutStatements(_) | Trial::Given => Vec::new(),
            Trial::Labelled(set) => self
                .labelled_texts(set)
                .into_iter()
                .map(|(subject, _)| subject)
                .collect(),
            Trial::Planted(plants) | Trial::Shuns(plants) => planted(plants)?,
            Trial::Contrast(plant) => {
                let mut both = self.written(signal, false);
                both.extend(planted(&[plant])?);
                both
            }
        };
        // What its threshold is set on.
        found.extend(self.written(signal, true));
        Ok(found)
    }

    /// Run `signals` over everything they are graded on, one text at a time and
    /// the texts of one host together: that is what lets the reader go on from
    /// what it has read. Taken signal by signal, every text is read afresh for
    /// each. A signal that fails is left for [`Self::grade`] to say why.
    pub fn measure(
        &self,
        signals: &[&'static Signal],
        texts: &mut PlantedTexts,
        progress: &mut dyn FnMut(&str, usize, usize),
    ) -> anyhow::Result<()> {
        let outcome = self.measure_all(signals, texts, progress);
        self.measured.borrow_mut().save()?;
        outcome
    }

    fn measure_all(
        &self,
        signals: &[&'static Signal],
        texts: &mut PlantedTexts,
        progress: &mut dyn FnMut(&str, usize, usize),
    ) -> anyhow::Result<()> {
        // Each text with what is asked of it: a signal, under a brief.
        let mut hosts: Vec<String> = Vec::new();
        let mut asked: Vec<Vec<(&'static Signal, Subject)>> = Vec::new();
        let mut places: HashMap<(String, String), usize> = HashMap::new();
        for &signal in signals {
            let subjects = match self.subjects(signal, texts) {
                Ok(subjects) => subjects,
                Err(error) if is_cancelled(&error) => return Err(error),
                Err(error) => {
                    tracing::warn!(signal = signal.id, "no texts to measure it on: {error:#}");
                    continue;
                }
            };
            for subject in subjects {
                if !hosts.contains(&subject.host) {
                    hosts.push(subject.host.clone());
                }
                let place = (subject.host.clone(), subject.document.text.clone());
                let at = *places.entry(place).or_insert_with(|| {
                    asked.push(Vec::new());
                    asked.len() - 1
                });
                asked[at].push((signal, subject));
            }
        }
        asked.sort_by_key(|asked| hosts.iter().position(|host| *host == asked[0].1.host));
        let mut tried: Vec<String> = Vec::new();
        let mut tallies = HashMap::new();
        for (done, text) in asked.iter().enumerate() {
            let host = &text[0].1.host;
            if tried.last() != Some(host) {
                self.give_up(signals, &tried, texts, &mut tallies)?;
                tried.push(host.clone());
            }
            progress(host, done, asked.len());
            for (signal, subject) in text {
                if !self.is_tried_on(signal, host) {
                    continue;
                }
                if self.cancel.is_cancelled() {
                    return Err(crate::read::ReadCancelled.into());
                }
                match self.scores(signal, subject) {
                    Ok(_) => {}
                    Err(error) if is_cancelled(&error) => return Err(error),
                    Err(error) => {
                        let mut measured = self.measured.borrow_mut();
                        if !measured.failed.contains_key(signal.id) {
                            tracing::warn!(signal = signal.id, "not measured: {error:#}");
                            measured.failed.insert(signal.id, format!("{error:#}"));
                        }
                    }
                }
            }
            let mut measured = self.measured.borrow_mut();
            if measured.stale_since.is_some_and(|since| since.elapsed() >= SAVE_EVERY) {
                measured.save()?;
            }
        }
        Ok(())
    }

    /// Stop trying the signals that, over all the texts of the `tried` hosts,
    /// have hardly ever ranked the planted unit of one of their flaws first.
    /// Most of a run goes to a few signals, and one that does no better than
    /// chance on a reader costs as much as one that works. Each flaw counts on
    /// its own, as a grade is the worst flaw's: one that finds a flaw well
    /// cannot carry one it misses.
    fn give_up(
        &self,
        signals: &[&'static Signal],
        tried: &[String],
        texts: &mut PlantedTexts,
        tallies: &mut HashMap<(&'static str, Plant), (usize, usize)>,
    ) -> anyhow::Result<()> {
        // Each host is visited once. Count only the one just completed, even
        // on resume, when later hosts may already have scores on disk.
        let Some(last) = tried.last() else {
            return Ok(());
        };
        for &signal in signals {
            let (Trial::Planted(plants) | Trial::Shuns(plants)) = signal.trial else {
                continue;
            };
            let settled = {
                let measured = self.measured.borrow();
                measured.failed.contains_key(signal.id) || measured.given_up.contains_key(signal.id)
            };
            if metric_of(signal) != Metric::RankedFirst || settled {
                continue;
            }
            for plant in plants {
                let made = match texts.of(*plant, self.hosts, self.dependencies, self.cancel) {
                    Ok(made) => made,
                    Err(error) if is_cancelled(&error) => return Err(error),
                    // Said when its texts were first asked for.
                    Err(_) => continue,
                };
                let (hits, documents) = tallies.entry((signal.id, *plant)).or_default();
                for document in made.iter().filter(|made| &made.host == last) {
                    *documents += 1;
                    *hits += usize::from(is_first(&self.ranked(signal, document)?));
                }
                if is_hopeless(*hits, *documents) {
                    tracing::info!(signal = signal.id, ?plant, hits, documents, "given up on");
                    self.measured
                        .borrow_mut()
                        .given_up
                        .insert(signal.id, tried.to_vec());
                    break;
                }
            }
        }
        Ok(())
    }

    /// The score that sound text stays under, from the hosts as written.
    fn threshold(&self, signal: &'static Signal) -> anyhow::Result<Option<f64>> {
        let mut values = Vec::new();
        for subject in self.written(signal, true) {
            values.extend(self.scores(signal, &subject)?.iter().map(|(_, score)| *score));
        }
        Ok(quantile(&values, SOUND))
    }

    /// Grade one signal. `Err` means it could not be graded here.
    pub fn grade(&self, signal: &'static Signal, planted: &mut PlantedTexts) -> anyhow::Result<Grade> {
        let metric = metric_of(signal);
        let (estimate, documents, chance) = match signal.trial {
            Trial::HeldOut(concept) => self.held_out(signal, concept, None)?,
            Trial::HeldOutStatements(kind) => self.held_out(signal, Concept::Doubt, Some(kind))?,
            Trial::Given => anyhow::bail!("its model came with what it is worth"),
            Trial::Labelled(set) => {
                let items = self.labelled(signal, set)?;
                let estimate = pooled(&items)
                    .ok_or_else(|| anyhow::anyhow!("the labelled set gave no scores to compare"))?;
                (estimate, items.len(), 0.5)
            }
            Trial::Planted(plants) | Trial::Shuns(plants) => {
                self.planted(signal, plants, metric, planted)?
            }
            Trial::Contrast(plant) => {
                let items = self.contrast(signal, plant, planted)?;
                let estimate = pooled(&items)
                    .ok_or_else(|| anyhow::anyhow!("no text to compare the flawed ones with"))?;
                (estimate, items.len(), 0.5)
            }
        };
        let threshold = self
            .threshold(signal)?
            .ok_or_else(|| anyhow::anyhow!("no host text gave it anything to measure"))?
            .max(signal.floor);
        let given_up = self.measured.borrow().given_up.contains_key(signal.id);
        Ok(Grade {
            metric,
            score: estimate.value,
            lower_bound: estimate.lower,
            documents,
            tier: if given_up {
                Tier::Uninformative
            } else {
                tier(metric, estimate.lower, chance, documents)
            },
            threshold,
        })
    }

    fn held_out(
        &self,
        signal: &Signal,
        concept: Concept,
        kind: Option<StatementKind>,
    ) -> anyhow::Result<(Estimate, usize, f64)> {
        let evidence = self
            .evidences
            .of(signal, concept)
            .ok_or_else(|| anyhow::anyhow!("{} was not fitted", concept.id()))?;
        let (estimate, items) = held_out(evidence, kind)
            .ok_or_else(|| anyhow::anyhow!("too few held-out items to score"))?;
        Ok((estimate, items, 0.5))
    }

    /// The units of `document` by how much `signal` takes each for the planted
    /// one, and which of them it is.
    fn ranked(
        &self,
        signal: &'static Signal,
        document: &Planted,
    ) -> anyhow::Result<Vec<(f64, bool)>> {
        // What a signal shuns has to come last.
        let sign = match signal.trial {
            Trial::Shuns(_) => -1.0,
            _ => 1.0,
        };
        let mut units: Vec<(f64, bool)> = self
            .scores(signal, &Subject::of(document))?
            .iter()
            .map(|(unit, score)| (sign * score, *unit == document.unit))
            .collect();
        // A planted unit the signal has no score for is one it missed.
        if !units.iter().any(|(_, planted)| *planted) {
            units.push((f64::MIN, true));
        }
        Ok(units)
    }

    fn planted(
        &self,
        signal: &'static Signal,
        plants: &[Plant],
        metric: Metric,
        texts: &mut PlantedTexts,
    ) -> anyhow::Result<(Estimate, usize, f64)> {
        // The lowest over its plants: a signal that finds a stranger's paragraph
        // and misses a tangent has not been shown to find tangents.
        let mut worst: Option<(Estimate, usize, f64)> = None;
        for plant in plants {
            let mut ranked: Vec<Vec<(f64, bool)>> = Vec::new();
            for document in texts.of(*plant, self.hosts, self.dependencies, self.cancel)? {
                if self.is_tried_on(signal, &document.host) {
                    ranked.push(self.ranked(signal, document)?);
                }
            }
            let chance = ranked.iter().map(|d| 1.0 / d.len() as f64).sum::<f64>()
                / ranked.len().max(1) as f64;
            let estimate = match metric {
                Metric::RankedFirst => {
                    let hits = ranked.iter().filter(|units| is_first(units)).count();
                    share(hits, ranked.len())
                }
                Metric::Auc => within_documents(&ranked),
            }
            .ok_or_else(|| anyhow::anyhow!("no document could be planted with {plant:?}"))?;
            if worst.is_none_or(|(held, _, _)| estimate.lower < held.lower) {
                worst = Some((estimate, ranked.len(), chance));
            }
        }
        worst.ok_or_else(|| anyhow::anyhow!("it names no planter"))
    }

    /// Each host as written, and with the flaw.
    fn contrast(
        &self,
        signal: &'static Signal,
        plant: Plant,
        texts: &mut PlantedTexts,
    ) -> anyhow::Result<Vec<(f64, bool)>> {
        let mut items = Vec::new();
        for subject in self.written(signal, false) {
            let scores = self.scores(signal, &subject)?;
            items.extend(scores.iter().map(|(_, score)| (*score, false)));
        }
        for flawed in texts.of(plant, self.hosts, self.dependencies, self.cancel)? {
            let scores = self.scores(signal, &Subject::of(flawed))?;
            items.extend(scores.iter().map(|(_, score)| (*score, true)));
        }
        Ok(items)
    }

    /// Each noted paragraph put to the generator with its own note, and with
    /// another paragraph's.
    fn claims(&self, items: &mut Vec<(f64, bool)>) -> anyhow::Result<()> {
        let generator = self
            .dependencies
            .generator
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("no generator"))?;
        for essay in &self.sets.essays {
            for (index, note) in essay.notes.iter().enumerate() {
                if self.cancel.is_cancelled() {
                    return Err(crate::read::ReadCancelled.into());
                }
                let other = essay
                    .notes
                    .iter()
                    .cycle()
                    .skip(index + 1)
                    .take(essay.notes.len())
                    .find(|other| other.paragraph != note.paragraph);
                let claim = &essay.paragraphs[note.paragraph];
                for (source, unsupported) in [(Some(note), false), (other, true)] {
                    let Some(source) = source else { continue };
                    let verdict =
                        check_claim(generator, claim, std::slice::from_ref(&source.text))?;
                    items.push((
                        f64::from(u8::from(verdict != Support::Supported)),
                        unsupported,
                    ));
                }
            }
        }
        Ok(())
    }

    /// The texts of a labelled set a signal is run on, none for those whose
    /// trial is not a run of the signal.
    fn labelled_texts(&self, set: LabelledSet) -> Vec<(Subject, Label)> {
        // With a brief of nothing: these are no essay's.
        let plain = |host: &str, text: &str| Subject {
            host: host.to_string(),
            document: parse(text),
            brief: Brief::default(),
        };
        let essay = |essay: &Essay| Subject {
            host: essay.id.clone(),
            document: parse(&essay.text()),
            brief: brief_of(essay),
        };
        let essays = self.sets.essays.iter();
        match set {
            LabelledSet::Coverage | LabelledSet::Claims => Vec::new(),
            LabelledSet::References => self
                .sets
                .references
                .iter()
                .map(|item| {
                    let label = Label::Text {
                        label: item.ambiguous,
                        // A pronoun the signal found no rivals for is one it
                        // calls clear.
                        silent: Some(f64::MIN),
                    };
                    (plain("item", &item.text), label)
                })
                .collect(),
            LabelledSet::Audiences => self
                .sets
                .explanations
                .iter()
                .map(|item| {
                    let label = Label::Text {
                        label: item.audience == "expert",
                        silent: None,
                    };
                    (plain("item", &item.text), label)
                })
                .collect(),
            // A short piece that announces something and delivers all of it, or
            // only the first.
            LabelledSet::Promises => essays
                .flat_map(|essay| essay.enumerations.iter().map(move |e| (essay, e)))
                .flat_map(|(essay, announced)| {
                    let count = essay.paragraphs.len();
                    [true, false].map(|all| {
                        let given = if all { announced.items.len() } else { 1 };
                        let text = [
                            essay.paragraphs[0].clone(),
                            format!(
                                "{} {}",
                                announced.promise,
                                announced.items[..given].join(" ")
                            ),
                            essay.paragraphs[count - 2].clone(),
                            essay.paragraphs[count - 1].clone(),
                        ]
                        .join("\n\n");
                        let label = Label::Text {
                            label: all,
                            silent: Some(0.0),
                        };
                        (plain("promise", &text), label)
                    })
                })
                .collect(),
            LabelledSet::Notes => essays
                .map(|host| {
                    let mut subject = essay(host);
                    let all: Vec<String> = host
                        .notes
                        .iter()
                        .map(|n| n.text.clone())
                        .chain(host.unused_notes.iter().cloned())
                        .collect();
                    subject.brief.outline = all.clone();
                    subject.brief.notes = all;
                    let used = host.notes.len();
                    (subject, Label::Notes { used })
                })
                .collect(),
            LabelledSet::Sections => essays
                .map(|host| (essay(host), Label::Paragraphs(host.sections.clone())))
                .collect(),
            LabelledSet::ThesisStatements => essays
                .map(|host| (essay(host), Label::Paragraphs(vec![host.thesis_paragraph])))
                .collect(),
            LabelledSet::RelationsWrong => self
                .sets
                .relations
                .iter()
                .flat_map(|pair| {
                    let all = super::wording::Relation::ALL;
                    let idx = all.iter().position(|&r| r == pair.relation).unwrap_or(0);
                    let wrong = all[(idx + 1) % all.len()];
                    [
                        (pair.relation.connective(), false),
                        (wrong.connective(), true),
                    ]
                    .map(|(conn, is_wrong)| {
                        let text = format!("{} {conn} {}", pair.first, pair.second);
                        (
                            plain("relation", &text),
                            Label::Text {
                                label: is_wrong,
                                silent: Some(f64::MIN),
                            },
                        )
                    })
                })
                .collect(),
            LabelledSet::RelationsMissing => self
                .sets
                .relations
                .iter()
                .map(|pair| {
                    // Capitalise the second clause as a standalone sentence.
                    let mut chars = pair.second.chars();
                    let second = match chars.next() {
                        Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
                        None => String::new(),
                    };
                    let text = format!("{} {second}", pair.first);
                    let is_contrast = pair.relation == super::wording::Relation::Contrast;
                    (
                        plain("relation", &text),
                        Label::Text {
                            label: is_contrast,
                            silent: Some(f64::MIN),
                        },
                    )
                })
                .collect(),
            LabelledSet::Stance => self
                .sets
                .stances
                .iter()
                .map(|item| {
                    let mut subject = plain(&item.group, &item.text);
                    subject.brief.thesis = item.thesis.clone();
                    (
                        subject,
                        Label::Text {
                            label: !item.supports,
                            silent: None,
                        },
                    )
                })
                .collect(),
        }
    }

    fn labelled(
        &self,
        signal: &'static Signal,
        set: LabelledSet,
    ) -> anyhow::Result<Vec<(f64, bool)>> {
        let mut items = Vec::new();
        match set {
            LabelledSet::Coverage => self.coverage(&mut items)?,
            LabelledSet::Claims => self.claims(&mut items)?,
            _ => {}
        }
        for (subject, label) in self.labelled_texts(set) {
            let scores = self.scores(signal, &subject)?;
            match label {
                Label::Text { label, silent } => {
                    let highest = scores.iter().map(|(_, score)| *score).reduce(f64::max);
                    items.extend(highest.or(silent).map(|score| (score, label)));
                }
                Label::Notes { used } => {
                    items.extend(scores.iter().filter_map(|(unit, score)| match unit {
                        Unit::Note(index) | Unit::Outline(index) => Some((*score, *index >= used)),
                        _ => None,
                    }))
                }
                Label::Paragraphs(wanted) => {
                    items.extend(scores.iter().filter_map(|(unit, score)| match unit {
                        Unit::Paragraph(index) => Some((*score, wanted.contains(index))),
                        _ => None,
                    }))
                }
            }
        }
        Ok(items)
    }

    /// Each noted paragraph's best-covered sentence, with its note in hand and
    /// with only the others'.
    fn coverage(&self, items: &mut Vec<(f64, bool)>) -> anyhow::Result<()> {
        let embedder = self
            .dependencies
            .embedder
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("no embedder"))?;
        for essay in &self.sets.essays {
            if self.cancel.is_cancelled() {
                return Err(crate::read::ReadCancelled.into());
            }
            let document = parse(&essay.text());
            let texts: Vec<&str> = document.sentences.iter().map(|s| s.text.as_str()).collect();
            let vectors = embedder.embed_passages(&texts)?;
            let notes: Vec<&str> = essay.notes.iter().map(|n| n.text.as_str()).collect();
            let notes = embedder.embed_passages(&notes)?;
            for (index, note) in essay.notes.iter().enumerate() {
                let range = document.paragraphs[note.paragraph].sentences.clone();
                let own = &vectors[range];
                // Against notes alone: the trial has no library.
                let none = vec![Vec::new(); own.len()];
                let others: Vec<Vec<f32>> = essay
                    .notes
                    .iter()
                    .zip(&notes)
                    .filter(|(other, _)| other.paragraph != note.paragraph)
                    .map(|(_, vector)| vector.clone())
                    .collect();
                for (with, uncovered) in [
                    (std::slice::from_ref(&notes[index]), false),
                    (&others[..], true),
                ] {
                    let best = claim_coverage(own, &none, with)
                        .into_iter()
                        .flatten()
                        .reduce(f64::min);
                    if let Some(best) = best {
                        items.push((best, uncovered));
                    }
                }
            }
        }
        Ok(())
    }

    /// The writer's usual score on each signal that can run here.
    pub fn baseline(&self, writer: &[Essay], key: String) -> anyhow::Result<Baseline> {
        let mut baseline = Baseline {
            key,
            ..Baseline::default()
        };
        let mut values: BTreeMap<&str, Vec<f64>> = BTreeMap::new();
        for essay in writer {
            let subject = Subject {
                host: essay.id.clone(),
                document: parse(&essay.text()),
                brief: Brief::default(),
            };
            let outcome = registry()
                .filter(|s| s.is_tried() && s.applies(self.dependencies, &subject.brief))
                .try_for_each(|signal| {
                    let scores = self.scores(signal, &subject)?;
                    let own = values.entry(signal.id).or_default();
                    own.extend(scores.iter().map(|(_, score)| *score));
                    anyhow::Ok(())
                });
            self.measured.borrow_mut().save()?;
            outcome?;
        }
        for (signal, values) in values {
            if let Some(usual) = mean_and_spread(&values) {
                baseline.signals.insert(signal.to_string(), usual);
            }
        }
        Ok(baseline)
    }
}

fn parse(text: &str) -> Document {
    Document::parse(text, None, &mut IdSource::default())
}

fn is_first(units: &[(f64, bool)]) -> bool {
    let planted = units
        .iter()
        .filter(|(_, label)| *label)
        .map(|(score, _)| *score)
        .reduce(f64::max);
    planted.is_some_and(|planted| {
        units
            .iter()
            .filter(|(_, label)| !*label)
            .all(|(score, _)| *score < planted)
    })
}

/// Planted texts, made once per run and shared by every signal a plant tests.
#[derive(Default)]
pub struct PlantedTexts {
    made: HashMap<Plant, Vec<Planted>>,
}

impl PlantedTexts {
    fn of(
        &mut self,
        plant: Plant,
        hosts: &[Essay],
        dependencies: &Dependencies,
        cancel: &CancellationToken,
    ) -> anyhow::Result<&[Planted]> {
        // Not the entry API: making the texts can fail or be withdrawn, and an
        // entry held across that would leave a plant with half of them.
        let known = self.made.contains_key(&plant);
        if !known {
            anyhow::ensure!(
                !plant.needs_generator() || dependencies.generator.is_some(),
                "a generation model, to write the texts it is tested on"
            );
            let soil = Soil {
                essays: hosts,
                generator: dependencies.generator.as_deref(),
            };
            let mut documents = Vec::new();
            for host in 0..hosts.len() {
                for variant in 0..PER_HOST {
                    if cancel.is_cancelled() {
                        return Err(crate::read::ReadCancelled.into());
                    }
                    documents.extend(plant.sow(&soil, host, variant)?);
                }
            }
            self.made.insert(plant, documents);
        }
        Ok(&self.made[&plant])
    }
}

#[cfg(all(test, feature = "test-utils"))]
mod tests {
    use super::super::signals::signal;
    use super::super::statistics::MIN_DOCUMENTS;
    use super::*;
    use crate::embed::{Embedder, EmbeddingSpaceIdentity};
    use crate::types::EmbeddingEngine;
    use std::sync::Arc;

    /// Places a text by the words it uses, so that texts sharing words are near.
    struct WordEmbedder;

    impl Embedder for WordEmbedder {
        fn embed(&self, texts: &[&str]) -> anyhow::Result<Vec<Vec<f32>>> {
            Ok(texts
                .iter()
                .map(|text| {
                    let mut vector = vec![0.0f32; 512];
                    for word in text.split(|c: char| !c.is_alphanumeric()) {
                        if word.chars().count() > 3 {
                            let digest = Sha256::digest(word.to_lowercase().as_bytes());
                            let slot = usize::from(digest[0]) * 2 + usize::from(digest[1] % 2);
                            vector[slot] += 1.0;
                        }
                    }
                    vector
                })
                .collect())
        }
        fn model_id(&self) -> &str {
            "words"
        }
        fn dimension(&self) -> usize {
            512
        }
        fn engine(&self) -> EmbeddingEngine {
            EmbeddingEngine::Candle
        }
        fn embedding_space_identity(&self) -> EmbeddingSpaceIdentity {
            EmbeddingSpaceIdentity::for_test(EmbeddingEngine::Candle, "words", 512)
        }
    }

    fn grade(
        id: &str,
        dependencies: &Dependencies,
        cancel: &CancellationToken,
    ) -> anyhow::Result<Grade> {
        let sets = super::super::reference::sets();
        let (cache, none) = (Cache::default(), HashMap::new());
        Validator {
            sets,
            hosts: &sets.essays,
            dependencies,
            evidences: Evidences {
                readouts: &none,
                bindings: &none,
            },
            cache: &cache,
            cancel,
            measured: Default::default(),
        }
        .grade(signal(id).unwrap(), &mut PlantedTexts::default())
    }

    fn with_words() -> Dependencies {
        Dependencies {
            embedder: Some(Arc::new(WordEmbedder)),
            ..Dependencies::default()
        }
    }

    #[test]
    fn a_signal_is_graded_on_enough_planted_documents_and_its_tier_follows() {
        let found = grade("flow", &with_words(), &CancellationToken::new()).unwrap();
        assert_eq!(found.metric, Metric::RankedFirst);
        assert!(found.documents >= MIN_DOCUMENTS);
        assert!(found.lower_bound < found.score && found.threshold.is_finite());
        let expected = tier(found.metric, found.lower_bound, 0.1, found.documents);
        assert!(found.tier == expected || found.tier < Tier::Tentative);
        for id in ["coverage.note", "structure", "ending.topic"] {
            let grade = grade(id, &with_words(), &CancellationToken::new()).unwrap();
            assert_eq!(grade.metric, Metric::Auc, "{id}");
            assert!((0.0..=1.0).contains(&grade.score), "{id}");
        }
    }

    #[test]
    fn a_signal_that_needs_rewritten_texts_says_so_without_a_generator() {
        let error = grade("redundancy", &with_words(), &CancellationToken::new()).unwrap_err();
        assert!(error.to_string().contains("generation model"), "{error}");
    }

    #[test]
    fn doubt_is_graded_on_the_statements_of_its_own_kind() {
        use super::super::fitting::HeldOut;
        // Told apart when they are about names, guessed at otherwise.
        let held_out: Vec<HeldOut> = (0..240)
            .map(|i| {
                let label = i % 2 == 0;
                let (kind, score) = match i % 3 {
                    0 => (StatementKind::Entity, f64::from(u8::from(label))),
                    1 => (StatementKind::Numeric, f64::from(i % 7)),
                    _ => (StatementKind::General, 0.0),
                };
                HeldOut {
                    score,
                    label,
                    kind: Some(kind),
                }
            })
            .collect();
        let evidence = Evidence {
            held_out,
            control: None,
        };
        let of = |kind| super::held_out(&evidence, kind).unwrap();
        let (entity, items) = of(Some(StatementKind::Entity));
        assert_eq!((entity.value, items), (1.0, 80));
        assert_eq!(of(Some(StatementKind::General)).0.value, 0.5);
        let (all, items) = of(None);
        assert!(all.value < 1.0 && items == 240);
    }

    #[test]
    fn a_cancelled_validation_stops() {
        let cancel = CancellationToken::new();
        cancel.cancel();
        let error = grade("flow", &with_words(), &cancel).unwrap_err();
        assert!(crate::read::is_cancelled(&error));
    }

    /// Withdraws the run once it has been asked for `left` batches.
    struct Stopping {
        left: std::sync::atomic::AtomicUsize,
        cancel: CancellationToken,
    }

    impl Embedder for Stopping {
        fn embed(&self, texts: &[&str]) -> anyhow::Result<Vec<Vec<f32>>> {
            use std::sync::atomic::Ordering::SeqCst;
            if self.left.fetch_sub(1, SeqCst) == 1 {
                self.cancel.cancel();
            }
            WordEmbedder.embed(texts)
        }
        fn model_id(&self) -> &str {
            WordEmbedder.model_id()
        }
        fn dimension(&self) -> usize {
            WordEmbedder.dimension()
        }
        fn engine(&self) -> EmbeddingEngine {
            WordEmbedder.engine()
        }
        fn embedding_space_identity(&self) -> EmbeddingSpaceIdentity {
            WordEmbedder.embedding_space_identity()
        }
    }

    #[test]
    fn a_stopped_validation_goes_on_where_it_was_and_grades_the_same() {
        let sets = super::super::reference::sets();
        let dir = tempfile::tempdir().unwrap();
        let none = HashMap::new();
        let signals: Vec<&'static Signal> = ["flow", "structure", "coverage.note", "ending.topic"]
            .map(|id| signal(id).unwrap())
            .to_vec();
        // How far each run got, whether it ended, and its grades if so.
        let run = |dependencies: &Dependencies, cancel: &CancellationToken| {
            let cache = Cache::default();
            let configuration = Configuration::of(dependencies, None);
            let validator = Validator {
                sets,
                hosts: &sets.essays,
                dependencies,
                evidences: Evidences {
                    readouts: &none,
                    bindings: &none,
                },
                cache: &cache,
                cancel,
                measured: RefCell::new(
                    Measured::resume(dir.path(), &configuration, sets.version).unwrap(),
                ),
            };
            let before = validator.measured.borrow().held.scores.len();
            let mut texts = PlantedTexts::default();
            let mut hosts = Vec::new();
            let outcome = validator.measure(&signals, &mut texts, &mut |host, _, _| {
                hosts.push(host.to_string())
            });
            let after = validator.measured.borrow().held.scores.len();
            let grades: Option<Vec<Grade>> = outcome.is_ok().then(|| {
                signals
                    .iter()
                    .map(|s| validator.grade(s, &mut texts).unwrap())
                    .collect()
            });
            // Grading asked for nothing that had not been measured.
            assert_eq!(validator.measured.borrow().held.scores.len(), after);
            if grades.is_some() {
                validator.measured.into_inner().discard().unwrap();
            }
            (before, after, hosts, grades)
        };

        let cancel = CancellationToken::new();
        let stopping = Dependencies {
            embedder: Some(Arc::new(Stopping {
                left: 40.into(),
                cancel: cancel.clone(),
            })),
            ..Dependencies::default()
        };
        let (before, stopped, _, grades) = run(&stopping, &cancel);
        assert!(before == 0 && stopped > 0 && grades.is_none());
        let (resumed, all, hosts, grades) = run(&with_words(), &CancellationToken::new());
        assert!(resumed == stopped && all > stopped);
        // One host after another, none come back to.
        let mut seen = hosts.clone();
        seen.dedup();
        assert_eq!(seen.len(), sets.essays.len());

        // Ended, it left nothing to go on from, and a run in one go agrees.
        let (fresh, _, _, whole) = run(&with_words(), &CancellationToken::new());
        assert_eq!(fresh, 0);
        assert_eq!(grades, whole);
    }

    /// Finds every text the same, so that nothing stands out in any.
    struct Blind;

    impl Embedder for Blind {
        fn embed(&self, texts: &[&str]) -> anyhow::Result<Vec<Vec<f32>>> {
            Ok(vec![vec![1.0; 4]; texts.len()])
        }
        fn model_id(&self) -> &str {
            "blind"
        }
        fn dimension(&self) -> usize {
            4
        }
        fn engine(&self) -> EmbeddingEngine {
            EmbeddingEngine::Candle
        }
        fn embedding_space_identity(&self) -> EmbeddingSpaceIdentity {
            EmbeddingSpaceIdentity::for_test(EmbeddingEngine::Candle, "blind", 4)
        }
    }

    #[test]
    fn a_signal_that_finds_nothing_is_given_up_on_and_the_others_go_on() {
        let sets = super::super::reference::sets();
        let none = HashMap::new();
        let (flow, structure) = (signal("flow").unwrap(), signal("structure").unwrap());
        let run = |embedder: Arc<dyn Embedder>| {
            let dependencies = Dependencies {
                embedder: Some(embedder),
                ..Dependencies::default()
            };
            let (cache, cancel) = (Cache::default(), CancellationToken::new());
            let validator = Validator {
                sets,
                hosts: &sets.essays,
                dependencies: &dependencies,
                evidences: Evidences {
                    readouts: &none,
                    bindings: &none,
                },
                cache: &cache,
                cancel: &cancel,
                measured: Default::default(),
            };
            let mut texts = PlantedTexts::default();
            validator
                .measure(&[flow, structure], &mut texts, &mut |_, _, _| {})
                .unwrap();
            let scored = |signal: &Signal| {
                let prefix = format!("{}:", signal.id);
                let measured = validator.measured.borrow();
                let keys = measured.held.scores.keys();
                keys.filter(|key| key.starts_with(&prefix)).count()
            };
            let before = scored(flow);
            let grade = validator.grade(flow, &mut texts).unwrap();
            // Grading does not try it on the texts it was spared.
            assert_eq!(scored(flow), before);
            let given_up = validator.measured.borrow().given_up.get(flow.id).cloned();
            (given_up, before, grade, scored(structure))
        };

        // Two plants, so four essays make the texts it takes.
        let (given_up, scored, grade, others) = run(Arc::new(Blind));
        let first: Vec<String> = sets.essays[..4].iter().map(|e| e.id.clone()).collect();
        assert_eq!(given_up, Some(first));
        assert_eq!(scored, 4 * (2 * PER_HOST + 1));
        assert_eq!((grade.score, grade.documents), (0.0, 4 * PER_HOST));
        assert_eq!(grade.tier, Tier::Uninformative);
        // With the notes in the brief, and without.
        assert_eq!(others, 2 * sets.essays.len());

        let (given_up, scored, grade, _) = run(Arc::new(WordEmbedder));
        assert_eq!(given_up, None);
        assert_eq!(scored, sets.essays.len() * (2 * PER_HOST + 1));
        assert_eq!(grade.documents, sets.essays.len() * PER_HOST);
    }

    #[test]
    fn another_model_is_another_configuration_and_a_report_names_its_own() {
        let words = Configuration::of(&with_words(), None);
        let nothing = Configuration::of(&Dependencies::default(), None);
        assert_ne!(words.id(), nothing.id());
        let dir = tempfile::tempdir().unwrap();
        let validation = Validation {
            configuration: words.clone(),
            reference_version: 9,
            grades: BTreeMap::new(),
            ungraded: BTreeMap::new(),
            complete: true,
        };
        save(dir.path(), &validation).unwrap();
        assert_eq!(load(dir.path(), &nothing).unwrap(), None);
        let stored = load(dir.path(), &words).unwrap();
        assert!(report(&with_words(), &words, stored.as_ref(), 9).current);
        assert!(!report(&with_words(), &words, stored.as_ref(), 10).current);
    }
}
