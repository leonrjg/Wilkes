//! Which of several groups of documents to study first.
//!
//! A [`super::decide::Decider`] is shown two groups by their documents' titles
//! and asked which one somebody new to both should begin with. Every two groups
//! are compared, and a group stands before the ones it is mostly picked over.
//! Asked how introductory one group is by itself, the model gave an order that
//! was right far less often.

use super::decide::Asked;

const QUESTION: &str = "Which group should someone new to all of these study first?";
const ANSWERS: [&str; 2] = ["The first group", "The second group"];

/// Titles a group is shown by.
pub const SHOWN: usize = 12;

/// Two groups and what is asked about them.
#[derive(Clone, Debug, PartialEq)]
pub struct Comparison {
    pub first: usize,
    pub second: usize,
    pub asked: Asked,
}

pub fn answers() -> Vec<String> {
    ANSWERS.map(String::from).to_vec()
}

/// Every two of `groups`, each given by the titles of its documents. A group is
/// shown first in about half of its comparisons, as the model leans to a side.
pub fn comparisons(groups: &[Vec<String>]) -> Vec<Comparison> {
    let shown: Vec<String> = groups
        .iter()
        .map(|titles| {
            let lines: Vec<String> = titles.iter().take(SHOWN).map(|t| format!("- {t}")).collect();
            lines.join("\n")
        })
        .collect();
    (0..groups.len())
        .flat_map(|low| (low + 1..groups.len()).map(move |high| (low, high)))
        .map(|(low, high)| {
            let turned = (low + high) % 2 == 0;
            let (first, second) = if turned { (high, low) } else { (low, high) };
            Comparison {
                first,
                second,
                asked: Asked {
                    text: format!(
                        "First group of documents:\n{}\n\nSecond group of documents:\n{}",
                        shown[first], shown[second]
                    ),
                    question: QUESTION.into(),
                },
            }
        })
        .collect()
}

/// The `count` groups in order, by how likely the first of each comparison was
/// to be picked. Groups that are level keep the order they came in.
pub fn order(count: usize, compared: impl IntoIterator<Item = (Comparison, f64)>) -> Vec<usize> {
    let mut picked = vec![0.0; count];
    for (comparison, chance) in compared {
        picked[comparison.first] += chance;
        picked[comparison.second] += 1.0 - chance;
    }
    let mut order: Vec<usize> = (0..count).collect();
    order.sort_by(|&a, &b| picked[b].total_cmp(&picked[a]));
    order
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_two_groups_are_compared_once_and_neither_side_is_favoured() {
        let groups: Vec<Vec<String>> = (0..5).map(|i| vec![format!("title {i}")]).collect();
        let compared = comparisons(&groups);
        assert_eq!(compared.len(), 10);
        for group in 0..5 {
            let first = compared.iter().filter(|c| c.first == group).count();
            assert_eq!(first, 2, "group {group}");
        }
        for c in &compared {
            let (first, second) = c.asked.text.split_once("Second group").unwrap();
            assert!(first.contains(&format!("title {}", c.first)));
            assert!(second.contains(&format!("title {}", c.second)));
        }
    }

    #[test]
    fn a_group_stands_before_those_it_is_picked_over() {
        let groups: Vec<Vec<String>> = (0..4).map(|i| vec![format!("title {i}")]).collect();
        let rank = [2, 0, 3, 1];
        let compared = comparisons(&groups).into_iter().map(|c| {
            let chance = if rank[c.first] < rank[c.second] { 0.8 } else { 0.3 };
            (c, chance)
        });
        assert_eq!(order(4, compared), [1, 3, 0, 2]);
        assert_eq!(order(3, []), [0, 1, 2]);
    }
}
