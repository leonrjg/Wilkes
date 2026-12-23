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
    /// Notes an essay uses and notes it does not.
    Notes,
    /// Where the sections of the host essays start.
    Sections,
    /// Where the host essays state their thesis.
    ThesisStatements,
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
    pub notes: Vec<EssayNote>,
    pub unused_notes: Vec<String>,
}

#[derive(Deserialize)]
struct Hosts {
    version: u32,
    essays: Vec<Essay>,
}

/// The shipped sets, parsed once.
pub struct ReferenceSets {
    /// Moves with the file's own version and with the wording: tiers made
    /// on another one are out of date.
    pub version: u32,
    pub essays: Vec<Essay>,
}

fn parse<T: DeserializeOwned>(name: &str, text: &str) -> T {
    serde_json::from_str(text)
        .unwrap_or_else(|e| panic!("the bundled reference set {name} does not parse: {e}"))
}

pub fn sets() -> &'static ReferenceSets {
    static SETS: OnceLock<ReferenceSets> = OnceLock::new();
    SETS.get_or_init(|| {
        let hosts: Hosts = parse("hosts", include_str!("reference/hosts.json"));
        ReferenceSets {
            version: hosts.version + super::wording::VERSION,
            essays: hosts.essays,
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
            notes: Vec::new(),
            unused_notes: Vec::new(),
            paragraphs,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
            assert!(essay
                .notes
                .iter()
                .all(|n| n.paragraph < essay.paragraphs.len()));
        }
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
