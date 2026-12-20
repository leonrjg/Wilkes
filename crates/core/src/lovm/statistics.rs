//! Scores with honest error bars, and the tier each one earns.

use super::types::{Metric, Tier};

/// Two-sided 95%.
const Z: f64 = 1.959_964;

/// Resamples behind an AUC's interval.
const RESAMPLES: usize = 1000;

/// Planted documents, or labelled items, a score has to rest on before it sets
/// a tier. No more than the held-out items of a tone, the smallest set there is.
pub const MIN_DOCUMENTS: usize = 24;

/// Documents of one planted flaw after which a signal may be given up on. It
/// then has no tier, however many it was tried on.
const TRIED: usize = 12;

/// The share of them, as one in so many, a signal may have ranked the planted
/// unit first and still be given up on. Looked at after every essay, one that
/// is right two times in five on a flaw does worse than this once in fifty,
/// one right three times in ten once in eleven.
const HOPELESS: usize = 12;

/// Whether a signal that ranked the planted unit of one flaw first in `hits`
/// of `documents` is not worth trying on more of them.
pub fn is_hopeless(hits: usize, documents: usize) -> bool {
    documents >= TRIED && hits * HOPELESS <= documents
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Estimate {
    pub value: f64,
    /// Lower end of the 95% interval, which is what a tier is read from.
    pub lower: f64,
}

/// A share of successes, with Wilson's interval: the usual one claims certainty
/// at 100%, which is where the best signals sit.
pub fn share(hits: usize, total: usize) -> Option<Estimate> {
    if total == 0 {
        return None;
    }
    let (n, p) = (total as f64, hits as f64 / total as f64);
    let centre = p + Z * Z / (2.0 * n);
    let margin = Z * (p * (1.0 - p) / n + Z * Z / (4.0 * n * n)).sqrt();
    Some(Estimate {
        value: p,
        lower: ((centre - margin) / (1.0 + Z * Z / n)).max(0.0),
    })
}

/// The chance that a positive outscores a negative, ties counting half.
pub fn auc(scored: &[(f64, bool)]) -> Option<f64> {
    let positives = scored.iter().filter(|(_, label)| *label).count();
    let negatives = scored.len() - positives;
    if positives == 0 || negatives == 0 {
        return None;
    }
    let mut sorted: Vec<&(f64, bool)> = scored.iter().collect();
    sorted.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut ranks = 0.0;
    let mut start = 0;
    while start < sorted.len() {
        let mut end = start;
        while end < sorted.len() && sorted[end].0 == sorted[start].0 {
            end += 1;
        }
        // Ranks are 1-based; tied scores share the middle one.
        let shared = (start + 1 + end) as f64 / 2.0;
        ranks += shared * sorted[start..end].iter().filter(|(_, l)| *l).count() as f64;
        start = end;
    }
    let p = positives as f64;
    Some((ranks - p * (p + 1.0) / 2.0) / (p * negatives as f64))
}

/// SplitMix64. Its own generator so that a validation run twice over the same
/// scores gives the same tiers, on any platform and any version of a library.
struct Random(u64);

impl Random {
    fn below(&mut self, limit: usize) -> usize {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        ((z ^ (z >> 31)) % limit as u64) as usize
    }
}

/// The mean of per-document values with a percentile bootstrap over documents.
fn bootstrap_mean(values: &[f64]) -> Option<Estimate> {
    if values.is_empty() {
        return None;
    }
    let mean = |v: &mut dyn Iterator<Item = f64>| v.sum::<f64>() / values.len() as f64;
    let mut random = Random(values.len() as u64);
    let mut means: Vec<f64> = (0..RESAMPLES)
        .map(|_| mean(&mut (0..values.len()).map(|_| values[random.below(values.len())])))
        .collect();
    means.sort_by(f64::total_cmp);
    Some(Estimate {
        value: mean(&mut values.iter().copied()),
        lower: means[RESAMPLES / 40],
    })
}

/// How well a signal ranks the planted unit within each document.
///
/// Documents are resampled, not units: a document's units share its author and
/// its subject, and counting each as evidence would make forty documents look
/// like thousands.
pub fn within_documents(documents: &[Vec<(f64, bool)>]) -> Option<Estimate> {
    let values: Vec<f64> = documents.iter().filter_map(|d| auc(d)).collect();
    bootstrap_mean(&values)
}

/// An AUC over independent items, with a stratified bootstrap.
pub fn pooled(items: &[(f64, bool)]) -> Option<Estimate> {
    let value = auc(items)?;
    let of = |wanted: bool| -> Vec<(f64, bool)> {
        items.iter().copied().filter(|(_, label)| *label == wanted).collect()
    };
    let (positive, negative) = (of(true), of(false));
    let mut random = Random(items.len() as u64);
    let mut resampled: Vec<f64> = (0..RESAMPLES)
        .filter_map(|_| {
            let draw: Vec<(f64, bool)> = (0..positive.len())
                .map(|_| positive[random.below(positive.len())])
                .collect::<Vec<_>>()
                .into_iter()
                .chain((0..negative.len()).map(|_| negative[random.below(negative.len())]))
                .collect();
            auc(&draw)
        })
        .collect();
    resampled.sort_by(f64::total_cmp);
    Some(Estimate {
        value,
        lower: resampled[resampled.len() / 40],
    })
}

/// The tier a lower bound earns. `chance` is what ranking the planted unit
/// first by luck would score, which depends on how many units there are.
pub fn tier(metric: Metric, lower: f64, chance: f64, documents: usize) -> Tier {
    if documents < MIN_DOCUMENTS {
        return Tier::Uninformative;
    }
    let (established, tentative, corroborating) = match metric {
        Metric::RankedFirst => (0.90, 0.60, chance),
        Metric::Auc => (0.95, 0.80, 0.65),
    };
    if lower >= established {
        Tier::Established
    } else if lower >= tentative {
        Tier::Tentative
    } else if lower > corroborating || (metric == Metric::Auc && lower >= corroborating) {
        Tier::Corroborating
    } else {
        Tier::Uninformative
    }
}

/// The value `share` of `values` lie at or below.
pub fn quantile(values: &[f64], share: f64) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    let mut sorted = values.to_vec();
    sorted.sort_by(f64::total_cmp);
    let at = ((sorted.len() - 1) as f64 * share).ceil() as usize;
    sorted.get(at).copied()
}

pub fn mean_and_spread(values: &[f64]) -> Option<(f64, f64)> {
    if values.len() < 2 {
        return None;
    }
    let mean = values.iter().sum::<f64>() / values.len() as f64;
    let variance =
        values.iter().map(|v| (v - mean).powi(2)).sum::<f64>() / (values.len() - 1) as f64;
    Some((mean, variance.sqrt()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_auc_is_the_chance_of_the_right_order() {
        let items = |labels: &[(f64, bool)]| auc(labels).unwrap();
        assert_eq!(items(&[(1.0, false), (2.0, true)]), 1.0);
        assert_eq!(items(&[(2.0, false), (1.0, true)]), 0.0);
        assert_eq!(items(&[(1.0, false), (1.0, true)]), 0.5);
        assert_eq!(
            items(&[(1.0, false), (2.0, true), (3.0, false), (4.0, true)]),
            0.75
        );
        assert_eq!(auc(&[(1.0, true)]), None);
    }

    #[test]
    fn a_perfect_share_is_not_a_certain_one() {
        let perfect = share(40, 40).unwrap();
        assert_eq!(perfect.value, 1.0);
        assert!((0.90..0.93).contains(&perfect.lower), "{perfect:?}");
        assert!(share(30, 30).unwrap().lower < 0.90);
        assert_eq!(share(0, 0), None);
        assert_eq!(share(0, 40).unwrap().lower, 0.0);
    }

    #[test]
    fn a_signal_is_given_up_on_only_after_enough_misses() {
        assert!(!is_hopeless(0, TRIED - 1));
        assert!(is_hopeless(1, TRIED));
        assert!(!is_hopeless(2, TRIED));
        // The share, not the count: more documents allow more hits.
        assert!(is_hopeless(2, 2 * HOPELESS));
        assert!(!is_hopeless(2, 2 * HOPELESS - 1));
    }

    #[test]
    fn a_lower_bound_tightens_with_more_documents_and_repeats_exactly() {
        let document = |good: bool| {
            vec![(if good { 2.0 } else { 0.5 }, true), (1.0, false), (0.7, false)]
        };
        let many = |n: usize| -> Vec<_> { (0..n).map(|i| document(i % 10 != 0)).collect() };
        let (few, more) = (
            within_documents(&many(30)).unwrap(),
            within_documents(&many(300)).unwrap(),
        );
        assert!(few.lower < more.lower && more.lower < more.value);
        assert_eq!(within_documents(&many(30)), within_documents(&many(30)));
    }

    #[test]
    fn tiers_follow_the_table_and_need_enough_documents() {
        use Metric::{Auc, RankedFirst};
        assert_eq!(tier(RankedFirst, 0.91, 0.1, 40), Tier::Established);
        assert_eq!(tier(RankedFirst, 0.61, 0.1, 40), Tier::Tentative);
        assert_eq!(tier(RankedFirst, 0.12, 0.1, 40), Tier::Corroborating);
        assert_eq!(tier(RankedFirst, 0.10, 0.1, 40), Tier::Uninformative);
        assert_eq!(tier(Auc, 0.95, 0.0, 40), Tier::Established);
        assert_eq!(tier(Auc, 0.80, 0.0, 40), Tier::Tentative);
        assert_eq!(tier(Auc, 0.65, 0.0, 40), Tier::Corroborating);
        assert_eq!(tier(Auc, 0.64, 0.0, 40), Tier::Uninformative);
        assert_eq!(tier(Auc, 0.99, 0.0, MIN_DOCUMENTS), Tier::Established);
        assert_eq!(tier(Auc, 0.99, 0.0, MIN_DOCUMENTS - 1), Tier::Uninformative);
    }

    #[test]
    fn a_quantile_is_a_value_that_occurred() {
        let values: Vec<f64> = (1..=100).map(f64::from).collect();
        assert_eq!(quantile(&values, 0.98), Some(99.0));
        assert_eq!(quantile(&[3.0], 0.98), Some(3.0));
        assert_eq!(quantile(&[], 0.98), None);
    }
}
