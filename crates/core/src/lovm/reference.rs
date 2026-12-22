//! The reference sets shipped with Wilkes: what signals are
//! validated against.

use std::sync::OnceLock;

use serde::de::DeserializeOwned;
use serde::Deserialize;

use super::segment::content_key;
#[cfg(test)]
use super::segment::{Document, IdSource};

/// Sets whose items carry their own label, for signals no planter tests.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LabelledSet {
    /// Pronouns with one plausible antecedent or two.
    References,
    /// Texts for beginners and for experts.
    Audiences,
    /// Notes an essay uses and notes it does not.
    Notes,
    /// Where the sections of the host essays start.
    Sections,
    /// Where the host essays state their thesis.
    ThesisStatements,
    /// Announcements followed by everything announced, and by only the first.
    Promises,
    /// Sentence pairs with a written connective that fits or conflicts.
    RelationsWrong,
    /// Sentence pairs with no connective, contrast against the rest.
    RelationsMissing,
    /// Passages that argue for or against a thesis.
    Stance,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Enumeration {
    pub promise: String,
    pub items: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct EssayNote {
    pub text: String,
    pub paragraph: usize,
}

/// A host text: a short essay with everything a planter needs to know of it.
#[derive(Clone, Debug, Deserialize)]
pub struct Essay {
    pub id: String,
    pub title: String,
    pub thesis: String,
    pub audience: String,
    pub paragraphs: Vec<String>,
    pub thesis_paragraph: usize,
    /// The paragraphs its sections start at.
    pub sections: Vec<usize>,
    pub tangents: Vec<String>,
    pub enumerations: Vec<Enumeration>,
    pub notes: Vec<EssayNote>,
    pub unused_notes: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Explanation {
    pub topic: String,
    pub audience: String,
    pub text: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ReferenceItem {
    pub text: String,
    pub pronoun: String,
    pub occurrence: usize,
    pub candidates: (String, String),
    pub ambiguous: bool,
    pub antecedent: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct RelationPair {
    pub first: String,
    pub second: String,
    pub relation: super::wording::Relation,
}

#[derive(Clone, Debug, Deserialize)]
pub struct StanceItem {
    pub group: String,
    pub thesis: String,
    pub text: String,
    pub supports: bool,
    pub kind: String,
}

#[derive(Deserialize)]
struct Hosts {
    version: u32,
    essays: Vec<Essay>,
}
#[derive(Deserialize)]
struct Audiences {
    version: u32,
    explanations: Vec<Explanation>,
}
#[derive(Deserialize)]
struct References {
    version: u32,
    items: Vec<ReferenceItem>,
}
#[derive(Deserialize)]
struct Relations {
    version: u32,
    pairs: Vec<RelationPair>,
}
#[derive(Deserialize)]
struct Stances {
    version: u32,
    items: Vec<StanceItem>,
}

/// The shipped sets, parsed once.
pub struct ReferenceSets {
    /// Moves with every file's own version and with the wording: tiers made
    /// on another one are out of date.
    pub version: u32,
    pub essays: Vec<Essay>,
    pub explanations: Vec<Explanation>,
    pub references: Vec<ReferenceItem>,
    pub relations: Vec<RelationPair>,
    pub stances: Vec<StanceItem>,
}

fn parse<T: DeserializeOwned>(name: &str, text: &str) -> T {
    serde_json::from_str(text)
        .unwrap_or_else(|e| panic!("the bundled reference set {name} does not parse: {e}"))
}

pub fn sets() -> &'static ReferenceSets {
    static SETS: OnceLock<ReferenceSets> = OnceLock::new();
    SETS.get_or_init(|| {
        let hosts: Hosts = parse("hosts", include_str!("reference/hosts.json"));
        let audiences: Audiences = parse("audiences", include_str!("reference/audiences.json"));
        let references: References = parse("references", include_str!("reference/references.json"));
        let relations: Relations = parse("relations", include_str!("reference/relations.json"));
        let stances: Stances = parse("stance", include_str!("reference/stance.json"));
        ReferenceSets {
            version: hosts.version
                + audiences.version
                + references.version
                + relations.version
                + stances.version
                + super::wording::VERSION,
            essays: hosts.essays,
            explanations: audiences.explanations,
            references: references.items,
            relations: relations.pairs,
            stances: stances.items,
        }
    })
}

impl Essay {
    pub fn text(&self) -> String {
        self.paragraphs.join("\n\n")
    }

    /// Distinguishes a host of the writer's own from the bundled ones.
    pub fn from_writer(title: String, paragraphs: Vec<String>) -> Self {
        Self {
            id: format!("writer-{}", content_key(&paragraphs.join("\n\n"))),
            title,
            thesis: String::new(),
            audience: String::new(),
            thesis_paragraph: 0,
            sections: Vec::new(),
            tangents: Vec::new(),
            enumerations: Vec::new(),
            notes: Vec::new(),
            unused_notes: Vec::new(),
            paragraphs,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn the_bundled_sets_hold_what_the_planters_rely_on() {
        let sets = sets();
        assert!(sets.essays.len() >= 12);
        for essay in &sets.essays {
            assert!(essay.paragraphs.len() >= 9, "{}", essay.id);
            assert!(essay.thesis_paragraph < essay.paragraphs.len());
            assert_eq!(essay.sections.first(), Some(&0));
            assert!(essay.sections.windows(2).all(|w| w[0] < w[1]));
            assert!(essay.tangents.len() >= 4);
            for enumeration in &essay.enumerations {
                assert!(enumeration.items.len() >= 2, "{}", enumeration.promise);
            }
            assert!(essay
                .notes
                .iter()
                .all(|n| n.paragraph < essay.paragraphs.len()));
        }
        for item in &sets.references {
            assert!(item.text.contains(&item.candidates.0));
            assert!(item.text.contains(&item.candidates.1));
            assert_eq!(item.ambiguous, item.antecedent.is_none());
        }
        assert!(sets.relations.len() >= 48);
        for relation in super::super::wording::Relation::ALL {
            assert!(
                sets.relations.iter().filter(|p| p.relation == relation).count() >= 12,
                "{relation:?}"
            );
        }
        assert!(sets.stances.len() >= 40);
        let stance_groups: HashSet<&str> = sets.stances.iter().map(|s| s.group.as_str()).collect();
        assert!(stance_groups.len() >= 6);
        assert_eq!(
            sets.stances.iter().filter(|s| s.supports).count() * 2,
            sets.stances.len()
        );
    }

    #[test]
    fn essays_segment_into_the_paragraphs_they_were_written_in() {
        for essay in &sets().essays {
            let document = Document::parse(&essay.text(), None, &mut IdSource::default());
            assert_eq!(
                document.paragraphs.len(),
                essay.paragraphs.len(),
                "{}",
                essay.id
            );
        }
    }
}
