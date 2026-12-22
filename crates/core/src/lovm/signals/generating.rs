//! The one judgement a generator is asked for.

use super::super::planters::Plant;
use super::super::segment::content_key;
use super::super::types::{Cadence, EventKind, SignalUnit};
use super::{Need, Pass, Scored, Signal, Source, Trial, Unit};
use crate::generate::tasks::draft_review::{check_stance, Stance};

pub(super) const SIGNALS: &[Signal] = &[
    Signal {
        id: "ending.stance",
        claim: "The conclusion does not stand by the thesis",
        unit: SignalUnit::Document,
        cadence: Cadence::Idle,
        needs: &[Need::Generator, Need::Thesis],
        source: Source::Generator,
        event: Some(EventKind::EndingDisagrees),
        floor: 0.5,
        trial: Trial::Contrast(Plant::OppositeEnding),
        compute: stance,
    },
];

fn stance(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let last = pass.document.paragraphs.len().saturating_sub(1);
    if !pass.document.is_conclusion(last) {
        return Ok(Vec::new());
    }
    let generator = pass
        .dependencies
        .generator
        .as_deref()
        .ok_or_else(|| anyhow::anyhow!("No generator is attached"))?;
    let conclusion = &pass.document.paragraphs[last];
    let thesis = pass.brief.thesis.trim();
    let key = format!(
        "stance:{}:{}:{}",
        generator.model_id(),
        content_key(thesis),
        conclusion.key
    );
    let score = pass.number(key, || {
        Ok(match check_stance(generator, thesis, &conclusion.text)? {
            Stance::Disagrees => 1.0,
            Stance::Agrees | Stance::Unrelated => 0.0,
        })
    })?;
    Ok(vec![Scored::new(Unit::Paragraph(last), score)])
}
