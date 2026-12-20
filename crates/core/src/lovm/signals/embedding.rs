//! Signals from an embedder: what is near what.

use super::super::planters::Plant;
use super::super::reference::LabelledSet;
use super::super::types::{Cadence, EventKind, SignalUnit};
use super::{Near, Need, Pass, Scored, Signal, Source, Trial, Unit, ALWAYS};

pub(super) const SIGNALS: &[Signal] = &[
    Signal {
        id: "flow",
        claim: "The step into or out of this paragraph is rough",
        unit: SignalUnit::Paragraph,
        cadence: Cadence::Pause,
        needs: &[Need::Embedder],
        source: Source::Embedder,
        event: Some(EventKind::FlowBreak),
        floor: ALWAYS,
        trial: Trial::Planted(&[Plant::Unrelated, Plant::Tangent]),
        compute: flow,
    },
    Signal {
        id: "thesis_drift",
        claim: "This paragraph is far from the thesis",
        unit: SignalUnit::Paragraph,
        cadence: Cadence::Pause,
        needs: &[Need::Embedder, Need::Thesis],
        source: Source::Embedder,
        event: Some(EventKind::ThesisDrift),
        floor: ALWAYS,
        trial: Trial::Planted(&[Plant::Unrelated, Plant::Tangent]),
        compute: thesis_drift,
    },
    Signal {
        id: "redundancy",
        claim: "This paragraph repeats an earlier one",
        unit: SignalUnit::Pair,
        cadence: Cadence::Pause,
        needs: &[Need::Embedder],
        source: Source::Embedder,
        event: Some(EventKind::Redundancy),
        floor: ALWAYS,
        trial: Trial::Planted(&[Plant::Paraphrase]),
        compute: redundancy,
    },
    Signal {
        id: "filler",
        claim: "This sentence restates the one before it",
        unit: SignalUnit::Sentence,
        cadence: Cadence::Pause,
        needs: &[Need::Embedder],
        source: Source::Embedder,
        event: Some(EventKind::Filler),
        floor: ALWAYS,
        trial: Trial::Planted(&[Plant::Restatement]),
        compute: filler,
    },
    Signal {
        id: "coverage.note",
        claim: "Nothing in the draft uses this note",
        unit: SignalUnit::Document,
        cadence: Cadence::Pause,
        needs: &[Need::Embedder, Need::Notes],
        source: Source::Embedder,
        event: Some(EventKind::UnusedNote),
        floor: ALWAYS,
        trial: Trial::Labelled(LabelledSet::Notes),
        compute: unused_notes,
    },
    Signal {
        id: "coverage.outline",
        claim: "Nothing in the draft covers this outline point",
        unit: SignalUnit::Document,
        cadence: Cadence::Pause,
        needs: &[Need::Embedder, Need::Outline],
        source: Source::Embedder,
        event: Some(EventKind::MissedOutline),
        floor: ALWAYS,
        trial: Trial::Labelled(LabelledSet::Notes),
        compute: missed_outline,
    },
    Signal {
        id: "coverage.claim",
        claim: "Nothing in the library or the notes is near this sentence",
        unit: SignalUnit::Sentence,
        cadence: Cadence::Pause,
        needs: &[Need::Embedder, Need::Library],
        source: Source::Embedder,
        event: Some(EventKind::UncoveredClaim),
        floor: ALWAYS,
        trial: Trial::Labelled(LabelledSet::Coverage),
        compute: uncovered_claims,
    },
    Signal {
        id: "voice",
        claim: "This paragraph does not sound like the rest",
        unit: SignalUnit::Paragraph,
        cadence: Cadence::Pause,
        needs: &[Need::StyleEmbedder],
        source: Source::StyleEmbedder,
        event: Some(EventKind::VoiceShift),
        floor: ALWAYS,
        trial: Trial::Planted(&[Plant::Register]),
        compute: voice,
    },
    Signal {
        id: "ending.topic",
        claim: "The conclusion does not come back to the opening",
        unit: SignalUnit::Document,
        cadence: Cadence::Pause,
        needs: &[Need::Embedder],
        source: Source::Embedder,
        event: Some(EventKind::EndingOffTopic),
        floor: ALWAYS,
        trial: Trial::Contrast(Plant::UnrelatedEnding),
        compute: ending_topic,
    },
    Signal {
        id: "structure",
        claim: "A new section starts at this paragraph",
        unit: SignalUnit::Paragraph,
        cadence: Cadence::Pause,
        needs: &[Need::Embedder],
        source: Source::Embedder,
        event: None,
        floor: ALWAYS,
        trial: Trial::Labelled(LabelledSet::Sections),
        compute: structure,
    },
];

pub fn cosine(left: &[f32], right: &[f32]) -> f64 {
    let dot: f64 = left.iter().zip(right).map(|(a, b)| f64::from(a * b)).sum();
    let norm = |v: &[f32]| v.iter().map(|x| f64::from(x * x)).sum::<f64>().sqrt();
    let length = norm(left) * norm(right);
    if length == 0.0 {
        0.0
    } else {
        dot / length
    }
}

fn mean_of(vectors: &[&Vec<f32>]) -> Vec<f32> {
    let Some(first) = vectors.first() else {
        return Vec::new();
    };
    let mut mean = vec![0.0f32; first.len()];
    for vector in vectors {
        for (total, value) in mean.iter_mut().zip(vector.iter()) {
            *total += value / vectors.len() as f32;
        }
    }
    mean
}

/// Vectors less what they all share. A draft's paragraphs are about one subject
/// and sit close together; how they differ is what tells one from another.
fn centred(vectors: &[Vec<f32>]) -> Vec<Vec<f32>> {
    let mean = mean_of(&vectors.iter().collect::<Vec<_>>());
    vectors
        .iter()
        .map(|v| v.iter().zip(&mean).map(|(a, b)| a - b).collect())
        .collect()
}

fn paragraphs(pass: &Pass<'_>) -> anyhow::Result<Vec<Vec<f32>>> {
    let texts: Vec<&str> = pass
        .document
        .paragraphs
        .iter()
        .map(|p| p.text.as_str())
        .collect();
    pass.embed_with_main(&texts)
}

fn flow(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let vectors = paragraphs(pass)?;
    if vectors.len() < 3 {
        return Ok(Vec::new());
    }
    Ok((0..vectors.len())
        .map(|i| {
            let before = i.checked_sub(1).map(|b| cosine(&vectors[b], &vectors[i]));
            let after = vectors.get(i + 1).map(|a| cosine(&vectors[i], a));
            let near = [before, after].into_iter().flatten();
            let count = near.clone().count() as f64;
            Scored::new(Unit::Paragraph(i), -near.sum::<f64>() / count)
        })
        .collect())
}

fn thesis_drift(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let vectors = paragraphs(pass)?;
    let thesis = pass.embed_with_main(&[pass.brief.thesis.trim()])?;
    Ok(vectors
        .iter()
        .enumerate()
        .map(|(i, vector)| Scored::new(Unit::Paragraph(i), -cosine(vector, &thesis[0])))
        .collect())
}

/// For each paragraph the nearest earlier one that is not its neighbour: the
/// next paragraph picks up the last one's words by design.
fn redundancy(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let vectors = centred(&paragraphs(pass)?);
    Ok((2..vectors.len())
        .filter_map(|i| {
            (0..i - 1)
                .map(|j| (cosine(&vectors[i], &vectors[j]), j))
                .max_by(|a, b| a.0.total_cmp(&b.0))
                .map(|(near, j)| {
                    Scored::new(Unit::Paragraph(i), near).related(pass.document.paragraphs[j].span)
                })
        })
        .collect())
}

fn filler(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let document = pass.document;
    let texts: Vec<&str> = document.sentences.iter().map(|s| s.text.as_str()).collect();
    let vectors = centred(&pass.embed_with_main(&texts)?);
    Ok((1..vectors.len())
        .filter(|&i| document.sentences[i].paragraph == document.sentences[i - 1].paragraph)
        .map(|i| {
            Scored::new(Unit::Sentence(i), cosine(&vectors[i], &vectors[i - 1]))
                .related(document.sentences[i - 1].span)
        })
        .collect())
}

fn unused_items(
    pass: &Pass<'_>,
    items: &[String],
    unit: fn(usize) -> Unit,
) -> anyhow::Result<Vec<Scored>> {
    let sentences: Vec<&str> = pass
        .document
        .sentences
        .iter()
        .map(|s| s.text.as_str())
        .collect();
    if sentences.is_empty() {
        return Ok(Vec::new());
    }
    let kept: Vec<(usize, &str)> = items
        .iter()
        .enumerate()
        .map(|(i, item)| (i, item.trim()))
        .filter(|(_, item)| !item.is_empty())
        .collect();
    if kept.is_empty() {
        return Ok(Vec::new());
    }
    let vectors = pass.embed_with_main(&sentences)?;
    let embedded = pass.embed_with_main(&kept.iter().map(|(_, n)| *n).collect::<Vec<_>>())?;
    Ok(kept
        .iter()
        .zip(&embedded)
        .map(|((index, text), item_vec)| {
            let nearest = vectors
                .iter()
                .map(|v| cosine(v, item_vec))
                .fold(f64::MIN, f64::max);
            Scored::new(unit(*index), -nearest).detail(*text)
        })
        .collect())
}

fn unused_notes(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    unused_items(pass, &pass.brief.notes, Unit::Note)
}

fn missed_outline(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    unused_items(pass, &pass.brief.outline, Unit::Outline)
}

/// How far each vector is from anything the writer has: the library's nearest
/// passage or the nearest note. `None` where there is nothing to compare with.
pub fn claim_coverage(
    vectors: &[Vec<f32>],
    library: &[Vec<Near>],
    notes: &[Vec<f32>],
) -> Vec<Option<f64>> {
    vectors
        .iter()
        .zip(library)
        .map(|(vector, near)| {
            notes
                .iter()
                .map(|note| cosine(vector, note))
                .chain(near.iter().map(|near| f64::from(near.similarity)))
                .reduce(f64::max)
                .map(|nearest| -nearest)
        })
        .collect()
}

fn uncovered_claims(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let texts: Vec<&str> = pass
        .document
        .sentences
        .iter()
        .map(|s| s.text.as_str())
        .collect();
    let vectors = pass.embed_with_main(&texts)?;
    let library = pass
        .dependencies
        .library
        .as_ref()
        .ok_or_else(|| anyhow::anyhow!("No library is attached"))?
        .nearest(&vectors)?;
    anyhow::ensure!(
        library.len() == vectors.len(),
        "The library did not answer for every sentence"
    );
    let notes: Vec<&str> = pass
        .brief
        .notes
        .iter()
        .map(|n| n.trim())
        .filter(|n| !n.is_empty())
        .collect();
    let notes = pass.embed_with_main(&notes)?;
    Ok(claim_coverage(&vectors, &library, &notes)
        .into_iter()
        .enumerate()
        .filter_map(|(i, score)| score.map(|s| Scored::new(Unit::Sentence(i), s)))
        .collect())
}

fn voice(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let style = pass
        .dependencies
        .style
        .as_deref()
        .ok_or_else(|| anyhow::anyhow!("No style embedder is attached"))?;
    let texts: Vec<&str> = pass
        .document
        .paragraphs
        .iter()
        .map(|p| p.text.as_str())
        .collect();
    let vectors = pass.embed(style, &texts)?;
    if vectors.len() < 3 {
        return Ok(Vec::new());
    }
    Ok((0..vectors.len())
        .map(|i| {
            let others: Vec<&Vec<f32>> = vectors
                .iter()
                .enumerate()
                .filter(|(j, _)| *j != i)
                .map(|(_, v)| v)
                .collect();
            Scored::new(Unit::Paragraph(i), -cosine(&vectors[i], &mean_of(&others)))
        })
        .collect())
}

fn ending_topic(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let last = pass.document.paragraphs.len().saturating_sub(1);
    if !pass.document.is_conclusion(last) {
        return Ok(Vec::new());
    }
    let vectors = paragraphs(pass)?;
    // Against how near the body comes to the opening: some pieces open on an
    // anecdote that nothing in them resembles.
    let body = vectors[1..last]
        .iter()
        .map(|v| cosine(v, &vectors[0]))
        .sum::<f64>()
        / (last - 1) as f64;
    Ok(vec![Scored::new(
        Unit::Paragraph(last),
        body - cosine(&vectors[last], &vectors[0]),
    )])
}

/// How much less the paragraphs either side of a break have to do with each
/// other than they do with their own side.
fn structure(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    const REACH: usize = 2;
    let vectors = centred(&paragraphs(pass)?);
    Ok((1..vectors.len())
        .map(|i| {
            let before: Vec<&Vec<f32>> = vectors[i.saturating_sub(REACH)..i].iter().collect();
            let after: Vec<&Vec<f32>> = vectors[i..(i + REACH).min(vectors.len())].iter().collect();
            Scored::new(
                Unit::Paragraph(i),
                -cosine(&mean_of(&before), &mean_of(&after)),
            )
        })
        .collect())
}
