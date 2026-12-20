//! Putting every signal to the test on one configuration, and the tier each
//! one earns there.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

use super::events::{Calibration, Calibrations};
use super::fitting::Evidence;
use super::planters::{brief_of, Plant, Planted, Soil, PER_HOST};
use super::reference::{Essay, LabelledSet, ReferenceSets, StatementKind};
use super::segment::{Document, IdSource};
use super::signals::{
    claim_coverage, registry, Cache, Concept, Dependencies, Need, Pass, Scored, Signal, Trial, Unit,
};
use super::statistics::{
    mean_and_spread, pooled, quantile, share, tier, within_documents, Estimate,
};
use super::types::{Brief, Metric, SignalReport, SignalStatus, SignalUnit, Tier};
use crate::generate::tasks::draft_review::{check_claim, Support};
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

/// The registry against this configuration, as the settings list it.
pub fn report(
    dependencies: &Dependencies,
    configuration: &Configuration,
    validation: Option<&Validation>,
    version: u32,
) -> SignalReport {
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
                    tier: grade.map(|g| g.tier),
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
}

impl Validator<'_> {
    fn scores(
        &self,
        signal: &Signal,
        document: &Document,
        brief: &Brief,
        host: &str,
    ) -> anyhow::Result<Vec<Scored>> {
        (signal.compute)(&Pass {
            document,
            brief,
            dependencies: self.dependencies,
            cache: self.cache,
            cancel: self.cancel,
            reading: Some(host),
        })
    }

    /// The score that sound text stays under, from the hosts as written.
    fn threshold(&self, signal: &Signal) -> anyhow::Result<Option<f64>> {
        let mut values = Vec::new();
        for essay in self.hosts {
            let brief = Brief {
                notes: essay.notes.iter().map(|n| n.text.clone()).collect(),
                ..brief_of(essay)
            };
            if !signal.applies(self.dependencies, &brief) {
                continue;
            }
            let document = parse(&essay.text());
            values.extend(
                self.scores(signal, &document, &brief, &essay.id)?
                    .iter()
                    .map(|s| s.score),
            );
        }
        Ok(quantile(&values, SOUND))
    }

    /// Grade one signal. `Err` means it could not be graded here.
    pub fn grade(&self, signal: &Signal, planted: &mut PlantedTexts) -> anyhow::Result<Grade> {
        let metric = metric_of(signal);
        let (estimate, documents, chance) = match signal.trial {
            Trial::HeldOut(concept) => self.held_out(signal, concept, None)?,
            Trial::HeldOutStatements(kind) => self.held_out(signal, Concept::Doubt, Some(kind))?,
            Trial::Labelled(set) => {
                let items = self.labelled(signal, set)?;
                let estimate = pooled(&items)
                    .ok_or_else(|| anyhow::anyhow!("the labelled set gave no scores to compare"))?;
                (estimate, items.len(), 0.5)
            }
            Trial::Planted(plants) => self.planted(signal, plants, 1.0, metric, planted)?,
            Trial::Shuns(plants) => self.planted(signal, plants, -1.0, metric, planted)?,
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
        Ok(Grade {
            metric,
            score: estimate.value,
            lower_bound: estimate.lower,
            documents,
            tier: tier(metric, estimate.lower, chance, documents),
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

    fn planted(
        &self,
        signal: &Signal,
        plants: &[Plant],
        sign: f64,
        metric: Metric,
        texts: &mut PlantedTexts,
    ) -> anyhow::Result<(Estimate, usize, f64)> {
        // The lowest over its plants: a signal that finds a stranger's paragraph
        // and misses a tangent has not been shown to find tangents.
        let mut worst: Option<(Estimate, usize, f64)> = None;
        for plant in plants {
            let mut ranked: Vec<Vec<(f64, bool)>> = Vec::new();
            for document in texts.of(*plant, self.hosts, self.dependencies, self.cancel)? {
                let scores =
                    self.scores(signal, &document.document, &document.brief, &document.host)?;
                // A planted unit the signal has no score for is one it missed.
                let found = scores.iter().any(|s| s.unit == document.unit);
                let mut units: Vec<(f64, bool)> = scores
                    .iter()
                    .map(|s| (sign * s.score, s.unit == document.unit))
                    .collect();
                if !found {
                    units.push((f64::MIN, true));
                }
                ranked.push(units);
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
        signal: &Signal,
        plant: Plant,
        texts: &mut PlantedTexts,
    ) -> anyhow::Result<Vec<(f64, bool)>> {
        let mut items = Vec::new();
        for essay in self.hosts {
            let brief = brief_of(essay);
            if !signal.applies(self.dependencies, &brief) {
                continue;
            }
            let scores = self.scores(signal, &parse(&essay.text()), &brief, &essay.id)?;
            items.extend(scores.iter().map(|s| (s.score, false)));
        }
        for flawed in texts.of(plant, self.hosts, self.dependencies, self.cancel)? {
            let scores = self.scores(signal, &flawed.document, &flawed.brief, &flawed.host)?;
            items.extend(scores.iter().map(|s| (s.score, true)));
        }
        Ok(items)
    }

    /// A short piece that announces something and delivers all of it, or only
    /// the first.
    fn promises(&self, signal: &Signal, items: &mut Vec<(f64, bool)>) -> anyhow::Result<()> {
        for essay in &self.sets.essays {
            for enumeration in &essay.enumerations {
                for all in [true, false] {
                    let given = if all { enumeration.items.len() } else { 1 };
                    let text = [
                        essay.paragraphs[0].clone(),
                        format!(
                            "{} {}",
                            enumeration.promise,
                            enumeration.items[..given].join(" ")
                        ),
                        essay.paragraphs[essay.paragraphs.len() - 2].clone(),
                        essay.paragraphs[essay.paragraphs.len() - 1].clone(),
                    ]
                    .join("\n\n");
                    let scores =
                        self.scores(signal, &parse(&text), &Brief::default(), "promise")?;
                    let best = scores.iter().map(|s| s.score).fold(0.0, f64::max);
                    items.push((best, all));
                }
            }
        }
        Ok(())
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

    fn labelled(&self, signal: &Signal, set: LabelledSet) -> anyhow::Result<Vec<(f64, bool)>> {
        let highest = |scores: &[Scored]| scores.iter().map(|s| s.score).reduce(f64::max);
        let mut items = Vec::new();
        match set {
            LabelledSet::References => {
                for item in &self.sets.references {
                    let document = parse(&item.text);
                    let scores = self.scores(signal, &document, &Brief::default(), "item")?;
                    // A pronoun the signal found no rivals for is one it calls
                    // clear.
                    items.push((highest(&scores).unwrap_or(f64::MIN), item.ambiguous));
                }
            }
            LabelledSet::Audiences => {
                for item in &self.sets.explanations {
                    let document = parse(&item.text);
                    let scores = self.scores(signal, &document, &Brief::default(), "item")?;
                    if let Some(score) = highest(&scores) {
                        items.push((score, item.audience == "expert"));
                    }
                }
            }
            LabelledSet::Notes => {
                for essay in &self.sets.essays {
                    let used = essay.notes.len();
                    let brief = Brief {
                        notes: essay
                            .notes
                            .iter()
                            .map(|n| n.text.clone())
                            .chain(essay.unused_notes.iter().cloned())
                            .collect(),
                        ..brief_of(essay)
                    };
                    for scored in self.scores(signal, &parse(&essay.text()), &brief, &essay.id)? {
                        if let Unit::Note(index) = scored.unit {
                            items.push((scored.score, index >= used));
                        }
                    }
                }
            }
            LabelledSet::Coverage => self.coverage(&mut items)?,
            LabelledSet::Promises => self.promises(signal, &mut items)?,
            LabelledSet::Claims => self.claims(&mut items)?,
            LabelledSet::Sections | LabelledSet::ThesisStatements => {
                for essay in &self.sets.essays {
                    let document = parse(&essay.text());
                    for scored in self.scores(signal, &document, &brief_of(essay), &essay.id)? {
                        if let Unit::Paragraph(index) = scored.unit {
                            let label = match set {
                                LabelledSet::Sections => essay.sections.contains(&index),
                                _ => essay.thesis_paragraph == index,
                            };
                            items.push((scored.score, label));
                        }
                    }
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
        let brief = Brief::default();
        for signal in registry().filter(|s| s.applies(self.dependencies, &brief)) {
            let mut values = Vec::new();
            for essay in writer {
                let document = parse(&essay.text());
                values.extend(
                    self.scores(signal, &document, &brief, &essay.id)?
                        .iter()
                        .map(|s| s.score),
                );
            }
            if let Some(usual) = mean_and_spread(&values) {
                baseline.signals.insert(signal.id.to_string(), usual);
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
        assert!(found.documents >= 40);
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
