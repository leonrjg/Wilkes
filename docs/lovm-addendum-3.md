# LOVM addendum 3: the reasoning checker

Adds to [lovm.md](lovm.md) and addenda [1](lovm-addendum-1.md) and [2](lovm-addendum-2.md). It describes the second reader slot as built.

## 1. What it is

A process reward model is a language model trained to say of each step of an argument whether it holds, given the steps before it. LOVM gives it the sentences of a draft as steps. It writes nothing: after each sentence, the odds between its two answer words are the score.

The first model is `ryokamoi/Qwen-2.5-7B-FoVer-PRM-2026` (Apache-2.0).

## 2. Components

- **Operation**: `judgements`, in the reading worker. For texts, places in them and two answers, it returns how much likelier the first answer is than the second at each place, in log-odds. A text is read once, and read on from where it differs from one read before. A cancel is heard between passes of 256 tokens.
- **Catalogue entry** (`VERIFIERS` in `crates/core/src/read/engines/python.rs`): the prompt format, the two answers, the chance below which a step is doubted, and the bits the weights are taken down to on loading, where they are published at full precision only.
- **Slot**: `lovm.verifier`, an engine and a model. It loads beside the reader in the same worker, so it has to be on the reader's engine. It loads only while drafts are read, and runs on another Wilkes when reading does.
- **Signal**: `step.unsound`, at the idle cadence. It raises `unsound`, shown as the "Doesn't hold" mark.

A model with another format needs a catalogue entry and no code, as long as its answer is one of two words or marks. One that scores with a layer of its own instead of words needs loading code that does not exist.

## 3. Trust

The signal is not graded by "Measure the signals". Its cut-off is in the catalogue, its tier is always tentative, and attaching or removing the checker does not invalidate what was measured of the reader.

The cut-off is a chance of 0.2. It was set on six texts (115 sentences) after seeing the results on them, so expect it to do worse elsewhere:

| | Doubted | Defensible, in the reading of whoever set it |
|---|---|---|
| Cut-off 0.5 | 17 | Fewer than half |
| Cut-off 0.2 | 6 | 4 or 5 |
| Cut-off 0.2 in the app, on the texts as Wilkes splits them | 8 | 4 or 5 |

It passed three known errors in the same texts: a definition of the p-value, one of the average treatment effect, and an "accepted" null hypothesis.

At 4 bits it lost a sound doubt and gained two unsound ones; at 8 bits it agreed with full precision.

## 4. Known faults

- It doubts fragments, and sometimes what follows them. "Dear Scott," is a sentence to the splitter, and "He et al." is cut off from the rest of its sentence. These are not patched with rules about wording.
- It cannot say why. Explaining a mark is the language model's part, on request.
