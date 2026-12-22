# LOVM addendum 3: the reasoning checker

Adds to [lovm.md](lovm.md) and addenda [1](lovm-addendum-1.md) and [2](lovm-addendum-2.md). It describes the second reader slot as built.

## 1. What it is

A process reward model is a language model trained to say of each step of an argument whether it holds, given the steps before it. LOVM gives it the sentences of a draft as steps. It writes nothing: after each sentence, the odds between its two answer words are the score.

The first model is `ryokamoi/Qwen-2.5-7B-FoVer-PRM-2026` (Apache-2.0).

## 2. Components

- **Operation**: `judgements`, in the reading worker. For texts, places in them and a set of answers, it returns the log of each answer's chance at each place. The checker uses it with two, and takes the odds between them. A text is read once, and read on from where it differs from one read before. A cancel is heard between passes of 256 tokens.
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
- It cannot say why. Section 5 describes what does.

## 5. Why a sentence does not hold

"Why" on a "Doesn't hold" mark is answered by a third model, where one is chosen. Without one, the language model answers, as for every other mark.

- **Model**: `skylenage-ai/GPRM-4B` (MIT), a process reward model that writes. It is on MLX only, where its weights are quantised on loading.
- **Slot**: `lovm.explainer`, an engine and a model, chosen under Settings › LOVM › Reasoning once a checker is. It shares the reading worker, so it has to be on the reader's engine. It is downloaded when chosen, and takes memory only from the first question until the worker is idle long enough to end.
- **Operations**: no new ones. It goes on with a text to the end of a line (`expectations`), and its verdict is read off as odds (`judgements`). See `crates/core/src/read/explain.rs`.
- **Catalogue entry** (`EXPLAINERS` in `crates/core/src/read/engines/python.rs`): the prompt format, the parts it writes, and its two verdicts.

It is given up to 6,000 characters of the draft around the sentence. It first compares the sentence with what comes before and after it, and then says what it makes of the sentence itself. Only the last is shown. Asked for that alone, it passed an error it otherwise finds.

It is not told of the mark, so its verdict is a second opinion. When it finds that the sentence holds, the answer ends by saying so. The mark stays.

Folding "Why" away before it is done stops it, as it now does for everything a model writes to the interface.

Its authors describe the prompt format and have not published the wording, so the wording here is a reconstruction. "Step 5" in an answer is the fifth sentence of the draft.

Measured on an M4 with 24 GB, in the worker, on 14 sentences known to be wrong (13 written into six texts, and one a writer had made), the 4 others the checker marked, and 10 it did not:

| | Wrong ones found | Marked ones doubted too | Unmarked ones doubted |
|---|---|---|---|
| 4 bits, all parts | 8 | 1 | 2 |
| 4 bits, without the comparison with what follows | 7 | 1 | 1 |
| 8 bits, all parts | 6 | 0 | 0 |

These differences are small for so few sentences. 4 bits was taken for its speed.

In the app, on the 8 marks in four of the texts, the first words came after 9 to 11 seconds and the whole answer after 12 to 21. It found that 4 of the 8 sentences hold, a salutation the checker doubts among them. It passes the same errors the checker does: the p-value, the average treatment effect and the accepted null.

The text generation worker was tried first. It wrote about 10 tokens a second with this model, where MLX writes 23 at the same precision and 40 at 4 bits.
