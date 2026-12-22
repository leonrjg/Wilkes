# LOVM addendum 4: decisions

Adds to [lovm.md](lovm.md) and addenda [1](lovm-addendum-1.md), [2](lovm-addendum-2.md) and [3](lovm-addendum-3.md). It describes the questions a writer has a decision model answer about a draft, as built.

## 1. What it is

A decision model is a language model trained to be given a text, a question and a closed set of answers, and to say how likely each answer is. It writes nothing. A **decision** is such a question kept in the settings: LOVM puts it to every draft, and marks the draft where the likeliest answer is one chosen to make a mark.

The model is `PelaAI/KnowLine-4B-Gen5.5` (Apache-2.0), at 8 bits on MLX and as published on Transformers. It reads its answer off one word with ordinary attention, so the reading worker runs it as it runs the reader. Models that score higher at its size need attention in both directions, or are not for commercial use.

## 2. Components

- **Operation**: `judgements` (addendum 3) takes any number of answers and returns the log of each one's chance among them. The reasoning checker and what explains it use the same operation with two. A text can name points up to which others start with the same words; what was read up to there is kept.
- **Role**: `crates/core/src/read/decide.rs`. Every question is put twice, the second time with its answers turned by half, and the two are averaged, so that no answer gains from where it stands. The format is in the catalogue (`DECIDERS` in `crates/core/src/read/engines/python.rs`).
- **Slot**: `lovm.decider`, under the same rules as `lovm.verifier`. Both are a `BesideReader` in `crates/api/src/context/reading.rs`.
- **Decisions**: `crates/core/src/lovm/decisions.rs`. Those LOVM comes with are in `decisions.toml` beside it and are of the same kind as a writer's own. `lovm.decisions` holds only the writer's own and those that were changed.

A decision has a name, one or two questions, two to eight answers to each, and what it is asked about:

| Asked about | Given to the model |
|---|---|
| Each sentence | Its paragraph and the one before |
| Each paragraph | The same |
| The whole draft | The draft, which has to fit in one reading; a longer one is reported as a failed check |
| Each outline point, each term to explain | The draft. Of a long one, the part that speaks most against a mark counts |
| Each sentence, with a library page | The two passages nearest to the sentence, one at a time |

`{thesis}` and `{audience}` in a question stand for the brief, and `{subject}` for what is asked about, which otherwise follows the question. A decision whose brief field is empty waits, and is not a failure.

They run at the idle cadence, those about the library last. Answers are kept by what was asked and what it was asked of, so an edit has only its own paragraph and the next asked about again. Marks are always tentative: nothing measures a decision here. Each is dismissed on its own.

## 3. What it replaces

`coverage.outline` (an embedder's distance between an outline point and the nearest sentence) and `claim.check` (a language model asked whether passages support a claim) are gone, and the two decisions "Outline point not covered" and "At odds with your library" do their work. Without a decision model, neither is checked.

## 4. What it was seen to do

Small sets, most written by whoever measured, on the two thesis drafts, a letter and a news article. The first four are on by default.

| Decision | Result with the shipped wording |
|---|---|
| Outline point not covered | 17 of 18 points right |
| Term not explained | 11 of 12 terms right with the term inside the question, as shipped; 9 of 12 with it after the question |
| Needs a source | 12 of 14 sentences marked once their citation was taken out, 0 of 14 with it, 2 of 6 that need none |
| At odds with your library | 14 of 16 on short passages, some condensed by hand |
| Looks factually wrong | 10 of 10 pairs in the right order, 7 past an even chance |

In the app:

- **Library**: no mark on four texts beside two statistics books. It finds pages that support a sentence. On the actual page that bears on the Type I/II mistake it gives "contradicts" a chance of 0.44, against 0.62 on the condensed one.
- **Needs a source**: 7 of the 16 sentences of the first thesis draft, among them plain statements about the writer's own study.
- **Time**: on a 17-sentence draft, on an M4, about 5 s for outline and terms, 17 s for sources and 30 s for the library. Stopping is immediate.

Asked as one question, "needs a source and names none" did no better than chance. Left out because they did not work: claiming more than the evidence (at most 3 of 6), and contradicting the rest of the text (0 of 13 planted errors marked). Grades and reading levels are left out on published results (arXiv 2611.20191).
