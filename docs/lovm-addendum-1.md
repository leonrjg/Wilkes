# LOVM addendum 1: reading from quantised models, and the larger-model re-test

Adds to [lovm.md](lovm.md). Section and task numbers refer to that document.

It records two things measured after the design was written: what reading costs on a quantised model, and how the three weak signals behave on a larger one. Each changes a component or the task list.

## 1. What was measured

### Reading costs the same as a forward pass

Reading a text is the pass a generator runs to process a prompt. Keeping the hidden state after each layer adds no time.

| Reader | Weights | Resident | 1,000 tokens | Hidden states |
|---|---|---|---|---|
| Qwen3.5 2B base, PyTorch | 32-bit | 8.6 GB | 1.5 s | from the framework |
| Qwen3.5 9B base, MLX | 4-bit | 6 GB (8.4 GB peak) | 5.1 s; 4.4 s when also keeping hidden states | kept as the layers are applied |
| Inkling 2 Mini, oMLX's model code | 4-bit | 16.3 GB | not timed | returned by the model's own forward pass, 49 states |

- Memory that grew with text length (17–18 GB at 4,000 tokens on both Qwen readers) came from computing probabilities over the whole vocabulary at every position at once. Hidden states are small by comparison: 33 layers of 4,096 values per token on the 9B model.
- The 16 GB reader ran alone on the 24 GB machine. With another process holding 7.5 GB it paged and stalled.
- The term-familiarity probe held on 4-bit weights: 100% in cross-validation, 95–97.5% on unseen terms in a new sentence frame.

### The weak signals on a larger model

| Signal | 2B reader, small embedders | 9B reader, 3B embedder |
|---|---|---|
| Doubt, city facts | 98% | 100% |
| Doubt, company facts, probe fitted on cities | AUC 0.74 | AUC 0.90 |
| Doubt, general claims | AUC 0.73–0.77 | AUC 0.74–0.78 |
| Doubt, negated statements | AUC 0.33 | AUC 0.00 |
| Thesis likelihood, unrelated paragraph is the largest dip | 2 of 3 | 2 of 3 |
| Thesis likelihood, tangent is the largest dip | 1 of 3 | 0 of 3; second-largest in 2 |
| Ending on topic, real conclusion scores above one arguing the opposite | 1 of 3 on two models; 3 of 3 on one, by 0.03–0.06 | 2 of 3 |

- **Doubt** improves with size on facts about named entities and not on general claims. A probe fitted on affirmative statements scores negated ones backwards, more cleanly so on the larger model.
- **Thesis likelihood** behaves the same on a reader 4.5 times larger, so the measure is the limit.
- **Ending on topic** gains margin with a larger embedder and still rates a claim and its negation 0.76 similar.

Not run: Inkling and the 8B embedder (ReasonIR) on the full tests, for lack of free memory at the time.

## 2. Changes to components

### 3.1 Reader

- **MLX engine**, a second reader engine for Apple silicon. It loads MLX checkpoints at any quantisation and provides token log-probabilities, continuation scoring, hidden states and prefix reuse. Hidden states come from walking the model's layers, or from the model's own forward pass where the implementation returns them (Inkling 2 does). Attention and input attribution on this engine are unmeasured.
- **The Python worker engine** stays the one that provides every operation, including attention and input attribution, and the one available off Apple silicon.
- **Token log-probabilities** are computed over chunks of positions, and the operation returns the entries asked for: the written token's log-probability and the top alternatives per position. Memory then scales with the chunk, not with the text.
- **`ReaderCapability`** gains the resident size of the model at its stored precision, shown in settings beside the machine's memory.
- **Reader identity** already carries precision. A readout or feature binding fitted on one precision is refitted for another, as for any other identity.

### 3.2 Feature dictionaries

The fit check is what establishes whether a dictionary trained on full-precision activations describes a quantised reader. It has not been run on 4-bit weights.

### 3.4 Reference sets

- The true and false statement sets gain negated forms of their statements and statements from mixed subject areas, so the doubt probe is fitted across both.
- Statements are tagged by kind (named-entity fact, numeric comparison, general claim), so doubt is validated and tiered per kind.

### 3.7 Analysis session

Window size is measured with chunked log-probabilities in place, and separately for each reader identity.

## 3. Changes to the signal catalogue

| Signal | Change |
|---|---|
| Doubt | Scoped by statement kind. Named-entity facts are the kind it is expected to reach a tier on. |
| Thesis likelihood | Its formulation is open. Variants to validate: scoring against other theses on the same subject, scoring per sentence, and scoring the reader's own generated one-line summary against the brief. |
| Ending on topic | Unchanged. Agreement with the thesis remains the stance check in 3.9. |
| Term familiarity | Confirmed on a quantised reader. |

## 4. Changes to the task list

Added to M1:

- **R6** MLX reader engine: load, token log-probabilities, continuation scoring, hidden states, prefix reuse; a capability report.
- **R7** Chunked token log-probabilities, returning requested entries, in both engines.
- **R8** Resident size in `ReaderCapability`, and its display in settings.

Added to M3:

- **V7** Negated and mixed-subject statements in the true and false sets, with the kind tag.

Added to M5:

- **H5** Doubt validated per statement kind.
- **H6** Thesis-likelihood variants, each validated against the unrelated-paragraph and tangent planters.

Added to M6:

- **F5** Fit check run on a quantised reader.

## 5. Where the measurements are

On the Mac mini, in `~/shoulder-editor-exp`: `act_exp.py` runs the reader tests on three backends (`BACKEND=torch`, `mlx`, `omlx`), `emb_exp.py` the embedder tests, and `results/` holds one file per reader plus `emb.json`.
