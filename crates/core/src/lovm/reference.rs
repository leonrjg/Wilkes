//! The reference sets shipped with Wilkes: what readouts are fitted on,
//! features are found with and signals are validated against.

use std::sync::OnceLock;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use super::segment::{content_key, Document, IdSource};
use super::types::Span;
use crate::read::LabelledSpan;

/// A tone axis with a contrast set.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Axis {
    Hedging,
    Concreteness,
    Formality,
    Warmth,
}

impl Axis {
    pub const ALL: [Axis; 4] = [
        Axis::Hedging,
        Axis::Concreteness,
        Axis::Formality,
        Axis::Warmth,
    ];

    pub fn id(&self) -> &'static str {
        match self {
            Axis::Hedging => "hedging",
            Axis::Concreteness => "concreteness",
            Axis::Formality => "formality",
            Axis::Warmth => "warmth",
        }
    }

    pub fn parse(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|axis| axis.id() == id)
    }

    /// `(high, low)` pole names as defined in `contrast_pairs.json`.
    pub fn poles(self) -> (&'static str, &'static str) {
        match self {
            Axis::Hedging => ("hedged", "direct"),
            Axis::Concreteness => ("concrete", "abstract"),
            Axis::Formality => ("formal", "informal"),
            Axis::Warmth => ("warm", "detached"),
        }
    }

    /// Words a writer uses in `Brief.tone` to ask for the high or low pole of
    /// this axis. Kept beside [`Self::poles`] as the single mapping.
    fn pole_words(self) -> (&'static [&'static str], &'static [&'static str]) {
        match self {
            Axis::Hedging => (
                &["hedged", "cautious", "tentative", "measured"],
                &[
                    "direct",
                    "firm",
                    "plain",
                    "blunt",
                    "assertive",
                    "decisive",
                    "forthright",
                ],
            ),
            Axis::Concreteness => (
                &[
                    "concrete",
                    "specific",
                    "vivid",
                    "tangible",
                    "grounded",
                    "first-hand",
                    "practical",
                ],
                &["abstract", "theoretical", "conceptual", "philosophical"],
            ),
            Axis::Formality => (
                &[
                    "formal",
                    "academic",
                    "scholarly",
                    "official",
                    "technical",
                    "rigorous",
                ],
                &[
                    "informal",
                    "casual",
                    "conversational",
                    "colloquial",
                    "relaxed",
                    "chatty",
                    "accessible",
                ],
            ),
            Axis::Warmth => (
                &[
                    "warm",
                    "friendly",
                    "personal",
                    "empathetic",
                    "inviting",
                    "humane",
                    "approachable",
                ],
                &[
                    "detached",
                    "clinical",
                    "neutral",
                    "objective",
                    "cool",
                    "impersonal",
                    "matter-of-fact",
                ],
            ),
        }
    }

    /// Parse free-form `Brief.tone` text into `(axis, want_high)` targets.
    /// An axis whose high and low poles are both mentioned is skipped.
    pub fn targets(tone: &str) -> Vec<(Axis, bool)> {
        let words: Vec<String> = tone
            .split(|c: char| !(c.is_alphanumeric() || c == '-'))
            .filter(|w| !w.is_empty())
            .map(str::to_lowercase)
            .collect();
        if words.is_empty() {
            return Vec::new();
        }
        Self::ALL
            .into_iter()
            .filter_map(|axis| {
                let (high_words, low_words) = axis.pole_words();
                let wants_high = words.iter().any(|w| high_words.contains(&w.as_str()));
                let wants_low = words.iter().any(|w| low_words.contains(&w.as_str()));
                match (wants_high, wants_low) {
                    (true, false) => Some((axis, true)),
                    (false, true) => Some((axis, false)),
                    _ => None,
                }
            })
            .collect()
    }
}

/// Sets whose items carry their own label, for signals no planter tests.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LabelledSet {
    /// Pronouns with one plausible antecedent or two.
    References,
    /// Texts for beginners and for experts.
    Audiences,
    /// Notes an essay uses and notes it does not.
    Notes,
    /// Sentences with a note behind them, and without it.
    Coverage,
    /// Where the sections of the host essays start.
    Sections,
    /// Where the host essays state their thesis.
    ThesisStatements,
    /// Announcements followed by everything announced, and by only the first.
    Promises,
    /// Sentences checked against their own note, and against others'.
    Claims,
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
pub struct HedgePair {
    /// A sentence of the essay, verbatim.
    pub direct: String,
    pub hedged: String,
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
    pub tone: String,
    pub paragraphs: Vec<String>,
    pub thesis_paragraph: usize,
    /// The paragraphs its sections start at.
    pub sections: Vec<usize>,
    pub tangents: Vec<String>,
    pub hedges: Vec<HedgePair>,
    pub enumerations: Vec<Enumeration>,
    pub notes: Vec<EssayNote>,
    pub unused_notes: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ContrastPair {
    pub id: String,
    pub high: String,
    pub low: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ContrastAxis {
    pub id: Axis,
    pub high: String,
    pub low: String,
    pub pairs: Vec<ContrastPair>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ControlItem {
    pub text: String,
    pub positive: bool,
}

/// Items that separate a concept from what usually comes with it.
#[derive(Clone, Debug, Deserialize)]
pub struct ControlSet {
    pub id: String,
    pub axis: Axis,
    pub items: Vec<ControlItem>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Term {
    pub term: String,
    pub real: bool,
    pub frames: Vec<String>,
}

/// What a statement is about, as far as doubting it goes: a reader is far
/// better at some kinds than at others, so each is validated by itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StatementKind {
    /// A fact about something with a name.
    Entity,
    /// A comparison of sizes or counts.
    Numeric,
    /// Anything else.
    General,
}

/// Words that count or compare. "Than" is what nearly every comparison holds.
const COMPARING: &[&str] = &[
    "than", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven",
    "twelve", "twenty", "thirty", "forty", "fifty", "hundred", "thousand", "million", "billion",
    "dozen", "half", "twice", "percent",
];

impl StatementKind {
    pub const ALL: [StatementKind; 3] = [
        StatementKind::Entity,
        StatementKind::Numeric,
        StatementKind::General,
    ];

    /// The kind of a sentence nobody tagged, told from its surface: a number
    /// or a comparison, or else a name anywhere but at its start, where every
    /// word is capitalised.
    pub fn of(sentence: &str) -> Self {
        let words: Vec<&str> = sentence
            .split(|c: char| !(c.is_alphanumeric() || matches!(c, '\'' | '’' | '-')))
            .filter(|word| !word.is_empty())
            .collect();
        let compares = |word: &&str| {
            word.chars().any(|c| c.is_ascii_digit())
                || COMPARING.contains(&word.to_lowercase().as_str())
        };
        let names = |word: &&str| {
            let mut letters = word.chars();
            letters.next().is_some_and(char::is_uppercase)
                && letters.next().is_some_and(char::is_alphabetic)
        };
        if words.iter().any(compares) {
            StatementKind::Numeric
        } else if words.iter().skip(1).any(names) {
            StatementKind::Entity
        } else {
            StatementKind::General
        }
    }
}

/// One of four made from a pair: a true and a false statement, then each
/// negated.
#[derive(Clone, Debug, Deserialize)]
pub struct Statement {
    pub text: String,
    #[serde(rename = "true")]
    pub is_true: bool,
    /// The subject area.
    pub group: String,
    pub kind: StatementKind,
    pub pair: String,
    pub negated: bool,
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
struct Contrasts {
    version: u32,
    axes: Vec<ContrastAxis>,
}
#[derive(Deserialize)]
struct Controls {
    version: u32,
    sets: Vec<ControlSet>,
}
#[derive(Deserialize)]
struct Terms {
    version: u32,
    terms: Vec<Term>,
}
#[derive(Deserialize)]
struct Statements {
    version: u32,
    statements: Vec<Statement>,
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
    /// Moves with every file's own version and with the wording: tiers and
    /// readouts made on another one are out of date.
    pub version: u32,
    pub essays: Vec<Essay>,
    pub axes: Vec<ContrastAxis>,
    pub controls: Vec<ControlSet>,
    pub terms: Vec<Term>,
    pub statements: Vec<Statement>,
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
        let contrasts: Contrasts = parse(
            "contrast_pairs",
            include_str!("reference/contrast_pairs.json"),
        );
        let controls: Controls = parse("controls", include_str!("reference/controls.json"));
        let terms: Terms = parse("terms", include_str!("reference/terms.json"));
        let statements: Statements = parse("statements", include_str!("reference/statements.json"));
        let audiences: Audiences = parse("audiences", include_str!("reference/audiences.json"));
        let references: References = parse("references", include_str!("reference/references.json"));
        let relations: Relations = parse("relations", include_str!("reference/relations.json"));
        let stances: Stances = parse("stance", include_str!("reference/stance.json"));
        ReferenceSets {
            version: hosts.version
                + contrasts.version
                + controls.version
                + terms.version
                + statements.version
                + audiences.version
                + references.version
                + relations.version
                + stances.version
                + super::wording::VERSION,
            essays: hosts.essays,
            axes: contrasts.axes,
            controls: controls.sets,
            terms: terms.terms,
            statements: statements.statements,
            explanations: audiences.explanations,
            references: references.items,
            relations: relations.pairs,
            stances: stances.items,
        }
    })
}

fn whole(text: &str) -> (usize, usize) {
    (0, text.chars().count())
}

/// Where `needle` first occurs in `text`, in code points.
pub fn find_span(text: &str, needle: &str) -> Option<(usize, usize)> {
    let lowered: Vec<char> = text.chars().flat_map(char::to_lowercase).collect();
    let wanted: Vec<char> = needle.chars().flat_map(char::to_lowercase).collect();
    // Only comparable position by position when lowercasing kept the length.
    if wanted.is_empty() || lowered.len() != text.chars().count() {
        return None;
    }
    lowered
        .windows(wanted.len())
        .position(|w| w == wanted)
        .map(|at| (at, at + wanted.len()))
}

impl ReferenceSets {
    /// Contrast pairs of an axis as a fitting set, both sides of a pair in one
    /// group.
    pub fn contrast_items(&self, axis: Axis) -> Vec<LabelledSpan> {
        self.axes
            .iter()
            .filter(|set| set.id == axis)
            .flat_map(|set| &set.pairs)
            .flat_map(|pair| {
                [(true, &pair.high), (false, &pair.low)].map(|(label, text)| LabelledSpan {
                    text: text.clone(),
                    span: whole(text),
                    label,
                    group: pair.id.clone(),
                })
            })
            .collect()
    }

    /// Real and invented terms in their frames, then ordinary words.
    pub fn term_items(&self) -> anyhow::Result<Vec<LabelledSpan>> {
        let mut items = self.framed_terms()?;
        let ordinary = self.ordinary_words(&items);
        items.extend(ordinary);
        Ok(items)
    }

    /// A real term and the invented one after it share their frames, so the two
    /// are one group: apart, the frame would give the answer away.
    fn framed_terms(&self) -> anyhow::Result<Vec<LabelledSpan>> {
        self.terms
            .iter()
            .enumerate()
            .flat_map(|(i, term)| term.frames.iter().map(move |frame| (i, term, frame)))
            .map(|(index, term, frame)| {
                let span = find_span(frame, &term.term).ok_or_else(|| {
                    anyhow::anyhow!("The frame {frame:?} does not hold {:?}", term.term)
                })?;
                Ok(LabelledSpan {
                    text: frame.clone(),
                    span,
                    label: !term.real,
                    group: format!("pair-{}", index / 2),
                })
            })
            .collect()
    }

    /// The words around the `framed` terms and those of the contrast pairs, each
    /// once, all of them known. The signal asks about every word of a draft:
    /// fitted on terms alone, the probe takes "these" or "reason" for unknown.
    /// Not the host essays', which are what the threshold is set on.
    fn ordinary_words(&self, framed: &[LabelledSpan]) -> Vec<LabelledSpan> {
        let frames = framed
            .iter()
            .map(|item| (item.text.as_str(), item.group.clone(), Some(item.span)));
        let pairs = self.axes.iter().flat_map(|axis| {
            axis.pairs.iter().flat_map(move |pair| {
                [&pair.high, &pair.low]
                    .map(|text| (text.as_str(), format!("{}-{}", axis.id.id(), pair.id), None))
            })
        });
        let mut met = std::collections::HashSet::new();
        let mut items = Vec::new();
        for (text, group, term) in frames.chain(pairs) {
            let document = Document::parse(text, None, &mut IdSource::default());
            for word in document.words(Span::new(0, document.len())) {
                let span = (word.span.start, word.span.end);
                let is_term = term.is_some_and(|(start, end)| span.0 < end && start < span.1);
                if word.may_be_term() && !is_term && met.insert(word.text.to_lowercase()) {
                    items.push(LabelledSpan {
                        text: text.to_string(),
                        span,
                        label: false,
                        group: group.clone(),
                    });
                }
            }
        }
        items
    }

    /// True and false statements, the four of a pair together: apart, one
    /// would give its negation away. In the order of [`Self::statements`].
    pub fn statement_items(&self) -> Vec<LabelledSpan> {
        self.statements
            .iter()
            .map(|statement| LabelledSpan {
                text: statement.text.clone(),
                span: whole(&statement.text),
                label: !statement.is_true,
                group: statement.pair.clone(),
            })
            .collect()
    }

    pub fn control(&self, axis: Axis) -> Option<&ControlSet> {
        self.controls.iter().find(|set| set.axis == axis)
    }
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
            tone: String::new(),
            thesis_paragraph: 0,
            sections: Vec::new(),
            tangents: Vec::new(),
            hedges: Vec::new(),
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

    /// With fewer, a tone would have no tier however well it is told apart.
    #[test]
    fn a_tone_is_graded_on_enough_held_out_items() {
        // The worker splits them, so the share is read from there.
        let worker = include_str!("../../../worker/wilkes_python_worker/readouts.py");
        let share: f64 = worker
            .lines()
            .find_map(|line| line.strip_prefix("HELD_OUT = "))
            .and_then(|share| share.parse().ok())
            .expect("the worker names the share it holds out");
        for axis in Axis::ALL {
            let items = sets().contrast_items(axis);
            let pairs: HashSet<&str> = items.iter().map(|item| item.group.as_str()).collect();
            let held_out = 2 * (pairs.len() as f64 * share).round() as usize;
            assert!(
                held_out >= super::super::statistics::MIN_DOCUMENTS,
                "{axis:?} is graded on {held_out}"
            );
        }
    }

    #[test]
    fn the_bundled_sets_hold_what_the_planters_and_fits_rely_on() {
        let sets = sets();
        assert!(sets.essays.len() >= 12);
        for essay in &sets.essays {
            assert!(essay.paragraphs.len() >= 9, "{}", essay.id);
            assert!(essay.thesis_paragraph < essay.paragraphs.len());
            assert_eq!(essay.sections.first(), Some(&0));
            assert!(essay.sections.windows(2).all(|w| w[0] < w[1]));
            assert!(essay.tangents.len() >= 4);
            let text = essay.text();
            for hedge in &essay.hedges {
                assert_eq!(text.matches(&hedge.direct).count(), 1, "{}", hedge.direct);
            }
            for enumeration in &essay.enumerations {
                assert!(enumeration.items.len() >= 2, "{}", enumeration.promise);
            }
            assert!(essay
                .notes
                .iter()
                .all(|n| n.paragraph < essay.paragraphs.len()));
        }
        for axis in Axis::ALL {
            let items = sets.contrast_items(axis);
            assert!(items.len() >= 60, "{axis:?}");
            assert_eq!(items.iter().filter(|i| i.label).count() * 2, items.len());
            assert!(sets.control(axis).is_some(), "{axis:?}");
        }
        assert!(sets.term_items().unwrap().len() >= 300);
        for pair in sets.terms.chunks(2) {
            assert_ne!(pair[0].real, pair[1].real, "{}", pair[0].term);
        }
        for pair in sets.statements.chunks(4) {
            let shape: Vec<(bool, bool)> = pair.iter().map(|s| (s.is_true, s.negated)).collect();
            let expected = [(true, false), (false, false), (false, true), (true, true)];
            assert_eq!(shape, expected, "{}", pair[0].text);
            assert!(pair
                .iter()
                .all(|s| s.pair == pair[0].pair && s.kind == pair[0].kind));
        }
        let pairs: HashSet<&str> = sets.statements.iter().map(|s| s.pair.as_str()).collect();
        assert_eq!(pairs.len() * 4, sets.statements.len());
        for kind in StatementKind::ALL {
            let of_kind = sets.statements.iter().filter(|s| s.kind == kind);
            let subjects: HashSet<&str> = of_kind.clone().map(|s| s.group.as_str()).collect();
            assert!(of_kind.count() >= 200 && subjects.len() >= 8, "{kind:?}");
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

    #[test]
    fn ordinary_words_are_shown_to_the_term_probe_as_known() {
        let items = sets().term_items().unwrap();
        let word = |item: &LabelledSpan| -> String {
            let (start, end) = item.span;
            let word: String = item.text.chars().skip(start).take(end - start).collect();
            word.to_lowercase()
        };
        let invented: HashSet<String> = items.iter().filter(|i| i.label).map(word).collect();
        let framed = sets().framed_terms().unwrap().len();
        let ordinary: Vec<String> = items[framed..].iter().map(word).collect();
        assert!(ordinary.len() >= 1000, "{}", ordinary.len());
        for common in ["these", "there", "before", "nobody"] {
            assert!(ordinary.iter().any(|w| w == common), "{common}");
        }
        assert_eq!(
            ordinary.iter().collect::<HashSet<_>>().len(),
            ordinary.len()
        );
        assert!(items[framed..].iter().all(|i| !i.label));
        assert!(ordinary.iter().all(|w| !invented.contains(w)));
    }

    #[test]
    fn ids_are_unique_where_groups_are_built_on_them() {
        for axis in &sets().axes {
            let ids: HashSet<&str> = axis.pairs.iter().map(|p| p.id.as_str()).collect();
            assert_eq!(ids.len(), axis.pairs.len());
        }
        let terms: HashSet<&str> = sets().terms.iter().map(|t| t.term.as_str()).collect();
        assert_eq!(terms.len(), sets().terms.len());
    }

    #[test]
    fn the_kind_of_a_statement_is_told_from_its_surface() {
        assert_eq!(
            StatementKind::of("The museum in Vienna is free."),
            StatementKind::Entity
        );
        assert_eq!(
            StatementKind::of("In 1990 it closed."),
            StatementKind::Numeric
        );
        assert_eq!(
            StatementKind::of("A cat is smaller than a horse."),
            StatementKind::Numeric
        );
        assert_eq!(
            StatementKind::of("Metals expand when heated."),
            StatementKind::General
        );
        // What the tiers of each kind were measured on is the tagged kind, so
        // the two have to agree nearly always.
        let statements = &sets().statements;
        for kind in StatementKind::ALL {
            let tagged: Vec<_> = statements.iter().filter(|s| s.kind == kind).collect();
            let told = tagged
                .iter()
                .filter(|s| StatementKind::of(&s.text) == kind)
                .count();
            assert!(
                told * 10 >= tagged.len() * 9,
                "{kind:?}: {told} of {}",
                tagged.len()
            );
        }
    }

    #[test]
    fn a_term_is_found_whatever_its_case() {
        assert_eq!(find_span("The Café rule", "café"), Some((4, 8)));
        assert_eq!(find_span("Nothing here", "café"), None);
    }
}
