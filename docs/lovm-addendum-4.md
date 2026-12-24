# LOVM addendum 4: decisions

Adds to [lovm.md](lovm.md) and addenda [1](lovm-addendum-1.md), [2](lovm-addendum-2.md) and [3](lovm-addendum-3.md). It describes the questions a writer has a decision model answer about a draft, as built.

## 1. What it is

A decision model is a language model trained to be given a text, a question and a closed set of answers, and to say how likely each answer is. It writes nothing. A **decision** is such a question kept in the settings: LOVM puts it to every draft, and marks the draft where the likeliest answer is one chosen to make a mark.

The model is `PelaAI/KnowLine-4B-Gen5.5` (Apache-2.0), at 8 bits on MLX and as published on Transformers. It reads its answer off one word with ordinary attention, so the reading worker runs it as it runs the reader. Models that score higher at its size need attention in both directions, or are not for commercial use.

## 2. Components

- **Operation**: `judgements` (addendum 3) takes any number of answers and returns the log of each one's chance among them. The reasoning checker uses the same operation with two. A text can name points up to which others start with the same words; what was read up to there is kept.
- **Role**: `crates/core/src/read/decide.rs`. Every question is put twice, the second time with its answers turned by half, and the two are averaged, so that no answer gains from where it stands. The format is in the catalogue (`DECIDERS` in `crates/core/src/read/engines/python.rs`).
- **Slot**: `lovm.decider`, under the same rules as `lovm.verifier`. Both are a `BesideReader` in `crates/api/src/context/reading.rs`.
- **Decisions**: `crates/core/src/lovm/decisions.rs`. Those LOVM comes with are in `decisions.toml` beside it and are of the same kind as a writer's own. `lovm.decisions` holds only the writer's own and those that were changed.

A decision has a name, one or two questions, two to eight answers to each, and what it is asked about. One set to be **only a note** makes no mark: what it finds is listed under Notes in the review, for what is good to know and needs no fixing.

| Asked about | Given to the model |
|---|---|
| Each sentence | Its paragraph and the one before |
| Each paragraph | The same |
| The whole draft | The draft, which has to fit in one reading; a longer one is reported as a failed check |
| Each outline point, each term to explain | The draft. Of a long one, the part that speaks most against a mark counts |
| Each sentence, with the library | The three extracts of the library nearest to the sentence, one at a time |
| What the reasoning checker finds wrong, with the library | The same, nearest to what the checker (addendum 3) writes about a sentence it doubts |

An **extract** is two sentences. They are taken from the ten passages nearest in the index, embedded, and ranked again; no two share a sentence. A whole passage says much besides what the sentence is about, and the model then calls it unrelated.

`{thesis}` and `{audience}` in a question stand for the brief, and `{subject}` for what is asked about, which otherwise follows the question. A decision whose brief field is empty waits, and is not a failure.

They run at the idle cadence, those about the library last. Answers are kept by what was asked and what it was asked of, so an edit has only its own paragraph and the next asked about again. Marks are always tentative: nothing measures a decision here. Each is dismissed on its own.

## 3. What it replaces

`coverage.outline` (an embedder's distance between an outline point and the nearest sentence) and `claim.check` (a language model asked whether passages support a claim) are gone, and "Outline point not covered" and the two decisions about the library do their work. Without a decision model, neither is checked.

"At odds with your library" is gone in its turn. It asked of the two nearest passages whether they contradict the sentence, and marked nothing on real pages (section 5).

## 4. What it was seen to do

Small sets, most written by whoever measured, on the two thesis drafts, a letter and a news article. The first three are on by default, and so are the two in section 5.

| Decision | Result with the shipped wording |
|---|---|
| Outline point not covered | 17 of 18 points right |
| Term not explained | 11 of 12 terms right with the term inside the question, as shipped; 9 of 12 with it after the question |
| Needs a source | 12 of 14 sentences marked once their citation was taken out, 0 of 14 with it, 2 of 6 that need none |
| Looks factually wrong | 10 of 10 pairs in the right order, 7 past an even chance |

In the app:

- **Needs a source**: 7 of the 16 sentences of the first thesis draft, among them plain statements about the writer's own study.
- **Time**: on a 17-sentence draft, on an M4, about 5 s for outline and terms and 17 s for sources. Stopping is immediate.

Asked as one question, "needs a source and names none" did no better than chance. Left out because they did not work: claiming more than the evidence (at most 3 of 6), and contradicting the rest of the text (0 of 13 planted errors marked). Grades and reading levels are left out on published results (arXiv 2611.20191).

## 5. The library

Tried on 14 sentences of the two thesis drafts, 5 of them wrong in a known way, against an index of ten books (9,587 passages). Whoever measured judged the results.

| What a sentence is put beside | Sentences for which the library had something |
|---|---|
| The two nearest passages | 5 |
| The three nearest extracts | 7 |
| The same, with "Discusses" among the answers, as shipped | 9 |

All 9 were about the subject of the sentence. Sentences about the study itself got nothing.

In the app, on an M4:

| Text | Sentences | With a note | |
|---|---|---|---|
| Thesis draft 1 | 18 | 8 | All on the subject |
| Thesis draft 2 | 19 | 9 | 6 or 7 on the point, the others only near it |
| A news article on a herbicide | 17 | 1 | Has nothing to do with it |

It took 53 to 66 s a text, after the other decisions. The model said "contradicts" once, wrongly.

- **"Your library covers this" does not say that a sentence is right.** A wrong definition of the average treatment effect gets "supports" from a page that has the right one. The note is therefore named without its answer.
- **Asking for a contradiction does not work.** The model said it of none of the 14, by passage or by extract, nor of the pages that correct them when it was handed those. A book says what is right; it does not deny a sentence it has never seen.
- **"Your library backs the correction"** asks the question the model can answer: whether a page supports what the checker says is wrong. Of 4 errors FoVer had explained, 2 were backed, both of them planted, and neither of 2 false alarms was. The Type I/II mistake was not. It finds no error the checker did not doubt. In the app it made one note on the three texts, and that one is empty: the checker doubted the fragment "He et al." for not being a full sentence, and a logic textbook agrees that fragments are not.
