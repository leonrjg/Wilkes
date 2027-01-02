//! Questions the writer has a decision model answer about a draft.
//!
//! A decision is data: what it asks, of what, which answers there are and which
//! of them make a mark. The ones LOVM comes with are in `decisions.toml` and
//! are of the same kind as the ones a writer makes. Unlike a signal, a decision
//! is not put to the test here, so what it marks is always tentative.

use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

use super::events::{event_id, place, ranks};
use super::segment::{content_key, Document};
use super::signals::{corrections, Dependencies, Pass, Source, Unit};
use super::types::{Brief, EventKind, ReaderEvent, Span, Support, Tier};
use super::windows::{budget_characters, local_windows};
use crate::read::decide::{Asked, Decider};

/// Questions one decision may ask. Each is put only to what the one before it
/// has not ruled out.
pub const MAX_QUESTIONS: usize = 2;

/// Answers one question may have.
pub const MAX_ANSWERS: usize = 8;

/// Questions put to the model at once. What was answered is kept, so an edit
/// that withdraws a pass loses no more than this.
const AT_ONCE: usize = 4;

const THESIS: &str = "{thesis}";
const AUDIENCE: &str = "{audience}";
/// Where a question names what it is asked about, for one that does not have
/// it follow.
const SUBJECT: &str = "{subject}";

/// What a decision is made about, one at a time.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum About {
    /// Each sentence, given the paragraph it is in and the one before.
    Sentence,
    /// Each paragraph, given the one before.
    Paragraph,
    Draft,
    /// Each point of the brief's outline, given the draft.
    Outline,
    /// Each term the brief lists, given the draft.
    Term,
    /// Each sentence, given what the library says nearest to it.
    Library,
    /// What the reasoning checker finds wrong with each sentence it doubts,
    /// given what the library says nearest to that.
    Correction,
}

impl About {
    /// What the thing asked about is called where it follows the question.
    fn label(self) -> Option<&'static str> {
        match self {
            About::Sentence => Some("Sentence"),
            About::Paragraph => Some("Paragraph"),
            About::Draft => None,
            About::Outline => Some("Point"),
            About::Term => Some("Term"),
            About::Library | About::Correction => Some("Claim"),
        }
    }

    /// Whether what it is made with comes from the library.
    pub(super) fn reads_library(self) -> bool {
        matches!(self, About::Library | About::Correction)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Answer {
    pub name: String,
    /// What the model is told of it, beside its name.
    #[serde(default)]
    pub meaning: String,
    /// Whether it makes a mark.
    #[serde(default)]
    pub marks: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Question {
    pub ask: String,
    pub answers: Vec<Answer>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Decision {
    pub id: String,
    /// What a mark it makes is called.
    pub name: String,
    pub about: About,
    /// What it finds is noted beside the text, and is no mark: there is nothing
    /// for the writer to put right.
    #[serde(default)]
    pub note: bool,
    pub enabled: bool,
    pub questions: Vec<Question>,
}

/// A decision as the settings list it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListedDecision {
    pub decision: Decision,
    /// What it was as it came, for one that LOVM comes with.
    pub shipped: Option<Decision>,
}

#[derive(Deserialize)]
struct Shipped {
    decision: Vec<Decision>,
}

/// The decisions LOVM comes with.
pub fn shipped() -> &'static [Decision] {
    static SHIPPED: OnceLock<Vec<Decision>> = OnceLock::new();
    SHIPPED.get_or_init(|| {
        toml::from_str::<Shipped>(include_str!("decisions.toml"))
            .expect("decisions.toml is part of the build, and is tested")
            .decision
    })
}

/// Every decision there is: those LOVM comes with, as the writer changed them,
/// then the writer's own.
pub fn listed(own: &[Decision]) -> Vec<ListedDecision> {
    let came = shipped().iter().map(|shipped| ListedDecision {
        decision: own
            .iter()
            .find(|changed| changed.id == shipped.id)
            .unwrap_or(shipped)
            .clone(),
        shipped: Some(shipped.clone()),
    });
    let made = own
        .iter()
        .filter(|decision| shipped().iter().all(|s| s.id != decision.id))
        .map(|decision| ListedDecision {
            decision: decision.clone(),
            shipped: None,
        });
    came.chain(made).collect()
}

/// The decisions a draft is put to.
pub fn in_use(own: &[Decision]) -> Vec<Decision> {
    listed(own)
        .into_iter()
        .map(|listed| listed.decision)
        .filter(|decision| decision.enabled)
        .collect()
}

impl Decision {
    /// Refuse one that cannot be asked, or that could never make a mark.
    pub fn check(&self) -> anyhow::Result<()> {
        anyhow::ensure!(!self.name.trim().is_empty(), "Give the decision a name");
        anyhow::ensure!(
            (1..=MAX_QUESTIONS).contains(&self.questions.len()),
            "A decision asks one question, or {MAX_QUESTIONS}"
        );
        for question in &self.questions {
            anyhow::ensure!(!question.ask.trim().is_empty(), "A question is empty");
            anyhow::ensure!(
                (2..=MAX_ANSWERS).contains(&question.answers.len()),
                "A question needs 2 to {MAX_ANSWERS} answers"
            );
            let mut names = std::collections::HashSet::new();
            for answer in &question.answers {
                let name = answer.name.trim();
                anyhow::ensure!(!name.is_empty(), "An answer has no name");
                anyhow::ensure!(names.insert(name), "Two answers are called \"{name}\"");
            }
            anyhow::ensure!(
                question.answers.iter().any(|answer| answer.marks),
                "Choose an answer that makes a mark"
            );
            anyhow::ensure!(
                self.about != About::Draft || !question.ask.contains(SUBJECT),
                "{SUBJECT} stands for one part of a draft, and this is asked of all of it"
            );
        }
        Ok(())
    }

    fn mentions(&self, placeholder: &str) -> bool {
        self.questions.iter().any(|q| q.ask.contains(placeholder))
    }

    /// Whether what it finds depends on the brief.
    pub fn reads_brief(&self) -> bool {
        matches!(self.about, About::Outline | About::Term)
            || self.mentions(THESIS)
            || self.mentions(AUDIENCE)
    }

    /// What it takes for [`Self::applies`], for a person.
    pub fn waits_for(&self) -> &'static str {
        match self.about {
            About::Outline => "This waits for an outline in the draft's brief",
            About::Term if !self.mentions(AUDIENCE) => {
                "This waits for terms to explain in the draft's brief"
            }
            About::Term => {
                "This waits for terms to explain, and who the draft is for, in its brief"
            }
            About::Library => "This needs an indexed library and an embedding model",
            About::Correction => {
                "This needs a reasoning checker, an indexed library and an embedding model"
            }
            _ if self.mentions(THESIS) => "This waits for the thesis in the draft's brief",
            _ => "This waits for who the draft is for, in its brief",
        }
    }

    /// Whether it can be made here, with this brief. One that waits for the
    /// writer to fill in the brief, or for a library, is not a failure.
    pub fn applies(&self, dependencies: &Dependencies, brief: &Brief) -> bool {
        let filled = |items: &[String]| items.iter().any(|item| !item.trim().is_empty());
        let library = dependencies.library.is_some() && dependencies.embedder.is_some();
        let given = match self.about {
            About::Sentence | About::Paragraph | About::Draft => true,
            About::Outline => filled(&brief.outline),
            About::Term => filled(&brief.terms),
            About::Library => library,
            About::Correction => library && dependencies.verifier.is_some(),
        };
        given
            && (!self.mentions(THESIS) || !brief.thesis.trim().is_empty())
            && (!self.mentions(AUDIENCE) || !brief.audience.trim().is_empty())
    }
}

/// What a page of the library says that a sentence was put beside.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Page {
    pub path: std::path::PathBuf,
    /// Of a document that has pages.
    pub page: Option<u32>,
    pub text: String,
}

/// One question as it was answered.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Answered {
    pub ask: String,
    /// Each answer and its chance, 0 to 1, as the question lists them.
    pub chances: Vec<(String, f64)>,
}

/// What was decided about one thing.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Decided {
    #[serde(skip, default = "whole_draft")]
    pub unit: Unit,
    /// What it was made about, where that is not in the draft: the outline
    /// point, the term or the correction.
    pub subject: Option<String>,
    pub marks: bool,
    /// Those that were asked: one that rules a mark out is the last.
    pub answered: Vec<Answered>,
    /// The likeliest answer to the last of them.
    pub answer: String,
    /// The least of the chances of the likeliest answers.
    pub chance: f64,
    pub page: Option<Page>,
}

fn whole_draft() -> Unit {
    Unit::Document
}

/// What an event says of the decision behind it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DecisionMark {
    pub id: String,
    /// What happened, for a person: the name, and the answer where more than
    /// one makes a mark.
    pub title: String,
    /// As [`Decision::note`].
    #[serde(default)]
    pub note: bool,
    /// What it was made about.
    pub about: About,
    pub answered: Vec<Answered>,
    pub page: Option<Page>,
}

/// One thing to ask about.
struct Case {
    unit: Unit,
    subject: Option<String>,
    /// What the model is given to go by. Several when the draft is longer than
    /// one reading holds.
    texts: Vec<String>,
    page: Option<Page>,
}

fn likeliest(chances: &[f64]) -> usize {
    (0..chances.len())
        .max_by(|&a, &b| chances[a].total_cmp(&chances[b]))
        .unwrap_or(0)
}

/// The paragraph and the one before it, or the paragraph alone when the two are
/// more than one reading holds.
fn around(document: &Document, paragraph: usize, budget: usize) -> anyhow::Result<String> {
    let own = document.paragraphs[paragraph].span;
    anyhow::ensure!(
        own.len() <= budget,
        "Paragraph {} is longer than the decision model can be given",
        paragraph + 1
    );
    let from = paragraph
        .checked_sub(1)
        .map(|before| document.paragraphs[before].span.start)
        .filter(|start| own.end - start <= budget)
        .unwrap_or(own.start);
    Ok(document.slice(Span::new(from, own.end)).to_string())
}

fn cases(
    pass: &Pass<'_>,
    about: About,
    budget: usize,
    limit: usize,
) -> anyhow::Result<Vec<Case>> {
    let document = pass.document;
    let windows = || -> Vec<String> {
        local_windows(document, pass.brief, budget)
            .iter()
            .map(|w| format!("{}{}", w.context, document.slice(w.span)))
            .collect()
    };
    let listed = |items: &[String], unit: fn(usize) -> Unit| -> Vec<Case> {
        let texts = windows();
        items
            .iter()
            .enumerate()
            .filter(|(_, item)| !item.trim().is_empty())
            .take(limit)
            .map(|(i, item)| Case {
                unit: unit(i),
                subject: Some(item.trim().to_string()),
                texts: texts.clone(),
                page: None,
            })
            .collect()
    };
    let sentences = document.sentences.iter().enumerate().take(limit);
    match about {
        About::Sentence => sentences
            .map(|(i, sentence)| {
                Ok(Case {
                    unit: Unit::Sentence(i),
                    subject: Some(sentence.on_one_line()),
                    texts: vec![around(document, sentence.paragraph, budget)?],
                    page: None,
                })
            })
            .collect(),
        About::Paragraph => (0..document.paragraphs.len())
            .take(limit)
            .map(|i| {
                Ok(Case {
                    unit: Unit::Paragraph(i),
                    subject: Some(document.paragraphs[i].text.clone()),
                    texts: vec![around(document, i, budget)?],
                    page: None,
                })
            })
            .collect(),
        About::Draft => {
            let texts = windows();
            anyhow::ensure!(
                texts.len() == 1,
                "The draft is longer than the decision model can be given at once"
            );
            Ok(vec![Case {
                unit: Unit::Document,
                subject: None,
                texts,
                page: None,
            }])
        }
        About::Outline => Ok(listed(&pass.brief.outline, Unit::Outline)),
        About::Term => Ok(listed(&pass.brief.terms, Unit::Term)),
        About::Library => {
            beside_library(pass, sentences.map(|(i, s)| (i, s.on_one_line())).collect())
        }
        About::Correction => beside_library(pass, corrections(pass, limit)?),
    }
}

/// What is said of each sentence, once for each extract of the library that is
/// near to it.
fn beside_library(pass: &Pass<'_>, said: Vec<(usize, String)>) -> anyhow::Result<Vec<Case>> {
    let texts: Vec<&str> = said.iter().map(|(_, text)| text.as_str()).collect();
    let near = pass.library_extracts(&texts)?;
    Ok(said
        .into_iter()
        .zip(near)
        .flat_map(|((i, claim), near)| {
            near.into_iter().map(move |near| Case {
                unit: Unit::Sentence(i),
                subject: Some(claim.clone()),
                texts: vec![format!("Page from the library:\n{}", near.text)],
                page: Some(Page {
                    path: near.path,
                    page: near.page,
                    text: near.text,
                }),
            })
        })
        .collect())
}

/// The question as it is put about `subject`.
fn put(question: &Question, about: About, subject: Option<&str>, brief: &Brief) -> String {
    let ask = question
        .ask
        .trim()
        .replace(THESIS, brief.thesis.trim())
        .replace(AUDIENCE, brief.audience.trim());
    match (subject, about.label()) {
        (Some(subject), _) if ask.contains(SUBJECT) => ask.replace(SUBJECT, subject),
        (Some(subject), Some(label)) => format!("{ask}\n{label}: \"{subject}\""),
        _ => ask,
    }
}

/// The chances of the answers to one question, for each case. Of a draft read
/// in several parts, those from the part that speaks most against a mark: a
/// point covered in one of them is covered.
fn ask(
    pass: &Pass<'_>,
    decider: &Decider,
    question: &Question,
    about: About,
    cases: &[&Case],
) -> anyhow::Result<Vec<Vec<f64>>> {
    let answers: Vec<String> = question
        .answers
        .iter()
        .map(|answer| match answer.meaning.trim() {
            "" => answer.name.trim().to_string(),
            meaning => format!("{}: {meaning}", answer.name.trim()),
        })
        .collect();
    let model = decider.identity().id();
    let asked: Vec<Asked> = cases
        .iter()
        .flat_map(|case| {
            let question = put(question, about, case.subject.as_deref(), pass.brief);
            case.texts.iter().map(move |text| Asked {
                text: text.clone(),
                question: question.clone(),
            })
        })
        .collect();
    let offered = answers.join("\n");
    let keys: Vec<String> = asked
        .iter()
        .map(|asked| {
            let question = content_key(&format!("{}\n{offered}", asked.question));
            format!("decide:{model}:{}:{question}", content_key(&asked.text))
        })
        .collect();
    let mut found = Vec::with_capacity(asked.len());
    for (asked, keys) in asked.chunks(AT_ONCE).zip(keys.chunks(AT_ONCE)) {
        found.extend(pass.choices(keys, |missing| {
            let wanted: Vec<Asked> = missing.iter().map(|&i| asked[i].clone()).collect();
            decider.decide(&wanted, &answers, pass.cancel)
        })?);
    }
    let marking = |chances: &Vec<f64>| -> f64 {
        chances
            .iter()
            .zip(&question.answers)
            .filter(|(_, answer)| answer.marks)
            .map(|(chance, _)| chance)
            .sum()
    };
    let mut found = found.into_iter();
    cases
        .iter()
        .map(|case| {
            found
                .by_ref()
                .take(case.texts.len())
                .min_by(|a, b| marking(a).total_cmp(&marking(b)))
                .ok_or_else(|| anyhow::anyhow!("There is no text to ask about"))
        })
        .collect()
}

/// Make a decision about everything it is about, or about the first `limit`.
pub fn decide(
    pass: &Pass<'_>,
    decision: &Decision,
    limit: Option<usize>,
) -> anyhow::Result<Vec<Decided>> {
    decision.check()?;
    let decider = pass
        .dependencies
        .decider
        .as_ref()
        .ok_or_else(|| anyhow::anyhow!("No decision model is attached"))?;
    // A third is left for the question and what the format puts around it.
    let budget = budget_characters(decider.reader().report()) * 2 / 3;
    let cases = cases(pass, decision.about, budget, limit.unwrap_or(usize::MAX))?;
    let mut decided: Vec<Decided> = cases
        .iter()
        .map(|case| Decided {
            unit: case.unit,
            subject: matches!(decision.about, About::Outline | About::Term | About::Correction)
                .then(|| case.subject.clone())
                .flatten(),
            marks: true,
            answered: Vec::new(),
            answer: String::new(),
            chance: 1.0,
            page: case.page.clone(),
        })
        .collect();
    for question in &decision.questions {
        // Shown without what it was put about, which stands beside it.
        let named = question.ask.contains(SUBJECT);
        let open: Vec<usize> = (0..cases.len()).filter(|&i| decided[i].marks).collect();
        let asked: Vec<&Case> = open.iter().map(|&i| &cases[i]).collect();
        let chances = ask(pass, decider, question, decision.about, &asked)?;
        for (&i, chances) in open.iter().zip(chances) {
            let best = likeliest(&chances);
            let decided = &mut decided[i];
            decided.marks = question.answers[best].marks;
            decided.answer = question.answers[best].name.trim().to_string();
            decided.chance = decided.chance.min(chances[best]);
            decided.answered.push(Answered {
                ask: put(
                    question,
                    decision.about,
                    cases[i].subject.as_deref().filter(|_| named),
                    pass.brief,
                ),
                chances: question
                    .answers
                    .iter()
                    .map(|answer| answer.name.trim().to_string())
                    .zip(chances)
                    .collect(),
            });
        }
    }
    if !decision.about.reads_library() {
        return Ok(decided);
    }
    // One thing to say of each sentence: what the page that makes a mark says,
    // or failing that the one that came with the surest answer.
    let mut best: Vec<Decided> = Vec::new();
    for page in decided {
        match best.last_mut().filter(|held| held.unit == page.unit) {
            Some(held) if (page.marks, page.chance) > (held.marks, held.chance) => *held = page,
            Some(_) => {}
            None => best.push(page),
        }
    }
    Ok(best)
}

/// The marks `decided` makes, as events.
pub(super) fn raise(
    document: &Document,
    decision: &Decision,
    decided: &[Decided],
    complete: bool,
) -> Vec<ReaderEvent> {
    let ranked = ranks(&decided.iter().map(|d| d.chance).collect::<Vec<_>>());
    let several = decision
        .questions
        .last()
        .is_some_and(|q| q.answers.iter().filter(|a| a.marks).count() > 1);
    decided
        .iter()
        .zip(ranked)
        .filter(|(decided, _)| decided.marks)
        .filter_map(|(decided, rank)| {
            let place = place(document, decided.unit, None)?;
            let named = decided.subject.as_deref().unwrap_or_default();
            let name = decision.name.trim();
            Some(ReaderEvent {
                id: event_id(
                    EventKind::Decided,
                    &place,
                    &format!("{}\n{named}", decision.id),
                ),
                kind: EventKind::Decided,
                span: place.span,
                sentence: place.sentence,
                paragraph: place.paragraph,
                tentative: true,
                // What is not in the draft yet can still be written.
                provisional: !complete
                    && matches!(decision.about, About::Outline | About::Term | About::Draft),
                strength: decided.chance,
                support: vec![Support {
                    signal: decision.id.clone(),
                    source: Source::Decider,
                    agrees: true,
                    tier: Tier::Tentative,
                    score: decided.chance,
                    rank,
                    baseline: None,
                }],
                related: None,
                detail: decided.subject.clone(),
                decision: Some(DecisionMark {
                    id: decision.id.clone(),
                    // The answer to a note is a reading of the page, which is
                    // there to be read: it does not say the sentence is right.
                    title: if several && !decision.note {
                        format!("{name}: {}", decided.answer)
                    } else {
                        name.to_string()
                    },
                    note: decision.note,
                    about: decision.about,
                    answered: decided.answered.clone(),
                    page: decided.page.clone(),
                }),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use tokio_util::sync::CancellationToken;

    use super::super::segment::IdSource;
    use super::super::session::{run, Session};
    use super::super::signals::{Cache, Library, Near};
    use super::super::types::{Badge, Cadence};
    use super::*;
    use crate::embed::MockEmbedder;
    use crate::models::progress::ProgressTx;
    use crate::read::engines::dispatch::decision_format;
    use crate::read::{
        JudgedText, ReadOperation, ReadResult, Reader, ReaderEngine, ReaderIdentity,
        ReaderOperation, ReaderReport,
    };

    const MODEL: &str = "PelaAI/KnowLine-4B-Gen5.5";

    /// Picks the answer `picks` names when it is shown a text and a question,
    /// and keeps the questions.
    struct Picking {
        report: ReaderReport,
        picks: fn(&str, &str) -> &'static str,
        asked: Mutex<Vec<String>>,
    }

    impl Reader for Picking {
        fn perform_reporting(
            &self,
            operation: ReadOperation,
            _: Option<&ProgressTx>,
            _: &CancellationToken,
        ) -> anyhow::Result<ReadResult> {
            let ReadOperation::Judgements { items, answers } = operation else {
                anyhow::bail!("only decides");
            };
            let weigh = |item: &JudgedText| {
                let (text, rest) = item.text.split_once("<|im_end|>").unwrap();
                let (_, rest) = rest.split_once("\nQuestion: ").unwrap();
                let (question, rest) = rest.split_once("\nOptions:\n").unwrap();
                let (offered, _) = rest.split_once("<|im_end|>").unwrap();
                self.asked.lock().unwrap().push(question.to_string());
                let pick = (self.picks)(text, question);
                let chances = offered.lines().map(|line| {
                    let name = line[3..].split(':').next().unwrap();
                    if name == pick { 0.8f64 } else { 0.2 / (answers.len() - 1) as f64 }.ln()
                });
                vec![chances.collect()]
            };
            Ok(ReadResult::Judgements {
                items: items.iter().map(weigh).collect(),
            })
        }

        fn model_id(&self) -> &str {
            MODEL
        }

        fn report(&self) -> &ReaderReport {
            &self.report
        }

        fn identity(&self) -> ReaderIdentity {
            ReaderIdentity::of(ReaderEngine::Mlx, MODEL, &self.report)
        }
    }

    fn picking(
        available_bytes: u64,
        picks: fn(&str, &str) -> &'static str,
    ) -> (Arc<Picking>, Dependencies) {
        let reader = Arc::new(Picking {
            report: ReaderReport {
                operations: vec![ReaderOperation::TokenLogprobs],
                layers: 2,
                context_length: 32_768,
                precision: "4-bit".into(),
                revision: "r".into(),
                tokenizer: "T".into(),
                device: "cpu".into(),
                resident_bytes: 1,
                bytes_per_token: 1,
                available_bytes,
            },
            picks,
            asked: Mutex::default(),
        });
        let dependencies = Dependencies {
            decider: Some(Decider::of(reader.clone()).unwrap()),
            ..Dependencies::default()
        };
        (reader, dependencies)
    }

    fn named(id: &str) -> Decision {
        shipped().iter().find(|d| d.id == id).unwrap().clone()
    }

    fn made(decision: &Decision, text: &str, brief: &Brief, deps: &Dependencies) -> Vec<Decided> {
        let document = Document::parse(text, None, &mut IdSource::default());
        let pass = Pass {
            document: &document,
            brief,
            dependencies: deps,
            cache: &Cache::default(),
            cancel: &CancellationToken::new(),
            reading: None,
        };
        decide(&pass, decision, None).unwrap()
    }

    #[test]
    fn what_lovm_comes_with_can_be_asked_of_every_decision_model() {
        let ids: std::collections::HashSet<_> = shipped().iter().map(|d| &d.id).collect();
        assert_eq!(ids.len(), shipped().len());
        for decision in shipped() {
            decision.check().unwrap_or_else(|e| panic!("{}: {e}", decision.id));
        }
        assert!(decision_format(MODEL).unwrap().labels.len() >= MAX_ANSWERS);
        let on: Vec<String> = in_use(&[]).into_iter().map(|d| d.id).collect();
        assert_eq!(on, ["outline", "term", "source", "reference", "correction"]);
    }

    #[test]
    fn a_changed_decision_stands_in_for_the_one_it_was() {
        let off = Decision {
            enabled: false,
            ..named("source")
        };
        let own = Decision {
            id: "mine".into(),
            name: "Mine".into(),
            ..named("wrong")
        };
        let all = listed(&[own.clone(), off.clone()]);
        assert_eq!(all.len(), shipped().len() + 1);
        let source = all.iter().find(|l| l.decision.id == "source").unwrap();
        assert_eq!((&source.decision, source.shipped.as_ref()), (&off, Some(&named("source"))));
        assert_eq!(all.last().unwrap(), &ListedDecision { decision: own, shipped: None });
        assert!(in_use(&[off]).iter().all(|d| d.id != "source"));
    }

    #[test]
    fn a_decision_that_could_not_be_asked_or_never_mark_is_refused() {
        let broken: [fn(&mut Decision); 6] = [
            |d| d.name = " ".into(),
            |d| d.questions.clear(),
            |d| d.questions[0].ask = String::new(),
            |d| d.questions[0].answers.truncate(1),
            |d| d.questions[0].answers[1].name = "Yes".into(),
            |d| d.questions[0].answers.iter_mut().for_each(|a| a.marks = false),
        ];
        for (i, breaks) in broken.into_iter().enumerate() {
            let mut decision = named("wrong");
            breaks(&mut decision);
            assert!(decision.check().is_err(), "{i}");
        }
        let mut whole = named("term");
        whole.about = About::Draft;
        assert!(whole.check().is_err());
    }

    #[test]
    fn the_second_question_is_put_only_to_what_the_first_leaves_open() {
        let (reader, deps) = picking(1 << 30, |_, question| {
            let (ask, sentence) = question.split_once("\nSentence: ").unwrap();
            let yes = if ask.contains("someone else") {
                sentence.contains("found")
            } else {
                sentence.contains("(Wu, 2020)")
            };
            if yes { "Yes" } else { "No" }
        });
        let text = "We\nmeasure trams. Wu found delays. Others found none (Wu, 2020).";
        let decided = made(&named("source"), text, &Brief::default(), &deps);
        let marks: Vec<bool> = decided.iter().map(|d| d.marks).collect();
        assert_eq!(marks, [false, true, false]);
        assert_eq!(decided[0].answered.len(), 1);
        assert_eq!(decided[1].answered.len(), 2);
        assert!((decided[1].chance - 0.8).abs() < 1e-9);
        let asked = reader.asked.lock().unwrap();
        // Each in both orders, of three sentences and then of two.
        assert_eq!(asked.len(), 2 * (3 + 2));
        assert!(asked[0].ends_with("\nSentence: \"We measure trams.\""), "{}", asked[0]);
    }

    #[test]
    fn a_point_covered_in_one_part_of_a_long_draft_is_covered() {
        // The least a window can be, so that the draft takes several.
        let (_, deps) = picking(1, |text, question| {
            let (_, point) = question.split_once("Point: ").unwrap();
            if text.contains(point.trim_matches('"')) { "Yes" } else { "No" }
        });
        let filler = |year: usize| format!("Trams stopped in {year} because of ice. ").repeat(6);
        let mut paragraphs: Vec<String> = (1900..1912).map(filler).collect();
        paragraphs.push("The ferries went on.".into());
        let brief = Brief {
            outline: vec!["ferries".into(), " ".into(), "buses".into()],
            ..Brief::default()
        };
        let decided = made(&named("outline"), &paragraphs.join("\n\n"), &brief, &deps);
        assert_eq!(decided.len(), 2);
        assert_eq!((decided[0].unit, decided[0].marks), (Unit::Outline(0), false));
        assert_eq!((decided[1].unit, decided[1].marks), (Unit::Outline(2), true));
        assert_eq!(decided[1].subject.as_deref(), Some("buses"));
    }

    #[test]
    fn a_question_that_names_its_subject_and_the_reader_waits_for_both() {
        let (reader, deps) = picking(1 << 30, |_, _| "No");
        let term = named("term");
        let mut brief = Brief {
            terms: vec!["covariates".into()],
            ..Brief::default()
        };
        assert!(!term.applies(&deps, &brief));
        brief.audience = "a developer".into();
        assert!(term.applies(&deps, &brief));
        assert!(made(&term, "We use covariates.", &brief, &deps)[0].marks);
        let asked = reader.asked.lock().unwrap();
        assert_eq!(
            asked[0],
            "The reader is a developer. Does the text explain what \"covariates\" means?"
        );
    }

    struct TwoPages;

    impl Library for TwoPages {
        fn nearest(&self, vectors: &[Vec<f32>], count: usize) -> anyhow::Result<Vec<Vec<Near>>> {
            let page = |page: u32, text: &str| Near {
                similarity: 0.5,
                text: text.into(),
                path: "/lib/frost.pdf".into(),
                page: Some(page),
            };
            let near = vec![page(12, "It snowed. It thawed.\nIt froze."), page(40, "It agrees.")];
            assert!(count >= near.len());
            Ok(vec![near; vectors.len()])
        }
    }

    fn with_library(deps: &mut Dependencies) {
        deps.embedder = Some(Arc::new(MockEmbedder::default()));
        deps.library = Some(Arc::new(TwoPages));
    }

    #[test]
    fn the_extract_that_has_something_to_say_is_named_whatever_the_nearer_one_says() {
        let (reader, mut deps) = picking(1 << 30, |text, _| {
            if text.contains("agrees") { "Discusses" } else { "Unrelated" }
        });
        let library = named("reference");
        assert!(!library.applies(&deps, &Brief::default()));
        with_library(&mut deps);
        assert!(library.applies(&deps, &Brief::default()));
        let decided = made(&library, "Trams pay. Trams last.", &Brief::default(), &deps);
        assert_eq!(decided.len(), 2);
        assert!(decided.iter().all(|d| d.marks && d.page.as_ref().unwrap().page == Some(40)));
        // Of the three extracts there are, two share a sentence, and one of
        // those is left out. Each is asked about in both orders.
        assert_eq!(reader.asked.lock().unwrap().len(), 2 * 2 * 2);
    }

    #[test]
    fn a_correction_waits_for_a_checker_to_write_it() {
        let (_, mut deps) = picking(1 << 30, |_, _| "Supports");
        with_library(&mut deps);
        assert!(!named("correction").applies(&deps, &Brief::default()));
    }

    #[test]
    fn a_note_is_there_to_be_read_and_gives_no_badge() {
        let (_, mut deps) = picking(1 << 30, |_, _| "Supports");
        with_library(&mut deps);
        deps.decisions = vec![named("reference")];
        let mut session = Session::new("/d.md".into(), "Trams pay.", Brief::default(), &[]);
        read(&mut session, &deps, &Cache::default());
        let analysis = session.analysis(&Default::default(), &deps);
        assert!(analysis.verdicts.is_empty());
        let note = analysis.events[0].decision.as_ref().unwrap();
        assert!(note.note && note.page.is_some());
        // Not "Supports", which would pass for saying that the sentence is right.
        assert_eq!(note.title, "Your library covers this");
    }

    /// A session put through the idle pass.
    fn read(session: &mut Session, deps: &Dependencies, cache: &Cache) {
        let snapshot = session.snapshot();
        let mut findings = Vec::new();
        run(
            &snapshot,
            Cadence::Idle,
            deps,
            cache,
            &CancellationToken::new(),
            &mut |finding| findings.push(finding),
        );
        for finding in findings {
            assert!(session.commit(snapshot.revision, finding));
        }
    }

    #[test]
    fn an_edit_has_only_the_paragraphs_that_were_given_it_asked_about_again() {
        let (reader, mut deps) = picking(1 << 30, |_, _| "Yes");
        deps.decisions = vec![named("wrong")];
        let cache = Cache::default();
        let mut session = Session::new("/d.md".into(), "One.\n\nTwo.\n\nThree.", Brief::default(), &[]);
        read(&mut session, &deps, &cache);
        assert_eq!(std::mem::take(&mut *reader.asked.lock().unwrap()).len(), 2 * 3);
        assert!(session.edit("One!\n\nTwo.\n\nThree.", 0, 1));
        read(&mut session, &deps, &cache);
        // The first, and the second, which is given the first.
        assert_eq!(reader.asked.lock().unwrap().len(), 2 * 2);
    }

    #[test]
    fn each_decision_makes_its_own_mark_and_is_dismissed_alone() {
        let (_, mut deps) = picking(1 << 30, |_, question| {
            if question.contains("do in the text") { "Claim" } else { "Yes" }
        });
        deps.decisions = vec![named("wrong"), named("role")];
        let mut session = Session::new("/d.md".into(), "Trams pay.", Brief::default(), &[]);
        read(&mut session, &deps, &Cache::default());
        let none = Default::default();
        let analysis = session.analysis(&none, &deps);
        let titles: Vec<_> = analysis
            .events
            .iter()
            .map(|e| e.decision.as_ref().unwrap().title.as_str())
            .collect();
        assert_eq!(titles, ["Looks factually wrong", "What this sentence does: Claim"]);
        let verdict = &analysis.verdicts[0];
        assert_eq!(verdict.badge, Badge::Decision);
        assert!(verdict.tentative && verdict.events.len() == 2);
        let first = verdict.decision.clone();
        session.dismiss(verdict.sentence, Badge::Decision, first.clone(), "it is right".into());
        let after = session.analysis(&none, &deps);
        assert!(after.verdicts[0].dismissed.is_none());
        assert_ne!(after.verdicts[0].decision, first);

        // One no longer in use takes its marks with it.
        deps.decisions.truncate(1);
        read(&mut session, &deps, &Cache::default());
        let left = session.analysis(&none, &deps);
        assert_eq!(left.events.len(), 1);
    }

    #[test]
    fn a_draft_too_long_to_be_asked_about_whole_is_reported_and_not_guessed_at() {
        let (_, mut deps) = picking(1, |_, _| "Yes");
        let whole = Decision {
            about: About::Draft,
            ..named("wrong")
        };
        deps.decisions = vec![whole];
        let text = (0..60)
            .map(|i| format!("Tram {i} was late because of the ice. ").repeat(6))
            .collect::<Vec<_>>()
            .join("\n\n");
        let mut session = Session::new("/d.md".into(), &text, Brief::default(), &[]);
        read(&mut session, &deps, &Cache::default());
        let analysis = session.analysis(&Default::default(), &deps);
        assert!(analysis.events.is_empty());
        assert!(analysis.failures[0].message.contains("longer than"), "{:?}", analysis.failures);
        assert_eq!(analysis.failures[0].signal, "Decision: Looks factually wrong");
    }
}
