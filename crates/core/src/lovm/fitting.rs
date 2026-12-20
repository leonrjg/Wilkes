//! Fitting what the state signals read: directions and probes for each concept,
//! and the dictionary features bound to it. Stored per reader identity, so a
//! change of model, revision or precision starts over.

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use super::reference::{ReferenceSets, StatementKind};
use super::signals::{Concept, Fitted};
use crate::read::dictionaries::Dictionary;
use crate::read::engines::dispatch::readers_dir;
use crate::read::store::{read_json, write_json};
use crate::read::{
    unexpected, BoundFeatures, LabelledSpan, LinearReadout, ReadOperation, ReadResult, Reader,
    ReaderIdentity, ReadoutKind, SpannedText,
};
use crate::worker::manager::WorkerPaths;

/// Dictionary features a concept is bound to at most.
const FEATURES: usize = 8;

/// An item a concept was not fitted on, and how it scored.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct HeldOut {
    pub score: f64,
    pub label: bool,
    /// For a statement, which kind: doubt is graded on each by itself.
    #[serde(default)]
    pub kind: Option<StatementKind>,
}

/// How well a fitted concept did on items it was not fitted on.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Evidence {
    pub held_out: Vec<HeldOut>,
    /// The same for the concept's control set, when it has one.
    pub control: Option<Vec<(f64, bool)>>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct StoredReadout {
    pub kind: ReadoutKind,
    pub readout: LinearReadout,
    pub layer_scores: Vec<(usize, f64)>,
    pub evidence: Evidence,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct StoredBinding {
    pub layer: usize,
    pub features: Vec<(usize, f64)>,
    pub evidence: Evidence,
}

/// Everything fitted on one reader, by concept id.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct FittedStore {
    pub reference_version: u32,
    pub readouts: BTreeMap<String, StoredReadout>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct BindingStore {
    pub reference_version: u32,
    pub bindings: BTreeMap<String, StoredBinding>,
}

fn readouts_path(paths: &WorkerPaths, reader: &ReaderIdentity) -> PathBuf {
    readers_dir(&paths.data_dir)
        .join(reader.id())
        .join("readouts.json")
}

fn bindings_path(paths: &WorkerPaths, reader: &ReaderIdentity, dictionary: &str) -> PathBuf {
    readers_dir(&paths.data_dir)
        .join(reader.id())
        .join(format!("bindings-{dictionary}.json"))
}

/// What is stored for `reader`, when it was fitted on this version of the sets.
pub fn load_readouts(
    paths: &WorkerPaths,
    reader: &ReaderIdentity,
    version: u32,
) -> anyhow::Result<FittedStore> {
    let stored: Option<FittedStore> = read_json(&readouts_path(paths, reader))?;
    Ok(stored
        .filter(|s| s.reference_version == version)
        .unwrap_or_else(|| FittedStore {
            reference_version: version,
            ..FittedStore::default()
        }))
}

pub fn load_bindings(
    paths: &WorkerPaths,
    reader: &ReaderIdentity,
    dictionary: &str,
    version: u32,
) -> anyhow::Result<BindingStore> {
    let stored: Option<BindingStore> = read_json(&bindings_path(paths, reader, dictionary))?;
    Ok(stored
        .filter(|s| s.reference_version == version)
        .unwrap_or_else(|| BindingStore {
            reference_version: version,
            ..BindingStore::default()
        }))
}

/// What the signals use of both stores.
pub fn fitted(readouts: &FittedStore, bindings: Option<(&Dictionary, &BindingStore)>) -> Fitted {
    let mut fitted = Fitted::default();
    for concept in Concept::ALL {
        if let Some(stored) = readouts.readouts.get(concept.id()) {
            fitted.readouts.insert(concept, stored.readout.clone());
        }
        if let Some((dictionary, stored)) = bindings {
            if let Some(binding) = stored.bindings.get(concept.id()) {
                fitted.bindings.insert(
                    concept,
                    BoundFeatures {
                        dictionary: dictionary.files(),
                        layer: binding.layer,
                        features: binding.features.clone(),
                    },
                );
            }
        }
    }
    fitted
}

/// The fitting set of a concept and how it is read out: a direction where the
/// set is contrast pairs, a probe where its items are labelled.
fn fitting_set(
    sets: &ReferenceSets,
    concept: Concept,
) -> anyhow::Result<(ReadoutKind, Vec<LabelledSpan>)> {
    Ok(match concept {
        Concept::UnfamiliarTerm => (ReadoutKind::Probe, sets.term_items()?),
        Concept::Doubt => (ReadoutKind::Probe, sets.statement_items()),
        Concept::Tone(axis) => (ReadoutKind::Direction, sets.contrast_items(axis)),
    })
}

/// The worker's held-out scores with what each item is.
fn held_out(
    sets: &ReferenceSets,
    concept: Concept,
    labels: &[bool],
    scores: &[(usize, f64)],
) -> anyhow::Result<Vec<HeldOut>> {
    scores
        .iter()
        .map(|&(item, score)| {
            let label = *labels.get(item).ok_or_else(|| {
                anyhow::anyhow!("The worker scored item {item} of {}", labels.len())
            })?;
            Ok(HeldOut {
                score,
                label,
                // The items are the statements, in their order.
                kind: (concept == Concept::Doubt).then(|| sets.statements[item].kind),
            })
        })
        .collect()
}

/// Score the concept's control set with what was just fitted.
fn control_scores(
    reader: &dyn Reader,
    sets: &ReferenceSets,
    concept: Concept,
    readout: Option<LinearReadout>,
    binding: Option<BoundFeatures>,
    cancel: &CancellationToken,
) -> anyhow::Result<Option<Vec<(f64, bool)>>> {
    let Concept::Tone(axis) = concept else {
        return Ok(None);
    };
    let Some(control) = sets.control(axis) else {
        return Ok(None);
    };
    let items = control
        .items
        .iter()
        .map(|item| SpannedText {
            text: item.text.clone(),
            spans: vec![(0, item.text.chars().count())],
        })
        .collect();
    let measured = reader.measure(
        items,
        readout.into_iter().collect(),
        binding.into_iter().collect(),
        cancel,
    )?;
    Ok(Some(
        measured
            .iter()
            .zip(&control.items)
            .map(|(spans, item)| (spans[0][0], item.positive))
            .collect(),
    ))
}

/// The layers a readout is tried at: every third, from the first quarter on.
/// The earliest layers still hold spelling rather than meaning.
fn candidate_layers(count: usize) -> Vec<usize> {
    (count / 4..count).step_by(3).collect()
}

/// Fit the concept on `reader` and store it.
pub fn fit_readout(
    reader: &dyn Reader,
    paths: &WorkerPaths,
    sets: &ReferenceSets,
    concept: Concept,
    cancel: &CancellationToken,
) -> anyhow::Result<()> {
    let (kind, items) = fitting_set(sets, concept)?;
    let labels: Vec<bool> = items.iter().map(|item| item.label).collect();
    let found = match reader.perform(
        ReadOperation::FitReadout {
            probe: kind,
            items,
            layers: candidate_layers(reader.report().layers),
        },
        cancel,
    )? {
        ReadResult::Readout(found) => found,
        other => return Err(unexpected(&other)),
    };
    let control = control_scores(
        reader,
        sets,
        concept,
        Some(found.readout.clone()),
        None,
        cancel,
    )?;
    let identity = reader.identity();
    let mut store = load_readouts(paths, &identity, sets.version)?;
    store.readouts.insert(
        concept.id().to_string(),
        StoredReadout {
            kind,
            readout: found.readout,
            layer_scores: found.layer_scores,
            evidence: Evidence {
                held_out: held_out(sets, concept, &labels, &found.held_out_scores)?,
                control,
            },
        },
    );
    write_json(&readouts_path(paths, &identity), &store)
}

/// Find the dictionary features that separate the concept, and store them.
pub fn fit_binding(
    reader: &dyn Reader,
    paths: &WorkerPaths,
    sets: &ReferenceSets,
    dictionary: &Dictionary,
    concept: Concept,
    cancel: &CancellationToken,
) -> anyhow::Result<()> {
    let (_, items) = fitting_set(sets, concept)?;
    let labels: Vec<bool> = items.iter().map(|item| item.label).collect();
    let found = match reader.perform(
        ReadOperation::FitFeatures {
            dictionary: dictionary.files(),
            items,
            layers: dictionary.layers.to_vec(),
            count: FEATURES,
        },
        cancel,
    )? {
        ReadResult::Features(found) => found,
        other => return Err(unexpected(&other)),
    };
    let binding = BoundFeatures {
        dictionary: dictionary.files(),
        layer: found.layer,
        features: found.features.clone(),
    };
    let control = control_scores(reader, sets, concept, None, Some(binding), cancel)?;
    let identity = reader.identity();
    let mut store = load_bindings(paths, &identity, dictionary.id, sets.version)?;
    store.bindings.insert(
        concept.id().to_string(),
        StoredBinding {
            layer: found.layer,
            features: found.features,
            evidence: Evidence {
                held_out: held_out(sets, concept, &labels, &found.held_out_scores)?,
                control,
            },
        },
    );
    write_json(&bindings_path(paths, &identity, dictionary.id), &store)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layers_are_tried_from_the_first_quarter_on() {
        assert_eq!(candidate_layers(24), [6, 9, 12, 15, 18, 21]);
        assert!(candidate_layers(4).iter().all(|l| *l < 4));
    }

    #[test]
    fn a_held_out_statement_keeps_its_label_and_kind() {
        let sets = super::super::reference::sets();
        let (_, items) = fitting_set(sets, Concept::Doubt).unwrap();
        let labels: Vec<bool> = items.iter().map(|i| i.label).collect();
        let found = held_out(sets, Concept::Doubt, &labels, &[(1, 0.5), (40, -0.5)]).unwrap();
        for (found, item) in found.iter().zip([1, 40]) {
            assert_eq!(found.label, !sets.statements[item].is_true);
            assert_eq!(found.kind, Some(sets.statements[item].kind));
        }
        assert!(held_out(sets, Concept::Doubt, &labels, &[(labels.len(), 0.0)]).is_err());
    }

    #[test]
    fn every_concept_has_a_fitting_set_with_both_classes() {
        let sets = super::super::reference::sets();
        for concept in Concept::ALL {
            let (_, items) = fitting_set(sets, concept).unwrap();
            assert!(items.iter().any(|i| i.label) && items.iter().any(|i| !i.label));
        }
    }
}
