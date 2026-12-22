# LOVM addendum 2: new reader signals, pair reading, and the larger readers

Adds to [lovm.md](lovm.md) and [addendum 1](lovm-addendum-1.md). Section and task numbers refer to those documents.

It records a second round of measurements: six further reader signals and one follow-up on three readers, a reranker reading pairs of texts, an 8B embedder, and the earlier tests on Inkling. Each result changes a component, the signal catalogue or the task list.

## 1. What was measured

Readers: `Qwen3.5-2B-Base` (PyTorch, 32-bit), `Qwen3.5-9B-Base` (MLX, 4-bit), Inkling 2 Mini (oMLX's model code, 4-bit). Samples are small and hand-written, each written before any model output was seen.

### New reader signals

| Signal | What was planted | 2B | 9B | Inkling |
|---|---|---|---|---|
| Relation between two sentences (contrast, consequence, example, addition) | 60 pairs with the connective removed; chance 25% | 92% | 97% | 90% |
| Wrong connective | Each other connective written on those pairs | AUC 0.99 | 1.00 | 0.99 |
| Unsignalled contrast | The same pairs with no connective | AUC 1.00 | 0.99 | 0.94 |
| Connective expected from the first sentence alone | As above; chance 25% | 57% | 58% | 52% |
| Context gain, unrelated paragraph | Planted at four positions in three essays; chance 14% | lowest in 11 of 12 | 12 of 12 | 12 of 12 |
| Context gain, tangent | As above | 11 of 12 | 12 of 12 | 12 of 12 |
| Context gain, contradiction | 12 sentences contradicting the essay so far, each with a consistent control | lower in 10 of 12 | 7 of 12 | 11 of 12 |
| Context gain, repeated sentence | A sentence said again word for word; chance 5% | first in 5 of 9 | 5 of 9 | 1 of 9 |
| Paragraph break | Real paragraph ends against sentence ends inside paragraphs | AUC 0.98 | 0.93 | 0.98 |
| Removed break | Two paragraphs merged; chance 20% | most expected spot in 8 of 12 | 10 of 12 | 10 of 12 |
| Added break | A paragraph split in the middle; chance 14% | least expected in 14 of 14 | 11 of 14 | 14 of 14 |
| Expected ending | End of text after each paragraph; chance 18% | real ending first in 4 of 7 | 1 of 7 | 3 of 7 |
| Low entropy at an error | 20 wrong words against 20 rare but correct names and numbers | AUC 0.53 | 0.68 | 0.84 |
| Settling depth | 17 garden-path sentences with controls | AUC 0.54 | 0.52 | not definable |
| Stance, hidden-state direction | 144 passages for and against 8 theses, scored on a held-out thesis | AUC 0.73 | 0.93 | 0.94 |
| Stance, connective reading | The same passages | AUC 0.82 | 0.96 | 0.92 |
| Stance, yes or no continuation | The same passages | AUC 0.44 | 0.87 | 0.63 |
| Conclusion expected | 16 conclusions, each against one arguing the opposite | higher gain in 9 of 16 | 8 of 16 | 14 of 16 |

How each was computed:

- **Relation**: the log-probability of the second sentence after the first plus each connective ("However,", "Therefore,", "For example,", "Moreover,"), compared across connectives, with each connective's scores centred over the set.
- **Context gain**: the cost in bits per token of a paragraph read alone, minus its cost read in place. The repeated-sentence figures rank by the share of the cold cost that the context removes; by plain gain the repeat ranked first in 1, 2 and 0 of 9.
- **Paragraph break**: the probability that a blank line follows, given the sentence ends where it does.
- **Stance direction**: the hidden state at the end of "Claim: ⟨thesis⟩" followed by the passage; a difference-of-means direction fitted on plainly worded passages for the other seven theses. A quarter of the passages support the thesis in negated wording or oppose it in a warm tone; on those the direction gave 0.70–0.73 on the 2B and 0.88–0.97 on the larger readers. The layer was chosen on the same data, so the figures are somewhat optimistic.
- **Stance, connective reading**: how well the thesis follows the passage after "Therefore," against "However,", combined with how well the passage follows the thesis after "This is right." against "This is wrong.".
- **Settling depth**: the earliest layer from which each layer's state, put through the final norm and output head, gives the final top prediction.

What the results show:

- **Relation, context gain and paragraph break hold on all three readers.** Context gain finds the tangent that thesis likelihood missed (1 of 3 on the 2B, 0 of 3 on the 9B).
- **Stance is readable on the two larger readers and not on the 2B.** Unlike the doubt probe, it does not invert on negated wording.
- **Entropy and conclusion agreement hold on Inkling only.** On Inkling low entropy separates grammar slips from rare words at AUC 0.83, where surprisal gives 0.24.
- **Expected ending fails everywhere.** End of text receives about 1% probability or less at every paragraph end.
- **Settling depth fails.** On Qwen3.5 a layer's state agrees with the output only from the last layer or two (mean 22.9 of 24 and 30.2 of 32). Inkling's output is a learned mixture over what every layer visit wrote, so one layer's state cannot be put through the output head.
- **Contradiction by context gain is unstable across readers.**

### Earlier signals on Inkling

| Signal | Inkling | For comparison |
|---|---|---|
| Doubt, negated statements, probe fitted on cities | AUC 0.73 | 0.33 on the 2B, 0.00 on the 9B |
| Doubt, negated statements, probe fitted on three sets | AUC 0.98 | 0.02 on the 9B |
| Doubt, general claims | AUC 0.84 | 0.74–0.78 on the 9B |
| Doubt, company facts | AUC 0.88–0.91 | 0.90 on the 9B |
| Thesis likelihood, planted paragraph is the largest dip | 2 of 3 unrelated, 2 of 3 tangent | 2 of 3 and 0 of 3 on the 9B |
| Predictability, clichés lower | 17 of 17 | 17 of 17 on the 2B |
| Open promise | AUC 1.00 | 1.00 on the 2B |
| Term familiarity, unseen terms in a new frame | 92.5–100%, by layer | 95–97.5% on the 9B |
| Tone, hedged against mentions of hedge words | AUC 0.94; planted hedge first in 3 of 3 | 0.99 on the 2B |
| Audience | 12 of 12 | 12 of 12 on the 2B |
| Filler by low surprisal | AUC 0.15 | 0.75 on the 2B |

- Reference was not run on Inkling in either form: the test reads attention maps, which the MLX path does not provide.
- Reading cost 6.6 s per 1,000 tokens at 16.5 GB resident. Keeping hidden states at 1,000 tokens took 61 s, because peak memory reached 19.3 GB on the 24 GB machine.

### Pair reading and the 8B embedder

`Qwen3-Reranker-0.6B` reads an instruction, a query and a document together and answers yes or no; its score is the log-odds of yes. Two instruction wordings were tried per test and gave near-identical results.

| Test | Reranker 0.6B | Qwen3-Embedding-0.6B, cosine | ReasonIR-8B, cosine |
|---|---|---|---|
| A paraphrase scores above the negation of the same statement | 22 of 22 | 16 of 22 | 0 of 22 |
| A note the essay uses against one it does not (AUC) | 0.99–1.00 | 0.86 | 0.84 |
| A text that keeps an announced plan against one that does not | 12 of 12 | 12 of 12 | 10 of 12 |
| Stance toward a thesis (AUC) | 0.57–0.58 | 0.61 | 0.67 |
| The real conclusion above one arguing the opposite | 4–5 of 16 | 4 of 16 | 7 of 16 |

- **The reranker tells agreement from negation and scores coverage.** It does not read stance or conclusion agreement.
- **An 8B embedder does not remove the embedders' blind spot.** ReasonIR-8B rates the negation closer than the paraphrase every time.
- On the existing embedder tests ReasonIR-8B matches the smaller models on flow, thesis drift and redundancy. It is worse on filler (AUC 0.72–0.85 against 0.89–0.98). On ending on topic it puts the real conclusion above the opposite one in 3 of 3 sample essays, and in 4 of 13 new pairs.
- **De facto thesis** (the sentence most similar to all the others): the stated thesis is the most central sentence in 2 of 3 essays on ReasonIR-8B and in none on the 0.6B embedder.
- **Topic-sentence fidelity** (a paragraph's first sentence against the rest of it): the planted paragraph ranked lowest in 40% of cases on the 0.6B embedder and 13% on ReasonIR-8B, against 20% by chance.
- ReasonIR-8B's own model code runs on Transformers 4 and not on 5. It ran in the environment Wilkes had built for it.

## 2. Changes to components

### 3.1 Reader

- **Token log-probabilities** also return the entropy of the distribution at each position.
- No other operation is added: relation, context gain, paragraph break and the connective reading of stance use continuation scoring and token log-probabilities as they are.

### 3.3 Readouts

- A readout has an **input template** with slots for the span and for brief fields. Stance reads "Claim: ⟨thesis⟩" followed by the paragraph.
- Fitting and layer choice hold out **whole groups** where the reference set has them (a thesis and all its passages), so the stored score is for a group the readout has not seen.
- A reference set can mark some kinds as **held out of fitting**. The stance direction is fitted on plain passages and scored on all kinds.
- **Layer lens** (new kind): a map fitted per layer, from that layer's hidden state to the reader's output distribution, on running text. Settling depth reads it. The unfitted version, the reader's own final norm and output head applied to an earlier layer, is what failed here.

### 3.4 Reference sets

New sets:

- sentence pairs labelled with their relation;
- passages for and against a thesis, with two control kinds: support worded with negation, and opposition in a warm tone;
- the same sentence written clearly and in a convoluted way;
- sentences with a wrong word, and sentences with a rare but correct name or number;
- a statement with a paraphrase and a negation;
- an announced plan with a text that keeps it and one that does not;
- an introduction with a conclusion that follows and one that argues the opposite.

New planters: a sentence that contradicts the text so far, with a consistent control (through the `Generator`); two paragraphs merged; a paragraph split; a wrong connective; a connective removed; a sentence repeated word for word; a paragraph arguing against the thesis (through the `Generator`).

Control kinds that share wording across groups teach that wording to a readout fitted on them. A direction fitted on all four stance kinds scored higher than the plain-fitted one and was reading the shared phrasing.

### 3.7 Analysis session

- Context gain needs each paragraph read alone as well as in place. The reading alone is cached by the paragraph's text, so an unchanged paragraph is read alone once.
- Windows apply to hidden-state requests as well as to token log-probabilities, sized per reader identity from the memory measurement.

### 3.9 Explanations

Ending stance has reader-based entries (stance direction, connective reading) beside the `Generator` stance check.

### 3.12 Pair reader (new, a second reader slot)

The slot and the scoring operation exist since [addendum 3](lovm-addendum-3.md), for models that judge steps. No reranker is in its catalogue yet.

A model that reads two texts together and scores how far one meets an instruction about the other.

- **Operation**: pair score, from an instruction, a query text and a document text to a number.
- **First engine**: rerankers that are causal language models answering yes or no. The catalogue entry holds the prompt format and the two answer tokens, and the score comes from the Reader engines' continuation scoring.
- It has its own setting, identity and capability, and loads beside the reader in the reading worker, as the style embedder does beside the embedder.
- **Uses**: agreement between two spans, whether a note is covered, whether an announced plan was kept.

## 3. Changes to the signal catalogue

New entries:

| Signal | Claim | Needs | This round |
|---|---|---|---|
| Relation | The relation a reader infers between two sentences differs from the connective written, or a contrast is not signalled | Continuation scoring | 90–97% correct class; wrong connective AUC 0.99–1.00 |
| Context gain | The text before this paragraph does not prepare the reader for it | Token log-probabilities, two readings | Planted paragraph lowest in 11–12 of 12 |
| Contradiction | This sentence goes against the text so far | Token log-probabilities, two readings | 7–11 of 12, by reader |
| Said again | This sentence was already said | Token log-probabilities, two readings | First in 1–5 of 9 |
| Paragraph break | A break is expected here and missing, or present and unexpected | Continuation scoring | AUC 0.93–0.98 |
| Expected ending | The piece reads as finished | Continuation scoring | At or near chance on all three readers |
| Confident miss | The reader was sure of another word here | Token log-probabilities with entropy | AUC 0.84 on Inkling; 0.53–0.68 on Qwen3.5 |
| Stance (direction) | This paragraph argues for or against the thesis | Hidden states, direction with the thesis in its template, brief | AUC 0.93–0.94 on the larger readers; 0.73 on the 2B |
| Stance (connective) | Same | Continuation scoring, brief | AUC 0.92–0.96 on the larger readers; 0.82 on the 2B |
| Conclusion expected | The reader expects this conclusion after this text | Token log-probabilities, two readings | 14 of 16 on Inkling; chance on Qwen3.5 |
| Settling depth | This word took the reader longer to resolve | Hidden states, layer lens | At chance with the unfitted lens; not run with a fitted one |
| Agreement | Two spans say the same thing, or one denies the other | Pair reader | 22 of 22 |
| Coverage (pair) | A note is covered by the text | Pair reader, notes | AUC 0.99–1.00 |
| Plan kept | What the text announced, it delivered | Pair reader | 12 of 12, as the embedder also scored |
| De facto thesis | The sentence the essay is built around is not the stated thesis | Embedder, brief | Stated thesis most central in 2 of 3 on an 8B embedder; none on a 0.6B |
| Topic sentence | A paragraph does not deliver what its first sentence says | Embedder | At or near chance |

Changes to existing entries:

| Signal | Change |
|---|---|
| Doubt | On Inkling the probe does not invert on negated statements and reaches AUC 0.84 on general claims. Per-kind tiers stay. |
| Thesis likelihood | Unrelated and tangent paragraphs are now context gain's claim. Thesis likelihood keeps the turning point. |
| Ending stance | Gains the two stance signals as sources. |
| Structure | Paragraph break supplies positions inside a section; the embedder version keeps the boundaries between sections. |
| Filler | Corroboration by token log-probabilities reverses on Inkling, so it is tiered per reader like any other source. |
| Ending on topic | An 8B embedder is right on the sample essays and wrong on most new pairs. Unchanged. |
| Redundancy | A redundant pair is passed to Agreement, which separates a repeat from a reversal. |

## 4. Changes to verdicts

| Badge | Events behind it |
|---|---|
| Wrong link, missing link | Relation: the written connective scores below another; a contrast with no connective |
| Off-thesis, tangent | Gains context gain as a fourth source |
| Break here, runs on | Paragraph break: unexpected break; expected break missing |
| Against the thesis | Stance below the document's other paragraphs |
| Contradicts earlier | Agreement denies a redundant pair; contradiction by context gain supports it |
| Said already | Redundancy, with Agreement confirming the pair agrees |
| Ending stance | Stance of the conclusion, by either stance signal or the `Generator` check |

## 5. Changes to the task list

Added to M1:

- **R9** Entropy per position in token log-probabilities, in both engines.

Added to M2:

- **S10** Context gain: paragraphs read alone and in place, the cached reading alone, events for unprepared paragraphs.
- **S11** Paragraph break: break probability at sentence ends, events for an unexpected and a missing break.
- **S12** Relation: connective scoring with per-connective centring, events for a wrong and a missing connective.
- **S13** De facto thesis and topic sentence, validated per embedder.

Added to M3:

- **V8** The seven new reference sets.
- **V9** The new planters: contradicting sentence with control, merged and split paragraphs, wrong and removed connective, repeated sentence, opposing paragraph.
- **V10** Group-held-out scoring in validation, and kinds held out of fitting.

Added to M5:

- **H7** Readout input templates with brief fields, and group-held-out layer choice.
- **H8** Stance signals: direction and connective reading; the against-the-thesis event.
- **H9** Confident miss, contradiction, said again, conclusion expected and expected ending, each validated per reader.
- **H10** Layer lens: fitting per layer and reader identity, the store, and settling depth validated with it.

Added to M8:

- **X4** Ending stance fed by the stance signals as well as the `Generator` check.

New milestone, M9. Pair reader:

- **P1** The second reader slot: setting, identity, capability; catalogue entries with prompt format and answer tokens.
- **P2** Pair score through the Reader engines.
- **P3** Signals: agreement on redundant pairs, coverage by pair score, plan kept; the contradicts-earlier event.
- **P4** Validation of the pair signals against the new sets.

## 6. Reading the results

- Every sample was written by hand for the test. None is a real draft.
- Three things were added after first results and are marked so in the result files: ranking repeats by share of cost removed, scoring essays with the plain-fitted stance direction, and the connective reading of stance.
- The 9B reader is 4-bit and Inkling is not a base model, so differences between readers are not differences of size alone.
- Four points go beyond what was measured and are proposals: passing redundant pairs to the pair reader to separate a repeat from a reversal, hosting the pair reader as a second reader slot, the fitted layer lens, and the badge names in section 4.

## 7. Where the measurements are

On the Mac mini, in `~/shoulder-editor-exp`: `act_exp.py` holds the new reader tests as B1–B7 beside the earlier ones, with data in `data2.py` and `data_stance.py`; `pair_exp.py` holds the pair tests, with data in `data_pair.py`. Results are in `results/`: one `act_*.json` per reader, `pair.json` and `emb.json`. `heavy.sh` runs one model-loading job at a time.
